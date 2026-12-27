// Supabase Edge Function: send-email   (turn OFF "Verify JWT" — this function checks access itself)
// Sends Staylo guest emails with Brevo (free 300 emails/day).
// Secrets needed: BREVO_API_KEY, MAIL_FROM (your verified sender email in Brevo), CRON_SECRET (any long random text)
//
// Calls:
//  { booking_id, type:"confirm" }                       from the booking page, right after a booking (only once, only new bookings)
//  { booking_id, type:"confirm"|"welcome"|"feedback" }  from Staylo PMS (staff login required)
//  { test_to, type }                                    test email from Staylo PMS (staff login required)
//  { cron:true }  + header x-cron-secret                hourly job: at 9:00 welcome + feedback emails; at your report times the daily reports
//                                                       (Main settings › Email › Send reports): arrivals and new bookings
//  new website booking → you also get a "New booking" email at the notification emails (Main settings › Email)
//  { booking_id, type } + header x-sync-secret           from staylock-sync (short stay / custom stay): uses YOUR templates and tick boxes
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-cron-secret, x-sync-secret", "Content-Type": "application/json" };
const ok = (o) => new Response(JSON.stringify(o), { headers: cors });
const bad = (m, s = 400) => new Response(JSON.stringify({ error: m }), { status: s, headers: cors });

const TZ = "Asia/Manila";
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const nl = (s) => esc(s).replace(/\n/g, "<br>");
const peso = (n) => "₱" + Number(n || 0).toLocaleString("en-PH", { minimumFractionDigits: Number(n) % 1 ? 2 : 0, maximumFractionDigits: 2 });
const fmtD = (d) => new Date(d).toLocaleString("en-GB", { timeZone: TZ, weekday: "short", day: "numeric", month: "short", year: "numeric" });
const fmtT = (d) => new Date(d).toLocaleString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
const dayKey = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: TZ });

const DEF = {
  confirm: { subj: "Booking confirmation No. #BookingNumber# — #PropertyName#", color: "#EFEFF1", secs: [
    { k: "msg", on: true, f: [["open", "", "Dear #FirstName# #LastName#,"], ["text", "", "Thank you for booking with #PropertyName#! Your booking is confirmed. Please find the details below."]] },
    { k: "bk", on: true }, { k: "pay", on: true }, { k: "canc", on: true },
    { k: "close", on: true, f: [["text", "", "See you soon,\n#PropertyName#"]] }] },
  welcome: { subj: "#PropertyName# team is delighted with your upcoming arrival", color: "#fdd2cc", secs: [
    { k: "msg", on: true, f: [["open", "", "Dear #FirstName# #LastName#,"], ["text", "", "We are looking forward to seeing you at #PropertyName#!\n#DaysBeforeArrival# until you arrive.\nWe will do our best to make your stay enjoyable."]] },
    { k: "bk", on: true }, { k: "pay", on: true }, { k: "canc", on: true },
    { k: "close", on: true, f: [["text", "", "Best regards,\n#PropertyName#"]] }] },
  feedback: { subj: "#PropertyName# is looking forward to receiving your feedback", color: "#fdd2cc", secs: [
    { k: "msg", on: true, f: [["open", "", "Dear #FirstName# #LastName#,"], ["text", "", "We hope that your stay at #PropertyName# was enjoyable and comfortable.\nPlease help us make our service better!"]] },
    { k: "survey", on: true }, { k: "cmt", on: true, f: [["text", "", "We highly appreciate your feedback.\nHope to see you soon."]] },
    { k: "close", on: true, f: [["text", "", "Best regards,\n#PropertyName#"]] }] },
};
DEF.key = { subj: "Your door key — #PropertyName# · Booking No. #BookingNumber#", color: "#111111", secs: [
  { k: "msg", on: true, f: [["open", "", "Hi #FirstName#,"], ["text", "", "Your booking at #PropertyName# is confirmed. Here are your door codes."]] },
  { k: "keys", on: true }, { k: "wifi", on: true }, { k: "link", on: true },
  { k: "howto", on: true, f: [["text", "", "How to open: touch the keypad to wake the lock and type your code. Square keypad (glass door): then press # at the lower right. Lever lock (room): then press the ✓ button in the middle.\nKeep your code private. It stops working at check-out time."]] },
  { k: "close", on: true, f: [["text", "", "See you soon,\n#PropertyName#"]] }] };
DEF.incg = { subj: "Complete your booking at #PropertyName#", color: "#fdd2cc", secs: [
  { k: "msg", on: true, f: [["open", "", "Dear #FirstName#,"], ["text", "", "You started a booking at #PropertyName# but did not complete it. Your room may still be available."]] },
  { k: "bk", on: true }, { k: "close", on: true, f: [["text", "", "Best regards,\n#PropertyName#"]] }] };
const DARK = ["#111111", "#a07a2c", "#3aa335", "#4a4a4a", "#b0201c", "#d68a00"];
const RED = "#b0201c";

// cancellation terms in plain words, from Staylo > Cancellation policy (terms saved in settings, or the simple columns)
// door codes in one small card that fits a phone: same code on every door = shown once on top, else each door has its own
function keysCard(keys) {
  const one = keys.length > 1 && keys.every((k) => k.pin === keys[0].pin), tick = "&#10003;&#65038;";
  const press = (k) => `<span style="font-size:12px;color:#777777;white-space:nowrap">then press <b style="color:#111111">${k.model === "keypad" ? "#" : tick}</b></span>`;
  const code = (p, size) => `<span style="font-family:Consolas,Menlo,monospace;font-size:${size}px;line-height:1.2;font-weight:700;letter-spacing:2px;color:#111111;white-space:nowrap">${esc(p)}</span>`;
  const rows = keys.map((k, i) => { const line = i || one ? "border-top:1px solid #eeeeee;" : "";
    return `<tr><td style="${line}padding:10px 12px;font-size:14px;line-height:1.35"><b>${esc(k.door)}</b>${k.common ? `<br><span style="font-size:11px;color:#777777">Shared door</span>` : ""}</td><td align="right" style="${line}padding:10px 12px;text-align:right;white-space:nowrap">${one ? "" : code(k.pin, 18) + "<br>"}${press(k)}</td></tr>`; }).join("");
  const how = (keys.some((k) => k.model !== "keypad") ? `<b>${tick}</b> Lever lock: touch the round keypad, type the code, press ${tick} in the middle.<br>` : "")
    + (keys.some((k) => k.model === "keypad") ? `<b>#</b> Square keypad: type the code, press # (lower right).` : "");
  return `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:separate;border-spacing:0;border:1px solid #dddddd;border-radius:10px;background:#ffffff">`
    + (one ? `<tr><td colspan="2" align="center" style="padding:14px 12px;text-align:center"><span style="font-size:11px;color:#777777;letter-spacing:1px">ONE CODE FOR ALL DOORS</span><br>${code(keys[0].pin, 28)}</td></tr>` : "")
    + rows + `</table><div style="font-size:12px;color:#555555;line-height:1.5;margin-top:8px">${how}</div>`;
}
function cancelLines(cp, st) {
  if (!cp) return [];
  // deno-lint-ignore no-explicit-any
  let terms: any[] = ((st?.cx_rules || {})[cp.id] || {}).terms || [];
  if (!terms.length) {
    if (cp.free_until_hours_before == null) terms = [{ pen: Number(cp.penalty_percent) === 0 ? "none" : "percent", val: cp.penalty_percent ?? 100, bef: "any" }];
    else if (Number(cp.free_until_hours_before) > 0) terms = [{ pen: "percent", val: cp.penalty_percent ?? 100, bef: "less", n: cp.free_until_hours_before, unit: "hours" }];
  }
  const per = (t) => `${t.n} ${t.unit === "days" ? (Number(t.n) === 1 ? "day" : "days") : (Number(t.n) === 1 ? "hour" : "hours")}`;
  const pen = (t) => t.pen === "none" ? "free of charge" : t.pen === "first_night" ? "the first night is charged" : t.pen === "fixed" ? `₱${t.val} is charged` : Number(t.val) >= 100 ? "100% of the payment is charged (no refund)" : `${t.val}% of the payment is charged`;
  const out = [];
  if (!terms.length) out.push("Free cancellation.");
  const anyT = terms.find((t) => t.bef === "any");
  if (anyT) out.push(anyT.pen === "none" ? "Free cancellation at any time." : Number(anyT.val) >= 100 && anyT.pen === "percent" ? "Non-refundable: no cancellation and no refund once booked." : `If you cancel at any time, ${pen(anyT)}.`);
  const less = terms.filter((t) => t.bef === "less").sort((a, b) => (b.unit === "days" ? b.n * 24 : b.n) - (a.unit === "days" ? a.n * 24 : a.n));
  const more = terms.filter((t) => t.bef === "more");
  if (less.length && !more.length && !anyT) out.push(`Free cancellation until ${per(less[0])} before check-in.`);
  for (const t of more) out.push(`Cancel more than ${per(t)} before check-in: ${pen(t)}.`);
  for (const t of less) out.push(`Cancel less than ${per(t)} before check-in: ${pen(t)}.`);
  if (terms.length && !(anyT && anyT.pen !== "none")) out.push("No-show: 100% of the payment is charged.");
  return out;
}

