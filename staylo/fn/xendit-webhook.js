// Supabase Edge Function: xendit-webhook   (turn OFF "Verify JWT")
// Xendit calls this when a guest pays. It saves the payment, marks the booking paid / confirmed,
// and the door key goes out by itself (same as a payment taken at the front desk).
// Secret: XENDIT_CALLBACK_TOKEN  (Xendit › Settings › Webhooks › "Verification token")
// Xendit › Settings › Webhooks › Invoices › "Invoice paid":  https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/xendit-webhook
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });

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

Deno.serve(async (req) => {
  const tok = (Deno.env.get("XENDIT_CALLBACK_TOKEN") || "").trim();
  if (!tok || req.headers.get("x-callback-token") !== tok) return out({ error: "not allowed" }, 403);
  const sb = await admin();
  if (!sb) return out({ error: "Server key missing" }, 500);
  let e = {}; try { e = await req.json(); } catch (_) {}
  const ext = String(e.external_id || ""), st = String(e.status || "").toUpperCase();
  if (!ext.startsWith("staylo_")) return out({ ok: true, skipped: "not a Staylo invoice" });
  const { data: inv } = await sb.from("xendit_invoices").select("id,booking_id,property_id,amount,status,apply").eq("external_id", ext).maybeSingle();
  if (!inv) return out({ ok: true, skipped: "unknown invoice" });

  if (st === "EXPIRED") { await sb.from("xendit_invoices").update({ status: "expired" }).eq("id", inv.id).eq("status", "pending"); return out({ ok: true }); }
  if (st !== "PAID" && st !== "SETTLED") return out({ ok: true, skipped: st });

  // only once, even if Xendit sends the same event again
  const { data: won } = await sb.from("xendit_invoices").update({ status: "paid", paid_at: new Date().toISOString(), channel: String(e.payment_channel || e.payment_method || "").slice(0, 40) })
    .eq("id", inv.id).neq("status", "paid").select("id");
  if (!won || !won.length) return out({ ok: true, already: true });

  const amt = Math.round((Number(e.paid_amount) || Number(inv.amount) || 0) * 100) / 100;
  const ref = (String(e.payment_channel || e.payment_method || "Xendit") + " " + String(e.id || "")).trim().slice(0, 80);

  // extra person(s) paid in the guest key chat (external id staylo_<no>_x<persons>n<nights>_<time>): add to the booking, then email the guest
  const xm = ext.match(/_x(\d+)(?:n(\d+))?_\d+$/);
  if (xm) {
    const n = Number(xm[1]), nt = Number(xm[2]) || 1, nTxt = nt + " night" + (nt > 1 ? "s" : "");
    const { data: b } = await sb.from("bookings").select("total,paid,prepay_due,notes").eq("id", inv.booking_id).maybeSingle();
    await sb.from("booking_services").insert({ booking_id: inv.booking_id, property_id: inv.property_id, service_id: null,
      description: "Extra person x" + n + ", " + nTxt + " (foam mattress, pillow, blanket)", quantity: n, amount: amt });
    if (b) await sb.from("bookings").update({ total: Math.round(((Number(b.total) || 0) + amt) * 100) / 100,
      prepay_due: b.prepay_due == null ? null : Math.round((Number(b.prepay_due) + amt) * 100) / 100,
      paid: Math.round(((Number(b.paid) || 0) + amt) * 100) / 100,
      notes: [b.notes, "Extra person x" + n + " for " + nTxt + " paid online in the guest chat (PHP " + amt + ")"].filter(Boolean).join(" | ") }).eq("id", inv.booking_id);
    await sb.from("payments").insert({ booking_id: inv.booking_id, property_id: inv.property_id, amount: amt, method: "xendit", status: "paid", provider_ref: ref });
    try {
      const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
      if (sec && sec.v) await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/send-email", { method: "POST", headers: { "Content-Type": "application/json", "x-sync-secret": sec.v },
        body: JSON.stringify({ booking_id: inv.booking_id, type: "extra", persons: n, nights: nt, amount: amt }) });
    } catch (_) {}
    return out({ ok: true, extra: n });
  }
  // paid extras from the guest chat / Staylo (early check-in, late check-out, services, upgrade): add them first (the receipt then shows the right total)
  let added = "";
  if (inv.apply) {
    const { data: ax, error: ae } = await sb.rpc("guest_extras_core", { p_booking: inv.booking_id, p_extras: inv.apply, p_apply: true });
    if (ae) { console.log("extras not added:", ae.message); added = "NOT ADDED: " + ae.message; }
    else added = ax?.text || "";
  }
  await sb.from("payments").insert({ booking_id: inv.booking_id, property_id: inv.property_id, amount: amt, method: "xendit", status: "paid",
    provider_ref: ref });
  const { data: b } = await sb.from("bookings").select("paid,status").eq("id", inv.booking_id).maybeSingle();
  if (b) {
    const patch = { paid: Math.round(((Number(b.paid) || 0) + amt) * 100) / 100 };
    if (b.status === "new") patch.status = "confirmed";
    await sb.from("bookings").update(patch).eq("id", inv.booking_id);
  }
  // paid → confirmation email now shows "paid", and the door key goes out right away (email + SMS)
  try {
    const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
    if (sec && sec.v) {
      const H = { "Content-Type": "application/json", "x-sync-secret": sec.v }, F = Deno.env.get("SUPABASE_URL") + "/functions/v1/";
      await Promise.all([
        fetch(F + "send-email", { method: "POST", headers: H, body: JSON.stringify(inv.apply
          ? { booking_id: inv.booking_id, type: "update", text: added, amount: amt }
          : { booking_id: inv.booking_id, type: "confirm", force: true }) }),
        fetch(F + "staylock-sync", { method: "POST", headers: H, body: JSON.stringify({ action: "sync", cron: true }) }),
      ]);
    }
  } catch (_) {}
  return out({ ok: true });
});
