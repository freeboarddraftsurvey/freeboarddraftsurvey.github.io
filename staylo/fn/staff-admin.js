// Supabase Edge Function: staff-admin   (turn OFF "Verify JWT" — this function checks the Staylo login itself)
// Owner/manager creates staff logins, resets passwords, turns staff on/off.
// Uses the project's server key automatically. If it says "Server key not available",
// add secret STAYLO_SERVICE_KEY = your secret key (Supabase > Project Settings > API Keys > secret).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json" };
const ok = (o) => new Response(JSON.stringify(o), { headers: cors });
const bad = (m, s = 400) => new Response(JSON.stringify({ error: m }), { status: s, headers: cors });

let ADMIN = null;
async function admin() {
  if (ADMIN) return ADMIN;
  const keys = [Deno.env.get("STAYLO_SERVICE_KEY"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")];
  try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); for (const k of Object.values(j)) keys.push(k); } catch (_) {}
  keys.push(Deno.env.get("SUPABASE_SECRET_KEY"));
  for (const k of keys) {
    if (!k) continue;
    const c = createClient(Deno.env.get("SUPABASE_URL"), k, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error } = await c.auth.admin.listUsers({ page: 1, perPage: 1 });
    if (!error) { ADMIN = c; return c; }
  }
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!jwt || jwt.split(".").length !== 3) return bad("Please log in to Staylo", 401);
    const anon = Deno.env.get("SUPABASE_ANON_KEY") || (() => { try { return Object.values(JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}"))[0]; } catch (_) { return null; } })() || req.headers.get("apikey");
    const u = createClient(Deno.env.get("SUPABASE_URL"), anon, { global: { headers: { Authorization: "Bearer " + jwt } }, auth: { persistSession: false } });
    const { data: who } = await u.auth.getUser(jwt);
    if (!who?.user) return bad("Please log in to Staylo", 401);
    const { data: me } = await u.from("staff").select("id,organization_id,role,active,access_role,full_name").eq("id", who.user.id).maybeSingle();
    const body = await req.json().catch(() => ({}));
    if (!me || me.active === false) return bad("Please log in to Staylo", 401);
    const boss = ["owner", "manager"].includes(me.role);

    // ---- staff with the "pin_view" role permission see a guest's door PIN: password again + selfie, every view is logged ----
    if (body.action === "pin_reveal" || body.action === "pin_log") {
      const sb = await admin();
      if (!sb) return bad("Server key not available. Add secret STAYLO_SERVICE_KEY, then try again.");
      const { data: bk } = await sb.from("bookings").select("id,booking_no,property_id,properties(organization_id)").eq("id", String(body.booking_id || "")).maybeSingle();
      if (!bk || bk.properties?.organization_id !== me.organization_id) return bad("Booking not found", 404);
      if (body.action === "pin_log") {
        if (!boss) return bad("Only the owner or a manager can see this", 403);
        const { data: lg } = await sb.from("pin_views").select("staff_name,at,selfie").eq("booking_id", bk.id).order("at", { ascending: false }).limit(20);
        const out = [];
        for (const x of lg || []) { let url = null; if (x.selfie) { const { data: su } = await sb.storage.from("pin-selfies").createSignedUrl(x.selfie, 900); url = su?.signedUrl || null; } out.push({ name: x.staff_name, at: x.at, selfie: url }); }
        return ok({ views: out });
      }
      if (!boss) {
        let perms = [];
        if (me.access_role) { const { data: ar } = await sb.from("access_roles").select("perms,organization_id").eq("id", me.access_role).maybeSingle(); if (ar && ar.organization_id === me.organization_id) perms = ar.perms || []; }
        if (!perms.includes("pin_view")) return bad("Your role cannot see guest PINs. Ask the owner.", 403);
      }
      const pw = String(body.password || ""), pic = String(body.selfie || "");
      if (!pw) return bad("Enter your password");
      const m = pic.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!m || m[2].length < 2000) return bad("Take a selfie first");
      if (m[2].length > 1400000) return bad("The selfie is too big, try again");
      const chk = createClient(Deno.env.get("SUPABASE_URL"), anon, { auth: { persistSession: false, autoRefreshToken: false } });
      const { error: pe } = await chk.auth.signInWithPassword({ email: who.user.email, password: pw });
      if (pe) return bad("Wrong password", 403);
      const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
      const path = me.organization_id + "/" + bk.id + "/" + Date.now() + "_" + me.id + "." + (m[1] === "jpeg" ? "jpg" : m[1]);
      const { error: ue } = await sb.storage.from("pin-selfies").upload(path, bytes, { contentType: "image/" + m[1], upsert: false });
      if (ue) return bad("Could not save the selfie: " + ue.message);
      const { error: le } = await sb.from("pin_views").insert({ organization_id: me.organization_id, booking_id: bk.id, staff_id: me.id, staff_name: me.full_name || who.user.email, selfie: path });
      if (le) return bad("Could not save the log: " + le.message);
      const { data: ks } = await sb.from("guest_access").select("pin,status,doors(name,kind)").eq("booking_id", bk.id).in("status", ["pending", "active", "failed"]);
      return ok({ keys: (ks || []).map((k) => ({ door: k.doors?.name || "Door", common: k.doors?.kind === "common", pin: k.pin })) });
    }

    if (!boss) return bad("Only the owner or a manager can manage staff", 403);
    const sb = await admin();
    if (!sb) return bad("Server key not available. Add secret STAYLO_SERVICE_KEY (Supabase > Project Settings > API Keys > secret key), then try again.");
    const sameOrg = async (id) => { const { data } = await sb.from("staff").select("id,organization_id,role").eq("id", id).maybeSingle(); if (!data || data.organization_id !== me.organization_id) throw new Error("Staff not found"); return data; };

    if (body.action === "create") {
      const email = String(body.email || "").trim().toLowerCase(), pw = String(body.password || ""), name = String(body.full_name || "").trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad("Enter a valid email");
      if (pw.length < 8) return bad("Password must be at least 8 characters");
      if (!name) return bad("Enter the staff name");
      const role = body.role === "manager" && me.role === "owner" ? "manager" : body.role === "housekeeping" ? "housekeeping" : "front_desk";
      if (body.access_role) { const { data: ar } = await sb.from("access_roles").select("organization_id").eq("id", body.access_role).maybeSingle(); if (!ar || ar.organization_id !== me.organization_id) return bad("Role not found"); }
      const { data: cu, error } = await sb.auth.admin.createUser({ email, password: pw, email_confirm: true, user_metadata: { full_name: name } });
      if (error) return bad(/already|registered|exists/i.test(error.message) ? "This email already has a login" : error.message);
      const { error: e2 } = await sb.from("staff").insert({ id: cu.user.id, organization_id: me.organization_id, full_name: name, email, role, access_role: body.access_role || null, active: true });
      if (e2) { await sb.auth.admin.deleteUser(cu.user.id); return bad(e2.message); }
      return ok({ id: cu.user.id });
    }
    if (body.action === "update") {
      const s = await sameOrg(body.id);
      if (s.role === "owner") return bad("The owner account cannot be changed here");
      if (s.role === "manager" && me.role !== "owner") return bad("Only the owner can change a manager");
      const role = body.role === "manager" ? (me.role === "owner" ? "manager" : null) : (s.role === "housekeeping" ? "housekeeping" : "front_desk");
      if (!role) return bad("Only the owner can make a manager");
      if (body.access_role) { const { data: ar } = await sb.from("access_roles").select("organization_id").eq("id", body.access_role).maybeSingle(); if (!ar || ar.organization_id !== me.organization_id) return bad("Role not found"); }
      const { error } = await sb.from("staff").update({ full_name: String(body.full_name || "").trim() || null, role, access_role: role === "manager" ? null : (body.access_role || null) }).eq("id", body.id);
      if (error) return bad(error.message);
      return ok({ done: true });
    }
    if (body.action === "password") {
      const s = await sameOrg(body.id); if (s.role === "owner" && s.id !== me.id) return bad("You cannot change the owner's password");
      const pw = String(body.password || ""); if (pw.length < 8) return bad("Password must be at least 8 characters");
      const { error } = await sb.auth.admin.updateUserById(body.id, { password: pw }); if (error) return bad(error.message);
      return ok({ done: true });
    }
    if (body.action === "active") {
      const s = await sameOrg(body.id); if (s.role === "owner") return bad("The owner account cannot be turned off");
      const on = !!body.active;
      await sb.from("staff").update({ active: on }).eq("id", body.id);
      const { error } = await sb.auth.admin.updateUserById(body.id, { ban_duration: on ? "none" : "876000h" }); if (error) return bad(error.message);
      return ok({ done: true });
    }
    return bad("Unknown action");
  } catch (e) {
    return bad(String(e.message || e));
  }
});