// Booking confirmation: professional, print-friendly (white page, black text, thin red accents, little ink)
function proConfirm(d) {
  var E = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  var N = function (s) { return E(s).replace(/\n/g, "<br>"); };
  var R = "#c8102e", K = "#111111", G = "#6b6b6b", L = "#dddddd", F = "font-family:Arial,Helvetica,sans-serif";
  var ic = function (ch) { return '<span style="display:inline-block;width:22px;color:' + R + ';font-size:15px;line-height:1">' + ch + "\uFE0E</span>"; };
  var row = function (i, l, v) { return '<tr><td style="padding:9px 0;border-bottom:1px solid #eeeeee;width:26px;vertical-align:top">' + ic(i) + '</td><td style="padding:9px 0;border-bottom:1px solid #eeeeee;color:' + G + ';font-size:13px;width:38%;vertical-align:top">' + l + '</td><td style="padding:9px 0;border-bottom:1px solid #eeeeee;color:' + K + ';font-size:14px;font-weight:bold;vertical-align:top">' + v + "</td></tr>"; };
  var box = function (i, l, v, s) { return '<td style="width:33%;padding:12px 10px;border:1px solid ' + L + ';vertical-align:top">' + '<div style="color:' + G + ';font-size:11px;letter-spacing:1px;text-transform:uppercase">' + ic(i) + l + '</div><div style="color:' + K + ';font-size:16px;font-weight:bold;margin-top:6px">' + v + '</div><div style="color:' + G + ';font-size:12px;margin-top:2px">' + s + "</div></td>"; };
  var h = function (t) { return '<div style="color:' + K + ';font-size:12px;font-weight:bold;letter-spacing:2px;text-transform:uppercase;margin:26px 0 8px;padding-bottom:6px;border-bottom:2px solid ' + K + '">' + t + "</div>"; };
  var o = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light only"></head>'
    + '<body style="margin:0;padding:0;background:#ffffff;' + F + ';color:' + K + '"><div style="max-width:640px;margin:0 auto;padding:24px 22px;background:#ffffff">';
  // header
  o += '<table style="width:100%;border-collapse:collapse"><tr><td style="vertical-align:middle">' + (d.logo ? '<img src="' + E(d.logo) + '" alt="' + E(d.name) + '" style="max-height:54px;display:block">' : '<div style="font-size:24px;font-weight:bold">' + E(d.name) + "</div>")
    + '</td><td style="text-align:right;vertical-align:middle"><div style="color:' + G + ';font-size:11px;letter-spacing:2px;text-transform:uppercase">Booking confirmation</div><div style="font-size:26px;font-weight:bold;color:' + K + '">No. ' + E(d.no) + "</div></td></tr></table>";
  o += '<table style="width:100%;border-collapse:collapse;margin:14px 0 0"><tr><td style="width:70px;height:3px;background:' + R + ';font-size:0;line-height:0">&nbsp;</td><td style="height:3px;background:' + K + ';font-size:0;line-height:0">&nbsp;</td></tr></table>';
  // message
  if (d.showMsg) o += '<div style="font-size:18px;font-weight:bold;margin:22px 0 6px">' + N(d.msgOpen) + '</div><div style="font-size:14px;line-height:1.6;color:#333333">' + N(d.msgText) + "</div>";
  if (d.cmOpen) o += '<div style="font-size:13px;line-height:1.6;color:#333333;margin-top:10px">' + N(d.cmOpen) + "</div>";
  o += '<div style="margin:16px 0 0"><span style="display:inline-block;border:1.5px solid ' + R + ';color:' + R + ';font-size:12px;font-weight:bold;letter-spacing:1.5px;padding:5px 12px;border-radius:999px">&#10003; ' + E(d.status || "CONFIRMED") + "</span></div>";
  // stay
  if (d.showBk) {
    o += h("Your stay") + '<table style="width:100%;border-collapse:collapse"><tr>' + box("\u2198", "Check-in", E(d.ciD), "from " + E(d.ciT)) + box("\u2197", "Check-out", E(d.coD), "until " + E(d.coT)) + box("\u263E", E(d.unitsLabel), E(d.units), d.unitsLabel === "Hours" ? "hours" : (Number(d.units) === 1 ? "night" : "nights")) + "</tr></table>";
    o += h("Booking details") + '<table style="width:100%;border-collapse:collapse">' + row("\u263A", "Guest", E(d.guest)) + row("\u2302", "Room", E(d.room)) + (d.plan ? row("\u2605", "Rate plan", E(d.plan)) : "") + row("\u263B", "Guests", E(d.guests)) + (d.booked ? row("\u270E", "Booked on", E(d.booked)) : "") + "</table>";
    o += h("Payment") + '<table style="width:100%;border-collapse:collapse;font-size:14px">'
      + (d.lines || []).map(function (l) { return '<tr><td style="padding:6px 0;color:#333333">' + E(l[0]) + '</td><td style="padding:6px 0;text-align:right;' + (l[2] ? "color:#1a7f45;" : "") + '">' + E(l[1]) + "</td></tr>"; }).join("")
      + (d.lines && d.lines.length ? '<tr><td colspan="2" style="padding:0;border-bottom:1px solid #eeeeee;font-size:0;line-height:0">&nbsp;</td></tr>' : "")
      + '<tr><td style="padding:7px 0;color:' + G + '">Total</td><td style="padding:7px 0;text-align:right;font-weight:bold">' + E(d.total) + "</td></tr>"
      + '<tr><td style="padding:7px 0;color:' + G + ';border-bottom:1px solid #eeeeee">Paid</td><td style="padding:7px 0;text-align:right;border-bottom:1px solid #eeeeee">' + E(d.paid) + "</td></tr>"
      + '<tr><td style="padding:12px 0 12px 12px;border-left:3px solid ' + R + ';font-weight:bold;font-size:15px">' + (d.paidFull ? "Paid in full" : "Balance due") + '</td><td style="padding:12px 0;text-align:right;font-weight:bold;font-size:20px;color:' + (d.paidFull ? K : R) + '">' + E(d.bal) + "</td></tr></table>";
    if (d.showPay) o += '<div style="font-size:13px;color:#333333;margin-top:6px">' + ic("\u20B1") + (d.paidFull ? "Thank you, your stay is fully paid." : "Payment method: <b>" + E(d.payMethod) + "</b>. The balance is paid at check-in (cash, GCash or card).") + "</div>"
      + (d.payNote && !d.paidFull ? '<div style="font-size:12px;color:#555555;margin-top:4px;line-height:1.5">' + N(d.payNote) + "</div>" : "");
  }
  // cancellation
  if (d.showCanc && ((d.cancLines || []).length || d.cancDesc)) {
    o += h("Cancellation policy") + '<div style="border:1px solid ' + L + ';padding:12px 14px;font-size:13px;line-height:1.7">' + (d.cancTitle ? '<div style="font-weight:bold;margin-bottom:4px">' + ic("\u2691") + E(d.cancTitle) + "</div>" : "")
      + d.cancLines.map(function (l) { return "&bull; " + E(l); }).join("<br>") + (d.cancDesc ? '<div style="color:' + G + ';margin-top:6px">' + N(d.cancDesc) + "</div>" : "") + "</div>";
  }
  // contact
  o += h("Need help?") + '<table style="width:100%;border-collapse:collapse;font-size:13px">'
    + (d.phone ? '<tr><td style="padding:4px 0">' + ic("\u260E") + E(d.phone) + "</td></tr>" : "")
    + (d.mail ? '<tr><td style="padding:4px 0">' + ic("\u2709") + '<a href="mailto:' + E(d.mail) + '" style="color:' + K + '">' + E(d.mail) + "</a></td></tr>" : "")
    + (d.addr ? '<tr><td style="padding:4px 0">' + ic("\u2316") + E(d.addr) + "</td></tr>" : "") + "</table>";
  if (d.manage) o += d.manage;
  if (d.cmClose) o += '<div style="font-size:13px;line-height:1.6;color:#333333;margin-top:18px">' + N(d.cmClose) + "</div>";
  if (d.showClose) o += '<div style="font-size:14px;line-height:1.6;font-weight:bold;margin-top:22px">' + N(d.close) + "</div>";
  o += '<div style="border-top:1px solid ' + L + ';margin-top:26px;padding-top:12px;color:' + G + ';font-size:11px;text-align:center">' + E(d.name) + (d.addr ? " &middot; " + E(d.addr) : "") + "<br>Please keep this confirmation and show it at check-in.</div></div></body></html>";
  return o;
}

