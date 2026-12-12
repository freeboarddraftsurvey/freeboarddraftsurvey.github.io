// =====================================================================
// StayLock <-> TTLock sync   (Supabase Edge Function name: staylock-sync)
//
// HOW TO DEPLOY (phone):
//   Supabase > Edge Functions > Deploy a new function > Via Editor
//   Name: staylock-sync  > delete the sample code > paste ALL of this > Deploy
//   Keep "Verify JWT" ON (only signed-in Staylo staff can call it).
//
// Uses the SAME secrets you already made for issue-guest-key:
//   TTLOCK_CLIENT_ID, TTLOCK_CLIENT_SECRET, TTLOCK_USERNAME,
//   TTLOCK_PASSWORD, TTLOCK_API_BASE (https://euapi.ttlock.com)
//
// What it does (called by Staylo):
//   { action: "import_locks" } -> reads every lock in your TTLock account
//                                 and saves it in StayLock "locks"
//   { action: "init_lock" }    -> a lock just paired in the StayLock app:
//                                 registers it in TTLock cloud, saves it,
//                                 links it to the door, then sends keys
//   { action: "sync" }         -> sends waiting guest keys to the real locks:
//      * lock WITH gateway    : puts the guest's Staylo PIN on the lock,
//                               changes dates on extend, deletes at check-out
//      * lock WITHOUT gateway : asks TTLock for a timed code (works offline,
//                               ends by itself at check-out time)
// =====================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { crypto } from "https://deno.land/std@0.224.0/crypto/mod.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const BASE = Deno.env.get("TTLOCK_API_BASE") ?? "https://euapi.ttlock.com";
const CID = Deno.env.get("TTLOCK_CLIENT_ID") ?? "";

function md5(text: string): string {
  const h = crypto.subtle.digestSync("MD5", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function reply(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors } });
}

