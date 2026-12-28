// Supabase Edge Function: exely-import   (turn OFF "Verify JWT")
// Copies Exely bookings (OTA + Exely website + front desk in Exely) into Staylo, so door keys go out by themselves.
// Read only: nothing is ever written to Exely.
//
// Secrets (Supabase › Edge Functions › Secrets):  EXELY_CLIENT_ID, EXELY_CLIENT_SECRET   (optional EXELY_PROPERTY_ID, default 503803)
//   EXELY_PMS_KEY = key of the "Exely PMS External API" (guest email + phone). Exely › Property management › Settings › Integrations
// Needs the SQL file staylo_exely_sync.sql (state table, 5-minute schedule, "Staylo-only rooms").
// Turn it on in Staylo › Settings › Exely live sync.
//
//   POST /hook?p=<property id>&k=<key>   Exely webhook (new / changed / cancelled booking) — URL shown in Staylo
//   POST /run                            every 5 minutes from the database (header x-sync-secret)
//   POST /now   {property_id}            "Sync now" button (logged-in staff)
//   POST /types {property_id}            Exely room types, for the mapping (logged-in staff)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const AUTH = "https://connect.hopenapi.com/auth/token";
const RES = "https://connect.hopenapi.com/api/read-reservation/v1";
const CONTENT = "https://connect.hopenapi.com/api/content/v1";
const PMS = "https://connect.hopenapi.com/api/pms/v2";   // has the guest's phones and emails (Read Reservation API has names only)
const PMSX = "https://connect.hopenapi.com/api/exelypms/v1";   // Exely PMS External API (key: Property management › Settings › Integrations)
const MAX_DETAILS = 80; // booking details per run (Exely allows 200 a minute)
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-sync-secret", "Access-Control-Allow-Methods": "POST, GET, OPTIONS", "Content-Type": "application/json" };
const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: cors });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// ---------- Exely ----------
let TOK = { v: "", until: 0 };
async function exToken() {
  if (TOK.v && Date.now() < TOK.until) return TOK.v;
  const id = (Deno.env.get("EXELY_CLIENT_ID") || "").trim(), sec = (Deno.env.get("EXELY_CLIENT_SECRET") || "").trim();
  if (!id || !sec) throw new Error("Exely keys missing: add EXELY_CLIENT_ID and EXELY_CLIENT_SECRET in Supabase secrets");
  const r = await fetch(AUTH, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: sec }) });
  if (!r.ok) throw new Error("Exely sign-in failed (" + r.status + "). Check the Exely keys.");
  TOK = { v: (await r.json()).access_token, until: Date.now() + 12 * 60000 };
  return TOK.v;
}
async function exGet(url) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { headers: { Authorization: "Bearer " + (await exToken()), Accept: "application/json" } });
    if (r.status === 429) { await sleep(1500 * (i + 1)); continue; }
    if (r.status === 404) return null;
    if (!r.ok) { let m = ""; try { m = (await r.text()).replace(/\s+/g, " ").slice(0, 160); } catch (_) {} throw new Error("Exely " + r.status + " on " + url.replace(/^https:\/\/[^/]+/, "").replace(/\/properties\/[^/]+\/(reservations|bookings)\/.*/, "/properties/…/$1/…") + (m ? " — " + m : "")); }
    return await r.json();
  }
  throw new Error("Exely is busy (too many requests). Try again in a minute.");
}
const exPid = (cfg) => String(cfg.pid || Deno.env.get("EXELY_PROPERTY_ID") || "503803");

