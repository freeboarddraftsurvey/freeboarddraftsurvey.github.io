// Supabase Edge Function: xendit-invoice   (turn OFF "Verify JWT")
// Booking page / short stay page → opens a Xendit payment page (GCash, Maya, cards, banks) for what the guest still has to pay.
// Secret (Supabase › Edge Functions › Secrets): XENDIT_SECRET_KEY  (test key xnd_development_… first, live key xnd_production_… later)
// Needs SQL staylo_xendit.sql. The payment itself is saved by the function "xendit-webhook".
//   POST { booking_id, return_url }  →  { invoice_url }
//   POST { booking_id, extra_persons: 1-4, return_url }  →  { invoice_url, amount, nights }   extra person(s) in the guest's room
//     (price per person per night: Staylo settings gkey.extra_person_price, else 500; nights still left). Added by xendit-webhook after payment.
//   POST { booking_id, apply: { early, late, svc, upgrade }, return_url }  →  { invoice_url, amount, text }   paid extras (needs SQL
//     staylo_guest_paid_extras.sql). Price from Staylo; the extras are added by xendit-webhook after payment ({ applied } if free).
//   POST { booking_id, amount }  →  a link for part of the balance.   notify: true (Staylo staff or server only) → link by email + SMS.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS", "Content-Type": "application/json" };
const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: cors });
const OK_HOSTS = ["book.8hostel.com", "freeboarddraftsurvey.github.io", "localhost"];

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

