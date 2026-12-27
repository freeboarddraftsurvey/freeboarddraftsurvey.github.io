// Staylo "Find my key" (Supabase Edge Function name: find-key)
// The guest closed the page: mobile number -> 6-digit code by SMS -> door PIN again.
//   { action: "guest_key_code", phone }        -> sends the code
//   { action: "guest_key_find", phone, code }  -> shows the door PIN
// HOW TO DEPLOY: Supabase > Edge Functions > Deploy a new function > Via Editor
//   Name: find-key > delete the sample > paste ALL > Deploy > turn "Verify JWT" OFF.
// Uses the same SMS secrets as staylock-sync (SMSGATE_USER, SMSGATE_PASS, SMSGATE_SIM). No SQL needed.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
function reply(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors } });
}
async function sha(text: string): Promise<string> {
  const h = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function phPhone(raw: string): string | null {
  let d = String(raw || "").replace(/[^0-9+]/g, "");
  if (d.startsWith("+")) return d.length >= 11 ? d : null;
  if (d.startsWith("09") && d.length === 11) return "+63" + d.slice(1);
  if (d.startsWith("63") && d.length === 12) return "+" + d;
  if (d.startsWith("9") && d.length === 10) return "+63" + d;
  return null;
}
async function sendSms(phone: string, text: string): Promise<boolean> {
  const u = Deno.env.get("SMSGATE_USER"), pw = Deno.env.get("SMSGATE_PASS");
  const to = phPhone(phone);
  if (!u || !pw || !to) return false;
  // only Philippine mobile numbers (+639…): texts abroad cost extra on a normal SIM - foreign guests get the email
  if (Deno.env.get("SMS_ABROAD") !== "yes" && !/^\+639\d{9}$/.test(to)) return false;
  const r = await fetch("https://api.sms-gate.app/3rdparty/v1/message", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(u + ":" + pw) },
    // SMSGATE_SIM = 1 or 2: which SIM of the phone sends (dual-SIM phones), else the phone's default
    body: JSON.stringify({ textMessage: { text }, phoneNumbers: [to], ...(Number(Deno.env.get("SMSGATE_SIM")) ? { simNumber: Number(Deno.env.get("SMSGATE_SIM")) } : {}) }),
  });
  if (!r.ok) { console.error("sms failed", r.status, (await r.text()).slice(0, 200)); return false; }
  return true;
}
const TRIES = new Map<string, { n: number; t: number }>();
function ipOf(req: Request) { return (req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "?").split(",")[0].trim(); }
function blocked(ip: string) { const x = TRIES.get(ip); if (!x) return false; if (Date.now() - x.t > 15 * 60e3) { TRIES.delete(ip); return false; } return x.n >= 12; }
function wrongTry(ip: string) { const x = TRIES.get(ip); if (!x || Date.now() - x.t > 15 * 60e3) TRIES.set(ip, { n: 1, t: Date.now() }); else x.n++; if (TRIES.size > 5000) TRIES.clear(); }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const body = await req.json().catch(() => ({}));
    const action = body.action, ip = ipOf(req);
    if (action !== "guest_key_code" && action !== "guest_key_find") return reply({ error: "Unknown action." }, 400);
    if (blocked(ip)) return reply({ error: "Too many tries. Please wait 15 minutes, or ask the front desk." }, 429);
    const to = phPhone(body.phone);
    if (!to || !/^\+639\d{9}$/.test(to)) return reply({ error: "Type your Philippine mobile number (09XX XXX XXXX)." }, 400);
    const { data: salt } = await sb.from("staylock_private").select("v").eq("k", "otp_salt").maybeSingle();
    if (!salt?.v) return reply({ error: "Find my key is not set up yet. Please ask the front desk." }, 500);
    const id = "key:" + to, d10 = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-10);
    const hash = (c: string) => sha(id + ":" + c + ":" + salt.v);
    // stays with this mobile number that are not over yet (numbers are saved in different ways: 0917 123 4567, +63917…)
    const stays = async () => {
      const { data: gs, error } = await sb.from("guests").select("id,phone").ilike("phone", "%" + d10(to).split("").join("%") + "%").order("id", { ascending: false }).limit(200);
      if (error) throw new Error(error.message);
      // deno-lint-ignore no-explicit-any
      const ids = (gs ?? []).filter((g: any) => d10(g.phone) === d10(to)).map((g: any) => g.id);
      if (!ids.length) return [];
      const { data: bks, error: e2 } = await sb.from("bookings").select("id,booking_no,booking_rooms!inner(check_in,check_out,active)").in("guest_id", ids)
        .not("status", "in", "(cancelled,no_show,checked_out)").gt("booking_rooms.check_out", new Date().toISOString()).limit(20);
      if (e2) throw new Error(e2.message);
      // deno-lint-ignore no-explicit-any
      return (bks ?? []).filter((b: any) => (b.booking_rooms || []).some((r: any) => r.active !== false));
    };

    if (action === "guest_key_code") {
      // same answer with or without a booking, so nobody can check if a number has a stay here
      const same = { ok: true };
      if (!(await stays()).length) { wrongTry(ip); return reply(same); }
      const { data: last } = await sb.from("short_login").select("sent_at").eq("email", id).maybeSingle();
      if (last && Date.now() - new Date(last.sent_at).getTime() < 60e3) return reply(same);   // the code sent a moment ago still works
      const code = String(100000 + (globalThis.crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      const up = await sb.from("short_login").upsert({ email: id, code_hash: await hash(code), expires: new Date(Date.now() + 10 * 60e3).toISOString(), tries: 0, sent_at: new Date().toISOString() });
      if (up.error) throw new Error(up.error.message);
      // no hostel name: the guest may have booked Private
      if (!(await sendSms(to, `Your verification code is ${code}. It works for 10 minutes. Do not share it.`).catch(() => false))) console.error("find my key: SMS not sent");
      return reply(same);
    }

    const no = { error: "Wrong or expired code. Please try again, or ask for a new code." };
    const { data: r } = await sb.from("short_login").select("code_hash,expires,tries").eq("email", id).maybeSingle();
    if (!r || new Date(r.expires).getTime() < Date.now() || r.tries >= 5) { wrongTry(ip); return reply(no, 400); }
    // count the try first, so many guesses at the same moment cannot pass the limit of 5
    const { data: mine } = await sb.from("short_login").update({ tries: r.tries + 1 }).eq("email", id).eq("tries", r.tries).select("email");
    if (!mine?.length || (await hash(String(body.code || "").trim())) !== r.code_hash) { wrongTry(ip); return reply(no, 400); }
    const out = [];
    for (const b of await stays()) {
      const { data: keys, error } = await sb.from("guest_access").select("pin,valid_from,valid_to,doors(name,locks(model))").eq("booking_id", b.id).eq("status", "active").gt("valid_to", new Date().toISOString());
      if (error) throw new Error(error.message);
      // deno-lint-ignore no-explicit-any
      out.push({ booking_no: b.booking_no, keys: (keys ?? []).map((k: any) => ({ door: k.doors?.name || "Door", pin: k.pin, model: k.doors?.locks?.model || "lever" })), from: keys?.[0]?.valid_from || null, to: keys?.[0]?.valid_to || null });
    }
    await sb.from("short_login").delete().eq("email", id);   // one use only
    return reply({ ok: true, stays: out });
  } catch (e) {
    console.error("find-key:", e);
    return reply({ error: "Something went wrong. Please try again, or ask the front desk." }, 500);
  }
});
// END OF CODE - if you do not see this line, the paste was cut
