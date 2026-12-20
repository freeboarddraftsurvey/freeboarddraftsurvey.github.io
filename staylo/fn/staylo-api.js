// Supabase Edge Function: staylo-api   (turn OFF "Verify JWT" — apps prove who they are with client_id + client_secret)
// The real Staylo API for n8n, an AI sales agent, or any app. Make the keys in Staylo › Settings › API connections.
// No new secret needed. Needs the SQL file staylo_api.sql (log + webhooks).
//
// Every call sends two headers:   x-client-id: <client_id>     x-client-secret: <client_secret>
//   GET  /                         test the connection (shows what this key may do)
//   GET  /property                 [Property info]       name, contacts, room types, rate plans, extra services
//   GET  /availability?check_in=2026-12-24&nights=2&adults=1&code=PROMO      [Prices & availability]
//   POST /bookings  {room_type_id, rate_plan_id, check_in, nights, adults, first_name, last_name, email, phone, notes?, code?, pay?}   [Create bookings]
//   GET  /bookings?from=2026-12-01&to=2026-12-31&status=confirmed      (by check-in date)        [Read bookings]
//   GET  /bookings?since=2026-12-20T00:00:00Z                           (booked since)
//   GET  /bookings/{booking_no}                                                                    [Read bookings]
//   GET  /stats?from=2026-12-01&to=2026-12-31          daily occupancy, arrivals, revenue         [Statistics]
// Webhooks: POST to your URL on booking.created / booking.changed / booking.cancelled, with the full booking.
//   Header x-staylo-signature = sha256=<HMAC-SHA256 of the raw body, key = the connection's webhook signing key>.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-id, x-client-secret, x-sync-secret", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Content-Type": "application/json" };
const out = (o, s = 200) => new Response(JSON.stringify(o, null, 2), { status: s, headers: cors });
const RATE_LIMIT = 600; // calls per connection per hour
const TZ = "Asia/Manila";
const SCOPES = { content: "Property info", search: "Prices & availability", book: "Create bookings", read: "Read bookings", analytics: "Statistics" };
const LEGACY = { pms: "read", integ: "read" };

let ADMIN = null;
async function admin() {
  if (ADMIN) return ADMIN;
  const keys = [Deno.env.get("STAYLO_SERVICE_KEY"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")];
  try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); for (const k of Object.values(j)) keys.push(k); } catch (_) {}
  try { keys.push(Deno.env.get("SUPABASE_SECRET_KEY")); } catch (_) {}
  for (const k of keys) {
    if (!k) continue;
    const c = createClient(Deno.env.get("SUPABASE_URL"), k, { auth: { persistSession: false } });
    const { data, error } = await c.from("properties").select("id").limit(1);
    if (!error && data && data.length) { ADMIN = c; return c; }
  }
  return null;
}

const hex = (buf) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (t) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
async function hmac(key, body) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(body)));
}
const same = (a, b) => { if (!a || !b || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "") && !isNaN(Date.parse(s));
const manila = (d) => new Date(d).toLocaleString("sv-SE", { timeZone: TZ }).replace(" ", "T") + "+08:00";
const dayOf = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: TZ });
const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const todayM = () => dayOf(Date.now());

async function log(sb, p, conn, kind, what, status, info) {
  try { await sb.from("api_log").insert({ property_id: p, conn_id: conn, kind, what, status, info: info ? String(info).slice(0, 300) : null }); } catch (_) {}
}

// full booking, the same shape for GET /bookings/{no} and webhooks
async function bookingFull(sb, filter) {
  let q = sb.from("bookings").select("*, guests(first_name,last_name,email,phone)");
  for (const [k, v] of Object.entries(filter)) q = q.eq(k, v);
  const { data: b } = await q.limit(1).maybeSingle();
  if (!b) return null;
  const { data: rs } = await sb.from("booking_rooms").select("check_in,check_out,adults,price,active,room_type_id,rate_plan_id,unit_id,room_types(name),rate_plans(name),units(name)").eq("booking_id", b.id).order("check_in");
  return shape(b, rs || []);
}
function shape(b, rs) {
  return {
    booking_no: b.booking_no, status: b.status, source: b.source, booked_at: b.booked_at ? manila(b.booked_at) : null,
    cancelled_at: b.cancelled_at ? manila(b.cancelled_at) : null, currency: b.currency || "PHP",
    total: Number(b.total || 0), paid: Number(b.paid || 0), balance: Math.round((Number(b.total || 0) - Number(b.paid || 0)) * 100) / 100,
    promo_code: b.promo_code || null, notes: b.notes || null,
    guest: b.guests ? { first_name: b.guests.first_name, last_name: b.guests.last_name, email: b.guests.email, phone: b.guests.phone } : null,
    rooms: rs.filter((r) => r.active !== false).map((r) => ({
      room_type_id: r.room_type_id, room_type: r.room_types?.name || null, room: r.units?.name || null,
      rate_plan_id: r.rate_plan_id, rate_plan: r.rate_plans?.name || null,
      check_in: r.check_in ? manila(r.check_in) : null, check_out: r.check_out ? manila(r.check_out) : null,
      nights: r.check_in && r.check_out ? Math.max(1, Math.round((Date.parse(r.check_out) - Date.parse(r.check_in)) / 864e5)) : null,
      adults: r.adults, price: Number(r.price || 0),
    })),
  };
}