function render(type, ctx) {
  const all = (ctx.st.ae_tpl || {})[type] || {};
  const T = all["English UK"] || Object.values(all)[0] || DEF[type];
  const proKey = type === "key" && (T.design || "pro") === "pro";
  const c = proKey ? "#ffffff" : (T.color || "#EFEFF1"), acc = proKey ? "#c8102e" : DARK.includes(c) ? c : "#b0201c", onDark = !proKey && DARK.includes(c);
  const x0 = ctx.x || {};
  const b = ctx.b, g = ctx.g || {}, br = ctx.br || {};
  const days = br.check_in ? Math.max(0, Math.round((new Date(dayKey(br.check_in)).getTime() - new Date(dayKey(Date.now())).getTime()) / 864e5)) : 0;
  const fill = (s) => String(s || "").replace(/#FirstName#/g, g.first_name || "Guest").replace(/#LastName#/g, g.last_name || "").replace(/#MiddleName#/g, "")
    .replace(/#PropertyName#/g, ctx.p.name || "").replace(/#BookingNumber#/g, String(b.booking_no || "")).replace(/#DaysBeforeArrival#/g, days === 1 ? "1 day" : days + " days");
  const ws = ctx.st.ws_pub || ctx.st.ws || {}, ct = (ws.sec || {}).contacts || {};
  const phone = ((ct.phones || [])[0] || {}).ph || (((ctx.st.pmain || {}).phones || [])[0] || {}).n || "";
  const mail = ((ct.emails || [])[0] || {}).em || (ctx.st.pmain || {}).email_guest || "";
  const addr = ct.addr || (ctx.st.pmain || {}).street || "";
  const nights = br.check_in ? Math.max(1, Math.round((new Date(dayKey(br.check_out)).getTime() - new Date(dayKey(br.check_in)).getTime()) / 864e5)) : 1;
  const hrs = br.check_in ? Math.round((new Date(br.check_out).getTime() - new Date(br.check_in).getTime()) / 36e5 * 10) / 10 : 0, isShort = hrs > 0 && hrs < 24;
  const h2 = (t) => `<div style="color:${acc};font-size:18px;font-weight:700;margin:0 0 8px">${t}</div>`;
  if (type === "confirm" && (T.design || "pro") === "pro") {
    // deno-lint-ignore no-explicit-any
    const sec = (k) => (T.secs || []).find((s: any) => s.k === k) || { on: false };
    const m = sec("msg"), cl = sec("close"), pm = /Payment: ([^|]+)/.exec(b.notes || "");
    // texts from Staylo › Comments (opening, closing, and the note of the payment method)
    // deno-lint-ignore no-explicit-any
    const cmFor = (st: any, payName: string) => { const c = st.comments || {}, id = ((st.paymethods || []).find((x: any) => x.name === payName) || {}).id, pc = (c.pay || {})[id] || {};
      return { cmOpen: c.open || "", cmClose: [pc.close, c.close].filter(Boolean).join("\n\n") }; };
    const due = Number(b.total || 0) - Number(b.paid || 0);
    const logoUrl0 = /^https:\/\//.test(ctx.st.ae_logo || "") ? ctx.st.ae_logo : (ws.logo && /^https?:/.test(ws.logo) ? ws.logo : "");
    const html = proConfirm({
      name: ctx.p.name || "", logo: logoUrl0, addr, phone, mail, no: b.booking_no || "",
      showMsg: m.on !== false, msgOpen: fill(m.f?.[0]?.[2] || ""), msgText: fill(m.f?.[1]?.[2] || ""),
      status: b.status === "cancelled" ? "CANCELLED" : "CONFIRMED",
      showBk: !!b.id, ciD: br.check_in ? fmtD(br.check_in) : "", ciT: br.check_in ? fmtT(br.check_in) : "", coD: br.check_out ? fmtD(br.check_out) : "", coT: br.check_out ? fmtT(br.check_out) : "",
      unitsLabel: isShort ? "Hours" : "Nights", units: isShort ? hrs : nights,
      guest: `${g.first_name || ""} ${g.last_name || ""}`.trim() || "Guest", room: ctx.rt?.name || "Room", plan: ctx.rp?.name || "", guests: String(br.adults || 1),
      booked: b.created_at ? fmtD(b.created_at) : "",
      total: peso(b.total), paid: peso(b.paid), bal: peso(Math.max(0, due)), paidFull: due <= 0 && Number(b.total) > 0,
      lines: priceLines(ctx, isShort ? hrs + " hours" : nights + " night" + (Number(nights) === 1 ? "" : "s")),
      showPay: sec("pay").on !== false, payMethod: pm ? pm[1].trim() : "Pay at the hostel",
      showCanc: sec("canc").on !== false, cancTitle: ctx.cp?.name || "", cancLines: ctx.cp?.description ? [] : cancelLines(ctx.cp, ctx.st), cancDesc: ctx.cp?.description || "",
      ...cmFor(ctx.st, pm ? pm[1].trim() : ""),
      manage: b.status !== "cancelled" ? manageHtml(b, "#c8102e") : "",
      showClose: cl.on !== false, close: fill(cl.f?.[0]?.[2] || ""),
    });
    return { subject: fill(T.subj || DEF[type].subj), html };
  }
  let body = "";
  for (const s of T.secs || []) {
    if (!s.on) continue;
    let x = "";
    if (s.k === "msg") x = `<div style="color:${acc};font-size:20px;margin-bottom:8px">${nl(fill(s.f?.[0]?.[2]))}</div>` + (s.f?.[1] ? `<div style="font-size:14px;line-height:1.6">${nl(fill(s.f[1][2]))}</div>` : "");
    else if (s.k === "bk" && b.id) {
      const bal = Number(b.total) - Number(b.paid || 0);
      x = h2("Booking details") + `<div style="font-size:13px;margin-bottom:8px">Booking No. <b>${esc(b.booking_no)}</b></div>`
        + `<table style="width:100%;border-collapse:collapse;font-size:13px"><tr><td style="border:1px solid #eee;padding:8px">Check-in<br><b>${fmtD(br.check_in)}</b> from ${fmtT(br.check_in)}</td><td style="border:1px solid #eee;padding:8px">Check-out<br><b>${fmtD(br.check_out)}</b> until ${fmtT(br.check_out)}</td><td style="border:1px solid #eee;padding:8px;text-align:center">${isShort ? `Hours<br><b>${hrs}</b>` : `Nights<br><b>${nights}</b>`}</td></tr></table>`
        + `<table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:10px"><tr style="background:${c}"><td style="padding:8px">Room</td><td style="padding:8px">Guests</td><td style="padding:8px;text-align:right">Total</td></tr>`
        + `<tr><td style="padding:8px;border-bottom:1px solid #eee">${esc(ctx.rt?.name || "Room")}${ctx.rp?.name ? `<br><span style="color:#777">${esc(ctx.rp.name)}</span>` : ""}</td><td style="padding:8px;border-bottom:1px solid #eee">${br.adults || 1}</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${peso(b.total)}</td></tr>`
        + `<tr><td colspan="2" style="padding:8px;text-align:right">Paid</td><td style="padding:8px;text-align:right">${peso(b.paid)}</td></tr>`
        + `<tr><td colspan="2" style="padding:8px;text-align:right"><b>Balance due</b></td><td style="padding:8px;text-align:right"><b>${peso(bal)}</b></td></tr></table>`;
    } else if (s.k === "pay" && b.id) {
      const pm = /Payment: ([^|]+)/.exec(b.notes || "");
      const due = Number(b.total) - Number(b.paid || 0);
      x = due <= 0 && Number(b.total) > 0 ? `<div style="font-size:14px"><b>Paid in full.</b> Thank you!</div>`
        : `<div style="font-size:14px">Payment method: <b>${esc(pm ? pm[1].trim() : "Pay at the hostel")}</b>${due > 0 ? ". The balance is paid at check-in (cash, GCash or card)." : "."}</div>`;
    } else if (s.k === "canc" && b.id) {
      const cp = ctx.cp, lines = cancelLines(cp, ctx.st);
      x = h2("Cancellation terms") + `<div style="font-size:13px;line-height:1.6">${cp ? `<b>${esc(cp.name)}</b><br>` : ""}${cp?.description ? nl(cp.description) : lines.map((l) => "• " + esc(l)).join("<br>")}<br><span style="color:#777">To change or cancel, contact us${phone ? " by phone " + esc(phone) : ""}${mail ? " or email " + esc(mail) : ""}.</span>${b.status !== "cancelled" ? manageHtml(b, acc) : ""}</div>`;
    } else if (s.k === "keys" && (x0.keys || []).length) {
      x = h2("Your door codes")
        + (x0.early ? `<div style="background:#FBE9E7;color:${RED};border-radius:8px;padding:10px 12px;font-size:13px;margin-bottom:10px"><b>Note:</b> your code is ready, but it only opens the door from your check-in time: <b>${esc(x0.from)}</b>.</div>` : "")
        + keysCard(x0.keys)
        + `<div style="font-size:13px;color:#555;margin-top:10px">Works from <b>${esc(x0.from)}</b> until <b>${esc(x0.to)}</b></div>`
        + howtoBtn(x0.keys.every((k) => k.model === "keypad") ? "keypad" : x0.keys.every((k) => k.model !== "keypad") ? "lever" : "");
    } else if (s.k === "wifi" && (x0.wifi || []).length) {
      x = h2("Free Wi-Fi") + `<div style="font-size:14px;line-height:1.5;margin-bottom:6px">Join <b>${esc(x0.wifi[0].ssid)}</b>. A page opens — type the code.${x0.wifi.length > 1 ? " When a code ends, use the next one." : ""}</div>`
        + x0.wifi.map((w, i) => `<table style="width:100%;border-collapse:collapse;margin-top:6px"><tr><td style="padding:10px 14px;border:1px solid #E4E5E8;border-radius:10px 0 0 10px;font-size:13px;color:#555">${x0.wifi.length > 1 ? `Code ${i + 1} · ` : ""}${esc(w.label)}</td><td style="padding:10px 14px;border:1px solid #E4E5E8;border-left:0;border-radius:0 10px 10px 0;text-align:right;font:700 20px/1 monospace;letter-spacing:2px">${esc(w.code)}</td></tr></table>`).join("")
        + `<div style="font-size:12px;color:#777;margin-top:6px">Time starts when you first log in · 1 device per code</div>`;
    } else if (s.k === "link" && x0.link) {
      x = `<a href="${esc(x0.link)}" style="display:block;text-align:center;background:${RED};color:#ffffff;text-decoration:none;padding:14px;border-radius:999px;font-weight:700;font-size:15px">Open my key</a>`;
    } else if (s.k === "survey") {
      const link = "https://book.8hostel.com/review.html?" + (b.id && b.id !== "x" ? "b=" + encodeURIComponent(b.id) : "demo=1");
      x = link ? `<a href="${esc(link)}" style="display:inline-block;background:${acc};color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-size:14px">Leave your feedback</a>` : "";
    } else if (s.f) x = `<div style="font-size:14px;line-height:1.6${s.k === "close" ? ";font-weight:600" : ""}">${nl(fill(s.f[0][2]))}</div>`;
    if (x) body += `<div style="border-top:1px solid #eee;padding:14px 0">${x}</div>`;
  }
  const logoUrl = /^https:\/\//.test(ctx.st.ae_logo || "") ? ctx.st.ae_logo : (ws.logo && /^https?:/.test(ws.logo) ? ws.logo : "");
  const logo = logoUrl ? `<img src="${esc(logoUrl)}" alt="${esc(ctx.p.name)}" style="max-height:56px">` : `<b style="font-size:24px;color:${onDark ? "#ffffff" : acc}">${esc(ctx.p.name)}</b>`;
  const html = `<!doctype html><html><body style="margin:0;background:${c};font-family:Arial,Helvetica,sans-serif;color:#222"><div style="max-width:600px;margin:0 auto;padding:16px">`
    + `<table style="width:100%"><tr><td>${logo}</td><td style="text-align:right;font-size:11px;color:${onDark ? "#cccccc" : "#555"}">${esc(ctx.p.name)}<br>${esc(addr)}</td></tr></table>`
    + (proKey ? `<table style="width:100%;border-collapse:collapse;margin:12px 0 0"><tr><td style="width:70px;height:3px;background:#c8102e;font-size:0;line-height:0">&nbsp;</td><td style="height:3px;background:#111111;font-size:0;line-height:0">&nbsp;</td></tr></table>` : "")
    + `<div style="background:#fff;padding:6px 20px;margin-top:12px;border-radius:6px">${body}</div>`
    + `<div style="font-size:11px;color:${onDark ? "#bbbbbb" : "#777"};text-align:center;padding:12px">${esc(ctx.p.name)}${phone ? " · " + esc(phone) : ""}${mail ? " · " + esc(mail) : ""}</div></div></body></html>`;
  return { subject: fill(T.subj || DEF[type].subj), html };
}

async function brevo(to, toName, subject, html, fromName, replyTo, cc) {
  const key = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM");
  if (!key || !from) throw new Error("Email is not set up yet (BREVO_API_KEY / MAIL_FROM)");
  const body = { sender: { name: fromName || "Staylo", email: from }, to: [{ email: to, name: toName || to }], subject, htmlContent: html };
  if (replyTo) body.replyTo = { email: replyTo };
  if (cc && cc.length) body.bcc = cc.map((e) => ({ email: e }));
  const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": key, "Content-Type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error("Brevo: " + (j.message || r.status)); }
}

// settings of a property. If there is more than one row (old saves), use the fullest one, so the
// "Point of sale" tick boxes and templates you saved are never lost.
// deno-lint-ignore no-explicit-any
function pickSettings(rows: any): any {
  const list = (Array.isArray(rows) ? rows : rows ? [rows] : []).map((r) => r?.settings).filter((x) => x && typeof x === "object");
  list.sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length);
  return list[0] || {};
}

