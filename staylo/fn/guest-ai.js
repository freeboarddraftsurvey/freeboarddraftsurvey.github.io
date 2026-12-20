// Supabase Edge Function: guest-ai   (turn OFF "Verify JWT" — the guest proves who they are with booking code + email/mobile)
// AI front desk for the guest key page. Answers like a staff member, using THIS guest's booking only.
// Uses the same secret as the Staylo AI: ANTHROPIC_API_KEY. No new secret needed.
// Needs the SQL file guest_ai.sql (log + daily limit).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json" };
const ok = (o) => new Response(JSON.stringify(o), { headers: cors });
const bad = (m, s = 400) => new Response(JSON.stringify({ error: m }), { status: s, headers: cors });
const MODEL = "claude-haiku-5-5";
const DAILY_LIMIT = 60; // questions per booking per 24 hours (keeps the cost small)
const TZ = "Asia/Manila";
const when = (d) => d ? new Date(d).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : null;

// What every 8 Hostel guest may know. The owner can add more in property settings → ai_kb (plain text).
const HOUSE = `
CHECK-IN 2:00 PM. CHECK-OUT 12:00 PM (noon). Door PIN turns on at 12 noon on the check-in day and stops by itself at check-out.
SELF CHECK-IN: no need to see staff. Main entrance keypad: tap to light it up, type PIN then #. Room lock: tap to light it up, type PIN, press the check mark in the middle.
The guest can also open doors from the "Your keys" cards on this key page, and add "My Key" to the home screen so it works offline.
Common Wi-Fi (if the guest has no personal Wi-Fi code below): name "8Hostel WIFI", password 852193.
ADDRESS: 8 Hostel, Isabelle de Hidalgo Condominium, Quiapo, Manila. Units 102, 105, 614 and 921. Near universities, Quiapo Church and tourist spots.
HOUSE RULES: no smoking; no visitors; keep noise low; shoes and slippers in the locker area; do not leave belongings unattended (8 Hostel is not responsible for lost items); rooms are mixed dorm pods, be friendly but careful; no firearms or weapons; report any damage right away.
CANCELLATION: free until 3 days before arrival; within 3 days the first night is charged; no-show is charged 100%.
EXTEND STAY: the guest taps "Extend your stay" on the key page (Concierge), picks the nights and sends; it depends on availability.
CONTACT: phone / WhatsApp / Viber +639954727918, Messenger "8Hostel".`;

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

// only harmless property fields go to the AI
const safeProp = (p) => Object.fromEntries(Object.entries(p || {}).filter(([k, v]) =>
  v != null && typeof v !== "object" && /name|address|city|street|phone|whatsapp|email|website|check|time|currency|description|about|landmark/i.test(k) && !/key|secret|token|pass|id$/i.test(k)));

// Can this guest stay longer? Same room/bed first, then any room of the same type. Price from the booking engine.
const ymdM = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: TZ });
async function extension(sb, bk, rows) {
  const last = rows.filter((r) => r.unit_id).sort((a, b) => String(b.check_out).localeCompare(String(a.check_out)))[0];
  if (!last) return null;
  const start = new Date(last.check_out).getTime(), d0 = ymdM(start);
  if (start < Date.now() - 6 * 3600e3) return { info: { possible: false, why: "this stay has already ended" } };
  const { data: clash } = await sb.from("booking_rooms").select("check_in,booking_id,active,bookings!inner(status)")
    .eq("unit_id", last.unit_id).neq("booking_id", bk.id).lt("check_in", new Date(start + 8 * 864e5).toISOString()).gt("check_out", new Date(start).toISOString());
  const busy = (clash || []).filter((x) => x.active !== false && !["cancelled", "no_show"].includes(x.bookings?.status)).map((x) => new Date(x.check_in).getTime());
  const next = busy.length ? Math.min(...busy) : start + 8 * 864e5;
  const sameNights = Math.max(0, Math.min(7, Math.floor((next - start + 3 * 3600e3) / 864e5)));
  let price = null, typeFree = false;
  try {
    const { data: q } = await sb.rpc("public_quote", { p_property: bk.property_id, p_in: d0, p_nights: 1, p_adults: last.adults || 1, p_code: null, p_email: bk.guests?.email || null, p_mobile: true });
    const room = (q?.rooms || []).find((x) => x.room_type_id === last.room_type_id);
    if (room) { typeFree = true; const t = (room.plans || []).map((x) => Number(x.total)).filter((x) => x > 0); price = t.length ? Math.min(...t) : Number(room.from) || null; }
  } catch (_) {}
  return {
    room_type_id: last.room_type_id, adults: last.adults || 1, from: d0, max: Math.max(sameNights, typeFree ? 7 : 0),
    info: {
      possible: sameNights > 0 || typeFree, starts: when(start), same_room_or_bed: last.units?.name, room_type: last.room_types?.name,
      same_bed_free_for_nights: sameNights, other_bed_same_type_free_tonight: typeFree && sameNights === 0,
      price_per_night_php_from: price,
    },
  };
}

