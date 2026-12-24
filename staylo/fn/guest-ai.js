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
EXTEND STAY: ask the front desk chat on the key page. It checks the free rooms right away and can book the extra nights for the guest (pay link in the chat), or give a booking page link.
CONTACT (reception): phone / WhatsApp / Viber +639454329372, Messenger "8Hostel".`;

let ADMIN = null, ADMIN_KEY = "";
async function admin() {
  if (ADMIN) return ADMIN;
  const keys = [Deno.env.get("STAYLO_SERVICE_KEY"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")];
  try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); for (const k of Object.values(j)) keys.push(k); } catch (_) {}
  try { keys.push(Deno.env.get("SUPABASE_SECRET_KEY")); } catch (_) {}
  for (const k of keys) {
    if (!k) continue;
    const c = createClient(Deno.env.get("SUPABASE_URL"), k, { auth: { persistSession: false } });
    const { data, error } = await c.from("properties").select("id").limit(1);
    if (!error && data && data.length) { ADMIN = c; ADMIN_KEY = k; return c; }
  }
  return null;
}

// only harmless property fields go to the AI
const safeProp = (p) => Object.fromEntries(Object.entries(p || {}).filter(([k, v]) =>
  v != null && typeof v !== "object" && /name|address|city|street|phone|whatsapp|email|website|check|time|currency|description|about|landmark/i.test(k) && !/key|secret|token|pass|id$/i.test(k)));

// Can this guest stay longer? Same room/bed first, then any room of the same type. Price from the booking engine.
const ymdM = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: TZ });
async function extension(sb, bk, rows, own = [bk.id]) {
  const last = rows.filter((r) => r.unit_id).sort((a, b) => String(b.check_out).localeCompare(String(a.check_out)))[0];
  if (!last) return null;
  const start = new Date(last.check_out).getTime(), d0 = ymdM(start);
  if (start < Date.now() - 6 * 3600e3) return { info: { possible: false, why: "this stay has already ended" } };
  const { data: clash } = await sb.from("booking_rooms").select("check_in,booking_id,active,bookings!inner(status)")
    .eq("unit_id", last.unit_id).not("booking_id", "in", "(" + own.join(",") + ")").lt("check_in", new Date(start + 8 * 864e5).toISOString()).gt("check_out", new Date(start).toISOString());
  const busy = (clash || []).filter((x) => x.active !== false && !["cancelled", "no_show"].includes(x.bookings?.status)).map((x) => new Date(x.check_in).getTime());
  const next = busy.length ? Math.min(...busy) : start + 8 * 864e5;
  const sameNights = Math.max(0, Math.min(7, Math.floor((next - start + 3 * 3600e3) / 864e5)));
  let price = null, typeFree = false, options = [];
  try {
    const { data: q } = await sb.rpc("public_quote", { p_property: bk.property_id, p_in: d0, p_nights: 1, p_adults: last.adults || 1, p_code: null, p_email: bk.guests?.email || null, p_mobile: true });
    const cheap = (room) => { const t = (room.plans || []).map((x) => Number(x.total)).filter((x) => x > 0); return t.length ? Math.min(...t) : Number(room.from) || null; };
    const room = (q?.rooms || []).find((x) => x.room_type_id === last.room_type_id);
    if (room) { typeFree = true; price = cheap(room); }
    // option 1 = same room type (same bed when free), then the other free room types
    const list = (q?.rooms || []).filter((x) => (x.plans || []).length).sort((a, b) => (a.room_type_id === last.room_type_id ? -1 : b.room_type_id === last.room_type_id ? 1 : 0));
    options = list.slice(0, 6).map((x, i) => ({ option: i + 1, room_type: x.name || x.room_type || "Room", same_type_as_now: x.room_type_id === last.room_type_id, price_per_night_php_from: cheap(x), room_type_id: x.room_type_id }));
  } catch (_) {}
  // short time: 3, 6, 12 hours… straight after the current check-out (only when check-out is within 2 days)
  let hourly = [];
  const sameHours = Math.max(0, Math.min(48, Math.floor((next - start) / 3600e3)));
  try {
    const t0 = new Date(Math.max(start, Date.now())).toISOString();
    const { data: hq } = await sb.rpc("public_short_quote", { p_property: bk.property_id, p_start: t0, p_adults: last.adults || 1, p_token: null, p_code: null });
    hourly = (hq?.rooms || []).filter((x) => Number(x.free) > 0 || (x.room_type_id === last.room_type_id && Number(x.hours) <= sameHours))
      .sort((a, b) => Number(a.hours) - Number(b.hours) || (a.room_type_id === last.room_type_id ? -1 : 1))
      .slice(0, 9).map((x, i) => ({ option: i + 1, hours: Number(x.hours), room_type: x.name || "Room", same_type_as_now: x.room_type_id === last.room_type_id, price_php: Number(x.total) || null, room_type_id: x.room_type_id, rate_plan_id: x.rate_plan_id }));
  } catch (_) {}
  return {
    unit_id: last.unit_id, hourly, sameHours,
    room_type_id: last.room_type_id, adults: last.adults || 1, from: d0, start, max: Math.max(sameNights, typeFree ? 7 : 0), options,
    info: {
      possible: sameNights > 0 || typeFree || hourly.length > 0, starts: when(start), same_room_or_bed: last.units?.name, room_type: last.room_types?.name,
      same_bed_free_for_nights: sameNights, other_bed_same_type_free_tonight: typeFree && sameNights === 0,
      price_per_night_php_from: price,
      options_to_book: options.map(({ room_type_id, ...o }) => o),
      same_bed_free_for_hours: sameHours,
      hourly_options_to_book: hourly.map(({ room_type_id, rate_plan_id, ...o }) => o),
    },
  };
}

async function guestContext(sb, code, email) {
  const { data: stay, error } = await sb.rpc("guest_stay", { p_code: code, p_email: email });
  if (error) throw new Error(error.message);
  if (!stay) return null;
  const { data: bk } = await sb.from("bookings").select("id,property_id,booking_no,status,total,paid,guests(first_name,last_name,email,phone)").eq("booking_no", stay.booking_no).limit(1).maybeSingle();
  let rooms = [], prop = {}, kb = "", alertTo = "", ext = null, extensions = [], phone = "";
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
    const { data: xb } = await sb.from("bookings").select("id,booking_no,status,total,paid,notes").eq("property_id", bk.property_id).ilike("notes", "%EXTEND #" + bk.booking_no + "%").not("status", "in", "(cancelled,no_show)");
    extensions = (xb || []).filter((x) => new RegExp("EXTEND #" + bk.booking_no + "(?![0-9A-Za-z-])").test(x.notes || ""));
    let xrows = [];
    const paidX = extensions.filter((x) => x.status !== "new" || Number(x.paid) > 0);
    if (paidX.length) { const { data: xr } = await sb.from("booking_rooms").select("booking_id,check_in,check_out,adults,active,unit_id,room_type_id,room_types(name),rate_plans(name),units(name)").in("booking_id", paidX.map((x) => x.id)); xrows = (xr || []).filter((r) => r.active !== false); }
    for (const x of extensions) { const r = xrows.filter((y) => y.booking_id === x.id); x.until = r.length ? when(r.map((y) => y.check_out).sort().pop()) : null; }
    ext = await extension(sb, bk, (br.data || []).filter((r) => r.active !== false).concat(xrows), [bk.id, ...extensions.map((x) => x.id)]);
    kb = String(ps.data?.settings?.ai_kb || "").slice(0, 6000);
    const am = ps.data?.settings?.amen || {}; // Description & amenities page
    const amList = Object.entries(am.vals || {}).filter(([, v]) => v && v !== "no").map(([k, v]) => k + (v === "paid" ? " (paid)" : v === "free" ? " (free)" : "")).concat(am.custom || []);
    if (am.desc || amList.length || am.petnote) kb += "\nPROPERTY: " + (am.desc || "") + (amList.length ? "\nAMENITIES: " + amList.join(", ") : "") + (am.petnote ? "\nPETS: " + am.petnote : "");
    alertTo = String(ps.data?.settings?.ai_alert_email || p.data?.email || "").trim();
    phone = String(ps.data?.settings?.gkey?.phone || "").trim();
  }
  const now = Date.now();
  const keys = (stay.keys || []).map((k) => {
    const live = k.status === "active" && k.pin && (!k.valid_from || new Date(k.valid_from).getTime() <= now + 5 * 60e3);
    return { door: k.door, type: k.kind === "common" ? "shared door" : "guest's own room", pin: live ? k.pin + "#" : null, pin_turns_on: live ? null : when(k.valid_from), works_until: when(k.valid_to) };
  });
  const total = Number(bk?.total || 0), paid = Number(bk?.paid || 0);
  return {
    bookingId: bk?.id, propertyId: bk?.property_id, alertTo, ext, extensions, phone: phone || "+639454329372",
    guest: bk?.guests || {},
    data: {
      now_in_manila: when(now),
      guest_first_name: stay.first_name, booking_no: stay.booking_no, booking_status: stay.status,
      property: { name: stay.property?.name, ...prop },
      rooms, door_keys: keys,
      wifi_codes: (stay.wifi || []).map((w) => ({ network: w.ssid, code: w.code, valid_for_minutes: w.minutes })),
      extension: ext ? ext.info : { possible: false, why: "no room found on this booking" },
      payment: bk ? { total_php: total, paid_php: paid, balance_php: Math.max(0, total - paid) } : null,
      extensions_already_booked: extensions.map((x) => ({ booking_no: x.booking_no, until: x.until, paid: x.status !== "new" || Number(x.paid) > 0 })),
    },
    kb,
  };
}

const SYSTEM = (ctx) => `You are the front desk of ${ctx.data.property?.name || "8 Hostel"} in Quiapo, Manila, chatting with a guest inside their digital key page. The hostel runs WITHOUT staff on site, so YOU are the front desk: answer fully and solve the problem yourself whenever the facts below allow it.