// ---------- helpers ----------
const isoZ = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
// Exely times are hotel local time (Manila) without an offset
const t8 = (s) => { s = String(s || ""); if (!s) return null; if (!/[zZ]|[+-]\d\d:?\d\d$/.test(s)) s = (s.length === 10 ? s + "T14:00" : s) + "+08:00"; const t = Date.parse(s); return isNaN(t) ? null : t; };
function walk(o, f, k = "") { if (o && typeof o === "object") { for (const [kk, v] of Object.entries(o)) walk(v, f, kk); } else f(k, o); }
function contacts(b) {
  let email = null, phone = null;
  // look at every value; the key path counts, so {phones:[{value:"0951…"}]} or {contacts:{mobile:…}} are found too
  const look = (o, path = "") => {
    if (o == null) return;
    if (Array.isArray(o)) { o.forEach((x) => look(x, path)); return; }
    if (typeof o === "object") { for (const [k, v] of Object.entries(o)) look(v, path + "." + k); return; }
    const v = String(o).trim();
    if (!email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) && !/^(no-?reply|donotreply|lodgingsupport|support)[@.+_-]/i.test(v)) email = v.toLowerCase();
    else if (!phone && /phone|tel|mobile|cell/i.test(path) && !/email/i.test(path) && /^\+?[\d\s().-]{7,20}$/.test(v) && v.replace(/\D/g, "").length >= 7) phone = v;
  };
  look(b.customer);
  // OTA bookings often keep the guest's relay email elsewhere (e.g. name@guest.booking.com): look in the rest of the booking
  if (!email || !phone) { const rest = { ...b }; delete rest.customer; look(rest); }
  return { email, phone };
}
// the room Exely put the guest in (e.g. "819"), if the booking data has it. Only used when it matches a Staylo room name.
function exRoom(rs) {
  let n = null;
  const skip = { roomType: 1, ratePlans: 1, ratePlan: 1, guests: 1, guestCount: 1, total: 1, stayDates: 1, services: 1, taxes: 1, dailyRates: 1, extraStay: 1, cancellation: 1 };
  const look = (o) => { if (!o || typeof o !== "object" || n) return; for (const [k, v] of Object.entries(o)) { if (n) return; if (skip[k]) continue;
    if ((typeof v === "string" || typeof v === "number") && /^(room|room_?(number|name|no)|physical_?room(_?(number|name))?|number|name)$/i.test(k)) { const t = String(v).trim(); if (/^[A-Za-z0-9-]{1,10}$/.test(t)) n = t; }
    else if (v && typeof v === "object") look(v); } };
  look(rs);
  return n;
}
// the shape of the data, values hidden (for the logs, no guest details)
const shape = (o, d = 0) => d > 4 ? "…" : Array.isArray(o) ? (o.length ? [shape(o[0], d + 1)] : []) : o && typeof o === "object" ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, shape(v, d + 1)])) : typeof o;
// which OTA: the source fields first, then the guest's relay email (e.g. name@guest.booking.com, @agoda-messaging.com),
// then any channel name anywhere in the booking data. Unknown channels are logged so we can add them.
function otaIn(t) {
  if (/agoda/.test(t)) return "agoda"; if (/booking\.?com/.test(t)) return "booking_com"; if (/trip\.?com|ctrip/.test(t)) return "trip_com";
  if (/expedia|hotels\.com/.test(t)) return "expedia"; if (/hostelworld/.test(t)) return "hostelworld"; if (/airbnb/.test(t)) return "airbnb";
  if (/traveloka/.test(t)) return "traveloka"; if (/hotelbeds/.test(t)) return "hotelbeds"; return "";
}
// Exely channel codes (seen in our bookings): AGD Agoda, BGC Booking.com, HSW Hostelworld, EXP Expedia, CTP Trip.com
const EX_CODES = { AGD: "agoda", BGC: "booking_com", BKG: "booking_com", HSW: "hostelworld", EXP: "expedia", CTP: "trip_com", TRP: "trip_com", ABB: "airbnb", AIR: "airbnb", TVL: "traveloka", HTB: "hotelbeds" };
function source(b) {
  const code = String((b.source || {}).code || "").toUpperCase();
  if (EX_CODES[code]) return EX_CODES[code];
  const p = (String((b.source || {}).code || "") + " " + String((b.source || {}).type || "") + " " + String((b.source || {}).sourceUrl || "")).toLowerCase();
  const first = otaIn(p);
  if (first) return first;
  if (!/front ?desk|pms|booking ?engine|official|website|site/.test(p)) {
    let all = ""; try { all = JSON.stringify(b).toLowerCase(); } catch (_) {}
    const deep = otaIn(all);   // e.g. the source's channel / agent name, the point of sale, the guest's relay email
    if (deep) return deep;
    try { console.log("exely channel not known:", JSON.stringify(b.source || null), "keys:", Object.keys(b).join(",")); } catch (_) {}
  }
  if (/agoda/.test(p)) return "agoda"; if (/booking\.?com/.test(p)) return "booking_com"; if (/trip\.?com|ctrip/.test(p)) return "trip_com";
  if (/expedia|hotels\.com/.test(p)) return "expedia"; if (/hostelworld/.test(p)) return "hostelworld"; if (/airbnb/.test(p)) return "airbnb";
  if (/traveloka/.test(p)) return "traveloka"; if (/hotelbeds/.test(p)) return "hotelbeds"; if (/front ?desk|pms/.test(p)) return "front_desk";
  if (/booking ?engine|official|website|site/.test(p)) return "official_site"; return "channel_manager";
}
// OTA guests pay the OTA by card, so the booking is fully paid. Hostelworld takes only a deposit (rest on arrival);
// front desk bookings typed in Exely keep what Exely shows as prepaid.
// Website bookings (Exely booking engine) count as paid only when Exely shows the payment;
// until then they stay "new" (no door key) — paid at the front desk later, the key goes out by itself.
const paidFor = (src, total, prepaid) => (src === "hostelworld" || src === "front_desk" || src === "official_site") ? Math.min(prepaid, total) : total;
const statusFor = (src, total, paid) => (src === "official_site" && paid < total) ? "new" : "confirmed";
const money = (x) => { const n = Number(x); return isFinite(n) ? Math.round(n * 100) / 100 : 0; };