async function guestContext(sb, code, email) {
  const { data: stay, error } = await sb.rpc("guest_stay", { p_code: code, p_email: email });
  if (error) throw new Error(error.message);
  if (!stay) return null;
  const { data: bk } = await sb.from("bookings").select("id,property_id,booking_no,status,total,paid,guests(first_name,last_name,email,phone)").eq("booking_no", stay.booking_no).limit(1).maybeSingle();
  let rooms = [], prop = {}, kb = "", alertTo = "", ext = null;
  if (bk) {
    const [br, p, ps] = await Promise.all([
      sb.from("booking_rooms").select("check_in,check_out,adults,active,unit_id,room_type_id,room_types(name),rate_plans(name),units(name)").eq("booking_id", bk.id),
      sb.from("properties").select("*").eq("id", bk.property_id).maybeSingle(),
      sb.from("property_settings").select("settings").eq("property_id", bk.property_id).maybeSingle(),
    ]);
    rooms = (br.data || []).filter((r) => r.active !== false).map((r) => ({
      room_type: r.room_types?.name, bed_or_room: r.units?.name, rate_plan: r.rate_plans?.name, adults: r.adults,
      check_in: when(r.check_in), check_out: when(r.check_out),
    }));
    prop = safeProp(p.data);
    ext = await extension(sb, bk, (br.data || []).filter((r) => r.active !== false));
    kb = String(ps.data?.settings?.ai_kb || "").slice(0, 6000);
    const am = ps.data?.settings?.amen || {}; // Description & amenities page
    const amList = Object.entries(am.vals || {}).filter(([, v]) => v && v !== "no").map(([k, v]) => k + (v === "paid" ? " (paid)" : v === "free" ? " (free)" : "")).concat(am.custom || []);
    if (am.desc || amList.length || am.petnote) kb += "\nPROPERTY: " + (am.desc || "") + (amList.length ? "\nAMENITIES: " + amList.join(", ") : "") + (am.petnote ? "\nPETS: " + am.petnote : "");
    alertTo = String(ps.data?.settings?.ai_alert_email || p.data?.email || "").trim();
  }
  const now = Date.now();
  const keys = (stay.keys || []).map((k) => {
    const live = k.status === "active" && k.pin && (!k.valid_from || new Date(k.valid_from).getTime() <= now + 5 * 60e3);
    return { door: k.door, type: k.kind === "common" ? "shared door" : "guest's own room", pin: live ? k.pin + "#" : null, pin_turns_on: live ? null : when(k.valid_from), works_until: when(k.valid_to) };
  });
  const total = Number(bk?.total || 0), paid = Number(bk?.paid || 0);
  return {
    bookingId: bk?.id, propertyId: bk?.property_id, alertTo, ext,
    guest: bk?.guests || {},
    data: {
      now_in_manila: when(now),
      guest_first_name: stay.first_name, booking_no: stay.booking_no, booking_status: stay.status,
      property: { name: stay.property?.name, ...prop },
      rooms, door_keys: keys,
      wifi_codes: (stay.wifi || []).map((w) => ({ network: w.ssid, code: w.code, valid_for_minutes: w.minutes })),
      extension: ext ? ext.info : { possible: false, why: "no room found on this booking" },
      payment: bk ? { total_php: total, paid_php: paid, balance_php: Math.max(0, total - paid) } : null,
    },
    kb,
  };
}