async function context(sb, bookingId) {
  const { data: b } = await sb.from("bookings").select("*").eq("id", bookingId).single();
  if (!b) throw new Error("Booking not found");
  if (!b.property_id) throw new Error("Booking has no property");
  const [{ data: p }, { data: g }, { data: brs }, { data: ps }, { data: svc }] = await Promise.all([
    sb.from("properties").select("*").eq("id", b.property_id).single(),
    b.guest_id ? sb.from("guests").select("*").eq("id", b.guest_id).single() : Promise.resolve({ data: null }),
    sb.from("booking_rooms").select("*").eq("booking_id", b.id).order("check_in"),
    sb.from("property_settings").select("settings").eq("property_id", b.property_id),
    sb.from("booking_services").select("description,quantity,amount").eq("booking_id", b.id),
  ]);
  const br = (brs || [])[0] || {};
  const [{ data: rt }, { data: rp }] = await Promise.all([
    br.room_type_id ? sb.from("room_types").select("name").eq("id", br.room_type_id).single() : Promise.resolve({ data: null }),
    br.rate_plan_id ? sb.from("rate_plans").select("name,cancellation_policy_id").eq("id", br.rate_plan_id).single() : Promise.resolve({ data: null }),
  ]);
  const { data: cp } = rp?.cancellation_policy_id ? await sb.from("cancellation_policies").select("*").eq("id", rp.cancellation_policy_id).single() : { data: null };
  const st = pickSettings(ps);
  return { b, p, g, br, brs: brs || [], svc: svc || [], rt, rp, cp, st, site: "https://book.8hostel.com/" };
}

function rowFor(st, type) { const R = st.ae_rows || []; return R.find((r) => r.t === type) || (type === "confirm" ? { t: "confirm", pos: { be: true } } : null); }
// which "Point of sale" tick box a booking uses: website = be, channels (OTAs) = cm, everything made at the hostel = fd
const CM_SOURCES = ["booking_com", "agoda", "airbnb", "expedia", "trip_com", "hostelworld", "channel"];
function posKey(source) { return source === "official_site" ? "be" : CM_SOURCES.includes(String(source || "")) ? "cm" : "fd"; }
function copies(st, type) { const r = rowFor(st, type); return String(r?.copy || "").split(/[,;\s]+/).filter((e) => /@/.test(e)); }

async function sendFor(sb, bookingId, type, force) {
  const ctx = await context(sb, bookingId);
  const to = ctx.g?.email; if (!to) throw new Error("This guest has no email");
  // booked on the website but not paid yet: no confirmation. xendit-webhook asks again after the payment.
  if (type === "confirm" && ctx.b.pay_hold) return { skipped: "waiting for payment" };
  const sent = ctx.b.emails_sent || {};
  if (!force && sent[type]) return { skipped: "already sent" };
  const r = rowFor(ctx.st, type);
  if (!force && (!r || !(r.pos || {})[posKey(ctx.b.source)])) {
    const found = Object.keys(ctx.st || {}).length > 0;
    console.log("confirm skipped:", ctx.b.booking_no, ctx.b.source, posKey(ctx.b.source), "settings", found ? "found" : "NOT readable", "row", JSON.stringify(r || null));
    return { skipped: `email is off for this booking source (source ${ctx.b.source || "?"} = ${posKey(ctx.b.source)}; saved settings ${found ? "found" : "NOT readable — check the server key"})` };
  }
  const { subject, html } = render(type, ctx);
  await brevo(to, [ctx.g.first_name, ctx.g.last_name].filter(Boolean).join(" "), subject, html, ctx.p.name, ctx.st.pmain?.email_guest, copies(ctx.st, type));
  sent[type] = new Date().toISOString();
  await sb.from("bookings").update({ emails_sent: sent }).eq("id", bookingId);
  return { sent: to };
}

// incomplete booking reminder: one email per lead, with a "Finish my booking" button and an optional promo code
async function sendLead(sb, pr, lead, r) {
  const st = pr.settings || {}, { data: p } = await sb.from("properties").select("name").eq("id", pr.property_id).maybeSingle();
  const all = (st.ae_tpl || {}).incg || {}, T = all["English UK"] || Object.values(all)[0] || DEF.incg;
  const pname = p?.name || "", code = String(r.code || "").trim().toUpperCase();
  const promo = code ? (st.promos || []).find((x) => x.type === "promo" && String(x.code || "").toUpperCase() === code && x.active !== false) : null;
  const fill = (x) => String(x || "").replace(/#FirstName#/g, lead.first_name || "there").replace(/#LastName#/g, lead.last_name || "").replace(/#MiddleName#/g, "").replace(/#PropertyName#/g, pname).replace(/#BookingNumber#/g, "").replace(/#DaysBeforeArrival#/g, "");
  const out = new Date(new Date(lead.check_in + "T00:00:00Z").getTime() + lead.nights * 864e5).toISOString().slice(0, 10);
  const d = (k) => new Date(k + "T00:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const q = new URLSearchParams({ d: lead.check_in, n: String(lead.nights), a: String(lead.adults), e: lead.email });
  if (lead.room_type_id) q.set("rt", lead.room_type_id); if (lead.first_name) q.set("f", lead.first_name); if (lead.last_name) q.set("l", lead.last_name); if (promo) q.set("promo", code);
  const link = "https://book.8hostel.com/book.html?" + q.toString();
  let body = "";
  for (const sec of T.secs || []) {
    if (sec.on === false) continue;
    if (sec.k === "bk") body += `<div style="border-top:1px solid #eee;padding:14px 0"><div style="font-size:13px;color:#777">Your selection</div><div style="font-size:16px;font-weight:700;margin-top:4px">${esc(lead.room_name || "Your room")}</div><div style="font-size:14px;margin-top:4px">${esc(d(lead.check_in))} → ${esc(d(out))} · ${lead.nights} night${lead.nights > 1 ? "s" : ""} · ${lead.adults} guest${lead.adults > 1 ? "s" : ""}</div>${lead.total ? `<div style="font-size:14px;margin-top:4px">Price you saw: <b>₱${Number(lead.total).toLocaleString("en-PH")}</b></div>` : ""}</div>`
      + (promo ? `<div style="border:2px dashed ${RED};border-radius:10px;padding:14px;text-align:center;margin:6px 0 10px"><div style="font-size:13px;color:#555">A little thank-you for coming back</div><div style="font-size:24px;font-weight:800;letter-spacing:2px;color:${RED};margin:6px 0">${esc(code)}</div><div style="font-size:14px"><b>${Number(promo.amount) || 0}% off</b> — already added when you use the button below</div></div>` : "")
      + `<a href="${esc(link)}" style="display:block;text-align:center;background:${RED};color:#ffffff;text-decoration:none;padding:14px;border-radius:999px;font-weight:700;font-size:16px;margin:8px 0 4px">Finish my booking</a><div style="font-size:12px;color:#777;text-align:center">Rooms are not held until you book.</div>`;
    else if (sec.f) body += `<div style="border-top:1px solid #eee;padding:14px 0;font-size:14px;line-height:1.6">${sec.f.map((f) => esc(fill(f[2])).replace(/\n/g, "<br>")).join("<br>")}</div>`;
  }
  const html = `<!doctype html><html><body style="margin:0;background:${T.color || "#fdd2cc"};font-family:Arial,Helvetica,sans-serif;color:#222"><div style="max-width:600px;margin:0 auto;padding:16px"><b style="font-size:22px;color:${RED}">${esc(pname)}</b><div style="background:#fff;padding:6px 20px;margin-top:12px;border-radius:6px">${body}</div><div style="font-size:11px;color:#777;text-align:center;padding:12px">You get this one-time reminder because you started a booking at ${esc(pname)}.</div></div></body></html>`;
  await brevo(lead.email, [lead.first_name, lead.last_name].filter(Boolean).join(" "), fill(T.subj || DEF.incg.subj), html, pname, st.pmain?.email_guest, copies(st, "incg"));
  await sb.from("booking_leads").update({ sent_at: new Date().toISOString() }).eq("id", lead.id);
  return { lead: lead.email };
}

// door key email (from staylock-sync), rendered with YOUR "Door key & Wi-Fi" template
const cleanX = (x) => ({
  keys: (Array.isArray(x?.keys) ? x.keys : []).slice(0, 10).map((k) => ({ door: String(k?.door || "Door").slice(0, 80), pin: String(k?.pin || "").slice(0, 16), common: !!k?.common, model: k?.model === "keypad" ? "keypad" : "lever" })),
  wifi: (Array.isArray(x?.wifi) ? x.wifi : []).slice(0, 6).map((w) => ({ ssid: String(w?.ssid || "Wi-Fi").slice(0, 60), code: String(w?.code || "").slice(0, 24), label: String(w?.label || "").slice(0, 20) })),
  from: String(x?.from || "").slice(0, 60), to: String(x?.to || "").slice(0, 60), early: !!x?.early,
  link: /^https:\/\/(freeboarddraftsurvey\.github\.io|book\.8hostel\.com)\//.test(String(x?.link || "")) ? String(x.link).slice(0, 300) : "",
});
async function sendKey(sb, bookingId, extra) {
  const ctx = await context(sb, bookingId);
  const to = ctx.g?.email; if (!to) throw new Error("This guest has no email");
  ctx.x = cleanX(extra);
  if (!ctx.x.keys.length) throw new Error("No door codes");
  const { subject, html } = render("key", ctx);
  await brevo(to, [ctx.g.first_name, ctx.g.last_name].filter(Boolean).join(" "), subject, html, ctx.p.name, ctx.st.pmain?.email_guest, copies(ctx.st, "key"));
  const sent = ctx.b.emails_sent || {}; sent.key = new Date().toISOString();
  await sb.from("bookings").update({ emails_sent: sent }).eq("id", bookingId);
  return { sent: to };
}

// find a working server key (legacy service_role key, new sb_secret key, or STAYLO_SERVICE_KEY secret)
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

// price breakdown for the guest: room, each extra (early check-in, services, transfer), discounts, taxes
// deno-lint-ignore no-explicit-any
function priceLines(ctx: any, stay: string) {
  // deno-lint-ignore no-explicit-any
  const room = (ctx.brs || []).filter((r: any) => r.active !== false).reduce((a: number, r: any) => a + Number(r.price || 0), 0);
  const L: [string, string, boolean?][] = [];
  if (room > 0) L.push([(ctx.rt?.name || "Room") + " (" + stay + ")", peso(room)]);
  // deno-lint-ignore no-explicit-any
  (ctx.svc || []).forEach((x: any) => { const a = Number(x.amount || 0); if (!a) return;   // amount is already the line total
    L.push([String(x.description || "Extra") + (Number(x.quantity) > 1 ? " × " + x.quantity : ""), a < 0 ? "−" + peso(-a) : peso(a), a < 0]); });
  if (ctx.b?.promo_code) L.push(["Promo code " + ctx.b.promo_code, "applied", true]);
  if (L.length) L.push(["Taxes and fees", "Included in the price"]);
  return L;
}


// ---------- SMS (same phone gateway and secrets as staylock-sync) ----------
function phPhone(raw: string): string | null {
  const d = String(raw || "").replace(/[^0-9+]/g, "");
  if (d.startsWith("+")) return d.length >= 11 ? d : null;
  if (d.startsWith("09") && d.length === 11) return "+63" + d.slice(1);
  if (d.startsWith("63") && d.length === 12) return "+" + d;
  if (d.startsWith("9") && d.length === 10) return "+63" + d;
  return null;
}
async function sendSms(phone: string, text: string): Promise<boolean> {
  const u = Deno.env.get("SMSGATE_USER"), pw = Deno.env.get("SMSGATE_PASS"), to = phPhone(phone);
  if (!u || !pw || !to) return false;
  if (Deno.env.get("SMS_ABROAD") !== "yes" && !/^\+639\d{9}$/.test(to)) return false; // texts abroad cost extra: foreign guests get the email
  try {
    const r = await fetch("https://api.sms-gate.app/3rdparty/v1/message", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(u + ":" + pw) },
      body: JSON.stringify({ textMessage: { text }, phoneNumbers: [to], ...(Number(Deno.env.get("SMSGATE_SIM")) ? { simNumber: Number(Deno.env.get("SMSGATE_SIM")) } : {}) }) });
    return r.ok;
  } catch (_) { return false; }
}