// pick a free room of this type that is not one of the Staylo-only rooms.
// Checks every row of those rooms (active or not) on its saved "stay", the same thing the database checks.
const rng = (x) => { const m = String(x || "").match(/"?([0-9][^",)\]]*)"?\s*,\s*"?([0-9][^",)\]]*)"?/); return m ? [Date.parse(m[1].replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00")), Date.parse(m[2].replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"))] : null; };
async function pickUnit(sb, p, rt, own, a, b, skipRow, want) {
  let { data: us } = await sb.from("units").select("id,name,status").eq("property_id", p).eq("room_type_id", rt).eq("active", true).order("name");
  if (want && !(us || []).some((u) => String(u.name).trim().toLowerCase() === String(want).toLowerCase())) {   // Exely's room may be of another Staylo type
    const { data: o } = await sb.from("units").select("id,name,status").eq("property_id", p).eq("active", true).ilike("name", String(want));
    if (o && o.length === 1) us = [o[0], ...(us || [])];
  }
  const cand = (us || []).filter((u) => u.status !== "out_of_order" && own.indexOf(u.id) < 0);
  if (!cand.length) return null;
  const win = "[" + new Date(a - 3600e3).toISOString() + "," + new Date(b + 3600e3).toISOString() + ")";
  const { data: busy } = await sb.from("booking_rooms").select("id,unit_id,active,stay,check_in,check_out").in("unit_id", cand.map((u) => u.id)).filter("stay", "ov", win);
  const rows = (busy || []).filter((x) => x.id !== skipRow).map((x) => { const r = rng(x.stay) || [Date.parse(x.check_in), Date.parse(x.check_out)]; return { unit_id: x.unit_id, s: r[0], e: r[1], active: x.active !== false }; });
  const w = want && cand.find((c) => String(c.name).trim().toLowerCase() === String(want).toLowerCase());
  if (w && !rows.some((x) => x.unit_id === w.id && x.active && x.s < b && a < x.e)) return w.id;   // the same room as in Exely
  for (const gap of [3600e3, 0]) {
    const u = cand.find((c) => !rows.some((x) => x.unit_id === c.id && x.s < b + (x.active ? gap : 0) && a - (x.active ? gap : 0) < x.e));
    if (u) return u.id;
  }
  return null;
}

async function guestId(sb, p, b) {
  const c = b.customer || {}, { email, phone } = contacts(b);
  const first = String(c.firstName || "").trim() || "Guest", last = String(c.lastName || "").trim() || null;
  let q = null;
  // same guest only when the name matches too: OTAs give many guests one shared email/phone (e.g. lodgingsupport@trip.com)
  if (email) q = await sb.from("guests").select("id").eq("property_id", p).ilike("email", email).ilike("first_name", first).limit(1);
  else if (phone) q = await sb.from("guests").select("id").eq("property_id", p).eq("phone", phone).ilike("first_name", first).limit(1);
  if (q && q.data && q.data.length) return q.data[0].id;
  const ins = await sb.from("guests").insert({ property_id: p, first_name: first, last_name: last, email, phone }).select("id").single();
  return ins.data ? ins.data.id : null;
}