async function tt(path: string, params: Record<string, string | number>) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) body.set(k, String(v));
  const res = await fetch(BASE + path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await res.json().catch(() => ({}));
  if (j && j.errcode && j.errcode !== 0) throw new Error(`TTLock ${path}: ${j.errcode} ${j.errmsg ?? ""}`);
  return j;
}
async function token(): Promise<string> {
  const j = await tt("/oauth2/token", {
    clientId: CID,
    clientSecret: Deno.env.get("TTLOCK_CLIENT_SECRET") ?? "",
    username: Deno.env.get("TTLOCK_USERNAME") ?? "",
    password: md5(Deno.env.get("TTLOCK_PASSWORD") ?? ""),
    grant_type: "password",
  });
  if (!j.access_token) throw new Error("TTLock sign-in failed: " + JSON.stringify(j));
  return j.access_token;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    // who is calling? must be Staylo staff
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: who } = await sb.auth.getUser(jwt);
    if (!who?.user) return reply({ error: "Please sign in to Staylo again." }, 401);
    // the properties this person can see in Staylo (Staylo's own security decides)
    const asUser = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: "Bearer " + jwt } },
    });
    const { data: props, error: pErr } = await asUser.from("properties").select("id");
    if (pErr) return reply({ error: "Could not read your property: " + pErr.message }, 403);
    const propIds = (props ?? []).map((p: { id: string }) => p.id);
    if (!propIds.length) return reply({ error: "This account has no Staylo property." }, 403);

    const body = await req.json().catch(() => ({}));
    const { action = "sync", property_id } = body;
    const propId = property_id && propIds.includes(property_id) ? property_id : propIds[0];
    const at = await token();

    // ---------- import locks from the TTLock account ----------
    if (action === "import_locks") {
      let page = 1, saved = 0;
      while (page < 20) {
        const j = await tt("/v3/lock/list", { clientId: CID, accessToken: at, pageNo: page, pageSize: 100, date: Date.now() });
        const list = j.list ?? [];
        for (const l of list) {
          const name = l.lockAlias || l.lockName || ("Lock " + l.lockId);
          const row = {
            property_id: propId,
            ttlock_lock_id: l.lockId,
            name,
            mac: l.lockMac ?? null,
            battery: l.electricQuantity ?? null,
            has_gateway: l.hasGateway === 1,
            model: /glass|access|keypad|door ?lock pro/i.test(name) ? "keypad" : "lever",
            synced_at: new Date().toISOString(),
          };
          const { data: ex } = await sb.from("locks").select("id,model").eq("ttlock_lock_id", l.lockId).maybeSingle();
          let w;
          if (ex) { delete (row as Record<string, unknown>).model; w = await sb.from("locks").update(row).eq("id", ex.id); }
          else w = await sb.from("locks").insert(row);
          if (w.error) throw new Error("Saving lock " + name + " failed: " + w.error.message);
          saved++;
        }
        if (list.length < 100) break;
        page++;
      }
      return reply({ ok: true, locks: saved });
    }

    // ---------- a lock just paired in the StayLock app ----------
    let newLockId: number | null = null;
    if (action === "init_lock") {
      if (!body.lockData) return reply({ error: "No lock data from the app." }, 400);
      const alias = String(body.alias || "StayLock lock").slice(0, 40);
      const j = await tt("/v3/lock/initialize", { clientId: CID, accessToken: at, lockData: body.lockData, lockAlias: alias, date: Date.now() });
      if (!j.lockId) throw new Error("TTLock did not accept the lock: " + JSON.stringify(j));
      newLockId = j.lockId;
      const row = { property_id: propId, ttlock_lock_id: j.lockId, name: alias, mac: body.mac ?? null,
        model: body.model === "keypad" ? "keypad" : "lever", has_gateway: false, synced_at: new Date().toISOString() };
      const { data: ex } = await sb.from("locks").select("id").eq("ttlock_lock_id", j.lockId).maybeSingle();
      const w = ex ? await sb.from("locks").update(row).eq("id", ex.id).select("id").single()
                   : await sb.from("locks").insert(row).select("id").single();
      if (w.error) throw new Error("Saving lock failed: " + w.error.message);
      if (body.door_id) {
        await sb.from("doors").update({ lock_id: null }).eq("lock_id", w.data.id).neq("id", body.door_id);
        const d = await sb.from("doors").update({ lock_id: w.data.id }).eq("id", body.door_id).in("property_id", propIds);
        if (d.error) throw new Error("Linking door failed: " + d.error.message);
      }
    }

    // ---------- send waiting keys to the locks ----------
    const { data: rows, error } = await sb.from("guest_access")
      .select("id,status,pin,label,valid_from,valid_to,ttlock_pwd_id,door_id,doors(name,lock_id,locks(ttlock_lock_id,has_gateway))")
      .in("property_id", propIds).eq("needs_sync", true).limit(200);
    if (error) throw error;

    let done = 0, waiting = 0, failed = 0;
    for (const r of rows ?? []) {
      // deno-lint-ignore no-explicit-any
      const lock = (r as any).doors?.locks;
      const lockId = lock?.ttlock_lock_id;
      const live = r.status !== "deleted";
      try {
        if (!lockId) {
          if (live) { await sb.from("guest_access").update({ last_error: "Door has no lock linked yet" }).eq("id", r.id); waiting++; }
          else { await sb.from("guest_access").update({ needs_sync: false }).eq("id", r.id); done++; }
          continue;
        }
        const start = new Date(r.valid_from).getTime(), end = new Date(r.valid_to).getTime();
        if (!live) {
          if (lock.has_gateway && r.ttlock_pwd_id) {
            await tt("/v3/keyboardPwd/delete", { clientId: CID, accessToken: at, lockId, keyboardPwdId: r.ttlock_pwd_id, deleteType: 2, date: Date.now() });
          }
          await sb.from("guest_access").update({ needs_sync: false, last_error: null }).eq("id", r.id);
          done++; continue;
        }
        if (lock.has_gateway) {
          if (r.ttlock_pwd_id) {
            await tt("/v3/keyboardPwd/change", { clientId: CID, accessToken: at, lockId, keyboardPwdId: r.ttlock_pwd_id, startDate: start, endDate: end, changeType: 2, date: Date.now() });
            await sb.from("guest_access").update({ status: "active", needs_sync: false, last_error: null }).eq("id", r.id);
          } else {
            const j = await tt("/v3/keyboardPwd/add", { clientId: CID, accessToken: at, lockId, keyboardPwd: r.pin, keyboardPwdName: (r.label || "Guest").slice(0, 30), startDate: start, endDate: end, addType: 2, date: Date.now() });
            await sb.from("guest_access").update({ status: "active", ttlock_pwd_id: j.keyboardPwdId, needs_sync: false, last_error: null }).eq("id", r.id);
          }
        } else {
          // no gateway: timed code made by TTLock, works without internet at the lock
          const j = await tt("/v3/keyboardPwd/get", { clientId: CID, accessToken: at, lockId, keyboardPwdVersion: 4, keyboardPwdType: 3, keyboardPwdName: (r.label || "Guest").slice(0, 30), startDate: start, endDate: end, date: Date.now() });
          if (!j.keyboardPwd) throw new Error("No code from TTLock");
          await sb.from("guest_access").update({ status: "active", pin: String(j.keyboardPwd), ttlock_pwd_id: j.keyboardPwdId ?? null, needs_sync: false, last_error: null }).eq("id", r.id);
        }
        done++;
      } catch (e) {
        failed++;
        await sb.from("guest_access").update({ status: live ? "failed" : r.status, last_error: String((e as Error).message ?? e).slice(0, 300) }).eq("id", r.id);
      }
    }
    return reply({ ok: true, done, waiting, failed, sent: done, lockId: newLockId });
  } catch (err) {
    console.error("staylock-sync error:", err);
    return reply({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
