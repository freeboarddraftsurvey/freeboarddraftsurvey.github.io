// Supabase Edge Function: google-hotel   (turn OFF "Verify JWT": Google calls it, and it only shows public prices)
// Staylo → Google Hotels (free booking links / "Official site" price), "Pull" mode:
//   POST  (Google's price query XML)      → prices from the Staylo booking engine (same as book.8hostel.com)
//   GET   ?feed=hotels                    → Hotel List Feed (name, address, map point, phone)
//   GET   ?feed=landing                   → landing page (where the guest lands: the booking page with dates filled)
// No secret needed. Uses the same prices as the booking page (public_quote), so the price on Google = the price on the page.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const BOOK_URL = "https://book.8hostel.com/book.html";
const xml = (s, status = 200) => new Response(s, { status, headers: { "Content-Type": "application/xml; charset=utf-8", "Access-Control-Allow-Origin": "*" } });
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const tag = (x, name) => { const m = new RegExp("<" + name + "[^>]*>([\\s\\S]*?)</" + name + ">", "i").exec(x); return m ? m[1].trim() : ""; };
const tags = (x, name) => { const out = []; const re = new RegExp("<" + name + "[^>]*>([\\s\\S]*?)</" + name + ">", "gi"); let m; while ((m = re.exec(x))) out.push(m[1].trim()); return out; };
const money = (n) => (Math.round(Number(n || 0) * 100) / 100).toFixed(2);

let SB = null;
async function client() {
  if (SB) return SB;
  const keys = [Deno.env.get("STAYLO_SERVICE_KEY"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")];
  try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); for (const k of Object.values(j)) keys.push(k); } catch (_) {}
  keys.push(Deno.env.get("SUPABASE_ANON_KEY"));
  for (const k of keys) {
    if (!k) continue;
    const c = createClient(Deno.env.get("SUPABASE_URL"), k, { auth: { persistSession: false } });
    const { data, error } = await c.from("properties").select("id").limit(1);
    if (!error && data) { SB = c; return c; }
  }
  return null;
}

// the property ID we give Google = the Staylo property id
async function properties(sb) {
  const { data } = await sb.from("properties").select("id,name,currency,phone,email").order("name");
  return data || [];
}

// one itinerary: cheapest bookable price for the occupancy, plus every room × rate plan
async function quote(sb, propId, checkin, nights, adults) {
  const { data, error } = await sb.rpc("public_quote", { p_property: propId, p_in: checkin, p_nights: nights, p_adults: adults, p_code: null, p_email: null, p_mobile: false });
  if (error || !data) return null;
  const bundles = [];
  for (const r of data.rooms || []) {
    if (Number(r.max_guests || 99) < adults || !(Number(r.free) > 0)) continue;
    for (const p of r.plans || []) { const t = Number(p.total); if (t > 0) bundles.push({ room: r.room_type_id, roomName: r.name, plan: p.id, planName: p.name, total: t, cancel: p.cancel }); }
  }
  bundles.sort((a, b) => a.total - b.total);
  return { currency: data.currency || "PHP", bundles };
}

function resultXml(prop, checkin, nights, adults, q) {
  const head = "  <Result>\n    <Property>" + esc(prop.id) + "</Property>\n    <Checkin>" + checkin + "</Checkin>\n    <Nights>" + nights + "</Nights>\n";
  if (!q || !q.bundles.length) return head + "    <Unavailable><NoVacancy/></Unavailable>\n  </Result>\n";
  const c = esc(q.currency), best = q.bundles[0];
  let s = head + '    <Baserate currency="' + c + '">' + money(best.total) + '</Baserate>\n    <Tax currency="' + c + '">0.00</Tax>\n    <OtherFees currency="' + c + '">0.00</OtherFees>\n    <Occupancy>' + adults + "</Occupancy>\n";
  for (const b of q.bundles.slice(0, 20)) {
    s += "    <RoomBundle>\n      <RoomID>" + esc(b.room) + "</RoomID>\n      <RatePlanID>" + esc(b.plan) + "</RatePlanID>\n      <Occupancy>" + adults + "</Occupancy>\n"
      + '      <Baserate currency="' + c + '">' + money(b.total) + '</Baserate>\n      <Tax currency="' + c + '">0.00</Tax>\n      <OtherFees currency="' + c + '">0.00</OtherFees>\n'
      + '      <RoomData><Name><Text text="' + esc(b.roomName) + '" language="en"/></Name></RoomData>\n'
      + '      <PackageData><Name><Text text="' + esc(b.planName) + '" language="en"/></Name>' + (b.cancel && b.cancel.free_h != null ? "<Refundable available=\"true\" refundable_until_days=\"" + Math.max(0, Math.floor(Number(b.cancel.free_h) / 24)) + "\"/>" : "") + "</PackageData>\n"
      + "    </RoomBundle>\n";
  }
  return s + "  </Result>\n";
}

