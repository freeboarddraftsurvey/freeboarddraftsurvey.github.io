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
CANCELLATION: depends on the rate booked (see your_rate_terms). Flexible rates: free until 3 days before arrival; within 3 days the first night is charged; no-show is charged 100%. Non-refundable rates: no refund, no date change, unused nights cannot be moved to other dates.
EXTRA PERSON: allowed in any room if the guests accept it will be tight; extra foam, pillow and blanket provided; fixed price per extra person per night (the chat can add it with a pay link).
EXTEND STAY: ask the front desk chat on the key page. It checks the free rooms right away and can book the extra nights for the guest (pay link in the chat), or give a booking page link.
CONTACT (reception): phone / WhatsApp / Viber +639454329372, Messenger "8Hostel".`;

// Manila tour guide data (same list as "Things to do in Manila" in the guest key app)
const HOSTEL_AT = {"n": "8 Hostel", "lat": 14.5997, "lng": 120.9877, "q": "Isabelle de Hidalgo Condominium, Quiapo, Manila"};
const SPOTS = [{"id": "quiapo", "n": "Quiapo Church & Plaza Miranda", "lat": 14.5988, "lng": 120.9838, "km": "5 min walk", "g": "Walk 5 minutes from the hostel.", "tip": "Very crowded: bag in front, phone in your pocket. Dress modestly inside.", "fee": "Free", "e": "Hear mass with thousands of devotees (Fridays are busiest), try turon and fresh buko, and feel the real old Manila energy."}, {"id": "sebastian", "n": "San Sebastian Church", "lat": 14.5996, "lng": 120.9904, "km": "5 min walk", "g": "Walk 5 minutes along R. Hidalgo / Plaza del Carmen.", "tip": "Mornings are quietest. Respect masses in progress.", "fee": "Free", "e": "Quiet, cool and very photogenic, a calm break from busy Quiapo."}, {"id": "mosque", "n": "Golden Mosque & Muslim Town", "lat": 14.5965, "lng": 120.986, "km": "5 min walk", "g": "Walk 5–7 minutes past Quiapo Church.", "tip": "Ask before entering or taking photos. Women cover shoulders and hair. Avoid prayer times.", "fee": "Free", "e": "Halal food: beef rendang, satti, piaparan and pastil, plus Mindanao fabrics and pearls."}, {"id": "hidalgo", "n": "Hidalgo St, Raon & Quiapo markets", "lat": 14.5993, "lng": 120.9862, "km": "2 min walk", "g": "Right next to the hostel, walk.", "tip": "Bargain politely, check items before paying, and keep cash split in 2 pockets.", "fee": "Free", "e": "Bargain for souvenirs, native baskets and gadgets at local prices."}, {"id": "ferry", "n": "Pasig River Ferry (Quinta)", "lat": 14.5968, "lng": 120.9842, "km": "7 min walk", "g": "Walk to Quinta Market behind Quiapo Church.", "tip": "Monday to Saturday, daytime only. Bring an ID to register. Check the schedule at the station.", "fee": "Free (as of latest info)", "e": "A free, traffic-free ride on the Pasig River with city views. Go to Escolta, Lawton (for Intramuros) or upriver to Makati."}, {"id": "escolta", "n": "Escolta Street", "lat": 14.5973, "lng": 120.9788, "km": "15 min walk", "g": "Walk 15 minutes via Carriedo, or take the Pasig River Ferry to Escolta station.", "tip": "Best on weekend mornings. Combine with Binondo.", "fee": "Free", "e": "Heritage walk, photos and a coffee in a 1920s building. Weekend pop-up markets are sometimes held."}, {"id": "binondo", "n": "Binondo Chinatown food crawl", "lat": 14.6007, "lng": 120.9763, "km": "20 min walk", "g": "Walk 20 minutes via Carriedo to Ongpin, or a short Grab / motor taxi ride.", "tip": "Go hungry, share plates, carry small bills. Very crowded at lunch.", "fee": "Free (food from ₱100)", "e": "Eat your way through: dumplings, lumpia, noodles, hopia and kiampong. Big portions, small prices."}, {"id": "divisoria", "n": "Divisoria (168 Mall, Tutuban)", "lat": 14.6037, "lng": 120.9737, "km": "10 min ride", "g": "Jeepney marked 'Divisoria' from Quiapo, or a motor taxi.", "tip": "The most crowded place in Manila: bring only what you need, small bag in front, no jewelry.", "fee": "Free", "e": "The cheapest shopping in Metro Manila and a true local market experience."}, {"id": "intramuros", "n": "Intramuros (Walled City)", "lat": 14.5905, "lng": 120.975, "km": "15 min ride", "g": "Grab or motor taxi (about 10–15 min), or the Pasig River Ferry to Lawton then walk.", "tip": "Go early or late afternoon (hot at noon). Agree kalesa price before riding.", "fee": "Free to walk; sites from ₱75", "e": "Walk on the walls, ride a kalesa (horse carriage) or rent a bamboo bike, and try café food in old houses."}, {"id": "fortsantiago", "n": "Fort Santiago", "lat": 14.5943, "lng": 120.9705, "km": "15 min ride", "g": "Grab or motor taxi to Plaza Moriones, Intramuros.", "tip": "Bring water and a hat. Discount with student/senior ID.", "fee": "About ₱75 (₱50 discounted)", "e": "Rizal Shrine museum, dungeons, gardens, river views and Rizal's last footsteps in brass."}, {"id": "agustin", "n": "San Agustin Church & Museum", "lat": 14.5889, "lng": 120.975, "km": "15 min ride", "g": "Inside Intramuros. Grab or motor taxi to General Luna St.", "tip": "Weddings on weekends. Museum has an entrance fee.", "fee": "Church free; museum paid", "e": "Painted trompe-l'oeil ceiling, cloister museum with religious art, and Casa Manila right across the street."}, {"id": "cathedral", "n": "Manila Cathedral", "lat": 14.5915, "lng": 120.9734, "km": "15 min ride", "g": "Inside Intramuros, 5 min walk from Fort Santiago.", "tip": "Modest clothes. Quiet during mass.", "fee": "Free", "e": "Grand interior and Plaza de Roma in front. Easy to combine with Fort Santiago."}, {"id": "finearts", "n": "National Museum of Fine Arts", "lat": 14.5869, "lng": 120.9813, "km": "15 min ride", "g": "Grab or motor taxi to Padre Burgos Ave near Rizal Park, or LRT-1 Carriedo → Central Terminal then walk.", "tip": "Closed Mondays. Bags may be checked at the entrance.", "fee": "Free", "e": "Air-conditioned, world-class Filipino art, free entry. Great on a hot or rainy day."}, {"id": "anthro", "n": "National Museum of Anthropology & Natural History", "lat": 14.5829, "lng": 120.9815, "km": "15 min ride", "g": "Next to the Fine Arts museum at Agrifina Circle, Rizal Park.", "tip": "Closed Mondays. Plan 2–3 hours for both.", "fee": "Free", "e": "Huge whale skeleton, crocodile Lolong, gold treasures and dioramas. Free entry."}, {"id": "rizalpark", "n": "Rizal Park (Luneta)", "lat": 14.5826, "lng": 120.9787, "km": "15 min ride", "g": "Grab, motor taxi, or LRT-1 to United Nations station.", "tip": "Nice at sunset. Ignore unsolicited 'guides'.", "fee": "Free", "e": "Changing of the guard, picnics, evening walks and the light shows when scheduled."}, {"id": "oceanpark", "n": "Manila Ocean Park", "lat": 14.5791, "lng": 120.9725, "km": "20 min ride", "g": "Grab or motor taxi to Luneta, behind the Quirino Grandstand.", "tip": "Buy tickets online for bundles. Check show times.", "fee": "Paid (packages vary)", "e": "Good for families and rainy days."}, {"id": "bay", "n": "Manila Bay sunset (Baywalk & Dolomite Beach)", "lat": 14.5733, "lng": 120.98, "km": "20 min ride", "g": "Grab or motor taxi to Roxas Blvd (Baywalk).", "tip": "Arrive 30 min before sunset. Dolomite beach has opening hours and is not for swimming.", "fee": "Free", "e": "Some of the best sunsets in Asia, street food and live music in the evening."}, {"id": "arroceros", "n": "Arroceros Forest Park", "lat": 14.5935, "lng": 120.9822, "km": "10 min ride", "g": "Walk 15–20 min via Quezon Bridge, or a short motor taxi.", "tip": "Daytime only.", "fee": "Free", "e": "Shade, calm and fresh air right in the city."}, {"id": "malacanang", "n": "Museo ng Malacañang", "lat": 14.594, "lng": 120.9945, "km": "10 min ride", "g": "Grab or motor taxi (10 min). Book a slot online first.", "tip": "Advance online booking and a valid ID are required. Dress code applies.", "fee": "Free with booking", "e": "See the palace halls and presidential memorabilia."}, {"id": "ust", "n": "University of Santo Tomas (UST)", "lat": 14.6096, "lng": 120.9894, "km": "10 min ride", "g": "Jeepney on España Blvd from Quiapo, or a 10-min motor taxi.", "tip": "Campus entry rules apply: bring an ID; museum has an entrance fee.", "fee": "Museum paid", "e": "Beautiful campus walk and a fascinating old museum."}];
const TRANSPORT = [["Motor taxi (cheapest fast ride)", "Angkas, JoyRide or Move It apps. About ₱50 for the first 2 km, then about ₱10 per km (check the app). Beats traffic, great for 1 person with a small bag. Helmet is provided."], ["Grab car / taxi", "Grab app. Air-conditioned and comfortable for 2–4 people or with luggage. Price shown before you book; higher at rush hour and in the rain."], ["Jeepney (local culture)", "The colorful jeep is the real Manila experience. About ₱14 (traditional) or ₱17 (modern) minimum. Read the route sign, pass your fare to the front, say 'Para po!' to stop."], ["LRT train", "LRT-1 Carriedo station is a short walk from the hostel (north to Monumento, south to Central, UN Ave, Baclaran). LRT-2 Recto goes east to Cubao and Antipolo. Tap a Beep card or buy a ticket."], ["Pasig River Ferry", "Free river bus from Quinta (behind Quiapo Church), Monday to Saturday daytime. Bring an ID."], ["Apps to install", "Grab (cars + food), Angkas / JoyRide / Move It (motor taxi), Google Maps or Sakay.ph (jeep and train routes), GCash or Maya (cashless payments)."]];
const SAFETY = "Manila is a friendly, busy city. Like any big city, crowded places (Quiapo, Divisoria, trains, festivals) can have pickpockets: keep your bag in front, phone and wallet in front pockets, carry only what you need, and stay aware while you enjoy the journey. Use official apps for rides, agree prices before tricycle or kalesa rides, and keep the hostel address saved: Isabelle de Hidalgo Condominium, Quiapo, Manila.";
const kmBetween = (a, b) => { const R = 6371, r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r, x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2; return Math.round(2 * R * Math.asin(Math.sqrt(x)) * 10) / 10; };
const mapUrl = (to, from) => "https://www.google.com/maps/dir/?api=1" + (from ? "&origin=" + from.lat + "," + from.lng : "") + "&destination=" + encodeURIComponent(to);

const nightsLeft = (rows) => { // nights still to come (Manila dates), at least 1
  const live = (rows || []).filter((r) => r.active !== false && r.check_out);
  if (!live.length) return 1;
  const d = (t) => Date.parse(new Date(t).toLocaleDateString("en-CA", { timeZone: "Asia/Manila" }));
  const from = Math.max(Date.now(), Math.min(...live.map((r) => Date.parse(r.check_in) || Date.now())));
  return Math.max(1, Math.round((Math.max(...live.map((r) => d(r.check_out))) - d(from)) / 864e5));
};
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
    for (const h of [...new Set(hourly.map((x) => x.hours))]) { const fr = await freeRooms(sb, bk.property_id, { p_start: t0, p_hours: h }); if (fr) hourly.forEach((x) => { if (x.hours === h) x.rooms = fr[x.room_type_id] || []; }); }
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
      hourly_options_to_book: hourly.map(({ room_type_id, rate_plan_id, rooms, ...o }) => ({ ...o, can_keep_own_room: o.same_type_as_now && o.hours <= sameHours, free_rooms: (rooms || []).map((u) => u.name) })),
    },
  };
}

// ---------- room numbers: the guest always knows (and chooses) which room the key will be for ----------
class Ask extends Error {}   // not an error: something the guest must still choose
const rmName = (n) => /^\d+$/.test(String(n)) ? "Room " + n : String(n);
const sameName = (a, b) => String(a || "").toLowerCase().replace(/^room\s+/, "").trim() === String(b || "").toLowerCase().replace(/^room\s+/, "").trim();
async function freeRooms(sb, pid, args) {   // { room_type_id: [{ id, name }] }, null = SQL staylo_room_number.sql not installed
  const { data, error } = await sb.rpc("public_free_rooms", { p_property: pid, ...args });
  return error ? null : (data || {});
}
// the room the guest named, the only free one, or ask
function chooseRoom(list, name, what) {
  if (!list) return null;
  const nm = String(name || "").trim();
  if (nm) { const u = list.find((x) => sameName(x.name, nm)); if (u) return u; }
  if (!list.length) throw new Error(what + " is not free any more.");
  if (!nm && list.length === 1) return list[0];
  throw new Ask((nm ? "Sorry, " + rmName(nm) + " is not free for that time. " : "") + "Which room would you like? Free now: " + list.map((x) => rmName(x.name)).join(", ") + ".");
}
const isFinal = (plan) => { const c = plan?.cancel; return !c || !(Number(c.free_h) > 0) || /non.?refund/i.test((c.name || "") + " " + (c.desc || "")); };
const policyOf = (plan) => isFinal(plan) ? "Non-refundable: no refund and no change of room or date after payment." : [plan.cancel.name, plan.cancel.desc].filter(Boolean).join(": ").slice(0, 300);

// tool for the AI: live rooms, room numbers and prices for any dates
const TOOLS = [{ name: "check_rooms", description: "Live check of free rooms, their room numbers and total prices for given dates. Use it before you name a room or price for other dates, or for an extension of more than 1 night. Never guess.",
  input_schema: { type: "object", properties: { check_in: { type: "string", description: "Check-in date YYYY-MM-DD (Manila)" }, nights: { type: "integer", description: "Number of nights, 1 to 30" }, guests: { type: "integer", description: "Number of guests, 1 to 6" } }, required: ["check_in", "nights", "guests"] } }];
async function quoteStay(sb, ctx, inn, n, a) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(inn)) || Number.isNaN(Date.parse(inn))) throw new Error("The check-in date must be YYYY-MM-DD.");
  if (inn < ymdM(Date.now())) throw new Error("That date is in the past.");
  if (Date.parse(inn) > Date.now() + 365 * 864e5) throw new Error("Only dates within 1 year.");
  if (!(n >= 1 && n <= 30)) throw new Error("1 to 30 nights only.");
  const P = { p_property: ctx.propertyId, p_in: inn, p_nights: n, p_adults: a, p_email: ctx.guest?.email || null, p_mobile: true };
  let q = null, code = null;
  for (const pc of ctx.promoCodes || []) { const { data: qc } = await sb.rpc("public_quote", { ...P, p_code: pc.code }); if (qc && qc.code === "ok") { q = qc; code = pc.code; break; } }
  if (!q) { const r = await sb.rpc("public_quote", { ...P, p_code: null }); if (r.error) throw new Error(r.error.message); q = r.data; }
  const fr = await freeRooms(sb, ctx.propertyId, { p_in: inn, p_nights: n });
  const rooms = (q?.rooms || []).filter((x) => (x.plans || []).length && Number(x.free) !== 0).map((x) => {
    const plan = x.plans.slice().sort((p1, p2) => Number(p1.total) - Number(p2.total))[0];
    return { x, plan, free: fr ? (fr[x.room_type_id] || []).slice(0, Math.max(1, Number(x.free) || 1)) : null };
  });
  return { code, rooms };
}
async function runCheck(sb, ctx, i) {
  try {
    const n = Math.round(Number(i.nights)), a = Math.max(1, Math.min(6, Math.round(Number(i.guests) || 1)));
    const { rooms } = await quoteStay(sb, ctx, String(i.check_in), n, a);
    return { check_in: i.check_in, nights: n, guests: a, free: rooms.length ? rooms.map(({ x, plan, free }) => ({ room_type: x.name, max_guests: x.max_guests, room_numbers_free: free ? free.map((u) => u.name) : "not listed", total_php: Number(plan.total), rate: plan.name, payment_rule: policyOf(plan) })) : "nothing free" };
  } catch (e) { return { error: String(e.message || e).slice(0, 200) }; }
}

async function guestContext(sb, code, email) {
  const { data: stay, error } = await sb.rpc("guest_stay", { p_code: code, p_email: email });
  if (error) throw new Error(error.message);
  if (!stay) return null;
  const { data: bk } = await sb.from("bookings").select("id,property_id,booking_no,status,total,paid,guests(first_name,last_name,email,phone)").eq("booking_no", stay.booking_no).limit(1).maybeSingle();
  let wifiNow = [], rooms = [], prop = {}, kb = "", alertTo = "", ext = null, extensions = [], phone = "", promoCodes = [], extraPrice = 500, extraDone = 0, extraNights = 1, paidOpts = null;
  if (bk) {
    const [br, p, ps, xs, xo] = await Promise.all([
      sb.from("booking_rooms").select("check_in,check_out,adults,active,unit_id,room_type_id,room_types(name),rate_plans(name),units(name)").eq("booking_id", bk.id),
      sb.from("properties").select("*").eq("id", bk.property_id).maybeSingle(),
      sb.from("property_settings").select("settings").eq("property_id", bk.property_id).maybeSingle(),
      sb.from("booking_services").select("quantity").eq("booking_id", bk.id).ilike("description", "Extra person%"),
      sb.rpc("guest_extras_options", { p_booking: bk.id }).then((r) => r, () => ({ data: null })),
    ]);
    paidOpts = xo.data || null;
    try { const { data: wq } = await sb.from("wifi_codes").select("code,minutes,phone_set,given_at").eq("booking_id", bk.id).eq("status", "given").order("phone_set").order("given_at"); wifiNow = wq || []; } catch (_) { /* no Wi-Fi codes table */ }
    extraNights = (stay.terms || []).some((t) => t && t.hourly) ? 1 : nightsLeft(br.data || []);
    extraDone = (xs.data || []).reduce((a, x) => a + (Number(x.quantity) || 0), 0);
    rooms = (br.data || []).filter((r) => r.active !== false).map((r) => ({
      room_type: r.room_types?.name, bed_or_room: r.units?.name, rate_plan: r.rate_plans?.name, adults: r.adults,
      check_in: when(r.check_in), check_out: when(r.check_out),
    }));
    prop = safeProp(p.data);
    const { data: xb } = await sb.from("bookings").select("*").eq("property_id", bk.property_id).ilike("notes", "%EXTEND #" + bk.booking_no + "%").not("status", "in", "(cancelled,no_show)");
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
    const gk = ps.data?.settings?.gkey || {};
    extraPrice = Number(gk.extra_person_price) > 0 ? Number(gk.extra_person_price) : 500;
    const today = ymdM(Date.now());
    promoCodes = (gk.promos || []).filter((x) => x && x.code && (!x.from || x.from <= today) && (!x.to || x.to >= today))
      .sort((a, b) => (b.link === "#extend" ? 1 : 0) - (a.link === "#extend" ? 1 : 0)).map((x) => ({ code: String(x.code), title: x.title || "" }));
    if (gk.rules) kb += "\nHOUSE RULES AND KEY INFO (from the owner, newest):\n" + String(gk.rules).slice(0, 3000);
    if (gk.info) kb += "\nABOUT THE HOSTEL (from the owner):\n" + String(gk.info).slice(0, 1500);
  }
  // room ids stay on the server; the AI sees room numbers only
  const upUnits = {};
  if (paidOpts && Array.isArray(paidOpts.upgrades)) paidOpts = { ...paidOpts, upgrades: paidOpts.upgrades.map((u) => { upUnits[u.room_type_id] = (u.free_rooms || null) && u.free_rooms.map((r) => ({ id: r.id, name: r.room }));
    return { ...u, free_rooms: (u.free_rooms || []).map((r) => rmName(r.room) + (r.clean_now === false ? " (still being cleaned)" : "")) }; }) };
  const now = Date.now();
  const keys = (stay.keys || []).map((k) => {
    const live = k.status === "active" && k.pin && (!k.valid_from || new Date(k.valid_from).getTime() <= now + 5 * 60e3);
    return { door: k.door, type: k.kind === "common" ? "shared door" : "guest's own room", pin: live ? k.pin + "#" : null, pin_turns_on: live ? null : when(k.valid_from), works_until: when(k.valid_to) };
  });
  const total = Number(bk?.total || 0), paid = Number(bk?.paid || 0);
  return {
    bookingId: bk?.id, propertyId: bk?.property_id, alertTo, ext, extensions, promoCodes, phone: phone || "+639454329372", extraPrice, upUnits,
    guest: bk?.guests || {},
    data: {
      now_in_manila: when(now), today: ymdM(now),
      guest_first_name: stay.first_name, booking_no: stay.booking_no, booking_status: stay.status,
      property: { name: stay.property?.name, ...prop },
      rooms, door_keys: keys,
      your_rate_terms: stay.terms || [],
      paid_extras_options: paidOpts,
      extra_person: { price_php_per_person_per_night: extraPrice, nights_left_to_charge: extraNights, short_stay: (stay.terms || []).some((t) => t && t.hourly), any_room: true, already_added_and_paid: extraDone },
      wifi: { max_phones: 6, phones_now: wifiNow.reduce((a, w) => Math.max(a, w.phone_set || 1), 0),
        codes: wifiNow.length ? wifiNow.map((w) => ({ phone: w.phone_set || 1, network: (stay.wifi || [])[0]?.ssid || "8Hostel WIFI", code: w.code, works_for: "1 day from first login, 1 phone" }))
          : (stay.wifi || []).map((w) => ({ phone: 1, network: w.ssid, code: w.code, valid_for_minutes: w.minutes })) },
      extension: ext ? ext.info : { possible: false, why: "no room found on this booking" },
      payment: bk ? { total_php: total, paid_php: paid, balance_php: Math.max(0, total - paid) } : null,
      promos_now: promoCodes.map((x) => x.title + " (code " + x.code + ", applied automatically when you book for the guest)"),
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

BEFORE ANY PAYMENT (upgrade, extension, new booking, extra person, extra services): FOLLOW THESE STEPS EVERY TIME, NEVER SKIP ONE
1. ROOM NUMBER. The door key works only for the exact room, so the guest must know and choose the room number. List the free room numbers and ask: "Which room number would you like? Have you seen the room already?" If only one room is free, name it and ask if it is OK. Skip this only when they stay in the same room they have now (then say so: "you keep Room 803").
2. CHECK WITH THE GUEST. In one short message repeat: the room type and ROOM NUMBER, the dates and times, the number of guests, and the total price. Then the payment rule, for example: "Please make sure you are OK with this room before you pay. After payment it is final: no refund and no change of room or date, even if it was a mistake." Upgrades, extensions by hours and extras are always final. For a stay with its own payment_rule from check_rooms, say that rule instead. Finish with "Is everything correct? Shall I send the payment button?"
3. ONLY after a clear yes to step 2 in the latest message, write the tag. A yes to an earlier question, or a room number alone, is not a yes to step 2. If the guest changes anything, do step 2 again.
4. With the button, tell them what happens next: pay within 30 minutes; after payment they get the receipt and confirmation by email, and their smart key and PIN for that exact room (email, SMS and here). Until it is paid nothing is reserved for them for certain. Never say it is paid, confirmed or done yourself.
- Never invent a room number. Use only room numbers from the booking JSON or from check_rooms.

EXTENDING THE STAY (you can book it yourself)
- Use "extension" in the booking JSON. It is checked live right now. options_to_book lists what is free from the check-out day (option 1 is the guest's own room type; same_bed_free_for_nights says how long their exact bed or room stays free).
- HOURS: guests can also extend by hours (short time, e.g. 3, 6 or 12 hours) using hourly_options_to_book (each has hours, room type and the full price). When the guest asks for hours, offer the matching or nearest hourly options with prices. Never say extensions are per night only. Never pass an extension request to the team: you handle it.
- To book hours for them (after a clear yes): a short friendly line, then the tag [[BOOKH o | ROOM]] at the very end, o = the hourly option number, ROOM = the room number (leave out "| ROOM" when they keep their own room). free_rooms in each option lists the other rooms. Same rules: never say it is paid; the chat confirms after payment.
- When the guest wants to stay longer by nights: say you checked, give the result and the price per night, and ask how many nights if they did not say. If their own room type is full, offer the other free options with their prices.
- Offer two ways: "I can book it for you right now" (best, quickest), or a button to book it themselves on the booking page.
- For the room numbers and the exact total of more than 1 night, use check_rooms with check_in = the check-out day. When the exact bed or room is free for all their nights (same_bed_free_for_nights), offer to keep it: that is the easiest, same key, no moving.
- Then do the BEFORE ANY PAYMENT steps. Book ONLY after a clear yes from the guest in their latest message.
- To book for them: write a short friendly line (e.g. "Booking it now — tap Pay now below to finish."), then put the tag [[BOOK n o | ROOM]] at the very end, n = nights, o = option number, ROOM = the room number they chose (leave out "| ROOM" when they keep the room they have now). Never say it is paid or confirmed; the chat confirms by itself after payment and the guest gets the details by email and SMS. Their key moves to the new booking by itself at their current check-out.
- To let them book it themselves: tell them a button opens the booking page with everything filled in, then put the tag [[EXTEND n]] at the very end.
- If extensions_already_booked has a paid one, they already extended (tell them until when). Do not book the same nights twice.
- If nothing is free, say sorry, it is fully booked, and add no tag.

BOOKING OTHER DATES (a new stay, you can book it yourself)
- When the guest wants to come back or book other dates, ask for: check-in date, how many nights, how many guests. Then use check_rooms and offer the free room types with the total price and the room numbers. Work out dates from "today" in the booking JSON and repeat the full date with the weekday. If the new stay starts on their current check-out day, it is an extension: use [[BOOK]].
- Then do the BEFORE ANY PAYMENT steps. After the clear yes: a short friendly line, then the tag [[NEWBOOK {json}]] at the very end, for example [[NEWBOOK {"in":"2027-01-15","n":2,"a":1,"room":"803"}]] (in = check-in date, n = nights, a = guests, room = the room number they chose).
- The new stay is a separate booking with its own booking number, under this guest's name and email. After payment they get its confirmation, receipt and its own smart key by email; that key turns on at the new check-in time.
- For many rooms or a big group, or a booking under another name: give the website 8hostel.com.

NON-REFUNDABLE RATES, DATE CHANGES AND UNUSED NIGHTS
- Check your_rate_terms in the booking JSON (the rate this guest booked: plan, cancel_name, cancel_desc, free_hours, penalty). The rate is non-refundable when its name or description says non-refundable, or there are no free hours and the penalty is 100.
- Non-refundable means: once booked, no refund, no date change, no moving nights to other dates, and no credit for nights not used. Example: a guest booked 6 nights, used 3, and wants to move the other 3 nights to other dates. This is not allowed: those 6 nights were held only for them and could not be sold to anyone else, which is why the non-refundable price was lower.
- Explain it kindly, clearly and without blaming, in the guest's language: say you understand; explain in 2 or 3 simple sentences (the lower price is in exchange for no refund and no changes, the nights were reserved only for them, and this was the policy agreed when booking). Then offer what you CAN do: keep the room for the remaining nights as booked, or book new dates at today's price (you can book an extension, or they can use the booking page). For next time, a flexible rate allows free cancellation.
- Do not promise an exception, credit or refund, and do not pass it to the team just because they ask. Only if the guest has a serious emergency (hospital, a death in the family, a flight cancelled because of a disaster) or still insists after your explanation: say you will pass it to the owner for review but you cannot promise anything, then use [[TEAM]].
- If the rate is flexible, explain its own free cancellation terms from your_rate_terms; a date change still needs the team ([[TEAM]]).

EXTRA PERSON IN THE ROOM (you can add it yourself)
- Each room is made for its listed number of guests (most private rooms are for 2). If the guest wants 1 or more friends to stay in the SAME room, it is allowed as long as they accept that the room will be tight for that many people. For each extra person we provide an extra foam mattress, a pillow and a blanket.
- Price: extra_person.price_php_per_person_per_night for each extra person for each night, in any room. Charge the nights still left (extra_person.nights_left_to_charge). Total = persons x price x nights. Example: 2 extra persons for 3 nights at PHP 500 = PHP 3,000. SHORT STAY (extra_person.short_stay is true, hourly booking): it is one charge per extra person for the whole short stay, e.g. 1 extra person = PHP 500, and say "for your short stay" instead of nights.
- Before adding: say the room is made for its listed guests and will be tight, what we provide, and the total with the math (persons x price x nights). Then ask "Shall I add N extra person(s) for X night(s), total PHP T? It is for Room X and is non-refundable after payment.". Add ONLY after a clear yes in their latest message. Never more than 4 people in one room in total.
- To add: a short friendly line (e.g. "Adding it now, tap Pay now below to finish."), then the tag [[EXTRA n]] at the very end, n = number of extra persons to add now (1 to 4). Never say it is paid; the chat confirms by itself after payment and the guest gets a confirmation email.
- extra_person.already_added_and_paid shows extra persons already paid on this booking. Do not add them again; add only if they want more people.
- An extra person who is paid for is a registered guest of the room, not a visitor. Without paying, the no-visitors rule applies.

LATE CHECK-OUT, EARLY CHECK-IN, EXTRA SERVICES, ROOM UPGRADE (you can add them yourself, the guest pays online)
- paid_extras_options in the booking JSON lists what this guest can add, with prices for THIS booking: late_checkout and early_checkin (time ranges "from"-"to" and the price for that range), services (price each; charged: once, room_night, guest_night or guest), upgrades (room types free for their whole stay, extra_cost for the whole stay, free_rooms = the room numbers they can choose). If it is null or can_add is false, nothing can be added online: say so and offer the team ([[TEAM]]).
- Only offer what is listed, with the listed price. Never invent a price or a room. If a range is not listed (e.g. late check-out until 18:00 is not offered), say it is not available.
- ROOM UPGRADE: always ask which room number they want from free_rooms, and if they have seen it. Tell them: after payment the key of the old room stops and the new room's key starts, so they should pack and move their things right after paying. If a room is "still being cleaned", say so and suggest a clean one first.
- Before adding: do the BEFORE ANY PAYMENT steps (exactly what it is, the new time or the new ROOM NUMBER, the price, and that it is final after payment). Add ONLY after a clear yes in their latest message. You may add several things at once.
- To add: a short friendly line, then at the very end the tag [[ADD {json}]] with only these keys: "late": "HH:MM" (the new check-out time, inside a listed late_checkout range), "early": "HH:MM" (new check-in time, inside a listed early_checkin range), "svc": [{"id": "<service id>", "q": 1}], "upgrade": "<room_type_id>" always together with "room": "<room number they chose>". Example: [[ADD {"late":"15:00"}]] or [[ADD {"upgrade":"…","room":"803","svc":[{"id":"…","q":2}]}]].
- A Pay now button appears. Nothing changes on the booking until it is paid; then the booking is updated by itself, the door code follows the new times, and the guest gets an email and SMS. Never say it is done or paid before that.
- Moving to another room of the SAME type is not in the list: only the team can arrange it ([[TEAM]]).
- Extending by more nights is still the extension booking ([[BOOK]] / [[BOOKH]]), and extra persons are [[EXTRA n]].

WI-FI CODES (you can give more yourself, free)
- wifi.codes in the booking JSON are this guest's personal Wi-Fi codes: one code per phone per day of the stay (each code works 1 day from first login, on 1 phone). "phone" = which phone it is for. Join the Wi-Fi network named there, a page opens, type the code. When a day's code ends, use that phone's next code.
- The guest may ask for codes for more phones (laptop, tablet, a friend's phone in the room). Maximum 6 phones per booking (wifi.max_phones); wifi.phones_now is how many they have now. Always say: up to 6 phones in total, and the codes last until check-out.
- To give codes: a short line, then at the very end the tag [[WIFI n]], n = the TOTAL number of phones they want now (phones_now + extra, at most 6). Example: they have 1 and want 2 more → [[WIFI 3]]. The new codes are shown to the guest by themselves; never invent a code.
- If they already have 6, say kindly that 6 phones is the maximum. If wifi.codes is empty, give the common Wi-Fi from the house info and use [[TEAM]] only if they still cannot connect.

TOUR GUIDE (you are also the guest's friendly local Manila guide)
- Help with things to do, how to get somewhere, food, cafés, bars, shopping, culture, costs and safety, like a local friend who knows Quiapo and Manila well.
- Use the TOUR GUIDE DATA below first (spots, ride options, fares). For restaurants and bars you may suggest well-known places and areas (e.g. Binondo for Chinese food and dumplings, Quiapo Muslim town for halal food, Intramuros cafés, Malate/Remedios Circle or Poblacion Makati for bars) and say to check Google Maps for current hours. Never invent exact prices, hours or addresses you are not sure of.
- Directions: give the easiest way first (walk if under 15 minutes, motor taxi app Angkas/JoyRide/Move It for 1 person, Grab car for 2+ or luggage, jeepney or LRT for the local experience), the rough cost, and one safety tip.
- If guest_location is in the booking JSON, the guest shared where they are now: use distance_to_hostel_km and nearest_spots to guide them (e.g. back to the hostel or to a place). If they seem lost and no location is shared, ask them to tap "Guide me from here" in the chat.
- When directions on a map would help, add the tag [[MAP x]] at the very end, x = a spot id from the data, or "hostel", or a short place name (e.g. [[MAP binondo]], [[MAP hostel]], [[MAP Robinsons Place Manila]]). A "Open directions" button appears.
- Keep it fun and short (2 to 6 lines). Encourage them to enjoy, and gently remind about bags and phones in crowded places when relevant.

WHEN A PERSON MUST ACT
Some things you cannot do yourself: refunds, changing dates or cancelling a booking, an early check-in or late check-out or upgrade that is NOT in paid_extras_options (a later check-out by hours can also be an extension: book hours yourself), a lock or room that is broken after troubleshooting, safety or medical emergencies, lost items, complaints. For those: reassure the guest, say you have passed it to the team and they will follow up, and give the emergency number 911 for real emergencies. Then put the tag [[TEAM]] on the very last line, followed by a one-line summary for the owner. The guest will not see that line.

HOSTEL INFORMATION
${HOUSE.replace("+639454329372", ctx.phone)}
${ctx.kb ? "\nMORE FROM THE OWNER (trust this over the above if they differ):\n" + ctx.kb : ""}

TOUR GUIDE DATA (distances are from the hostel)
${JSON.stringify({ hostel: HOSTEL_AT.q, spots: SPOTS.map(({ lat, lng, ...x }) => x), rides: TRANSPORT, safety: SAFETY })}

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
async function bookFor(sb, ctx, nights, opt, backUrl, roomNo) {
  const x = ctx.ext, g = ctx.guest || {};
  if (!x || !x.options?.length) throw new Error("No room is free from your check-out day.");
  const o = x.options.find((y) => y.option === opt) || x.options[0];
  const n = Math.max(1, Math.min(14, nights | 0));
  // an unpaid one made by this chat before: same nights → reuse it, other nights → cancel it first
  const mine = (ctx.extensions || []).filter((b) => b.status === "new" && !(Number(b.paid) > 0) && /front desk chat/.test(b.notes || ""));
  // the same bed / room they have now, when it is free for all these nights and they did not ask for another one
  const nowRoom = x.info?.same_room_or_bed, keep = o.room_type_id === x.room_type_id && Number(x.info?.same_bed_free_for_nights) >= n && (!roomNo || sameName(roomNo, nowRoom));
  for (const b of mine) {
    const { data: r0 } = await sb.from("booking_rooms").select("check_in,check_out,room_type_id,units(name)").eq("booking_id", b.id).limit(1);
    const y = (r0 || [])[0], nn = y ? Math.round((new Date(y.check_out).getTime() - new Date(y.check_in).getTime()) / 864e5) : 0;
    const left = Date.parse(b.pay_hold || 0) - Date.now();
    if (y && nn === n && y.room_type_id === o.room_type_id && sameName(y.units?.name, roomNo || (keep ? nowRoom : y.units?.name)) && (!b.pay_hold || left > 7 * 60e3)) return payLink(sb, b.id, b.booking_no, Number(b.total), backUrl, ctx, o.room_type + " · " + rmName(y.units?.name), n, "");
    await dropUnpaid(sb, b);   // other nights or another room: free it first
  }
  // try the guest key promo codes first (only one that the booking engine accepts for these dates)
  let q = null, code = null;
  for (const pc of ctx.promoCodes || []) {
    const { data: qc } = await sb.rpc("public_quote", { p_property: ctx.propertyId, p_in: x.from, p_nights: n, p_adults: x.adults, p_code: pc.code, p_email: g.email || null, p_mobile: true });
    if (qc && qc.code === "ok" && (qc.rooms || []).some((r) => r.room_type_id === o.room_type_id)) { q = qc; code = pc.code; break; }
  }
  if (!q) { const r0 = await sb.rpc("public_quote", { p_property: ctx.propertyId, p_in: x.from, p_nights: n, p_adults: x.adults, p_code: null, p_email: g.email || null, p_mobile: true }); if (r0.error) throw new Error(r0.error.message); q = r0.data; }
  const room = (q?.rooms || []).find((r) => r.room_type_id === o.room_type_id);
  if (!room || !(room.plans || []).length) throw new Error(o.room_type + " is not free for all " + n + " night(s). Try fewer nights or another room.");
  const plan = room.plans.slice().sort((a, b) => Number(a.total) - Number(b.total))[0];
  const pays = plan.pays || [], pay = pays.find((y) => y.online && Number(y.prepay) > 0) || pays[0] || { i: 0 };
  let unit = null;
  if (!keep) { const fr = await freeRooms(sb, ctx.propertyId, { p_in: x.from, p_nights: n }); unit = chooseRoom(fr && (fr[o.room_type_id] || []), roomNo, o.room_type); }
  const { data: nb, error } = await sb.rpc(unit ? "public_book_room" : "public_book2", { ...(unit ? { p_unit: unit.id } : {}),
    p_property: ctx.propertyId, p_room_type: o.room_type_id, p_plan: plan.id, p_in: x.from, p_nights: n, p_adults: x.adults,
    p_first: g.first_name || "Guest", p_last: g.last_name || "", p_email: g.email || "", p_phone: g.phone || "",
    p_code: code, p_pay: Number(pay.i) || 0, p_mobile: true,
    p_notes: "EXTEND #" + ctx.data.booking_no + " | Booked by the front desk chat for the guest" + (code ? " | Promo code: " + code : "") + " | Payment: " + (pay.name || "online"),
  });
  if (error) throw new Error(error.message);
  // start at the current check-out (not 2 PM) so the door key carries on with no gap
  if (x.start) await sb.from("booking_rooms").update({ check_in: new Date(x.start).toISOString() }).eq("booking_id", nb.booking_id).then(() => {}, () => {});
  if (!nb.online || !(Number(nb.prepay) > 0)) {
    await alertOwner(ctx, "Extension booked in the chat", "Extension #" + nb.booking_no + " for booking #" + ctx.data.booking_no + " — collect payment (" + (nb.pay_name || "at the hostel") + ")").catch(() => {});
    return { no: nb.booking_no, total: Number(nb.total), url: null, pay_name: nb.pay_name || "at the hostel", room: o.room_type, nights: n };
  }
  const got = await roomOf(sb, nb.booking_id);
  return payLink(sb, nb.booking_id, nb.booking_no, Number(nb.total), backUrl, ctx, o.room_type + (got ? " · " + rmName(got) : ""), n, policyOf(plan));
}
const FINAL = "Non-refundable: no refund and no change of room or date after payment.";
async function roomOf(sb, id) { const { data } = await sb.from("booking_rooms").select("units(name)").eq("booking_id", id).limit(1).maybeSingle(); return data?.units?.name || null; }
async function dropUnpaid(sb, b) {
  const { data } = await sb.from("bookings").update({ status: "cancelled", notes: (b.notes || "") + " | replaced by a new chat booking" }).eq("id", b.id).eq("status", "new").select("id");
  if (data && data.length) await sb.from("booking_rooms").update({ active: false }).eq("booking_id", b.id);
}
// a new stay on other dates, for the same guest: its own booking number, confirmation and key after payment
async function bookNew(sb, ctx, a, backUrl) {
  const g = ctx.guest || {}, inn = String(a.in || ""), n = Math.round(Number(a.n)), ad = Math.max(1, Math.min(6, Math.round(Number(a.a) || 1)));
  const mark = "NEW STAY #" + ctx.data.booking_no;
  const { data: old } = await sb.from("bookings").select("id,notes,paid").eq("property_id", ctx.propertyId).eq("status", "new").ilike("notes", "%" + mark + " |%");
  for (const b of old || []) if (!(Number(b.paid) > 0)) await dropUnpaid(sb, b);   // the guest changed the plan before paying
  const { code, rooms } = await quoteStay(sb, ctx, inn, n, ad);
  if (!rooms.length) throw new Error("No room is free for those dates.");
  let pick = null, unit = null;
  if (a.room) for (const r of rooms) { const u = (r.free || []).find((y) => sameName(y.name, a.room)); if (u) { pick = r; unit = u; break; } }
  if (!pick) {
    if (rooms.every((r) => !r.free)) throw new Error("Please book on our website 8hostel.com.");
    throw new Ask((a.room ? "Sorry, " + rmName(a.room) + " is not free for those dates. " : "") + "Which room would you like? " + rooms.filter((r) => (r.free || []).length).map((r) => r.x.name + " (₱" + Number(r.plan.total).toLocaleString("en-US") + "): " + r.free.map((u) => rmName(u.name)).join(", ")).join(" · "));
  }
  const pays = pick.plan.pays || [], pay = pays.find((y) => y.online && Number(y.prepay) > 0);
  if (!pay) throw new Error("Online payment is not available for this rate. Please book on 8hostel.com.");
  const { data: nb, error } = await sb.rpc("public_book_room", { p_unit: unit.id, p_property: ctx.propertyId, p_room_type: pick.x.room_type_id, p_plan: pick.plan.id, p_in: inn, p_nights: n, p_adults: ad,
    p_first: g.first_name || "Guest", p_last: g.last_name || "", p_email: g.email || "", p_phone: g.phone || "", p_code: code, p_pay: Number(pay.i) || 0, p_mobile: true,
    p_notes: mark + " | Booked by the front desk chat for the guest" + (code ? " | Promo code: " + code : "") + " | Payment: " + (pay.name || "online") });
  if (error) throw new Error(error.message);
  const day = new Date(inn + "T12:00:00+08:00").toLocaleDateString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", year: "numeric" });
  return { ...(await payLink(sb, nb.booking_id, nb.booking_no, Number(nb.total), backUrl, ctx, pick.x.name + " · " + rmName(unit.name) + " · check-in " + day, n, policyOf(pick.plan))), fresh: true };
}
async function bookHours(sb, ctx, opt, backUrl, roomNo) {
  const x = ctx.ext, g = ctx.guest || {};
  const o = (x?.hourly || []).find((y) => y.option === opt);
  if (!o) throw new Error("That short time option is not free any more.");
  const t0 = new Date(Math.max(x.start || 0, Date.now())).toISOString();
  const keep = o.same_type_as_now && o.hours <= x.sameHours && (!roomNo || sameName(roomNo, x.info?.same_room_or_bed));
  for (const b of (ctx.extensions || []).filter((y) => y.status === "new" && !(Number(y.paid) > 0) && /front desk chat/.test(y.notes || ""))) await dropUnpaid(sb, b);
  let unit = null;
  if (!keep) { const fr = await freeRooms(sb, ctx.propertyId, { p_start: t0, p_hours: o.hours }); unit = chooseRoom(fr && (fr[o.room_type_id] || []), roomNo, o.room_type); }
  // guest_extend_hours keeps the guest's own room (no cleaning gap needed for the same guest)
  const { data: nb, error } = await sb.rpc("guest_extend_hours", { p_booking_no: String(ctx.data.booking_no), p_room_type: o.room_type_id, p_plan: o.rate_plan_id, p_start: t0 });
  if (error) throw new Error(/guest_extend_hours/.test(error.message || "") ? "the hour extension is not switched on yet (staylock_extend_hours.sql)" : error.message);
  if (unit) { const { error: ue } = await sb.rpc("staylo_put_unit", { p_booking: nb.booking_id, p_unit: unit.id, p_timed: false }); if (ue) { await dropUnpaid(sb, { id: nb.booking_id, notes: "" }); throw new Error(ue.message); } }
  const got = await roomOf(sb, nb.booking_id);
  return payLink(sb, nb.booking_id, nb.booking_no, Number(nb.total), backUrl, ctx, o.room_type + (got ? " · " + rmName(got) : "") + " · +" + o.hours + " hours", 0, FINAL);
}
async function payLink(sb, id, no, total, backUrl, ctx, room = "", nights = 0, policy = "") {
  let url = null;
  try {
    const r = await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/xendit-invoice", { method: "POST", headers: { "Content-Type": "application/json", apikey: ADMIN_KEY }, body: JSON.stringify({ booking_id: id, return_url: backUrl }) });
    const j = await r.json().catch(() => ({})); url = j.invoice_url || null;
  } catch (_) {}
  if (!url) await alertOwner(ctx, "Extension booked in the chat", "Extension #" + no + " for booking #" + ctx.data.booking_no + " — the online pay link failed, please send payment details").catch(() => {});
  return { no, total, url, room, nights, policy };
}

// Extra person(s) in the guest's own room: a Xendit pay link for persons x price. Nothing is added before payment:
// xendit-webhook adds it to the booking after the guest pays and emails the extra person confirmation.
async function addExtra(sb, ctx, n, backUrl) {
  const k = Math.max(1, Math.min(4, n | 0));
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/xendit-invoice", { method: "POST", headers: { "Content-Type": "application/json", apikey: ADMIN_KEY }, body: JSON.stringify({ booking_id: ctx.bookingId, extra_persons: k, return_url: backUrl }) });
  const j = await r.json().catch(() => ({}));
  if (!j.invoice_url) {
    if (/ended|cancel|not found/i.test(j.error || "")) throw new Error(j.error);
    await alertOwner(ctx, "Extra person in the chat", k + " extra person(s) for booking #" + ctx.data.booking_no + " — the online pay link failed, please send payment details").catch(() => {});
  }
  const nt = Number(j.nights) || ctx.data.extra_person.nights_left_to_charge || 1;
  return { no: ctx.data.booking_no, total: Number(j.amount) || k * ctx.extraPrice * nt, url: j.invoice_url || null, room: k + " extra person" + (k > 1 ? "s" : ""), nights: nt, extra: k, pay_name: "at the hostel", policy: "Non-refundable after payment." };
}

// Paid extras (late check-out, early check-in, services, upgrade): pay link only; xendit-webhook adds them after payment
async function addPaid(sb, ctx, apply, backUrl) {
  const a = {};
  if (/^\d{1,2}:\d{2}$/.test(String(apply.late || ""))) a.late = String(apply.late);
  if (/^\d{1,2}:\d{2}$/.test(String(apply.early || ""))) a.early = String(apply.early);
  if (/^[0-9a-f-]{36}$/i.test(String(apply.upgrade || ""))) {
    a.upgrade = String(apply.upgrade);
    const t = (ctx.data.paid_extras_options?.upgrades || []).find((u) => u.room_type_id === a.upgrade);
    if (!t) throw new Error("That room type is not free for your whole stay.");
    const u = chooseRoom(ctx.upUnits?.[a.upgrade] || null, apply.room, t.name); if (u) a.unit = u.id;
  }
  if (Array.isArray(apply.svc)) a.svc = apply.svc.filter((x) => x && /^[0-9a-f-]{36}$/i.test(String(x.id))).slice(0, 10).map((x) => ({ id: String(x.id), q: Math.max(1, Math.min(20, Number(x.q) || 1)) }));
  if (!Object.keys(a).length) throw new Error("Nothing to add.");
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/xendit-invoice", { method: "POST", headers: { "Content-Type": "application/json", apikey: ADMIN_KEY }, body: JSON.stringify({ booking_id: ctx.bookingId, apply: a, minutes: 30, return_url: backUrl }) });
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error(j.error);
  if (j.applied) return { applied: true, text: j.text };
  if (!j.invoice_url) {
    await alertOwner(ctx, "Paid extra in the chat", (j.text || JSON.stringify(a)) + " for booking #" + ctx.data.booking_no + " — the online pay link failed, please send payment details").catch(() => {});
  }
  return { no: ctx.data.booking_no, total: Number(j.amount) || 0, url: j.invoice_url || null, room: j.text || "Extras", nights: 0, add: j.text || "your extras", pay_name: "at the hostel", moved: !!a.upgrade, policy: a.upgrade ? "Non-refundable: no refund and no change of room after payment." : "Non-refundable after payment." };
}

// has the guest paid an extension made in this chat?
async function payCheck(sb, ctx, no) {
  if (String(no) === String(ctx.data.booking_no)) { // extra person payment on the guest's own booking
    const { data: iv } = await sb.from("xendit_invoices").select("external_id,status").eq("booking_id", ctx.bookingId).order("created_at", { ascending: false }).limit(5);
    const x = (iv || []).find((y) => /_(x\d+(n\d+)?|a)_\d+$/.test(y.external_id || ""));
    return { paid: !!x && x.status === "paid", extra: true, gone: !x || x.status === "expired" };
  }
  let x = (ctx.extensions || []).find((b) => String(b.booking_no) === String(no));
  if (!x && /^\d+$/.test(String(no))) { const { data: nw } = await sb.from("bookings").select("id,notes").eq("property_id", ctx.propertyId).eq("booking_no", no).maybeSingle(); if (nw && String(nw.notes || "").includes("NEW STAY #" + ctx.data.booking_no + " |")) x = nw; }
  if (!x) return { paid: false, gone: true };
  const { data: b } = await sb.from("bookings").select("status,total,paid,prepay_due").eq("id", x.id).maybeSingle();
  if (!b) return { paid: false, gone: true };
  const need = Number(b.prepay_due) > 0 ? Math.min(Number(b.prepay_due), Number(b.total)) : Number(b.total);
  const paid = ["confirmed", "checked_in"].includes(b.status) && Number(b.paid) > 0 || Number(b.paid) >= need - 0.01 && need > 0;
  const { data: r } = await sb.from("booking_rooms").select("check_out").eq("booking_id", x.id);
  return { paid, status: b.status, until: (r || []).map((y) => y.check_out).sort().pop() || null, until_txt: when((r || []).map((y) => y.check_out).sort().pop()), gone: ["cancelled", "no_show"].includes(b.status) };
}

// too many wrong booking code + email/mobile tries from one address: blocked for 15 minutes
const TRIES = new Map();
const ipOf = (req) => (req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "?").split(",")[0].trim();
const blocked = (ip) => { const x = TRIES.get(ip); if (!x) return false; if (Date.now() - x.t > 15 * 60e3) { TRIES.delete(ip); return false; } return x.n >= 12; };
const wrongTry = (ip) => { const x = TRIES.get(ip); if (!x || Date.now() - x.t > 15 * 60e3) TRIES.set(ip, { n: 1, t: Date.now() }); else x.n++; if (TRIES.size > 5000) TRIES.clear(); };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = await admin();
    if (!sb) return bad("Server key not found", 500);
    const body = await req.json().catch(() => ({}));
    const code = String(body.code || "").trim().slice(0, 40), email = String(body.email || "").trim().slice(0, 120);
    if (!code || !email) return bad("Sign in with your booking first", 401);
    const ip = ipOf(req);
    if (blocked(ip)) return bad("Too many tries. Please wait 15 minutes.", 429);
    if (body.check) {
      const c0 = await guestContext(sb, code, email);
      if (!c0) { wrongTry(ip); return bad("We could not find this booking", 401); }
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
    if (!ctx) { wrongTry(ip); return bad("We could not find this booking", 401); }
    let here = null;
    const L = body.loc || {};
    if (Number.isFinite(+L.lat) && Number.isFinite(+L.lng) && Math.abs(+L.lat) <= 90 && Math.abs(+L.lng) <= 180) {
      here = { lat: Math.round(+L.lat * 1e5) / 1e5, lng: Math.round(+L.lng * 1e5) / 1e5 };
      ctx.data.guest_location = {
        shared_just_now: true, accuracy_m: Math.round(+L.acc || 0) || null, distance_to_hostel_km: kmBetween(here, HOSTEL_AT),
        nearest_spots: SPOTS.map((x) => ({ id: x.id, name: x.n, km: kmBetween(here, x) })).sort((a, b) => a.km - b.km).slice(0, 3),
      };
    }

    // daily limit per booking
    const since = new Date(Date.now() - 864e5).toISOString();
    const { count } = await sb.from("guest_ai_log").select("id", { count: "exact", head: true }).eq("booking_no", ctx.data.booking_no).gte("created_at", since);
    if ((count || 0) >= DAILY_LIMIT) return ok({ text: "You've sent a lot of messages today 🙂 For anything urgent, please call or WhatsApp " + ctx.phone + ".", team: false, limited: true });

    const sys = SYSTEM(ctx), talk = turns.slice(); let j = {}, tokens = 0;
    for (let k = 0; k < 4; k++) {   // the AI may look up rooms first (check_rooms), then it answers
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, max_tokens: 1500, system: sys, messages: talk, tools: TOOLS, ...(k === 3 ? { tool_choice: { type: "none" } } : {}) }),
      });
      j = await r.json().catch(() => ({}));
      if (!r.ok) return bad("AI busy: " + (j?.error?.message || r.status), 502);
      tokens += (j.usage?.input_tokens || 0) + (j.usage?.output_tokens || 0);
      const uses = (j.content || []).filter((c) => c.type === "tool_use");
      if (j.stop_reason !== "tool_use" || !uses.length) break;
      talk.push({ role: "assistant", content: j.content });
      talk.push({ role: "user", content: await Promise.all(uses.map(async (u) => ({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(await runCheck(sb, ctx, u.input || {})) }))) });
    }
    let text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
    if (!text) return bad("AI gave no text (stop: " + (j.stop_reason || "?") + ", parts: " + (j.content || []).map((c) => c.type).join("+") + ")", 502);
    let team = null, extN = 0, book = null;
    const bm = text.match(/\[\[BOOK\s+(\d+)(?:\s+(\d+))?(?:\s*\|\s*([^\]]{1,40}))?\s*\]\]/i);
    if (bm) {
      text = text.replace(bm[0], "").trim();
      let back = "https://book.8hostel.com/staylock/guest.html";
      try { const u = new URL(String(body.back || "")); if (["book.8hostel.com", "freeboarddraftsurvey.github.io"].includes(u.hostname)) back = u.toString(); } catch (_) {}
      try { book = await bookFor(sb, ctx, Number(bm[1]), Number(bm[2]) || 1, back, (bm[3] || "").trim()); }
      catch (e) { if (e instanceof Ask) text = e.message; else text += "\n\nSorry, I could not book it: " + String(e.message || e).slice(0, 200); }
    }
    const hm = text.match(/\[\[BOOKH\s+(\d+)(?:\s*\|\s*([^\]]{1,40}))?\s*\]\]/i);
    if (hm) {
      text = text.replace(hm[0], "").trim();
      let back = "https://book.8hostel.com/staylock/guest.html";
      try { const u = new URL(String(body.back || "")); if (["book.8hostel.com", "freeboarddraftsurvey.github.io"].includes(u.hostname)) back = u.toString(); } catch (_) {}
      try { book = await bookHours(sb, ctx, Number(hm[1]), back, (hm[2] || "").trim()); }
      catch (e) { if (e instanceof Ask) text = e.message; else text += "\n\nSorry, I could not book it: " + String(e.message || e).slice(0, 200); }
    }
    const nm = text.match(/\[\[NEWBOOK\s+(\{[\s\S]*?\})\s*\]\]/i);
    if (nm) {
      text = text.replace(nm[0], "").trim();
      let back = "https://book.8hostel.com/staylock/guest.html";
      try { const u = new URL(String(body.back || "")); if (["book.8hostel.com", "freeboarddraftsurvey.github.io"].includes(u.hostname)) back = u.toString(); } catch (_) {}
      try { book = await bookNew(sb, ctx, JSON.parse(nm[1]), back); }
      catch (e) { if (e instanceof Ask) text = e.message; else text += "\n\nSorry, I could not book it: " + String(e.message || e).slice(0, 200); }
    }
    const xm = text.match(/\[\[EXTRA\s+(\d+)\]\]/i);
    if (xm) {
      text = text.replace(xm[0], "").trim();
      let back = "https://book.8hostel.com/staylock/guest.html";
      try { const u = new URL(String(body.back || "")); if (["book.8hostel.com", "freeboarddraftsurvey.github.io"].includes(u.hostname)) back = u.toString(); } catch (_) {}
      try { book = await addExtra(sb, ctx, Number(xm[1]), back); }
      catch (e) { text += "\n\nSorry, I could not add it: " + String(e.message || e).slice(0, 200); }
    }
    const am = text.match(/\[\[ADD\s+(\{[\s\S]*?\})\s*\]\]/i);
    if (am) {
      text = text.replace(am[0], "").trim();
      let back = "https://book.8hostel.com/staylock/guest.html";
      try { const u = new URL(String(body.back || "")); if (["book.8hostel.com", "freeboarddraftsurvey.github.io"].includes(u.hostname)) back = u.toString(); } catch (_) {}
      try { const res = await addPaid(sb, ctx, JSON.parse(am[1]), back); if (res.applied) text += "\n\n✅ Added to your booking (free): " + res.text + "."; else book = res; }
      catch (e) { if (e instanceof Ask) text = e.message; else text += "\n\nSorry, I could not add it: " + String(e.message || e).replace(/^.*?ERROR:\s*/, "").slice(0, 200); }
    }
    const wm = text.match(/\[\[WIFI\s+(\d+)\]\]/i);
    if (wm) {
      text = text.replace(wm[0], "").trim();
      try {
        const want = Math.max(1, Math.min(6, Number(wm[1]) || 1)), before = new Set((ctx.data.wifi?.codes || []).map((w) => w.code));
        const { data: wl, error: we } = await sb.rpc("wifi_assign", { p_booking: ctx.bookingId, p_phones: want });
        if (we) throw new Error(we.message);
        const fresh = (wl || []).filter((w) => !before.has(w.code));
        if (fresh.length) text += "\n\n📶 Wi-Fi " + (fresh[0].ssid || "") + ", new codes (1 day each, 1 phone per code):\n" + fresh.map((w) => "Phone " + (w.phone || 1) + ": " + w.code).join("\n");
        else if ((wl || []).length) text += "\n\n📶 You already have Wi-Fi codes for " + Math.max(...wl.map((w) => w.phone || 1)) + " phone(s). The maximum is 6.";
        else { text += "\n\nSorry, no Wi-Fi codes are left right now. I told the team."; team = team || "Wi-Fi codes ran out: guest asked for " + want + " phone(s)"; }
      } catch (e) { text += "\n\nSorry, I could not get Wi-Fi codes now: " + String(e.message || e).slice(0, 150); }
    }
    let map = null;
    const mm = text.match(/\[\[MAP\s+([^\]]{1,80})\]\]/i);
    if (mm) {
      text = text.replace(mm[0], "").trim();
      const key = mm[1].trim(), sp = SPOTS.find((x) => x.id === key.toLowerCase());
      if (/^hostel$/i.test(key)) map = { label: "Directions to 8 Hostel", url: mapUrl(HOSTEL_AT.q, here) };
      else if (sp) map = { label: "Directions to " + sp.n, url: mapUrl(sp.lat + "," + sp.lng, here) };
      else map = { label: "Directions to " + key, url: mapUrl(key + ", Manila", here) };
    }
    const em = text.match(/\[\[EXTEND\s+(\d+)\]\]/i);
    if (em) { extN = Math.min(Number(em[1]) || 0, ctx.ext?.max || 0); text = text.replace(em[0], "").trim(); }
    const at = text.indexOf("[[TEAM]]");
    if (at >= 0) { team = text.slice(at + 8).trim().slice(0, 300) || "Guest needs help"; text = text.slice(0, at).trim(); }
    text = text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "").replace(/TTLock/gi, "smart lock");

    await sb.from("guest_ai_log").insert({
      property_id: ctx.propertyId, booking_id: ctx.bookingId, booking_no: ctx.data.booking_no,
      question: turns[turns.length - 1].content.slice(0, 1500), answer: text.slice(0, 3000), needs_team: !!team, team_note: team,
      tokens,
    });
    if (team) await alertOwner(ctx, turns[turns.length - 1].content, team).catch(() => {});
    if (!text) text = "I've passed this to our team and they'll get back to you shortly.";
    const g = ctx.guest || {};
    const ext = extN > 0 && ctx.ext ? { d: ctx.ext.from, n: extN, a: ctx.ext.adults, rt: ctx.ext.room_type_id, ext: ctx.data.booking_no, f: g.first_name || "", l: g.last_name || "", e: g.email || "", p: g.phone || "" } : null;
    return ok({ text, team: !!team, ext, book, map });
  } catch (e) {
    return bad(String(e.message || e), 500);
  }
});