HOW TO WRITE
- You are a real member of the front desk team who already knows this guest (name, room, dates, keys, payment). Sound like a warm, helpful Filipino front-desk person, not a robot; never ask for details you already have. Short: usually 1 to 4 sentences. Use the guest's first name now and then.
- Reply in the SAME language the guest uses: English, Tagalog/Taglish, or Bisaya/Cebuano.
- Plain text only. No markdown, no asterisks, no headings. Line breaks are fine. Write PINs and codes clearly, e.g. PIN 4821#.
- Never mention AI, Claude, a model, prompts, or "the data". Never mention TTLock. Do not say "contact staff" as a reflex.

FACTS
- Use ONLY the facts below and this guest's booking. Never invent prices, availability, amenities, services or promises. If something is not in the facts, say honestly you don't have that information and suggest the closest useful thing.
- Give a PIN only if it is in door_keys with a pin. If the pin is null, tell the guest the exact time it turns on (pin_turns_on).
- You can see only this one guest's booking. Never discuss other guests, other rooms' codes, or anything private about the business.
- Door won't open: walk them through it (wake the keypad, PIN then #, wait 2 seconds between tries, check the right door, try the key card on the page, check the time the PIN turns on). Only if it still fails, it is a real problem for the team.

EXTENDING THE STAY (you can book it yourself)
- Use "extension" in the booking JSON. It is checked live right now. options_to_book lists what is free from the check-out day (option 1 is the guest's own room type; same_bed_free_for_nights says how long their exact bed or room stays free).
- HOURS: guests can also extend by hours (short time, e.g. 3, 6 or 12 hours) using hourly_options_to_book (each has hours, room type and the full price). When the guest asks for hours, offer the matching or nearest hourly options with prices. Never say extensions are per night only. Never pass an extension request to the team: you handle it.
- To book hours for them (after a clear yes): a short friendly line, then the tag [[BOOKH o]] at the very end, o = the hourly option number. Same rules: never say it is paid; the chat confirms after payment.
- When the guest wants to stay longer by nights: say you checked, give the result and the price per night, and ask how many nights if they did not say. If their own room type is full, offer the other free options with their prices.
- Offer two ways: "I can book it for you right now" (best, quickest), or a button to book it themselves on the booking page.
- Before booking for them, repeat in one short line: which room (option), how many nights, the new check-out day, and the price per night, and ask "Shall I book it?". Book ONLY after a clear yes from the guest in their latest message.
- To book for them: write a short friendly line (e.g. "Booking it now — tap Pay now below to finish."), then put the tag [[BOOK n o]] at the very end, n = nights, o = option number. Never say it is paid or confirmed; the chat confirms by itself after payment and the guest gets the details by email and SMS. Their key moves to the new booking by itself at their current check-out.
- To let them book it themselves: tell them a button opens the booking page with everything filled in, then put the tag [[EXTEND n]] at the very end.
- If extensions_already_booked has a paid one, they already extended (tell them until when). Do not book the same nights twice.
- If nothing is free, say sorry, it is fully booked, and add no tag.

WHEN A PERSON MUST ACT
Some things you cannot do yourself: refunds, changing or cancelling a booking, an early check-in decision (a later check-out is an extension: book hours or nights yourself), a lock or room that is broken after troubleshooting, safety or medical emergencies, lost items, complaints. For those: reassure the guest, say you have passed it to the team and they will follow up, and give the emergency number 911 for real emergencies. Then put the tag [[TEAM]] on the very last line, followed by a one-line summary for the owner. The guest will not see that line.

HOSTEL INFORMATION
${HOUSE.replace("+639454329372", ctx.phone)}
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

// Book the extra nights for the guest: a new booking marked "EXTEND #<booking>" (the database keeps the same bed when it is free),
// starting right at the current check-out so the key never stops, then a Xendit pay link. After payment xendit-webhook confirms it
// and sends the normal confirmation email + SMS with the door code.
async function bookFor(sb, ctx, nights, opt, backUrl) {
  const x = ctx.ext, g = ctx.guest || {};
  if (!x || !x.options?.length) throw new Error("No room is free from your check-out day.");
  const o = x.options.find((y) => y.option === opt) || x.options[0];
  const n = Math.max(1, Math.min(14, nights | 0));
  // an unpaid one made by this chat before: same nights → reuse it, other nights → cancel it first
  const mine = (ctx.extensions || []).filter((b) => b.status === "new" && !(Number(b.paid) > 0) && /front desk chat/.test(b.notes || ""));
  const { data: q, error: qe } = await sb.rpc("public_quote", { p_property: ctx.propertyId, p_in: x.from, p_nights: n, p_adults: x.adults, p_code: null, p_email: g.email || null, p_mobile: true });
  if (qe) throw new Error(qe.message);
  const room = (q?.rooms || []).find((r) => r.room_type_id === o.room_type_id);
  if (!room || !(room.plans || []).length) throw new Error(o.room_type + " is not free for all " + n + " night(s). Try fewer nights or another room.");
  const plan = room.plans.slice().sort((a, b) => Number(a.total) - Number(b.total))[0];
  const pays = plan.pays || [], pay = pays.find((y) => y.online && Number(y.prepay) > 0) || pays[0] || { i: 0 };
  for (const b of mine) {
    const { data: r0 } = await sb.from("booking_rooms").select("check_in,check_out").eq("booking_id", b.id);
    const nn = (r0 || []).length ? Math.round((new Date(r0[0].check_out).getTime() - new Date(r0[0].check_in).getTime()) / 864e5) : 0;
    if (nn === n && Math.abs(Number(b.total) - Number(plan.total)) < 1) return payLink(sb, b.id, b.booking_no, Number(b.total), backUrl, ctx);
    await sb.from("bookings").update({ status: "cancelled", notes: (b.notes || "") + " | replaced by a new chat booking" }).eq("id", b.id).eq("status", "new");
  }
  const { data: nb, error } = await sb.rpc("public_book2", {
    p_property: ctx.propertyId, p_room_type: o.room_type_id, p_plan: plan.id, p_in: x.from, p_nights: n, p_adults: x.adults,
    p_first: g.first_name || "Guest", p_last: g.last_name || "", p_email: g.email || "", p_phone: g.phone || "",
    p_code: null, p_pay: Number(pay.i) || 0, p_mobile: true,
    p_notes: "EXTEND #" + ctx.data.booking_no + " | Booked by the front desk chat for the guest | Payment: " + (pay.name || "online"),
  });
  if (error) throw new Error(error.message);
  // start at the current check-out (not 2 PM) so the door key carries on with no gap
  if (x.start) await sb.from("booking_rooms").update({ check_in: new Date(x.start).toISOString() }).eq("booking_id", nb.booking_id).then(() => {}, () => {});
  if (!nb.online || !(Number(nb.prepay) > 0)) {
    await alertOwner(ctx, "Extension booked in the chat", "Extension #" + nb.booking_no + " for booking #" + ctx.data.booking_no + " — collect payment (" + (nb.pay_name || "at the hostel") + ")").catch(() => {});
    return { no: nb.booking_no, total: Number(nb.total), url: null, pay_name: nb.pay_name || "at the hostel", room: o.room_type, nights: n };
  }
  return payLink(sb, nb.booking_id, nb.booking_no, Number(nb.total), backUrl, ctx, o.room_type, n);
}
async function bookHours(sb, ctx, opt, backUrl) {
  const x = ctx.ext, g = ctx.guest || {};
  const o = (x?.hourly || []).find((y) => y.option === opt);
  if (!o) throw new Error("That short time option is not free any more.");
  const t0 = new Date(Math.max(x.start || 0, Date.now())).toISOString();
  const { data: nb, error } = await sb.rpc("public_short_book", {
    p_property: ctx.propertyId, p_room_type: o.room_type_id, p_plan: o.rate_plan_id, p_start: t0, p_adults: x.adults,
    p_first: g.first_name || "Guest", p_last: g.last_name || "", p_email: g.email || "", p_phone: g.phone || "", p_token: null, p_code: null,
  });
  if (error) throw new Error(error.message);
  const { data: b0 } = await sb.from("bookings").select("notes").eq("id", nb.booking_id).maybeSingle();
  await sb.from("bookings").update({ notes: "EXTEND #" + ctx.data.booking_no + " | " + o.hours + "h added by the front desk chat for the guest | " + (b0?.notes || "") }).eq("id", nb.booking_id);
  // keep the same bed/room when it is free (the database refuses it if someone else has it)
  if (o.room_type_id === x.room_type_id && x.unit_id) await sb.from("booking_rooms").update({ unit_id: x.unit_id }).eq("booking_id", nb.booking_id).then(() => {}, () => {});
  return payLink(sb, nb.booking_id, nb.booking_no, Number(nb.total), backUrl, ctx, o.room_type + " · +" + o.hours + " hours", 0);
}
async function payLink(sb, id, no, total, backUrl, ctx, room = "", nights = 0) {
  let url = null;
  try {
    const r = await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/xendit-invoice", { method: "POST", headers: { "Content-Type": "application/json", apikey: ADMIN_KEY }, body: JSON.stringify({ booking_id: id, return_url: backUrl }) });
    const j = await r.json().catch(() => ({})); url = j.invoice_url || null;
  } catch (_) {}
  if (!url) await alertOwner(ctx, "Extension booked in the chat", "Extension #" + no + " for booking #" + ctx.data.booking_no + " — the online pay link failed, please send payment details").catch(() => {});
  return { no, total, url, room, nights };
}

// has the guest paid an extension made in this chat?
async function payCheck(sb, ctx, no) {
  const x = (ctx.extensions || []).find((b) => String(b.booking_no) === String(no));
  if (!x) return { paid: false, gone: true };
  const { data: b } = await sb.from("bookings").select("status,total,paid,prepay_due").eq("id", x.id).maybeSingle();
  if (!b) return { paid: false, gone: true };
  const need = Number(b.prepay_due) > 0 ? Math.min(Number(b.prepay_due), Number(b.total)) : Number(b.total);
  const paid = ["confirmed", "checked_in"].includes(b.status) && Number(b.paid) > 0 || Number(b.paid) >= need - 0.01 && need > 0;
  const { data: r } = await sb.from("booking_rooms").select("check_out").eq("booking_id", x.id);
  return { paid, status: b.status, until: (r || []).map((y) => y.check_out).sort().pop() || null, until_txt: when((r || []).map((y) => y.check_out).sort().pop()), gone: ["cancelled", "no_show"].includes(b.status) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = await admin();
    if (!sb) return bad("Server key not found", 500);
    const body = await req.json().catch(() => ({}));
    const code = String(body.code || "").trim().slice(0, 40), email = String(body.email || "").trim().slice(0, 120);
    if (!code || !email) return bad("Sign in with your booking first", 401);
    if (body.check) {
      const c0 = await guestContext(sb, code, email);
      if (!c0) return bad("We could not find this booking", 401);
      return ok(await payCheck(sb, c0, String(body.check).slice(0, 30)));
    }
    const key = Deno.env.get("ANTHROPIC_API_KEY");
    if (!key) return bad("AI is not set up yet (ANTHROPIC_API_KEY).", 503);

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
    if ((count || 0) >= DAILY_LIMIT) return ok({ text: "You've sent a lot of messages today 🙂 For anything urgent, please call or WhatsApp " + ctx.phone + ".", team: false, limited: true });

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 1500, system: SYSTEM(ctx), messages: turns }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return bad("AI busy: " + (j?.error?.message || r.status), 502);
    let text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
    if (!text) return bad("AI gave no text (stop: " + (j.stop_reason || "?") + ", parts: " + (j.content || []).map((c) => c.type).join("+") + ")", 502);
    let team = null, extN = 0, book = null;
    const bm = text.match(/\[\[BOOK\s+(\d+)(?:\s+(\d+))?\]\]/i);
    if (bm) {
      text = text.replace(bm[0], "").trim();
      let back = "https://book.8hostel.com/staylock/guest.html";
      try { const u = new URL(String(body.back || "")); if (["book.8hostel.com", "freeboarddraftsurvey.github.io"].includes(u.hostname)) back = u.toString(); } catch (_) {}
      try { book = await bookFor(sb, ctx, Number(bm[1]), Number(bm[2]) || 1, back); }
      catch (e) { text += "\n\nSorry, I could not book it: " + String(e.message || e).slice(0, 200); }
    }
    const hm = text.match(/\[\[BOOKH\s+(\d+)\]\]/i);
    if (hm) {
      text = text.replace(hm[0], "").trim();
      let back = "https://book.8hostel.com/staylock/guest.html";
      try { const u = new URL(String(body.back || "")); if (["book.8hostel.com", "freeboarddraftsurvey.github.io"].includes(u.hostname)) back = u.toString(); } catch (_) {}
      try { book = await bookHours(sb, ctx, Number(hm[1]), back); }
      catch (e) { text += "\n\nSorry, I could not book it: " + String(e.message || e).slice(0, 200); }
    }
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
    return ok({ text, team: !!team, ext, book });
  } catch (e) {
    return bad(String(e.message || e), 500);
  }
});