// ---------- pay link (Staylo "Online pay link" / guest chat) and "booking updated" after paid extras ----------
// deno-lint-ignore no-explicit-any
async function sendPayLink(sb: any, bookingId: string, url: string, amount: number, what: string) {
  if (!/^https:\/\/checkout(-staging)?\.xendit\.co\//.test(url)) return { skipped: "not a payment link" };
  const ctx = await context(sb, bookingId), b = ctx.b, g = ctx.g || {}, name = ctx.p.name || "8 Hostel", mail = (ctx.st.pmain || {}).email_guest || "";
  const who = [g.first_name, g.last_name].filter(Boolean).join(" "), done: string[] = [];
  if (g.email) {
    const html = `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#111"><div style="max-width:560px;margin:0 auto;padding:18px 12px"><div style="background:#fff;border-radius:12px;padding:24px 22px">`
      + `<div style="font-size:20px;font-weight:bold">${esc(name)}</div><table style="width:100%;border-collapse:collapse;margin:12px 0 16px"><tr><td style="width:70px;height:3px;background:#c8102e;font-size:0">&nbsp;</td><td style="height:3px;background:#111;font-size:0">&nbsp;</td></tr></table>`
      + `<div style="font-size:15px">Hi ${esc(g.first_name || "there")},</div><div style="font-size:14px;color:#444;line-height:1.5;margin-top:6px">Here is your payment link for booking <b>#${esc(String(b.booking_no))}</b>:</div>`
      + `<div style="font-size:14px;margin-top:10px">${esc(what || "Payment")}</div><div style="font-size:26px;font-weight:bold;margin:6px 0 16px">${peso(amount)}</div>`
      + `<a href="${esc(url)}" style="display:inline-block;background:#1E7A35;color:#fff;text-decoration:none;font-weight:bold;padding:14px 26px;border-radius:10px">Pay now</a>`
      + `<div style="font-size:12px;color:#666;margin-top:12px;line-height:1.5">Pay online by QR, GCash, Maya, card or bank. The link works for 24 hours. You get a confirmation email after paying.</div></div></div></body></html>`;
    await brevo(g.email, who, "Payment link · booking " + b.booking_no + " · " + name, html, name, mail || null, []); done.push(g.email);
  }
  if (g.phone && await sendSms(g.phone, name + ": pay " + peso(amount).replace("₱", "PHP ") + " for booking #" + b.booking_no + " here: " + url)) done.push("SMS " + g.phone);
  return done.length ? { sent: done.join(" + ") } : { skipped: "This guest has no email or phone" };
}
// deno-lint-ignore no-explicit-any
async function sendUpdate(sb: any, bookingId: string, text: string, amount: number) {
  const ctx = await context(sb, bookingId), b = ctx.b, g = ctx.g || {}, name = ctx.p.name || "8 Hostel", pm = ctx.st.pmain || {}, mail = pm.email_guest || "";
  const failed = /^NOT ADDED/.test(text), why = failed ? text.replace(/^NOT ADDED:\s*/, "").replace(/^.*?ERROR:\s*/, "") : "";
  // deno-lint-ignore no-explicit-any
  const live = ctx.brs.filter((r: any) => r.active !== false), first = live[0] || ctx.br, last = live[live.length - 1] || ctx.br;
  const { data: u } = first.unit_id ? await sb.from("units").select("name").eq("id", first.unit_id).maybeSingle() : { data: null };
  const { data: rt } = first.room_type_id ? await sb.from("room_types").select("name").eq("id", first.room_type_id).maybeSingle() : { data: null };
  const bal = Math.max(0, Number(b.total || 0) - Number(b.paid || 0)), who = [g.first_name, g.last_name].filter(Boolean).join(" "), done: string[] = [];
  const row = (a: string, v: string, bold?: boolean) => `<tr><td style="padding:8px 0;color:#555;border-bottom:1px solid #eee">${a}</td><td style="padding:8px 0;text-align:right;border-bottom:1px solid #eee;${bold ? "font-weight:bold;font-size:17px;color:#111" : ""}">${v}</td></tr>`;
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#111"><div style="max-width:560px;margin:0 auto;padding:18px 12px"><div style="background:#fff;border-radius:12px;padding:24px 22px">`
    + `<div style="font-size:20px;font-weight:bold">${esc(name)}</div><table style="width:100%;border-collapse:collapse;margin:12px 0 16px"><tr><td style="width:70px;height:3px;background:#c8102e;font-size:0">&nbsp;</td><td style="height:3px;background:#111;font-size:0">&nbsp;</td></tr></table>`
    + (failed
      ? `<div style="font-size:11px;letter-spacing:2px;color:#c8102e;font-weight:bold">PAYMENT RECEIVED — PLEASE READ</div><div style="font-size:14px;color:#444;line-height:1.5;margin-top:8px">Hi ${esc(g.first_name || "there")}, we received your payment of <b>${peso(amount)}</b>, but we could not add it to your booking: ${esc(why)}. Our team will contact you to fix it or refund you.</div>`
      : `<div style="font-size:11px;letter-spacing:2px;color:#1E7A35;font-weight:bold">BOOKING UPDATED — PAYMENT CONFIRMED</div><div style="font-size:14px;color:#444;line-height:1.5;margin-top:8px">Hi ${esc(g.first_name || "there")}, thank you! Your payment is received and your booking is updated.</div>`)
    + `<table style="width:100%;border-collapse:collapse;font-size:14px;margin-top:14px">`
    + row("Booking No.", esc(String(b.booking_no || ""))) + (failed ? "" : row("Added", esc(text)))
    + row("Room", esc([rt?.name, u?.name].filter(Boolean).join(" · ") || "Your room"))
    + row("Check-in", esc(first.check_in ? fmtD(first.check_in) + " " + fmtT(first.check_in) : ""))
    + row("Check-out", esc(last.check_out ? fmtD(last.check_out) + " " + fmtT(last.check_out) : ""))
    + row("Amount paid now", peso(amount), true) + row("Booking total", peso(b.total)) + row(bal > 0 ? "Remaining balance" : "Balance", bal > 0 ? peso(bal) : "Paid in full ✓")
    + `</table><div style="font-size:12px;color:#777;margin-top:14px">Your door code follows the new times by itself. Questions? Use the front desk chat on your key page${mail ? " or email " + esc(mail) : ""}.</div></div></div></body></html>`;
  if (g.email) { await brevo(g.email, who, (failed ? "Payment received · action needed · booking " : "Booking updated · ") + b.booking_no + " · " + name, html, name, mail || null, failed && mail ? [mail] : []); done.push(g.email); }
  const sms = failed ? name + ": we received " + peso(amount).replace("₱", "PHP ") + " for booking #" + b.booking_no + " but could not add it. Our team will contact you."
    : name + ": paid " + peso(amount).replace("₱", "PHP ") + ". Booking #" + b.booking_no + " updated: " + text.slice(0, 90) + ". Check-out " + (last.check_out ? fmtD(last.check_out) + " " + fmtT(last.check_out) : "") + ".";
  if (g.phone && await sendSms(g.phone, sms)) done.push("SMS " + g.phone);
  return { sent: done.join(" + ") || "nobody" };
}

// ---------- extra person confirmation: sent by xendit-webhook after the guest pays for extra person(s) in the chat ----------
// deno-lint-ignore no-explicit-any
async function sendExtra(sb: any, bookingId: string, persons: number, amount: number, nights = 1) {
  const ctx = await context(sb, bookingId), b = ctx.b, g = ctx.g || {};
  if (!g.email) return { skipped: "no guest email" };
  // deno-lint-ignore no-explicit-any
  const live = ctx.brs.filter((r: any) => r.active !== false);
  // deno-lint-ignore no-explicit-any
  const ids = live.map((r: any) => r.unit_id).filter(Boolean);
  const { data: us } = ids.length ? await sb.from("units").select("id,name").in("id", ids) : { data: [] };
  // deno-lint-ignore no-explicit-any
  const unit = live.map((r: any) => ((us || []).find((u: any) => u.id === r.unit_id) || {}).name).filter(Boolean).join(", ");
  const first = live[0] || ctx.br, last = live[live.length - 1] || ctx.br;
  // deno-lint-ignore no-explicit-any
  const allX = ctx.svc.filter((x: any) => /^Extra person/i.test(x.description || "")).reduce((a: number, x: any) => a + (Number(x.quantity) || 0), 0);
  const name = ctx.p.name || "8 Hostel", pm = ctx.st.pmain || {}, mail = pm.email_guest || "";
  const n = Math.max(1, persons | 0), who = [g.first_name, g.last_name].filter(Boolean).join(" ");
  const row = (a: string, v: string, bold?: boolean) => `<tr><td style="padding:8px 0;color:#555;border-bottom:1px solid #eee">${a}</td><td style="padding:8px 0;text-align:right;border-bottom:1px solid #eee;${bold ? "font-weight:bold;font-size:17px;color:#111" : ""}">${v}</td></tr>`;
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#111"><div style="max-width:560px;margin:0 auto;padding:18px 12px"><div style="background:#fff;border-radius:12px;padding:24px 22px">`
    + `<div style="font-size:20px;font-weight:bold">${esc(name)}</div>`
    + `<table style="width:100%;border-collapse:collapse;margin:12px 0 16px"><tr><td style="width:70px;height:3px;background:#c8102e;font-size:0">&nbsp;</td><td style="height:3px;background:#111;font-size:0">&nbsp;</td></tr></table>`
    + `<div style="font-size:11px;letter-spacing:2px;color:#1E7A35;font-weight:bold">ADDITIONAL PAYMENT CONFIRMED</div>`
    + `<div style="font-size:18px;font-weight:bold;margin:6px 0 4px">${n} extra person${n > 1 ? "s" : ""} added to your room ✓</div>`
    + `<div style="font-size:14px;color:#444;line-height:1.5">Hi ${esc(g.first_name || "there")}, thank you! Your payment is received. We will prepare an extra foam mattress, pillow and blanket for each extra person.</div>`
    + `<table style="width:100%;border-collapse:collapse;font-size:14px;margin-top:14px">`
    + row("Guest", "<b>" + esc(who || "Guest") + "</b>")
    + row("Booking No.", esc(String(b.booking_no || "")))
    + row("Room", esc([ctx.rt?.name, unit].filter(Boolean).join(" · ") || "Your room"))
    + row("Check-in", esc(first.check_in ? fmtD(first.check_in) + " " + fmtT(first.check_in) : ""))
    + row("Check-out", esc(last.check_out ? fmtD(last.check_out) + " " + fmtT(last.check_out) : ""))
    + row("Extra persons added now", String(n))
    + row("Nights", String(Math.max(1, nights | 0)))
    + (allX > n ? row("Extra persons on this booking", String(allX)) : "")
    + row("Amount paid", peso(amount), true)
    + `</table>`
    + `<div style="font-size:13px;color:#444;line-height:1.5;margin-top:14px">The room is made for its listed number of guests, so it will be a little tight. Your extra guests are registered with your booking and use the same door code. Please keep the house rules (no smoking, keep noise low).</div>`
    + `<div style="font-size:12px;color:#777;margin-top:14px">Questions? Use the front desk chat on your key page${mail ? " or email " + esc(mail) : ""}.</div></div></div></body></html>`;
  await brevo(g.email, who, "Extra person confirmed · booking " + b.booking_no + " · " + name, html, name, mail || null, []);
  return { sent: g.email };
}

// ---------- payment receipt (acknowledgement receipt) emailed to the guest after every payment ----------
const PAY_NAMES: Record<string, string> = { cash: "Cash", gcash: "GCash", maya: "Maya", card: "Card", bank: "Bank transfer", xendit: "Online payment", ota: "Paid to OTA" };
// deno-lint-ignore no-explicit-any
async function sendReceipt(sb: any, paymentId: string) {
  const { data: pay } = await sb.from("payments").select("*").eq("id", paymentId).maybeSingle();
  if (!pay || !pay.booking_id || !Number(pay.amount)) return { skipped: "no payment" };
  if (pay.method === "ota") return { skipped: "paid to the OTA, not to the hostel" };
  const ctx = await context(sb, pay.booking_id), b = ctx.b, g = ctx.g || {};
  if (!g.email) return { skipped: "no guest email" };
  const { data: pays } = await sb.from("payments").select("amount,status").eq("booking_id", b.id);
  // deno-lint-ignore no-explicit-any
  const sum = (pays || []).filter((x: any) => x.status !== "void").reduce((a: number, x: any) => a + Number(x.amount || 0), 0);
  const paidAll = Math.max(Number(b.paid || 0), sum), bal = Math.max(0, Number(b.total || 0) - paidAll);
  const refund = Number(pay.amount) < 0, when = pay.paid_at || pay.created_at || new Date().toISOString();
  const no = "AR-" + String(when).slice(0, 10).replace(/-/g, "") + "-" + String(pay.id).slice(0, 4).toUpperCase();
  const pm = ctx.st.pmain || {}, name = ctx.p.name || "8 Hostel";
  const addr = [pm.street, pm.city || ctx.p.city].filter(Boolean).join(", "), phone = ((pm.phones || [])[0] || {}).n || "", mail = pm.email_guest || "";
  const row = (a: string, v: string, bold?: boolean) => `<tr><td style="padding:8px 0;color:#555;border-bottom:1px solid #eee">${a}</td><td style="padding:8px 0;text-align:right;border-bottom:1px solid #eee;${bold ? "font-weight:bold;font-size:17px;color:#111" : ""}">${v}</td></tr>`;
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#111"><div style="max-width:560px;margin:0 auto;padding:18px 12px"><div style="background:#fff;border-radius:12px;padding:24px 22px">`
    + `<table style="width:100%;border-collapse:collapse"><tr><td style="vertical-align:top"><div style="font-size:20px;font-weight:bold">${esc(name)}</div><div style="font-size:12px;color:#666;line-height:1.5;margin-top:4px">${esc(addr)}${phone || mail ? "<br>" + esc([phone, mail].filter(Boolean).join(" · ")) : ""}${pm.tin ? "<br>" + (pm.vat === "vat" ? "VAT Reg. " : "Non-VAT Reg. ") + "TIN " + esc(pm.tin) : ""}</div></td>`
    + `<td style="text-align:right;vertical-align:top"><div style="font-size:11px;letter-spacing:2px;color:#666">${refund ? "REFUND RECEIPT" : "ACKNOWLEDGEMENT RECEIPT"}</div><div style="font-size:16px;font-weight:bold;margin-top:4px">${esc(no)}</div><div style="font-size:12px;color:#666;margin-top:2px">${esc(new Date(when).toLocaleString("en-PH", { timeZone: "Asia/Manila", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</div></td></tr></table>`
    + `<table style="width:100%;border-collapse:collapse;margin:14px 0 0"><tr><td style="width:70px;height:3px;background:#c8102e;font-size:0">&nbsp;</td><td style="height:3px;background:#111;font-size:0">&nbsp;</td></tr></table>`
    + `<table style="width:100%;border-collapse:collapse;font-size:14px;margin-top:12px">`
    + row("Received from", "<b>" + esc([g.first_name, g.last_name].filter(Boolean).join(" ") || "Guest") + "</b>")
    + row("Booking No.", esc(String(b.booking_no || "")))
    + row("Payment method", esc(PAY_NAMES[pay.method] || pay.method || "") + (pay.provider_ref ? " · " + esc(pay.provider_ref) : ""))
    + row(refund ? "Amount refunded" : "Amount received", peso(Math.abs(Number(pay.amount))), true)
    + row("Booking total", peso(b.total))
    + row("Total paid", peso(paidAll))
    + row(bal > 0 ? "Remaining balance" : "Balance", bal > 0 ? `<b style="color:#c8102e">${peso(bal)}</b>` : "Paid in full ✓")
    + `</table>` + (/^https:\/\//.test(String((ctx.st.invoice || {}).seal || "")) ? `<div style="text-align:right;margin-top:12px"><img src="${esc(ctx.st.invoice.seal)}" alt="" width="110" height="110" style="width:110px;height:110px"></div>` : "")
    + `<div style="font-size:12px;color:#777;margin-top:16px;line-height:1.5">This is an acknowledgement receipt for your payment. Thank you for staying with ${esc(name)}!</div></div></div></body></html>`;
  await brevo(g.email, [g.first_name, g.last_name].filter(Boolean).join(" "), (refund ? "Refund receipt " : "Payment receipt ") + no + " · " + name, html, name, mail || null, []);
  return { sent: g.email, no };
}

// "Manage my booking" links (staylo/manage.html, checked with booking number + access code)
const MANAGE = "https://book.8hostel.com/manage.html";
// "Watch how to open the door" button → short demo (t = lever / keypad / empty for both)
function howtoBtn(t: string) {
  return `<div style="margin:14px 0 4px"><a href="https://book.8hostel.com/howto.html${t ? "?t=" + t : ""}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-weight:bold;font-size:14px;padding:11px 18px;border-radius:10px">▶ Watch how to open your door</a><div style="font-size:12px;color:#777;margin-top:4px">A 30-second demo: open with the guest key app or with your PIN.</div></div>`;
}
// deno-lint-ignore no-explicit-any
function manageHtml(b: any, acc: string) {
  if (!b || !b.access_code || !b.booking_no) return "";
  const u = (a: string) => `${MANAGE}?b=${encodeURIComponent(b.booking_no)}&c=${encodeURIComponent(b.access_code)}&a=${a}`;
  const L = [["dates", "Change dates"], ["room", "Change room"], ["contact", "Change contact details"], ["cancel", "Cancel booking"]];
  const sci = (b.self_checkin_at || ["checked_in", "checked_out", "cancelled", "no_show"].includes(b.status)) ? "" :
    `<div style="margin:14px 0 6px;padding:14px 16px;border:1px solid #F5DFA6;background:#FFF8E6;border-radius:12px">`
    + `<div style="font-size:15px;font-weight:bold;color:#111">⚡ Self check-in in advance</div>`
    + `<div style="font-size:13px;color:#4A4D52;line-height:1.5;margin:4px 0 10px">Skip the front desk queue: fill in your details, take a photo of your ID, a selfie and sign the house rules now (about 2 minutes). <b>Required before arrival.</b></div>`
    + `<a href="https://book.8hostel.com/checkin.html?b=${encodeURIComponent(b.booking_no)}&c=${encodeURIComponent(b.access_code)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-weight:bold;font-size:14px;padding:11px 18px;border-radius:10px">Self check-in now</a></div>`;
  // add to the stay: extra services, early check-in, late check-out (paid online or at the hostel)
  const add = ["checked_out", "cancelled", "no_show"].includes(b.status) ? "" :
    `<div style="margin:14px 0 4px;padding:14px 16px;border:1px solid #E4E5E8;border-radius:12px">`
    + `<div style="font-size:15px;font-weight:bold;color:#111">✨ Make your stay better</div>`
    + `<div style="font-size:13px;color:#4A4D52;line-height:1.5;margin:4px 0 10px">Arrive earlier, leave later or add extras. Pay online or at the hostel.</div>`
    + `<a href="${u("time")}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-weight:bold;font-size:13.5px;padding:10px 14px;border-radius:10px;margin:0 6px 6px 0">⏰ Early check-in / late check-out</a>`
    + `<a href="${u("extras")}" style="display:inline-block;background:#fff;color:#111;border:1px solid #111;text-decoration:none;font-weight:bold;font-size:13.5px;padding:9px 14px;border-radius:10px;margin:0 6px 6px 0">🛎 Add extra services</a></div>`;
  return sci + add + howtoBtn("") + `<div style="font-size:13px;line-height:1.6;margin-top:10px">Unless it goes against your rate terms, you can:<br>${L.map((x) => `<a href="${u(x[0])}" style="color:${acc}">${x[1]}</a>`).join("<br>")}</div>`
    + `<div style="font-size:12px;color:#777;margin-top:6px">Booking number <b>${esc(b.booking_no)}</b>. Your door code comes in a separate email.</div>`;
}

// ---------- emails to YOU (owner) ----------
const ownerTo = (st) => { const L = ((st.pmain || {}).emails || []).filter((e) => /@/.test(e || "")); return L.length ? L : [Deno.env.get("MAIL_FROM")].filter(Boolean); };
async function brevoMany(toList, subject, html, fromName) {
  const key = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM"); if (!key || !from || !toList.length) return;
  await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": key, "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({ sender: { name: fromName || "Staylo", email: from }, to: toList.map((e) => ({ email: e })), subject, htmlContent: html }) });
}
const ownerShell = (title, inner) => `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#111"><div style="max-width:620px;margin:0 auto;padding:16px"><div style="background:#fff;border-radius:10px;padding:20px"><div style="font-size:12px;color:#c8102e;font-weight:700;letter-spacing:.08em">STAYLO</div><h2 style="margin:6px 0 14px">${esc(title)}</h2>${inner}</div><div style="font-size:11px;color:#888;text-align:center;padding:10px">Sent by Staylo · change it in Main settings › Email</div></div></body></html>`;
// deno-lint-ignore no-explicit-any
async function ownerNewBooking(sb: any, bookingId: string) {
  const ctx = await context(sb, bookingId), b = ctx.b, br = ctx.br || {}, g = ctx.g || {};
  const rows = [["Guest", `${g.first_name || ""} ${g.last_name || ""}`.trim()], ["Phone / email", [g.phone, g.email].filter(Boolean).join(" · ")], ["Room", ctx.rt?.name || ""], ["Rate", ctx.rp?.name || ""],
    ["Check-in", br.check_in ? fmtD(br.check_in) + " " + fmtT(br.check_in) : ""], ["Check-out", br.check_out ? fmtD(br.check_out) + " " + fmtT(br.check_out) : ""], ["Guests", String(br.adults || 1)],
    ["Total", peso(b.total)], ["Paid", peso(b.paid)], ["Notes", b.notes || ""]].filter((r) => r[1]);
  const html = ownerShell(`New booking #${b.booking_no}`, `<table style="width:100%;border-collapse:collapse;font-size:14px">${rows.map((r) => `<tr><td style="padding:6px 0;color:#666;width:120px;vertical-align:top">${esc(r[0])}</td><td style="padding:6px 0">${esc(r[1])}</td></tr>`).join("")}</table>`);
  await brevoMany(ownerTo(ctx.st), `New booking #${b.booking_no} · ${g.first_name || "Guest"} · ${br.check_in ? fmtD(br.check_in) : ""}`, html, ctx.p.name);
}
// deno-lint-ignore no-explicit-any
async function ownerOnce(sb: any, id: string) {
  try {
    const { data: b } = await sb.from("bookings").select("source,paid,emails_sent").eq("id", id).maybeSingle();
    if (!b || b.source !== "official_site" || !(Number(b.paid) > 0) || (b.emails_sent || {}).owner) return;
    await ownerNewBooking(sb, id);
    await sb.from("bookings").update({ emails_sent: Object.assign({}, b.emails_sent || {}, { owner: new Date().toISOString() }) }).eq("id", id);
  } catch (e) { console.log("owner alert failed", e); }
}
// a day like "today 00:00" in Manila → ISO
const dayAt = (word: string, hhmm: string) => { const off = { yesterday: -1, today: 0, tomorrow: 1, dayafter: 2 }[word] ?? 0; const d = dayKey(new Date(Date.now() + off * 864e5)); return new Date(`${d}T${(hhmm || "00:00").slice(0, 5)}:00+08:00`).toISOString(); };
// deno-lint-ignore no-explicit-any
async function ownerReport(sb: any, pr: any, kind: "arr" | "bk") {
  const st = pr.settings || {}, R = (st.pmain || {})[kind === "arr" ? "rep_arr" : "rep_bk"]; if (!R || !R.on) return null;
  const from = dayAt(R.f_d, R.f_t), to = dayAt(R.t_d, R.t_t);
  const q = sb.from("booking_rooms").select("check_in,check_out,adults,active,units(name),room_types(name),bookings!inner(id,booking_no,status,source,total,paid,booked_at,property_id,guests(first_name,last_name,phone))").eq("bookings.property_id", pr.property_id);
  const { data } = kind === "arr" ? await q.gte("check_in", from).lt("check_in", to).order("check_in") : await q.gte("bookings.booked_at", from).lt("bookings.booked_at", to);
  // deno-lint-ignore no-explicit-any
  const rows = (data || []).filter((x: any) => x.active !== false && (kind === "bk" || !["cancelled", "no_show"].includes(x.bookings.status)));
  if (!rows.length && !R.none) return { kind, skipped: "nothing" };
  const { data: p } = await sb.from("properties").select("name").eq("id", pr.property_id).maybeSingle();
  // deno-lint-ignore no-explicit-any
  const tr = rows.map((x: any) => { const b = x.bookings, g = b.guests || {}, bal = Number(b.total || 0) - Number(b.paid || 0);
    return `<tr><td style="padding:7px 6px;border-bottom:1px solid #eee">#${esc(b.booking_no)}<br><span style="color:#888;font-size:12px">${esc(b.source || "")}${b.status === "cancelled" ? " · CANCELLED" : ""}</span></td><td style="padding:7px 6px;border-bottom:1px solid #eee">${esc(`${g.first_name || ""} ${g.last_name || ""}`.trim())}<br><span style="color:#888;font-size:12px">${esc(g.phone || "")}</span></td><td style="padding:7px 6px;border-bottom:1px solid #eee">${esc(x.units?.name || x.room_types?.name || "")}<br><span style="color:#888;font-size:12px">${fmtD(x.check_in)} → ${fmtD(x.check_out)}</span></td><td style="padding:7px 6px;border-bottom:1px solid #eee;text-align:right">${peso(b.total)}${bal > 0 ? `<br><span style="color:#c8102e;font-size:12px">due ${peso(bal)}</span>` : ""}</td></tr>`; }).join("");
  const title = kind === "arr" ? `Arrivals · ${fmtD(from)}${dayKey(new Date(to)) !== dayKey(new Date(new Date(from).getTime() + 864e5)) ? " – " + fmtD(new Date(new Date(to).getTime() - 1).toISOString()) : ""}` : `New bookings · ${fmtD(from)}`;
  const html = ownerShell(title, rows.length ? `<div style="font-size:14px;margin-bottom:10px"><b>${rows.length}</b> booking${rows.length > 1 ? "s" : ""}</div><table style="width:100%;border-collapse:collapse;font-size:13px">${tr}</table>` : `<div style="color:#666">No ${kind === "arr" ? "arrivals" : "new bookings"}.</div>`);
  await brevoMany(ownerTo(st), `${p?.name || "Staylo"}: ${title} (${rows.length})`, html, p?.name);
  return { kind, sent: rows.length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sbA = await admin();
    let sb = sbA;
    const body = await req.json().catch(() => ({}));
    const type = ["confirm", "welcome", "feedback", "key"].includes(body.type) ? body.type : "confirm";

    // daily job
    if (body.cron) {
      if (!sb) return bad("Server key not available. Add secret STAYLO_SERVICE_KEY (Settings > API Keys > secret key).");
      let okCron = !!Deno.env.get("CRON_SECRET") && req.headers.get("x-cron-secret") === Deno.env.get("CRON_SECRET");
      if (!okCron && req.headers.get("x-sync-secret")) { const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle(); okCron = !!sec?.v && sec.v === req.headers.get("x-sync-secret"); }
      if (!okCron) return bad("forbidden", 403);
      const out = [];
      const hr = Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Manila", hour: "numeric", hour12: false })) % 24;
      const { data: props } = await sb.from("property_settings").select("property_id,settings");
      for (const pr of props || []) {
        const st = pr.settings || {}, pm = st.pmain || {};
        for (const k of ["arr", "bk"] as const) { const R = pm[k === "arr" ? "rep_arr" : "rep_bk"]; if (R && R.on && Number(String(R.at || "07:00").slice(0, 2)) === hr) { try { out.push(await ownerReport(sb, pr, k)); } catch (e) { out.push({ error: String(e.message || e) }); } } }
        // incomplete booking reminders (every hour)
        const ri = rowFor(st, "incg");
        if (ri && ri.on !== false) {
          const wait = Math.max(1, Number(ri.n || 1)), before = new Date(Date.now() - wait * 36e5).toISOString(), since = new Date(Date.now() - 3 * 864e5).toISOString();
          const { data: leads } = await sb.from("booking_leads").select("*").eq("property_id", pr.property_id).eq("booked", false).is("sent_at", null).lt("updated_at", before).gt("updated_at", since).gte("check_in", dayKey(Date.now())).limit(50);
          for (const ld of leads || []) { try { out.push(await sendLead(sb, pr, ld, ri)); } catch (e) { out.push({ error: String(e.message || e) }); } }
        }
        if (hr !== 9 && !body.force_daily) continue;
        for (const t of ["welcome", "feedback"]) {
          const r = rowFor(st, t); if (!r) continue;
          const n = Math.max(0, Number(r.n ?? (t === "welcome" ? 3 : 1)));
          const day = new Date(Date.now() + (t === "welcome" ? n : -n) * 864e5);
          const from = new Date(dayKey(day) + "T00:00:00+08:00").toISOString(), to = new Date(new Date(from).getTime() + 864e5).toISOString();
          const col = t === "welcome" ? "check_in" : "check_out";
          const { data: rows } = await sb.from("booking_rooms").select("booking_id,bookings!inner(id,status,property_id,emails_sent)").gte(col, from).lt(col, to).eq("bookings.property_id", pr.property_id);
          for (const x of rows || []) {
            const bk = x.bookings; if (!bk || (bk.emails_sent || {})[t]) continue;
            if (t === "welcome" && !["new", "confirmed"].includes(bk.status)) continue;
            if (t === "feedback" && bk.status !== "checked_out") continue;
            try { out.push(await sendFor(sb, bk.id, t, false)); } catch (e) { out.push({ error: String(e.message || e) }); }
          }
        }
      }
      return ok({ done: out.length, out });
    }

    // call from staylock-sync (short stays, custom stays) - checked with the secret kept in the database
    const syncSec = req.headers.get("x-sync-secret");
    // guest sign-in code for the booking page (sent by the database function guest_code_request)
    if (syncSec && body.type === "guest_code" && body.to && body.code) {
      if (!sb) return bad("Server key not available");
      const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
      if (!sec?.v || sec.v !== syncSec) return bad("forbidden", 403);
      const code = String(body.code).replace(/\D/g, "").slice(0, 6), name = String(body.property || "8 Hostel").slice(0, 80);
      const html = `<!doctype html><html><body style="margin:0;background:#ffffff;font-family:Arial,Helvetica,sans-serif;color:#111"><div style="max-width:520px;margin:0 auto;padding:28px 22px">`
        + `<div style="font-size:22px;font-weight:bold">${esc(name)}</div><table style="width:100%;border-collapse:collapse;margin:12px 0 22px"><tr><td style="width:60px;height:3px;background:#c8102e;font-size:0">&nbsp;</td><td style="height:3px;background:#111;font-size:0">&nbsp;</td></tr></table>`
        + `<div style="font-size:16px;margin-bottom:10px">Your sign-in code:</div><div style="font:700 34px/1 monospace;letter-spacing:8px;border:2px solid #111;border-radius:12px;padding:16px;text-align:center">${code}</div>`
        + `<div style="font-size:13px;color:#666;margin-top:14px">The code works for 10 minutes. If you did not ask for it, you can ignore this email.</div></div></body></html>`;
      await brevo(String(body.to), "", `${code} is your ${name} sign-in code`, html, name);
      return ok({ sent: true });
    }
    // payment receipt: called by the database right after a payment is saved (staylo_receipts.sql)
    if (syncSec && body.type === "receipt" && body.payment_id) {
      if (!sb) return bad("Server key not available");
      const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
      if (!sec?.v || sec.v !== syncSec) return bad("forbidden", 403);
      return ok(await sendReceipt(sb, String(body.payment_id)));
    }
    // pay link (from xendit-invoice) and booking updated after paid extras (from xendit-webhook)
    if (syncSec && (body.type === "paylink" || body.type === "update") && body.booking_id) {
      if (!sb) return bad("Server key not available");
      const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
      if (!sec?.v || sec.v !== syncSec) return bad("forbidden", 403);
      if (body.type === "paylink") return ok(await sendPayLink(sb, String(body.booking_id), String(body.url || ""), Number(body.amount) || 0, String(body.what || "").slice(0, 160)));
      return ok(await sendUpdate(sb, String(body.booking_id), String(body.text || "").slice(0, 300), Number(body.amount) || 0));
    }
    // extra person confirmation (from xendit-webhook)
    if (syncSec && body.type === "extra" && body.booking_id) {
      if (!sb) return bad("Server key not available");
      const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
      if (!sec?.v || sec.v !== syncSec) return bad("forbidden", 403);
      return ok(await sendExtra(sb, String(body.booking_id), Number(body.persons) || 1, Number(body.amount) || 0, Number(body.nights) || 1));
    }
    if (syncSec && body.booking_id) {
      if (!sb) return bad("Server key not available");
      const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
      if (!sec?.v || sec.v !== syncSec) return bad("forbidden", 403);
      if (type === "key") return ok(await sendKey(sb, body.booking_id, body.extra));
      // paid website booking: tell the owner too (once)
      if (type === "confirm" && body.force) await ownerOnce(sb, String(body.booking_id));
      return ok(await sendFor(sb, body.booking_id, type, !!body.force));
    }

    // staff call? (logged in to Staylo PMS)
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    let staff = false;
    if (jwt && jwt.split(".").length === 3) {
      const anon = Deno.env.get("SUPABASE_ANON_KEY") || (() => { try { return Object.values(JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}"))[0]; } catch (_) { return null; } })() || req.headers.get("apikey");
      const u = createClient(Deno.env.get("SUPABASE_URL"), anon, { global: { headers: { Authorization: "Bearer " + jwt } }, auth: { persistSession: false } });
      const { data: who } = await u.auth.getUser(jwt);
      if (who?.user) {
        if (body.test_to) {
          const { data: p } = await u.from("properties").select("*").limit(1).maybeSingle(); if (!p) return bad("No property found for this login", 403);
          const { data: psl } = await u.from("property_settings").select("settings").eq("property_id", p.id); const ps = { settings: pickSettings(psl) };
          const now = Date.now(), ci = new Date(now + 3 * 864e5).toISOString(), co = new Date(now + 4 * 864e5).toISOString();
          const ctx = { b: { id: "x", booking_no: 1001, total: 999, paid: 0, notes: "Payment: Pay at the hostel" }, p, g: { first_name: "Juan", last_name: "Dela Cruz" }, br: { check_in: ci, check_out: co, adults: 2 }, rt: { name: "Budget Double Room" }, rp: { name: "Standard rate" }, cp: null, st: ps?.settings || {}, site: "https://book.8hostel.com/" };
          if (type === "key") ctx.x = cleanX({ keys: [{ door: "Main door", pin: "123456", common: true, model: "keypad" }, { door: "Room 802", pin: "123456", model: "lever" }], wifi: [{ ssid: "Guest WiFi", code: "654321", label: "1 day" }], from: fmtD(ci) + " " + fmtT(ci), to: fmtD(co) + " " + fmtT(co), link: "https://book.8hostel.com/staylock/guest.html" });
          const { subject, html } = render(type, ctx);
          await brevo(body.test_to, "", "[TEST] " + subject, html, p.name, null, []);
          return ok({ sent: body.test_to });
        }
        const { data: vis } = await u.from("bookings").select("id").eq("id", body.booking_id).maybeSingle();
        staff = !!vis; if (staff && !sb) sb = u;
      }
    }
    if (!body.booking_id) return bad("booking_id missing");
    if (staff && type === "key") return bad("Use Smart locks › Door keys › Send key for the door key email");
    if (staff) return ok(await sendFor(sb, body.booking_id, type, true));

    // public call from the booking page: only the confirmation, only for a fresh website booking, only once
    if (type !== "confirm") return bad("forbidden", 403);
    if (!sb) return bad("Server key not available");
    const { data: b } = await sb.from("bookings").select("*").eq("id", body.booking_id).maybeSingle();
    if (!b || b.source !== "official_site" || Date.now() - new Date(b.booked_at).getTime() > 15 * 60 * 1000) return bad("forbidden", 403);
    if (b.pay_hold) return ok({ skipped: "waiting for payment" });
    const res = await sendFor(sb, b.id, "confirm", false);
    if (!(b.emails_sent || {}).owner) { try { await ownerNewBooking(sb, b.id); await sb.from("bookings").update({ emails_sent: Object.assign({}, b.emails_sent || {}, (await sb.from("bookings").select("emails_sent").eq("id", b.id).single()).data?.emails_sent || {}, { owner: new Date().toISOString() }) }).eq("id", b.id); } catch (e) { console.log("owner alert failed", e); } }
    return ok(res);
  } catch (e) {
    return bad(String(e.message || e));
  }
});
