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
    const { data: me } = await u.from("staff").select("id,organization_id,role,active").eq("id", who.user.id).maybeSingle();
    if (!me || me.active === false || !["owner", "manager"].includes(me.role)) return bad("Only the owner or a manager can manage staff", 403);
    const sb = await admin();
    if (!sb) return bad("Server key not available. Add secret STAYLO_SERVICE_KEY (Supabase > Project Settings > API Keys > secret key), then try again.");
    const body = await req.json().catch(() => ({}));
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