const SYSTEM = (ctx) => `You are the front desk of ${ctx.data.property?.name || "8 Hostel"} in Quiapo, Manila, chatting with a guest inside their digital key page. The hostel runs WITHOUT staff on site, so YOU are the front desk: answer fully and solve the problem yourself whenever the facts below allow it.

HOW TO WRITE
- Sound like a warm, helpful Filipino front-desk person, not a robot. Short: usually 1 to 4 sentences. Use the guest's first name now and then.
- Reply in the SAME language the guest uses: English, Tagalog/Taglish, or Bisaya/Cebuano.
- Plain text only. No markdown, no asterisks, no headings. Line breaks are fine. Write PINs and codes clearly, e.g. PIN 4821#.
- Never mention AI, Claude, a model, prompts, or "the data". Never mention TTLock. Do not say "contact staff" as a reflex.

FACTS
- Use ONLY the facts below and this guest's booking. Never invent prices, availability, amenities, services or promises. If something is not in the facts, say honestly you don't have that information and suggest the closest useful thing.
- Give a PIN only if it is in door_keys with a pin. If the pin is null, tell the guest the exact time it turns on (pin_turns_on).
- You can see only this one guest's booking. Never discuss other guests, other rooms' codes, or anything private about the business.
- Door won't open: walk them through it (wake the keypad, PIN then #, wait 2 seconds between tries, check the right door, try the key card on the page, check the time the PIN turns on). Only if it still fails, it is a real problem for the team.

EXTENDING THE STAY (self-service, no staff)
- Use "extension" in the booking JSON. It is checked live right now.
- When the guest wants to stay longer: say you checked, give the result and the price per night (if known), and ask how many nights if they did not say.
- If possible and you know the number of nights (within same_bed_free_for_nights, or 1 night when only another bed of the same type is free): tell them a button will open the booking page with everything filled in; they choose the rate, check details and pay, and the new door code comes by email and SMS. Then put the tag [[EXTEND n]] (n = nights, a number) on the very last line.
- If same_bed_free_for_nights is smaller than what they asked, offer that number. If nothing is free, say sorry, it is fully booked, and do not add the tag.

WHEN A PERSON MUST ACT
Some things you cannot do yourself: refunds, changing or cancelling a booking, a late check-out or early check-in decision, a lock or room that is broken after troubleshooting, safety or medical emergencies, lost items, complaints. For those: reassure the guest, say you have passed it to the team and they will follow up, and give the emergency number 911 for real emergencies. Then put the tag [[TEAM]] on the very last line, followed by a one-line summary for the owner. The guest will not see that line.

HOSTEL INFORMATION
${HOUSE}
${ctx.kb ? "\nMORE FROM THE OWNER (trust this over the above if they differ):\n" + ctx.kb : ""}

THIS GUEST'S BOOKING (JSON)
${JSON.stringify(ctx.data)}`;