Deno.serve(async (req) => {
  try {
    const sb = await client();
    if (!sb) return xml("<error>server key not found</error>", 500);
    const url = new URL(req.url), feed = url.searchParams.get("feed");
    const props = await properties(sb);

    // ---------- Hotel List Feed ----------
    if (req.method === "GET" && feed === "hotels") {
      const { data: ps } = await sb.from("property_settings").select("property_id,settings");
      let s = '<?xml version="1.0" encoding="UTF-8"?>\n<listings xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.gstatic.com/localfeed/local_feed.xsd">\n  <language>en</language>\n';
      for (const p of props) {
        const m = ((ps || []).find((x) => x.property_id === p.id)?.settings || {}).pmain || {};
        const phone = (Array.isArray(m.phones) ? (m.phones[0]?.number || m.phones[0]) : "") || p.phone || "";
        s += "  <listing>\n    <id>" + esc(p.id) + "</id>\n    <name>" + esc(p.name) + "</name>\n"
          + '    <address format="simple">\n      <component name="addr1">' + esc([m.building, m.house, m.street].filter(Boolean).join(" ")) + '</component>\n'
          + '      <component name="city">' + esc(m.city || "Manila") + '</component>\n      <component name="province">' + esc(m.state || "Metro Manila") + '</component>\n'
          + '      <component name="postal_code">' + esc(m.postal || "") + "</component>\n    </address>\n    <country>PH</country>\n"
          + (m.lat && m.lng ? "    <latitude>" + esc(m.lat) + "</latitude>\n    <longitude>" + esc(m.lng) + "</longitude>\n" : "")
          + (phone ? '    <phone type="main">' + esc(phone) + "</phone>\n" : "")
          + "    <category>hostel</category>\n  </listing>\n";
      }
      return xml(s + "</listings>\n");
    }

    // ---------- Landing page (Point of Sale) ----------
    if (req.method === "GET" && feed === "landing") {
      return xml('<?xml version="1.0" encoding="UTF-8"?>\n<PointsOfSale>\n  <PointOfSale id="staylo_official">\n    <Match status="yes" country="PH"/>\n'
        + "    <URL>" + esc(BOOK_URL + "?d=(CHECKINYEAR)-(CHECKINMONTH)-(CHECKINDAY)&n=(LENGTH)&a=(NUM-ADULTS)&rt=(PARTNER-ROOM-ID)&utm_source=google&utm_medium=hotel_free_booking_link") + "</URL>\n"
        + "  </PointOfSale>\n</PointsOfSale>\n");
    }

    // ---------- Price query from Google ----------
    if (req.method === "POST") {
      const body = await req.text();
      if (/<HintRequest/i.test(body)) return xml('<?xml version="1.0" encoding="UTF-8"?>\n<Hint/>\n');   // we answer every query live, no hints needed
      const checkin = tag(body, "Checkin"), nights = Math.max(1, Math.min(30, parseInt(tag(body, "Nights")) || 1));
      const occ = parseInt(tag(tag(body, "Context") || body, "Occupancy")) || 2;
      const wanted = tags(tag(body, "PropertyList"), "Property");
      const list = props.filter((p) => !wanted.length || wanted.includes(p.id));
      let out = '<?xml version="1.0" encoding="UTF-8"?>\n<Transaction timestamp="' + new Date().toISOString().replace(/\.\d+Z$/, "Z") + '" id="' + crypto.randomUUID() + '">\n';
      if (/^\d{4}-\d{2}-\d{2}$/.test(checkin)) {
        for (const p of list) out += resultXml(p, checkin, nights, occ, await quote(sb, p.id, checkin, nights, occ));
      }
      return xml(out + "</Transaction>\n");
    }

    // health check / help
    return xml('<?xml version="1.0" encoding="UTF-8"?>\n<info>Staylo to Google Hotels. Feeds: ?feed=hotels, ?feed=landing. Prices: POST a Google Query.</info>\n');
  } catch (e) {
    console.log("google-hotel:", String(e?.message || e));
    return xml("<error>" + esc(String(e?.message || e).slice(0, 200)) + "</error>", 500);
  }
});