// the pay link to the guest by email + SMS (send-email does both)
// deno-lint-ignore no-explicit-any
async function notify(sb: any, on: boolean, bookingId: string, url: string, amount: number, what: string) {
  if (!on) return;
  try {
    const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
    if (sec && sec.v) await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/send-email", { method: "POST", headers: { "Content-Type": "application/json", "x-sync-secret": sec.v },
      body: JSON.stringify({ booking_id: bookingId, type: "paylink", url, amount, what }) });
  } catch (_) {}
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const key = (Deno.env.get("XENDIT_SECRET_KEY") || "").trim();
  if (!key) return out({ error: "Online payment is not set up yet." }, 500);
  const sb = await admin();
  if (!sb) return out({ error: "Server key missing" }, 500);
  let body = {}; try { body = await req.json(); } catch (_) {}
  const id = String(body.booking_id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return out({ error: "Booking not found" }, 400);

  const { data: b } = await sb.from("bookings").select("id,booking_no,property_id,status,total,paid,prepay_due,currency,guests(first_name,last_name,email,phone),properties(name)").eq("id", id).maybeSingle();
  if (!b || ["cancelled", "no_show"].includes(b.status)) return out({ error: "Booking not found" }, 404);
  // website booking that waits for this payment (SQL staylo_paid_first.sql): the pay page closes 5 minutes before the room is given free
  const { data: hb } = await sb.from("bookings").select("pay_hold").eq("id", id).maybeSingle();
  const left = hb && hb.pay_hold ? Math.floor((Date.parse(hb.pay_hold) - Date.now()) / 1000) - 300 : 0;
  if (hb && hb.pay_hold && left < 60) return out({ error: "The time to pay is over. Please book again." }, 410);
  // who asks: the server (guest chat) or a signed-in Staylo staff member may send the link to the guest
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""), ak = req.headers.get("apikey") || "";
  let trusted = !!ADMIN_KEY && (ak === ADMIN_KEY || tok === ADMIN_KEY);
  if (!trusted && tok && tok.split(".").length === 3) {
    try { const { data: who } = await sb.auth.getUser(tok); if (who?.user) { const { data: me } = await sb.from("staff").select("id,active").eq("id", who.user.id).maybeSingle(); trusted = !!me && me.active !== false; } } catch (_) {}
  }
  const total = Number(b.total) || 0, paid = Number(b.paid) || 0, pre = Number(b.prepay_due) || 0;
  const apply = body.apply && typeof body.apply === "object" ? body.apply : null;
  let applyText = "";
  const xn = Math.max(0, Math.min(4, parseInt(body.extra_persons) || 0));
  // the booking page pays the prepayment first; once it is paid (or for a staff link) the rest of the balance is due
  let xNights = 0, due = Math.round(((pre > 0 && paid < Math.min(pre, total) && !body.amount ? Math.min(pre, total) : total) - paid) * 100) / 100;
  if (xn) {
    const { data: rs } = await sb.from("booking_rooms").select("check_in,check_out,active,rate_plans(stay_type)").eq("booking_id", id);
    const end = Math.max(0, ...(rs || []).filter((r) => r.active !== false).map((r) => Date.parse(r.check_out) || 0));
    if (end <= Date.now()) return out({ error: "This stay has ended." }, 400);
    const { data: ps } = await sb.from("property_settings").select("settings").eq("property_id", b.property_id).maybeSingle();
    const price = Number(ps?.settings?.gkey?.extra_person_price) > 0 ? Number(ps.settings.gkey.extra_person_price) : 500;
    // short stay (hourly rate): one charge per extra person for the whole short stay
    xNights = (rs || []).some((r) => r.active !== false && r.rate_plans?.stay_type === "hourly") ? 1 : nightsLeft(rs);
    due = xn * price * xNights;
  } else if (apply) {
    // price check only: nothing changes before the guest pays
    const { data: q, error: qe } = await sb.rpc("guest_extras_core", { p_booking: id, p_extras: apply, p_apply: false });
    if (qe) return out({ error: String(qe.message || qe).replace(/^.*?:\s*/, "") }, 400);
    due = Math.round(Number(q.amount) * 100) / 100; applyText = q.text || "";
    if (due <= 0) { // free: add it now
      const { error: ae } = await sb.rpc("guest_extras_core", { p_booking: id, p_extras: apply, p_apply: true });
      if (ae) return out({ error: String(ae.message || ae) }, 400);
      return out({ applied: true, amount: 0, text: applyText });
    }
  } else {
    const want = Math.round(Number(body.amount) * 100) / 100;
    if (want > 0 && want <= due) due = want;
    if (due <= 0) return out({ error: "This booking is already paid." }, 400);
  }
  const kind = xn ? "_x" + xn + "n" + xNights + "_" : apply ? "_a_" : "";

  // send the guest back to the page they came from (only our own pages)
  let back = "";
  try { const u = new URL(String(body.return_url || "")); if (OK_HOSTS.includes(u.hostname)) back = u.toString(); } catch (_) {}

  // reuse a payment link made in the last 20 hours for the same amount
  // (room payments and extra person payments are kept apart)
  const { data: olds } = await sb.from("xendit_invoices").select("invoice_url,amount,created_at,external_id").eq("booking_id", id).eq("status", "pending").order("created_at", { ascending: false }).limit(5);
  const old = apply ? null : (olds || []).find((o) => (kind ? String(o.external_id).includes(kind) : !/_(x\d+(n\d+)?|a)_/.test(String(o.external_id))));
  if (old && Number(old.amount) === due && Date.now() - Date.parse(old.created_at) < 20 * 3600e3) { await notify(sb, trusted && body.notify, id, old.invoice_url, due, "Payment for booking #" + b.booking_no); return out({ invoice_url: old.invoice_url, amount: due, nights: xNights }); }

  const g = b.guests || {}, name = (b.properties && b.properties.name) || "8 Hostel";
  const ext = "staylo_" + b.booking_no + (kind || "_") + Date.now();
  const what = xn ? xn + " extra person" + (xn > 1 ? "s" : "") + " x " + xNights + " night" + (xNights > 1 ? "s" : "") + " · booking #" + b.booking_no
    : apply ? (applyText.slice(0, 120) + " · booking #" + b.booking_no) : (body.amount ? "Payment for booking #" : "Room booking #") + b.booking_no;
  const inv = { external_id: ext, amount: due, currency: b.currency || "PHP", description: what + " · " + name, invoice_duration: left || (apply && Number(body.minutes) >= 5 ? Math.min(1440, Number(body.minutes)) * 60 : 86400),
    // Xendit's own "complete your order" emails are off: the guest gets 8 Hostel's emails (booking + confirmation) instead
    customer_notification_preference: { invoice_created: [], invoice_reminder: [], invoice_paid: [] },
    customer: { given_names: g.first_name || "Guest", surname: g.last_name || undefined, email: g.email || undefined, mobile_number: g.phone && /^\+?\d{10,15}$/.test(String(g.phone).replace(/[\s-]/g, "")) ? String(g.phone).replace(/[\s-]/g, "") : undefined },
    payer_email: g.email || undefined, items: [{ name: what, quantity: 1, price: due }] };
  if (back) { inv.success_redirect_url = back; inv.failure_redirect_url = back.replace("done=", "failed="); }
  const r = await fetch("https://api.xendit.co/v2/invoices", { method: "POST", headers: { Authorization: "Basic " + btoa(key + ":"), "Content-Type": "application/json" }, body: JSON.stringify(inv) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.invoice_url) { console.log("xendit", r.status, JSON.stringify(j).slice(0, 300)); return out({ error: "Payment page could not be opened: " + (j.message || j.error_code || r.status) }, 502); }
  await sb.from("xendit_invoices").insert({ booking_id: id, property_id: b.property_id, external_id: ext, xendit_id: j.id, amount: due, invoice_url: j.invoice_url, status: "pending", ...(apply ? { apply } : {}) });
  await notify(sb, trusted && body.notify, id, j.invoice_url, due, what);
  return out({ invoice_url: j.invoice_url, amount: due, nights: xNights, text: applyText || undefined, sent: trusted && body.notify ? true : undefined });
});