// ---------- webhooks (called by the database trigger) ----------
async function sendHooks(sb, bookingId, event) {
  const { data: b0 } = await sb.from("bookings").select("id,property_id").eq("id", bookingId).maybeSingle();
  if (!b0) return { sent: 0 };
  const { data: ps } = await sb.from("property_settings").select("settings").eq("property_id", b0.property_id).maybeSingle();
  const conns = (ps?.settings?.api_conns || []).filter((c) => c.on !== false && c.hooks && /^https:\/\//.test(c.hookUrl || ""));
  if (!conns.length) return { sent: 0 };
  const booking = await bookingFull(sb, { id: bookingId });
  let sent = 0;
  for (const c of conns) {
    if (Array.isArray(c.events) && c.events.length && !c.events.includes(event)) continue;
    const body = JSON.stringify({ event, sent_at: manila(Date.now()), connection: c.name, booking });
    let st = 0, info = null;
    try {
      const r = await fetch(c.hookUrl, { method: "POST", headers: { "Content-Type": "application/json", "x-staylo-event": event,
        ...(c.hookKey ? { "x-staylo-signature": "sha256=" + await hmac(c.hookKey, body) } : {}) }, body, signal: AbortSignal.timeout(10000) });
      st = r.status; if (!r.ok) info = (await r.text()).slice(0, 200);
    } catch (e) { info = String(e?.message || e); }
    await log(sb, b0.property_id, c.id, "hook", event + " #" + (booking?.booking_no ?? ""), st, info);
    if (st >= 200 && st < 300) sent++;
  }
  return { sent };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const sb = await admin();
  if (!sb) return out({ error: "Server is not set up (service key)." }, 500);
  const url = new URL(req.url);
  const path = (url.pathname.replace(/^.*?\/staylo-api/, "") || "/").replace(/\/+$/, "") || "/";

  // database trigger → webhooks
  if (path === "/hook") {
    const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
    if (!sec?.v || !same(sec.v, req.headers.get("x-sync-secret") || "")) return out({ error: "Not allowed" }, 401);
    const b = await req.json().catch(() => ({}));
    if (!b.booking_id || !b.event) return out({ error: "booking_id and event needed" }, 400);
    return out(await sendHooks(sb, b.booking_id, b.event));
  }

  // Staylo › Send test webhook (the signed-in owner)
  if (path === "/test-hook") {
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const anon = Deno.env.get("SUPABASE_ANON_KEY") || "";
    const u = createClient(Deno.env.get("SUPABASE_URL"), anon, { global: { headers: { Authorization: "Bearer " + jwt } }, auth: { persistSession: false } });
    const b = await req.json().catch(() => ({}));
    const { data: mine } = await u.from("property_settings").select("property_id,settings").eq("property_id", b.property_id || "").maybeSingle();
    if (!mine) return out({ error: "Sign in to Staylo first." }, 401);
    const c = (mine.settings?.api_conns || []).find((x) => x.id === b.conn_id);
    if (!c || !/^https:\/\//.test(c.hookUrl || "")) return out({ error: "Save a webhook URL (https://…) first." }, 400);
    const { data: last } = await sb.from("bookings").select("id").eq("property_id", mine.property_id).order("booked_at", { ascending: false }).limit(1).maybeSingle();
    const booking = last ? await bookingFull(sb, { id: last.id }) : null;
    const body = JSON.stringify({ event: "test", sent_at: manila(Date.now()), connection: c.name, booking });
    try {
      const r = await fetch(c.hookUrl, { method: "POST", headers: { "Content-Type": "application/json", "x-staylo-event": "test",
        ...(c.hookKey ? { "x-staylo-signature": "sha256=" + await hmac(c.hookKey, body) } : {}) }, body, signal: AbortSignal.timeout(10000) });
      await log(sb, mine.property_id, c.id, "hook", "test", r.status, r.ok ? null : (await r.text()).slice(0, 200));
      return out({ ok: r.ok, status: r.status });
    } catch (e) {
      await log(sb, mine.property_id, c.id, "hook", "test", 0, String(e?.message || e));
      return out({ ok: false, status: 0, error: String(e?.message || e) });
    }
  }

  // ---------- API key check ----------
  let cid = req.headers.get("x-client-id") || "", secret = req.headers.get("x-client-secret") || "";
  const auth = req.headers.get("authorization") || "";
  if ((!cid || !secret) && /^Bearer\s+api_connection_/i.test(auth)) { const t = auth.replace(/^Bearer\s+/i, ""); const i = t.indexOf(":"); if (i > 0) { cid = t.slice(0, i); secret = t.slice(i + 1); } }
  if (!cid || !secret) return out({ error: "Send the headers x-client-id and x-client-secret (from Staylo › API connections)." }, 401);
  const { data: rows } = await sb.from("property_settings").select("property_id,settings").filter("settings->api_conns", "cs", JSON.stringify([{ cid }])).limit(2);
  const row = (rows || [])[0];
  const conn = row && (row.settings.api_conns || []).find((c) => c.cid === cid);
  const h = await sha256(secret);
  if (!conn || !(same(conn.secretHash || "", h) || (conn.secret && same(conn.secret, secret)))) return out({ error: "Wrong client_id or client_secret." }, 401);
  if (conn.on === false) return out({ error: "This connection is turned off in Staylo." }, 403);
  const P = row.property_id;
  const scopes = new Set((conn.apis || []).map((a) => LEGACY[a] || a));
  const since = new Date(Date.now() - 3600e3).toISOString();
  const { count } = await sb.from("api_log").select("id", { count: "exact", head: true }).eq("conn_id", conn.id).eq("kind", "call").gte("at", since);
  if ((count || 0) >= RATE_LIMIT) return out({ error: `Too many calls: ${RATE_LIMIT} per hour.` }, 429);

  const what = req.method + " " + path.replace(/\/bookings\/[^/]+$/, "/bookings/{no}");
  const done = async (o, s = 200) => { await log(sb, P, conn.id, "call", what, s, s >= 400 ? o.error : null); return out(o, s); };
  const need = (s) => scopes.has(s) ? null : done({ error: `This connection may not use "${SCOPES[s]}". Tick it in Staylo › API connections.` }, 403);
  const q = (k) => (url.searchParams.get(k) || "").trim();

  try {
    if (path === "/" && req.method === "GET") {
      const { data: pr } = await sb.from("properties").select("name").eq("id", P).maybeSingle();
      return done({ ok: true, connection: conn.name, property: pr?.name || null, can: [...scopes].filter((s) => SCOPES[s]).map((s) => SCOPES[s]) });
    }

    if (path === "/property" && req.method === "GET") {
      const no = need("content"); if (no) return no;
      const [pr, rts, plans, svc] = await Promise.all([
        sb.from("properties").select("*").eq("id", P).maybeSingle(),
        sb.from("room_types").select("id,name,description,max_guests,active").eq("property_id", P),
        sb.from("rate_plans").select("id,name,active").eq("property_id", P),
        sb.from("services").select("*").eq("property_id", P),
      ]);
      const pm = row.settings.pmain || {}, p = pr.data || {};
      return done({
        name: p.name, currency: p.currency || "PHP",
        address: [pm.street, pm.city, pm.country].filter(Boolean).join(", ") || p.address || null,
        phone: ((pm.phones || [])[0] || {}).n || p.phone || null, email: pm.email_guest || p.email || null,
        check_in_time: p.default_check_in ? String(p.default_check_in).slice(0, 5) : null, check_out_time: p.default_check_out ? String(p.default_check_out).slice(0, 5) : null,
        booking_page: "https://freeboarddraftsurvey.github.io/staylo/book.html",
        room_types: (rts.data || []).filter((r) => r.active !== false).map((r) => ({ id: r.id, name: r.name, description: r.description, max_guests: r.max_guests })),
        rate_plans: (plans.data || []).filter((r) => r.active !== false).map((r) => ({ id: r.id, name: r.name })),
        extra_services: (svc.data || []).filter((s) => s.active !== false).map((s) => ({ id: s.id, name: s.name, price: Number(s.price || 0) })),
      });
    }

    if (path === "/availability" && req.method === "GET") {
      const no = need("search"); if (no) return no;
      const ci = q("check_in"), n = parseInt(q("nights") || "1", 10), a = parseInt(q("adults") || "1", 10);
      if (!isDay(ci)) return done({ error: "check_in must be YYYY-MM-DD." }, 400);
      if (!(n >= 1 && n <= 60) || !(a >= 1 && a <= 20)) return done({ error: "nights 1–60, adults 1–20." }, 400);
      const { data, error } = await sb.rpc("public_quote", { p_property: P, p_in: ci, p_nights: n, p_adults: a, p_code: q("code") || null, p_email: q("email") || null, p_mobile: false });
      if (error) return done({ error: error.message }, 400);
      return done({
        check_in: ci, nights: n, adults: a, promo_code: q("code") ? (data?.code || null) : undefined,
        rooms: (data?.rooms || []).map((r) => ({ room_type_id: r.room_type_id, name: r.name, max_guests: r.max_guests, rooms_left: r.free, from_price: Number(r.from),
          rate_plans: (r.plans || []).map((p) => ({ rate_plan_id: p.id, name: p.name, total: Number(p.total), before_discount: Number(p.base), discount_pct: Number(p.pct || 0), promo: p.promo,
            cancellation: p.cancel ? (p.cancel.desc || p.cancel.name) : null, payment: (p.pays || []).map((x) => ({ pay: x.i, name: x.name, prepay_pct: Number(x.prepay || 0) })) })) })),
      });
    }

    if (path === "/bookings" && req.method === "POST") {
      const no = need("book"); if (no) return no;
      const b = await req.json().catch(() => null);
      if (!b) return done({ error: "Send JSON." }, 400);
      const miss = ["room_type_id", "rate_plan_id", "check_in", "first_name", "last_name", "email", "phone"].filter((k) => !String(b[k] || "").trim());
      if (miss.length) return done({ error: "Missing: " + miss.join(", ") }, 400);
      if (!isDay(b.check_in)) return done({ error: "check_in must be YYYY-MM-DD." }, 400);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.email)) return done({ error: "email is not valid." }, 400);
      const n = parseInt(b.nights || 1, 10), a = parseInt(b.adults || 1, 10);
      if (!(n >= 1 && n <= 60) || !(a >= 1 && a <= 20)) return done({ error: "nights 1–60, adults 1–20." }, 400);
      const notes = ["Via API: " + conn.name].concat(b.notes ? ["Request: " + String(b.notes).slice(0, 500)] : []).join(" | ");
      const { data, error } = await sb.rpc("public_book2", { p_property: P, p_room_type: b.room_type_id, p_plan: b.rate_plan_id, p_in: b.check_in, p_nights: n, p_adults: a,
        p_first: String(b.first_name).trim(), p_last: String(b.last_name).trim(), p_email: String(b.email).trim(), p_phone: String(b.phone).trim(),
        p_code: b.code || null, p_pay: Number.isInteger(b.pay) ? b.pay : 0, p_mobile: false, p_notes: notes, p_extras: null });
      if (error) return done({ error: error.message }, 409);
      // confirmation email to the guest + alert to you, like a website booking
      try { await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/send-email", { method: "POST", headers: { "Content-Type": "application/json", apikey: Deno.env.get("SUPABASE_ANON_KEY") || "" }, body: JSON.stringify({ booking_id: data.booking_id, type: "confirm" }) }); } catch (_) {}
      return done({ ok: true, booking: await bookingFull(sb, { id: data.booking_id }), prepay_due: data.prepay ?? null }, 201);
    }

    const one = path.match(/^\/bookings\/([^/]+)$/);
    if (one && req.method === "GET") {
      const no = need("read"); if (no) return no;
      const bk = await bookingFull(sb, { property_id: P, booking_no: decodeURIComponent(one[1]) });
      return bk ? done(bk) : done({ error: "Booking not found." }, 404);
    }

    if (path === "/bookings" && req.method === "GET") {
      const no = need("read"); if (no) return no;
      const st = q("status"), sn = q("since");
      let ids;
      if (sn) {
        if (isNaN(Date.parse(sn))) return done({ error: "since must be a date/time." }, 400);
        let bq = sb.from("bookings").select("id").eq("property_id", P).gte("booked_at", new Date(sn).toISOString()).order("booked_at", { ascending: false }).limit(200);
        if (st) bq = bq.eq("status", st);
        ids = ((await bq).data || []).map((x) => x.id);
      } else {
        const from = q("from") || todayM(), to = q("to") || addDays(from, 30);
        if (!isDay(from) || !isDay(to)) return done({ error: "from and to must be YYYY-MM-DD." }, 400);
        let rq = sb.from("booking_rooms").select("booking_id,check_in,bookings!inner(status)").eq("property_id", P)
          .gte("check_in", from + "T00:00:00+08:00").lt("check_in", addDays(to, 1) + "T00:00:00+08:00").order("check_in").limit(1000);
        if (st) rq = rq.eq("bookings.status", st);
        ids = [...new Set(((await rq).data || []).map((x) => x.booking_id))].slice(0, 200);
      }
      if (!ids.length) return done({ count: 0, bookings: [] });
      const [bs, rs] = await Promise.all([
        sb.from("bookings").select("*, guests(first_name,last_name,email,phone)").in("id", ids),
        sb.from("booking_rooms").select("booking_id,check_in,check_out,adults,price,active,room_type_id,rate_plan_id,unit_id,room_types(name),rate_plans(name),units(name)").in("booking_id", ids).order("check_in"),
      ]);
      const byB = {}; for (const r of rs.data || []) (byB[r.booking_id] ||= []).push(r);
      const list = (bs.data || []).map((b) => shape(b, byB[b.id] || [])).sort((x, y) => String(x.rooms[0]?.check_in || "").localeCompare(String(y.rooms[0]?.check_in || "")));
      return done({ count: list.length, bookings: list });
    }

    if (path === "/stats" && req.method === "GET") {
      const no = need("analytics"); if (no) return no;
      const from = q("from") || addDays(todayM(), -30), to = q("to") || todayM();
      if (!isDay(from) || !isDay(to) || to < from) return done({ error: "from and to must be YYYY-MM-DD, from ≤ to." }, 400);
      if ((Date.parse(to) - Date.parse(from)) / 864e5 > 92) return done({ error: "At most 92 days per call." }, 400);
      const [un, rs, nb] = await Promise.all([
        sb.from("units").select("id,active").eq("property_id", P),
        sb.from("booking_rooms").select("check_in,check_out,price,active,bookings!inner(status)").eq("property_id", P)
          .lt("check_in", addDays(to, 1) + "T23:59:59+08:00").gt("check_out", from + "T00:00:00+08:00").limit(10000),
        sb.from("bookings").select("booked_at,status,cancelled_at").eq("property_id", P).gte("booked_at", from + "T00:00:00+08:00").lt("booked_at", addDays(to, 1) + "T00:00:00+08:00").limit(10000),
      ]);
      const cap = (un.data || []).filter((u) => u.active !== false).length;
      const live = (rs.data || []).filter((r) => r.active !== false && !["cancelled", "no_show"].includes(r.bookings?.status));
      const days = [];
      for (let d = from; d <= to; d = addDays(d, 1)) {
        let occ = 0, rev = 0, arr = 0, dep = 0;
        for (const r of live) {
          const ci = dayOf(r.check_in), co = dayOf(r.check_out), n = Math.max(1, Math.round((Date.parse(r.check_out) - Date.parse(r.check_in)) / 864e5));
          if (ci <= d && co > d) { occ++; rev += Number(r.price || 0) / n; }
          if (ci === d) arr++; if (co === d) dep++;
        }
        const nbs = (nb.data || []).filter((b) => dayOf(b.booked_at) === d);
        days.push({ date: d, rooms_sold: occ, rooms_total: cap, occupancy_pct: cap ? Math.round(occ / cap * 1000) / 10 : 0, room_revenue: Math.round(rev * 100) / 100,
          adr: occ ? Math.round(rev / occ * 100) / 100 : 0, arrivals: arr, departures: dep, new_bookings: nbs.length, cancelled: nbs.filter((b) => ["cancelled", "no_show"].includes(b.status)).length });
      }
      const sum = (k) => days.reduce((s, x) => s + x[k], 0);
      const sold = sum("rooms_sold"), rev = Math.round(sum("room_revenue") * 100) / 100;
      return done({ from, to, total: { rooms_sold: sold, room_nights_available: cap * days.length, occupancy_pct: cap ? Math.round(sold / (cap * days.length) * 1000) / 10 : 0,
        room_revenue: rev, adr: sold ? Math.round(rev / sold * 100) / 100 : 0, revpar: cap ? Math.round(rev / (cap * days.length) * 100) / 100 : 0 }, days });
    }

    return done({ error: "Unknown address. Use /, /property, /availability, /bookings, /bookings/{no} or /stats." }, 404);
  } catch (e) {
    return done({ error: "Server error: " + String(e?.message || e) }, 500);
  }
});