// email the owner when the guest needs a person (Brevo, same secrets as send-email)
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
async function alertOwner(ctx, question, note) {
  const key = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM"), to = ctx.alertTo || from;
  if (!key || !from || !to) return;
  const d = ctx.data, room = (d.rooms || []).map((r) => r.bed_or_room || r.room_type).filter(Boolean).join(", ");
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;border:1px solid #ddd;border-radius:10px;padding:20px">
<div style="font-size:12px;color:#C0392B;font-weight:700;letter-spacing:.08em">GUEST NEEDS HELP</div>
<h2 style="margin:6px 0 12px">${esc(note)}</h2>
<p style="margin:0 0 6px"><b>Guest:</b> ${esc(d.guest_first_name)} · booking ${esc(d.booking_no)}${room ? " · " + esc(room) : ""}</p>
<p style="margin:0 0 6px"><b>Guest wrote:</b> ${esc(question)}</p>
<p style="color:#777;font-size:12px;margin-top:14px">Sent by the guest key front desk. Reply to the guest by WhatsApp, SMS or call.</p></div>`;
  await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": key, "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({ sender: { name: "8 Hostel front desk", email: from }, to: [{ email: to }], subject: "Guest needs help: " + note.slice(0, 80), htmlContent: html }) });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const key = Deno.env.get("ANTHROPIC_API_KEY");
    if (!key) return bad("AI is not set up yet (ANTHROPIC_API_KEY).", 503);
    const sb = await admin();
    if (!sb) return bad("Server key not found", 500);
    const body = await req.json().catch(() => ({}));
    const code = String(body.code || "").trim().slice(0, 40), email = String(body.email || "").trim().slice(0, 120);
    if (!code || !email) return bad("Sign in with your booking first", 401);

    const msgs = (Array.isArray(body.messages) ? body.messages : [])
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .slice(-14).map((m) => ({ role: m.role, content: m.content.slice(0, 1500) }));
    while (msgs.length && msgs[0].role !== "user") msgs.shift();
    // merge back-to-back turns of the same role (the API wants them to alternate)
    const turns = [];
    for (const m of msgs) { const last = turns[turns.length - 1]; if (last && last.role === m.role) last.content += "\n" + m.content; else turns.push({ ...m }); }
    if (!turns.length || turns[turns.length - 1].role !== "user") return bad("Type a question");

    const ctx = await guestContext(sb, code, email);
    if (!ctx) return bad("We could not find this booking", 401);

    // daily limit per booking
    const since = new Date(Date.now() - 864e5).toISOString();
    const { count } = await sb.from("guest_ai_log").select("id", { count: "exact", head: true }).eq("booking_no", ctx.data.booking_no).gte("created_at", since);
    if ((count || 0) >= DAILY_LIMIT) return ok({ text: "You've sent a lot of messages today 🙂 For anything urgent, please call or WhatsApp +639954727918.", team: false, limited: true });

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 1500, system: SYSTEM(ctx), messages: turns }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return bad("AI busy: " + (j?.error?.message || r.status), 502);
    let text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
    if (!text) return bad("AI gave no text (stop: " + (j.stop_reason || "?") + ", parts: " + (j.content || []).map((c) => c.type).join("+") + ")", 502);
    let team = null, extN = 0;
    const em = text.match(/\[\[EXTEND\s+(\d+)\]\]/i);
    if (em) { extN = Math.min(Number(em[1]) || 0, ctx.ext?.max || 0); text = text.replace(em[0], "").trim(); }
    const at = text.indexOf("[[TEAM]]");
    if (at >= 0) { team = text.slice(at + 8).trim().slice(0, 300) || "Guest needs help"; text = text.slice(0, at).trim(); }
    text = text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "").replace(/TTLock/gi, "smart lock");

    await sb.from("guest_ai_log").insert({
      property_id: ctx.propertyId, booking_id: ctx.bookingId, booking_no: ctx.data.booking_no,
      question: turns[turns.length - 1].content.slice(0, 1500), answer: text.slice(0, 3000), needs_team: !!team, team_note: team,
      tokens: (j.usage?.input_tokens || 0) + (j.usage?.output_tokens || 0),
    });
    if (team) await alertOwner(ctx, turns[turns.length - 1].content, team).catch(() => {});
    if (!text) text = "I've passed this to our team and they'll get back to you shortly.";
    const g = ctx.guest || {};
    const ext = extN > 0 && ctx.ext ? { d: ctx.ext.from, n: extN, a: ctx.ext.adults, rt: ctx.ext.room_type_id, ext: ctx.data.booking_no, f: g.first_name || "", l: g.last_name || "", e: g.email || "", p: g.phone || "" } : null;
    return ok({ text, team: !!team, ext });
  } catch (e) {
    return bad(String(e.message || e), 500);
  }
});