// one Exely booking → Staylo
// the Read Reservation API sends only the guest's name: get phone and email from the PMS API (same Exely login, "PMS API" ticked)
const PMS_SEEN = new Map();
async function addPmsContacts(cfg, b, force = false) {
  const c = contacts(b);
  if ((c.email && c.phone) || !b.number || String(b.status || "").toLowerCase() === "cancelled") return;
  const k = String(b.number), t = PMS_SEEN.get(k);
  // errors: try again after 30 minutes. No email / phone yet: read again on every run, the front desk may type it later.
  if (!force && t && t.v.error && Date.now() - t.at < 30 * 60000) { b.__pms = t.v; return; }
  const errs = [], full = (v) => v && (v.emails.length || v.phones.length);
  let v = null;
  // 1) Exely PMS External API: its own key, returns the guest's emails and phones for front desk, website and OTA bookings
  // clean the pasted key: hidden characters, spaces, quotes, "X-API-KEY:" in front
  const key = (Deno.env.get("EXELY_PMS_KEY") || "").replace(/[^\x21-\x7e]/g, "").replace(/^["']+|["']+$/g, "").replace(/^x-api-key[:=]/i, "");
  if (key) try {
    const r = await fetch(`${PMSX}/bookings/${encodeURIComponent(k)}`, { headers: { "X-API-KEY": key, Accept: "application/json" } });
    if (!r.ok) throw new Error("Exely " + r.status + " on PMS External API" + (r.status === 401 ? " (key not accepted; the saved key has " + key.length + " characters)" : "") + ": " + (await r.text()).replace(/\s+/g, " ").slice(0, 120));
    const d = await r.json(), cu = (d && d.customer) || {};
    v = { emails: cu.emails || [], phones: cu.phones || [] };
  } catch (e) { errs.push(String(e.message || e).slice(0, 200)); } else errs.push("EXELY_PMS_KEY is not set in Supabase secrets");
  // 2) the newer PMS API with the normal Exely login: both addresses from Exely's own documentation
  const n2 = encodeURIComponent(k), api = PMS.replace(/\/v2$/, "");
  for (const u of [`${PMS}/properties/${exPid(cfg)}/reservations/${n2}?languageCode=en`, `${api}/reservations/${n2}?languageCode=en`]) {
    if (full(v)) break;
    try {
      const d = await exGet(u);
      if (!d) { errs.push("Exely 404 on " + u.slice(28, 48)); continue; }
      const cu = (d.reservation || d).customer || {}, v2 = { emails: cu.emails || [], phones: cu.phones || [] };
      if (!v || full(v2)) v = v2;
    } catch (e) { errs.push(String(e.message || e).slice(0, 150)); }
  }
  // the "Get email / phone from Exely" button only: does Exely's guest search work? (counts only, no guest details)
  if (force && !full(v)) try {
    const d = await exGet(`${PMS}/properties/${exPid(cfg)}/guests/search?languageCode=en&maxPageSize=20&name=${encodeURIComponent(String((b.customer || {}).lastName || (b.customer || {}).firstName || ""))}`);
    const gs = (d && d.guests) || [];
    errs.push("Guest search works: " + gs.length + " found, " + gs.filter((g) => (g.emails || []).length || (g.phones || []).length).length + " with email/phone");
  } catch (e) { errs.push("Guest search: " + String(e.message || e).slice(0, 120)); }
  if (!v) v = { error: errs.join("\n\n") }; else if (!full(v)) v.note = "Exely answered, but this guest has no email or phone there." + (errs.length ? "\n\n" + errs.join("\n\n") : "");
  PMS_SEEN.set(k, { at: Date.now(), v }); b.__pms = v;
}

async function apply(sb, p, cfg, own, b, modified, R) {
  await addPmsContacts(cfg, b);
  const no = String(b.number), ref = "exely:" + no;
  const canc = /cancel/i.test(String(b.status || ""));
  const stays = (b.roomStays || []).map((rs) => ({ rt: (cfg.map || {})[String((rs.roomType || {}).id)] || null, ex: (rs.roomType || {}).name || "", a: t8((rs.stayDates || {}).arrivalDateTime), b: t8((rs.stayDates || {}).departureDateTime),
    adults: Math.max(1, Number((rs.guestCount || {}).adultCount) || (rs.guests || []).length || 1), price: money((rs.total || {}).priceAfterTax), plan: ((rs.ratePlans || [])[0] || {}).name || "", room: exRoom(rs) }))
    .filter((s) => s.a && s.b && s.b > s.a);
  const { data: ex } = await sb.from("bookings").select("id,status,paid,source,guest_id,guests(email,phone),booking_rooms(id,unit_id,room_type_id,check_in,check_out,active)").eq("property_id", p).eq("import_ref", ref).maybeSingle();
  const total = money((b.total || {}).priceAfterTax), prepaid = money((b.guaranteeInfo || {}).totalPrepaid);

  if (canc) {
    if (ex && ["new", "confirmed"].includes(ex.status)) {
      await sb.from("bookings").update({ status: "cancelled", ex_modified: modified }).eq("id", ex.id);
      await sb.from("booking_rooms").update({ active: false }).eq("booking_id", ex.id);
      R.cancelled++;
    } else if (ex) await sb.from("bookings").update({ ex_modified: modified }).eq("id", ex.id);
    return;
  }
  if (!stays.length) return;
  if ((R.logged || 0) < 3 && (!stays[0].room || !contacts(b).email)) { R.logged = (R.logged || 0) + 1; try { console.log("exely booking " + no + " room=" + (stays[0].room || "none") + " email=" + (contacts(b).email ? "yes" : "none") + " shape: " + JSON.stringify(shape({ customer: b.customer, roomStay: (b.roomStays || [])[0], other: Object.keys(b) }))); } catch (_) {} }
  if (!ex && Math.max(...stays.map((s) => s.b)) < Date.now() - 6 * 3600e3) return; // old stay: not needed for keys
  const unmapped = stays.filter((s) => !s.rt);
  if (unmapped.length) { R.unmapped.add(unmapped[0].ex); if (!ex) return; }

  // Exely wins only when Exely itself changed. A room, date or price changed by staff in Staylo (Move, Upgrade, Extend) stays.
  // booking_rooms.ex_sig / bookings.ex_money = what Exely said last time (SQL staylo_exely_keep.sql; without it: as before)
  const sigOf = (s) => [s.a, s.b, s.rt, s.room || ""].join("|"), moneySig = total + "|" + prepaid;
  const { data: sg, error: sgErr } = await sb.from("booking_rooms").select("id,ex_sig").eq("booking_id", ex ? ex.id : "00000000-0000-0000-0000-000000000000");
  const hasSig = !sgErr, sigs = {}; for (const x of sg || []) sigs[x.id] = x.ex_sig;

  if (ex) { // changed booking: follow the new dates / room type
    const rows = (ex.booking_rooms || []).filter((r) => r.active !== false);
    let changed = false;
    for (let i = 0; i < stays.length && i < rows.length; i++) {
      const s = stays[i], r = rows[i]; if (!s.rt) continue;
      const sig = sigOf(s), old = sigs[r.id], wait = "?" + r.unit_id + "|" + sig;   // "?" = Exely moved the room, but it was not free yet
      const save = async (v) => { if (hasSig && old !== v) await sb.from("booking_rooms").update({ ex_sig: v }).eq("id", r.id); };
      if (hasSig && r.unit_id && old && old !== wait && (old === sig || old === "keep" || (old[0] === "?" && old.endsWith("|" + sig)))) { await save(sig); continue; }
      if (hasSig && r.unit_id && old && old.split("|").length === 4 && old.split("|").slice(2).join("|") === sig.split("|").slice(2).join("|")) {   // Exely changed only the dates: keep the Staylo room
        const dr = await sb.from("booking_rooms").update({ check_in: new Date(s.a).toISOString(), check_out: new Date(s.b).toISOString(), adults: s.adults, ex_sig: sig }).eq("id", r.id);
        if (!dr.error) { changed = true; continue; }
      }
      let want = null, wantId = null;
      if (s.room) { const { data: wu } = await sb.from("units").select("id").eq("property_id", p).eq("active", true).ilike("name", s.room).limit(2); if (wu && wu.length === 1 && wu[0].id !== r.unit_id) { want = s.room; wantId = wu[0].id; } }
      const same = Date.parse(r.check_in) === s.a && Date.parse(r.check_out) === s.b && r.room_type_id === s.rt;
      let uid = r.unit_id;
      if (want && same) {   // only the room moved in Exely: move it here too if that room is free, else keep the room it has
        const got = await pickUnit(sb, p, s.rt, own, s.a, s.b, r.id, want);
        if (got !== wantId) { await save(wait); continue; }
        uid = got;
      } else if (same) { await save(sig); continue; }
      else if (want || r.room_type_id !== s.rt || !uid) uid = (await pickUnit(sb, p, s.rt, own, s.a, s.b, r.id, want)) || (r.room_type_id === s.rt ? uid : null);
      if (uid && uid === r.unit_id && !same) {
        const { data: clash } = await sb.from("booking_rooms").select("id").eq("unit_id", uid).eq("active", true).neq("id", r.id).lt("check_in", new Date(s.b).toISOString()).gt("check_out", new Date(s.a).toISOString()).limit(1);
        if (clash && clash.length) uid = await pickUnit(sb, p, s.rt, own, s.a, s.b, r.id, s.room);
      }
      const upd = { room_type_id: s.rt, unit_id: uid, check_in: new Date(s.a).toISOString(), check_out: new Date(s.b).toISOString(), adults: s.adults, ...(hasSig ? { ex_sig: sig } : {}) };
      let ur = await sb.from("booking_rooms").update(upd).eq("id", r.id);
      if (ur.error && ur.error.code === "23P01") { upd.unit_id = null; R.noroom++; ur = await sb.from("booking_rooms").update(upd).eq("id", r.id); }
      changed = true;
    }
    const src = source(b), pd = Math.max(paidFor(src, total, prepaid), Math.min(Number(ex.paid) || 0, total)); // keep payments taken at the front desk
    const { data: mo } = hasSig ? await sb.from("bookings").select("ex_money").eq("id", ex.id).maybeSingle() : { data: null };
    const patch = mo && mo.ex_money === moneySig ? { ex_modified: modified } : { ex_modified: modified, total, paid: pd, ...(hasSig ? { ex_money: moneySig } : {}) };
    if (ex.source === "channel_manager" && src !== "channel_manager") {   // the OTA is now known
      patch.source = src;
      if (src === "hostelworld") {   // was counted as fully paid: Hostelworld only takes a deposit. Keep payments saved in Staylo.
        const { data: pays } = await sb.from("payments").select("amount").eq("booking_id", ex.id).eq("status", "paid");
        const own = (pays || []).reduce((a, x) => a + (Number(x.amount) || 0), 0);
        patch.paid = Math.min(total, money(Math.min(prepaid, total) + own));
      }
    }
    const ct = contacts(b), gx = ex.guests || {}, gp = {};
    if (ct.email && !gx.email) gp.email = ct.email; if (ct.phone && !gx.phone) gp.phone = ct.phone;
    if (ex.guest_id && Object.keys(gp).length) await sb.from("guests").update(gp).eq("id", ex.guest_id);   // fill a missing email / phone
    if (["new", "confirmed", "cancelled"].includes(ex.status)) patch.status = statusFor(src, total, pd);
    await sb.from("bookings").update(patch).eq("id", ex.id);
    if (ex.status === "cancelled") await sb.from("booking_rooms").update({ active: true }).eq("booking_id", ex.id);
    if (changed) R.updated++;
    return;
  }

  // new booking
  const gid = await guestId(sb, p, b);
  const src = source(b), pd = paidFor(src, total, prepaid);
  const ins = await sb.from("bookings").insert({ ...(hasSig ? { ex_money: moneySig } : {}), property_id: p, guest_id: gid, status: statusFor(src, total, pd), source: src, channel_ref: b.externalNumber ? String(b.externalNumber) : null,
    booked_at: b.createdDateTime ? new Date(t8(b.createdDateTime) || Date.now()).toISOString() : new Date().toISOString(), currency: b.currencyCode || "PHP", total, paid: pd,
    import_ref: ref, ex_modified: modified, notes: "From Exely No. " + no + (b.externalNumber ? " (channel No. " + b.externalNumber + ")" : "") + (stays[0].plan ? " | Rate plan: " + stays[0].plan : "") }).select("id").single();
  if (ins.error) throw new Error("Saving booking " + no + ": " + ins.error.message);
  const rows = [];
  for (const s of stays) {
    if (!s.rt) continue;
    const uid = await pickUnit(sb, p, s.rt, own, s.a, s.b, null, s.room);
    if (!uid) R.noroom++;
    rows.push({ booking_id: ins.data.id, property_id: p, room_type_id: s.rt, unit_id: uid, check_in: new Date(s.a).toISOString(), check_out: new Date(s.b).toISOString(), adults: s.adults, price: s.price, active: true, ...(hasSig ? { ex_sig: sigOf(s) } : {}) });
  }
  let ri = await sb.from("booking_rooms").insert(rows);
  if (ri.error && ri.error.code === "23P01") { // room taken after all: save without a room, staff picks one
    rows.forEach((r) => { if (r.unit_id) { r.unit_id = null; R.noroom++; } });
    ri = await sb.from("booking_rooms").insert(rows);
  }
  if (ri.error) { await sb.from("bookings").delete().eq("id", ins.data.id); throw new Error("Saving rooms for " + no + ": " + ri.error.message); }
  R.added++;
}

async function sync(sb, p, cfg, firstNos = []) {
  const { data: st } = await sb.from("exely_sync_state").select("since").eq("property_id", p).maybeSingle();
  const startedAt = new Date();
  const since = st && st.since ? new Date(Date.parse(st.since) - 20 * 60000) : new Date(Date.now() - 120 * 86400000);
  const own = Array.isArray(cfg.own) ? cfg.own : [];
  const R = { added: 0, updated: 0, cancelled: 0, noroom: 0, checked: 0, unmapped: new Set(), more: false };
  const pid = exPid(cfg);

  // list changed bookings (oldest first)
  let sums = [], cont = null;
  for (let page = 0; page < 5; page++) {
    const q = new URLSearchParams(cont ? { count: "1000", continueToken: cont } : { count: "1000", lastModification: isoZ(since) });
    const body = await exGet(`${RES}/properties/${pid}/bookings?${q}`);
    sums.push(...((body && body.bookingSummaries) || []));
    if (body && body.hasMoreData && body.continueToken) cont = body.continueToken; else break;
  }
  sums.sort((a, b) => Date.parse(a.modifiedDateTime || 0) - Date.parse(b.modifiedDateTime || 0));
  // read again (15 per run) the coming "Channel Manager" bookings, so their OTA, email and phone are filled in
  try {
    const { data: cm } = await sb.from("bookings").select("import_ref").eq("property_id", p).eq("source", "channel_manager").like("import_ref", "exely:%").in("status", ["new", "confirmed", "checked_in"]).limit(15);
    for (const x of cm || []) { const n = String(x.import_ref).slice(6); if (n && !firstNos.includes(n)) firstNos.push(n); }
    // bookings arriving in the next 2 days: follow a room moved in Exely and fill a missing email / phone
    const { data: soon } = await sb.from("booking_rooms").select("bookings!inner(import_ref,status)").eq("property_id", p).eq("active", true)
      .gte("check_out", new Date().toISOString()).lte("check_in", new Date(Date.now() + 2 * 86400e3).toISOString()).like("bookings.import_ref", "exely:%").in("bookings.status", ["new", "confirmed", "checked_in"]).order("check_in", { ascending: false }).limit(40);
    for (const x of soon || []) { const n = String((x.bookings || {}).import_ref || "").slice(6); if (n && !firstNos.includes(n)) firstNos.push(n); }
  } catch (_) {}
  for (const n of firstNos) if (!sums.some((s) => String(s.number) === String(n))) sums.unshift({ number: n, modifiedDateTime: new Date().toISOString() });

  // skip bookings already copied with the same change time
  const refs = sums.map((s) => "exely:" + s.number);
  const known = {};
  for (let i = 0; i < refs.length; i += 300) {
    const { data } = await sb.from("bookings").select("import_ref,ex_modified").eq("property_id", p).in("import_ref", refs.slice(i, i + 300));
    for (const x of data || []) known[x.import_ref] = x.ex_modified ? Date.parse(x.ex_modified) : 0;
  }
  let newSince = startedAt.toISOString();
  for (const s of sums) {
    const mod = s.modifiedDateTime ? new Date(t8(s.modifiedDateTime) || Date.parse(s.modifiedDateTime)).toISOString() : new Date().toISOString();
    if (known["exely:" + s.number] && known["exely:" + s.number] >= Date.parse(mod)) continue;
    if (R.checked >= MAX_DETAILS) { R.more = true; newSince = new Date(Date.parse(mod) - 60000).toISOString(); break; }
    R.checked++;
    const d = await exGet(`${RES}/properties/${pid}/bookings/${encodeURIComponent(s.number)}`);
    const b = d && (d.booking || d);
    if (!b || !b.number) continue;
    await apply(sb, p, cfg, own, b, mod, R);
  }
  if (R.added || R.updated || R.cancelled) await sendKeysNow(sb); // keys to the locks + email/SMS now, not at the next 2-minute run
  await mailLate(sb, p);
  const last = { at: startedAt.toISOString(), added: R.added, updated: R.updated, cancelled: R.cancelled, checked: R.checked, noroom: R.noroom, unmapped: [...R.unmapped], more: R.more, error: null };
  await sb.from("exely_sync_state").upsert({ property_id: p, since: newSince, last, updated_at: new Date().toISOString() });
  return last;
}

// the front desk typed the email / phone after the key was made: send that key now (only keys never sent before)
async function mailLate(sb, p) {
  try {
    const { data, error } = await sb.from("guest_access").select("booking_id,bookings!inner(import_ref,status,guests(email,phone))").eq("property_id", p).eq("status", "active").is("notified_at", null)
      .gt("valid_to", new Date().toISOString()).lt("updated_at", new Date(Date.now() - 2 * 60000).toISOString()).like("bookings.import_ref", "exely:%").in("bookings.status", ["new", "confirmed", "checked_in"]).limit(200);
    if (error) throw error;
    const ids = [...new Set((data || []).filter((x) => { const g = (x.bookings || {}).guests || {}; return g.email || g.phone; }).map((x) => x.booking_id))].slice(0, 10);
    if (ids.length) await sendKeysNow(sb, ids);
  } catch (e) { console.log("late key email:", String(e && e.message || e)); }
}
async function sendKeysNow(sb, mail = []) {
  try {
    const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
    if (!sec) return;
    await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/staylock-sync", { method: "POST", headers: { "Content-Type": "application/json", "x-sync-secret": sec.v }, body: JSON.stringify({ action: "sync", cron: true, mail }) });
  } catch (_) {}
}
async function cfgOf(sb, p) {
  const { data } = await sb.from("property_settings").select("settings").eq("property_id", p).maybeSingle();
  return ((data && data.settings) || {}).ex_sync || {};
}
async function failNote(sb, p, e) {
  try { await sb.from("exely_sync_state").upsert({ property_id: p, last: { at: new Date().toISOString(), error: String(e && e.message || e).slice(0, 300) }, updated_at: new Date().toISOString() }); } catch (_) {}
}
async function staffOk(req, p) {
  const auth = req.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ") || !p) return false;
  const c = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data } = await c.from("properties").select("id").eq("id", p).maybeSingle();
  return !!data;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url), path = url.pathname.replace(/^.*\/exely-import/, "") || "/";
  const sb = await admin();
  if (!sb) return out({ error: "Server key missing" }, 500);
  let body = {};
  try { body = await req.json(); } catch (_) {}

  if (path === "/hook") {
    const p = url.searchParams.get("p") || "", k = url.searchParams.get("k") || "";
    const cfg = p ? await cfgOf(sb, p) : {};
    if (!cfg.on || !cfg.key || k !== cfg.key) return out({ error: "not allowed" }, 403);
    const nos = []; walk(body, (kk, v) => { if (/number/i.test(kk) && /^\d{8}-\d+-\d+$/.test(String(v))) nos.push(String(v)); });
    const job = sync(sb, p, cfg, nos).catch((e) => failNote(sb, p, e));
    // answer Exely at once, keep working in the background
    // @ts-ignore EdgeRuntime exists on Supabase
    if (typeof EdgeRuntime !== "undefined") { EdgeRuntime.waitUntil(job); return out({ ok: true }); }
    await job; return out({ ok: true });
  }

  if (path === "/run") {
    const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
    if (!sec || req.headers.get("x-sync-secret") !== sec.v) return out({ error: "not allowed" }, 403);
    const { data: all } = await sb.from("property_settings").select("property_id,settings");
    const res = {};
    for (const r of all || []) {
      const cfg = ((r.settings || {}).ex_sync) || {};
      if (!cfg.on) continue;
      try { res[r.property_id] = await sync(sb, r.property_id, cfg); } catch (e) { await failNote(sb, r.property_id, e); res[r.property_id] = { error: String(e.message || e) }; }
    }
    return out({ ok: true, res });
  }

  if (path === "/one") {   // read one booking from Exely again now (contacts, room) — from the booking page in Staylo
    const p = String(body.property_id || ""), no = String(body.number || "").trim();
    if (!(await staffOk(req, p))) return out({ error: "Please sign in again." }, 401);
    if (!/^[0-9A-Za-z-]{6,40}$/.test(no)) return out({ error: "No Exely number on this booking." }, 400);
    const cfg = await cfgOf(sb, p);
    try {
      const d = await exGet(`${RES}/properties/${exPid(cfg)}/bookings/${encodeURIComponent(no)}`);
      const b = d && (d.booking || d);
      if (!b || !b.number) return out({ error: "Exely did not find booking " + no }, 404);
      const R = { added: 0, updated: 0, cancelled: 0, noroom: 0, checked: 1, unmapped: new Set(), more: false, logged: 9 };
      const { data: ex } = await sb.from("bookings").select("ex_modified").eq("property_id", p).eq("import_ref", "exely:" + no).maybeSingle();
      await addPmsContacts(cfg, b, true);
      await apply(sb, p, cfg, Array.isArray(cfg.own) ? cfg.own : [], b, ex?.ex_modified || new Date().toISOString(), R);
      await mailLate(sb, p);
      const ct = contacts(b);
      return out({ ok: true, email: !!ct.email, phone: !!ct.phone, room: exRoom((b.roomStays || [])[0] || {}) || null,
        pms_error: b.__pms?.error || b.__pms?.note || null,   // Exely's own message (no guest details), e.g. "Exely 403 on /api/pms/v2/…"
        shape: ct.email && ct.phone ? undefined : shape({ customer: b.customer, pms: b.__pms?.error ? undefined : b.__pms, other: Object.keys(b) }) });
    } catch (e) { return out({ error: String(e.message || e) }, 500); }
  }

  if (path === "/now" || path === "/types") {
    const p = String(body.property_id || "");
    if (!(await staffOk(req, p))) return out({ error: "Please sign in again." }, 401);
    const cfg = await cfgOf(sb, p);
    try {
      if (path === "/types") {
        const d = await exGet(`${CONTENT}/properties/${exPid(cfg)}`);
        const list = ((d && (d.roomTypes || (d.property || {}).roomTypes)) || []).map((x) => ({ id: String(x.id), name: x.name }));
        return out({ ok: true, room_types: list });
      }
      if (!cfg.on) return out({ error: "Turn on Exely live sync first." }, 400);
      return out({ ok: true, last: await sync(sb, p, cfg) });
    } catch (e) { await failNote(sb, p, e); return out({ error: String(e.message || e) }, 500); }
  }
  return out({ ok: true, name: "exely-import", paths: ["/hook", "/run", "/now", "/types"] });
});
