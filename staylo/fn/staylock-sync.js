// =====================================================================
// StayLock <-> TTLock sync   (Supabase Edge Function name: staylock-sync)
//
// HOW TO DEPLOY (phone):
//   Supabase > Edge Functions > Deploy a new function > Via Editor
//   Name: staylock-sync  > delete the sample code > paste ALL of this > Deploy
//   Turn "Verify JWT" OFF (this function checks who is calling by itself:
//   signed-in Staylo staff, or the database with its secret).
//
// Uses the SAME secrets you already made for issue-guest-key:
//   TTLOCK_CLIENT_ID, TTLOCK_CLIENT_SECRET, TTLOCK_USERNAME,
//   TTLOCK_PASSWORD, TTLOCK_API_BASE (https://euapi.ttlock.com)
// Optional SMS (your own Android phone + SMS Gate app, Cloud Server mode):
//   SMSGATE_USER, SMSGATE_PASS  (shown in the SMS Gate app)
//
// What it does (called by Staylo):
//   { action: "import_locks" } -> reads every lock in your TTLock account
//                                 and saves it in StayLock "locks"
//   { action: "init_lock" }    -> a lock just paired in the StayLock app:
//                                 registers it in TTLock cloud, saves it,
//                                 links it to the door, then sends keys
//   { action: "send_key", booking_id } -> emails the guest their door codes now
//   { action: "short_confirm", booking_id, pay } -> short stay QR page: confirmation email
//   { action: "short_code", email } -> short stay page: 6-digit member login code by email
//   { action: "monitor" }      -> reads door log + battery from every lock
//                                 (also runs by itself every 15 min)
//   { action: "remote_open", door_id } -> opens a door from Staylo
//                                 (only locks with a StayLock Air gateway)
//   { action: "sync" }         -> sends waiting guest keys to the real locks
//                                 (and emails new codes to the guest):
//      * lock WITH gateway    : puts the guest's Staylo PIN on the lock,
//                               changes dates on extend, deletes at check-out
//      * lock WITHOUT gateway : asks TTLock for a timed code (works offline,
//                               ends by itself at check-out time)
// =====================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { crypto } from "https://deno.land/std@0.224.0/crypto/mod.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const BASE = Deno.env.get("TTLOCK_API_BASE") ?? "https://euapi.ttlock.com";
const CID = Deno.env.get("TTLOCK_CLIENT_ID") ?? "";

function md5(text: string): string {
  const h = crypto.subtle.digestSync("MD5", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function reply(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors } });
}

async function tt(path: string, params: Record<string, string | number>) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) body.set(k, String(v));
  const res = await fetch(BASE + path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await res.json().catch(() => ({}));
  if (j && j.errcode && j.errcode !== 0) throw new Error(`Lock cloud error ${j.errcode}: ${String(j.errmsg ?? "").replace(/ttlock/gi, "lock")}`);
  return j;
}
let TT_UID = 0; // lock-cloud account id, needed to set up a gateway
async function token(): Promise<string> {
  const j = await tt("/oauth2/token", {
    clientId: CID,
    clientSecret: Deno.env.get("TTLOCK_CLIENT_SECRET") ?? "",
    username: Deno.env.get("TTLOCK_USERNAME") ?? "",
    password: md5(Deno.env.get("TTLOCK_PASSWORD") ?? ""),
    grant_type: "password",
  });
  if (!j.access_token) throw new Error("Lock cloud sign-in failed. Check the lock account secrets.");
  TT_UID = j.uid ?? 0;
  return j.access_token;
}

// ---------- eKeys: personal Bluetooth keys for guests and staff (time-limited, never the admin key) ----------
// every guest booking / staff member gets their own lock-cloud user; the phone app opens the lock with that user's key
// deno-lint-ignore no-explicit-any
async function ttUser(sb: any, kind: "g" | "s", ref: string) {
  const SECRET = Deno.env.get("TTLOCK_CLIENT_SECRET") ?? "";
  let { data: u } = await sb.from("sl_tt_users").select("*").eq("kind", kind).eq("ref_id", ref).maybeSingle();
  if (!u) {
    const pw = crypto.randomUUID().replace(/-/g, ""), name = "sl" + kind + crypto.randomUUID().replace(/-/g, "").slice(0, 14);
    const r = await tt("/v3/user/register", { clientId: CID, clientSecret: SECRET, username: name, password: md5(pw), date: Date.now() });
    const ins = await sb.from("sl_tt_users").insert({ kind, ref_id: ref, username: r.username || name, pwd_md5: md5(pw) }).select("*").single();
    if (ins.error) throw new Error("Could not save the phone key user: " + ins.error.message);
    u = ins.data;
  }
  if (!u.token || !u.token_exp || new Date(u.token_exp).getTime() < Date.now() + 3600e3) {
    const j = await tt("/oauth2/token", { clientId: CID, clientSecret: SECRET, username: u.username, password: u.pwd_md5, grant_type: "password" });
    if (!j.access_token) throw new Error("Phone key sign-in failed.");
    u.token = j.access_token; u.token_exp = new Date(Date.now() + Number(j.expires_in || 7776000) * 1000).toISOString();
    await sb.from("sl_tt_users").update({ token: u.token, token_exp: u.token_exp }).eq("username", u.username);
  }
  return u;
}
// make sure the person has a key for this lock for [start, end], then give back its lockData for the phone app
// deno-lint-ignore no-explicit-any
async function ekeyData(sb: any, adminAt: string, kind: "g" | "s", ref: string, lockId: number, doorId: string, keyName: string, start: number, end: number, out?: { mac?: string }) {
  const u = await ttUser(sb, kind, ref);
  const { data: ex } = await sb.from("sl_ekeys").select("key_id,start_at,end_at").eq("username", u.username).eq("lock_id", lockId).maybeSingle();
  const s0 = ex ? new Date(ex.start_at).getTime() : 0, e0 = ex ? new Date(ex.end_at).getTime() : 0;
  // guests: exactly their stay (an early check-out must shorten it); staff: any key that already covers the time asked
  const same = ex && (kind === "s" ? s0 <= start + 60e3 && e0 >= end - 60e3 : Math.abs(s0 - start) < 60e3 && Math.abs(e0 - end) < 60e3);
  if (!same) {   // one key per person per lock: sending a new one replaces the old one
    const r = await tt("/v3/key/send", { clientId: CID, accessToken: adminAt, lockId, receiverUsername: u.username, keyName: keyName.slice(0, 50),
      startDate: start, endDate: end, remoteEnable: 2, remarks: kind === "g" ? "Guest" : "Staff", date: Date.now() });
    await sb.from("sl_ekeys").upsert({ username: u.username, lock_id: lockId, door_id: doorId, key_id: r.keyId ?? null, start_at: new Date(start).toISOString(), end_at: new Date(end).toISOString(), updated_at: new Date().toISOString() });
  }
  const list = await tt("/v3/key/list", { clientId: CID, accessToken: u.token, pageNo: 1, pageSize: 200, date: Date.now() });
  // deno-lint-ignore no-explicit-any
  const k = (list?.list || []).find((x: any) => Number(x.lockId) === Number(lockId));
  if (!k?.lockData) throw new Error("Your phone key is not ready yet. Please try again in a minute.");
  if (out) out.mac = String(k.lockMac || "");   // the app uses it to find this lock for auto-unlock
  return String(k.lockData);
}

// ---------- key email to the guest (Brevo, same secrets as send-email) ----------
const TZ = "Asia/Manila";
// ---------- ShoutOut: messages to guests (manual + automatic) ----------
const MNL_MS = 8 * 3600e3;
const mnlDay = (t: number) => Math.floor((t + MNL_MS) / 864e5) * 864e5 - MNL_MS;   // Manila midnight
const SHOUT_DEFAULT: Record<string, string> = {
  rules: "Hi {name}, welcome to {property}! A quick reminder of our house rules: no smoking anywhere inside (it sets off the alarm), quiet hours 10 PM to 7 AM, and no visitors in the rooms. Thank you and enjoy your stay!",
  returning: "Welcome back, {name}! It is great to see you again at {property}. Ask us about our loyalty card: members get a discount on every stay.",
  extend: "Hi {name}, your check-out is today at {checkout}. Want to stay longer? Reply to this email or ask the front desk to extend your stay.",
  loyalty: "Thank you for staying at {property}, {name}! Join our loyalty program and get a discount on your next stay. Book directly at book.8hostel.com for the best price.",
  promo: "Hi {name}, we look forward to welcoming you tomorrow at {property}! Book an early check-in or late check-out online, or ask us about our current promo.",
};
// deno-lint-ignore no-explicit-any
async function shoutRows(sb: any, propIds: string[], who: string, roomType: string | null) {
  const now = Date.now(), d0 = mnlDay(now), iso = (t: number) => new Date(t).toISOString();
  let q = sb.from("booking_rooms").select("id,check_in,check_out,room_type_id,active,units(name),room_types(name),bookings!inner(id,booking_no,status,property_id,guest_id,discreet,guests(first_name,last_name,email))")
    .in("property_id", propIds).not("bookings.status", "in", "(cancelled,no_show)");
  if (who === "arriving") q = q.gte("check_in", iso(d0)).lt("check_in", iso(d0 + 864e5));
  else if (who === "leaving") q = q.gte("check_out", iso(d0)).lt("check_out", iso(d0 + 864e5));
  else if (who === "upcoming") q = q.gte("check_in", iso(now)).lt("check_in", iso(now + 7 * 864e5));
  else q = q.lte("check_in", iso(now)).gt("check_out", iso(now)).neq("bookings.status", "checked_out");   // in house now
  if (roomType) q = q.eq("room_type_id", roomType);
  const { data } = await q.limit(500);
  // deno-lint-ignore no-explicit-any
  let rows = (data ?? []).filter((r: any) => r.active !== false && r.bookings && !r.bookings.discreet);   // private bookings get no ShoutOut
  if (who === "returning") {
    // deno-lint-ignore no-explicit-any
    const gids = [...new Set(rows.map((r: any) => r.bookings.guest_id).filter(Boolean))];
    const { data: past } = gids.length ? await sb.from("bookings").select("guest_id").in("guest_id", gids).eq("status", "checked_out") : { data: [] };
    // deno-lint-ignore no-explicit-any
    const back = new Set((past ?? []).map((x: any) => x.guest_id)); rows = rows.filter((r: any) => back.has(r.bookings.guest_id));
  }
  // one per booking
  const seen = new Set<string>();
  // deno-lint-ignore no-explicit-any
  return rows.filter((r: any) => { if (seen.has(r.bookings.id)) return false; seen.add(r.bookings.id); return true; });
}
// deno-lint-ignore no-explicit-any
function shoutFill(text: string, r: any, pname: string) {
  const g = r.bookings?.guests || {};
  return text.replaceAll("{name}", g.first_name || "guest").replaceAll("{property}", pname).replaceAll("{room}", r.units?.name || r.room_types?.name || "your room")
    .replaceAll("{checkout}", r.check_out ? new Date(r.check_out).toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Manila" }) : "");
}
async function shoutMail(to: string, subject: string, text: string, pname: string) {
  const apiKey = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM");
  if (!apiKey || !from || !to) return false;
  const html = `<div style="background:#F5F5F6;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#111"><div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;border:1px solid #E4E5E8;padding:24px">
<div style="font-size:12px;letter-spacing:2px;color:#6B6E74">${escH(pname).toUpperCase()}</div><div style="font-size:15px;line-height:1.6;margin-top:12px;white-space:pre-wrap">${escH(text)}</div></div></div>`;
  const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": apiKey, "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({ sender: { email: from, name: pname }, to: [{ email: to }], subject, htmlContent: html }) });
  return r.ok;
}

// ---------- staff <-> admin messages (StayLock Staff) ----------
// deno-lint-ignore no-explicit-any
async function chatSave(sb: any, b: Record<string, any>, propertyId: string) {
  const kind = ["text", "photo", "file", "voice"].includes(b.kind) ? b.kind : "text";
  const out: Record<string, unknown> = { kind, body: String(b.body || "").slice(0, 4000) || null };
  if (kind !== "text") {
    const m = /^data:([\w.+\/-]+)(;[^,]*)?;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.file || ""));
    if (!m) throw new Error("The file did not come through. Try again.");
    const bytes = Uint8Array.from(atob(m[3]), (c) => c.charCodeAt(0));
    if (bytes.length > 8 * 1024 * 1024) throw new Error("The file is too big (8 MB at most).");
    const name = String(b.name || kind).replace(/[^\w. -]/g, "_").slice(0, 80) || kind;
    const path = `${propertyId}/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}-${name}`;
    const up = await sb.storage.from("staff-chat").upload(path, bytes, { contentType: m[1], upsert: false });
    if (up.error) throw new Error("Upload failed: " + up.error.message);
    Object.assign(out, { file_path: path, file_name: name, file_type: m[1] });
  } else if (!out.body) throw new Error("Type a message first.");
  return out;
}
// deno-lint-ignore no-explicit-any
async function chatRows(sb: any, staffId: string, markFromAdmin: boolean) {
  const { data } = await sb.from("sl_messages").select("id,from_admin,sender,kind,body,file_path,file_name,file_type,read_at,created_at")
    .eq("staff_id", staffId).order("created_at", { ascending: false }).limit(80);
  const rows = (data ?? []).reverse();
  const paths = rows.filter((r: Record<string, any>) => r.file_path).map((r: Record<string, any>) => r.file_path);
  if (paths.length) {
    const { data: urls } = await sb.storage.from("staff-chat").createSignedUrls(paths, 3600);
    const map: Record<string, string> = {}; (urls ?? []).forEach((u: Record<string, any>) => { if (u.signedUrl) map[u.path] = u.signedUrl; });
    rows.forEach((r: Record<string, any>) => { if (r.file_path) r.url = map[r.file_path] || null; });
  }
  // the other side's messages are now read
  await sb.from("sl_messages").update({ read_at: new Date().toISOString() }).eq("staff_id", staffId).eq("from_admin", markFromAdmin).is("read_at", null);
  return rows;
}
const escH = (x: unknown) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
const fmtW = (d: string) => new Date(d).toLocaleString("en-GB", { timeZone: TZ, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
// ---------- SMS through your own Android phone (SMS Gate app, cloud mode) ----------
function phPhone(raw: string): string | null {
  let d = String(raw || "").replace(/[^0-9+]/g, "");
  if (d.startsWith("+")) return d.length >= 11 ? d : null;
  if (d.startsWith("09") && d.length === 11) return "+63" + d.slice(1);
  if (d.startsWith("63") && d.length === 12) return "+" + d;
  if (d.startsWith("9") && d.length === 10) return "+63" + d;
  return null;
}
async function sendSms(phone: string, text: string): Promise<boolean> {
  const u = Deno.env.get("SMSGATE_USER"), pw = Deno.env.get("SMSGATE_PASS");
  const to = phPhone(phone);
  if (!u || !pw || !to) return false;
  // only Philippine mobile numbers (+639…): texts abroad cost extra on a normal SIM - foreign guests get the email
  if (Deno.env.get("SMS_ABROAD") !== "yes" && !/^\+639\d{9}$/.test(to)) return false;
  const r = await fetch("https://api.sms-gate.app/3rdparty/v1/message", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(u + ":" + pw) },
    // SMSGATE_SIM = 1 or 2: which SIM of the phone sends (dual-SIM phones), else the phone's default
    body: JSON.stringify({ textMessage: { text }, phoneNumbers: [to], ...(Number(Deno.env.get("SMSGATE_SIM")) ? { simNumber: Number(Deno.env.get("SMSGATE_SIM")) } : {}) }),
  });
  if (!r.ok) { console.error("sms failed", r.status, (await r.text()).slice(0, 200)); return false; }
  return true;
}
const fmtS = (d: string) => new Date(d).toLocaleString("en-US", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).replace(":00", "");

// Wi-Fi code(s) for the booking from the voucher pool (wifi_codes.txt). Never stops the key email.
const wifiLen = (m: number) => m % 1440 === 0 ? `${m / 1440} day${m === 1440 ? "" : "s"}` : m % 60 === 0 ? `${m / 60} hour${m === 60 ? "" : "s"}` : `${m} min`;
// "Day 2", or "Phone 2 · Day 1" when the guest has codes for more than one phone (one code per phone per day)
// deno-lint-ignore no-explicit-any
const wifiLabels = (list: any[]) => { const many = list.some((w) => (w.phone || 1) > 1), seen: Record<number, number> = {};
  return list.map((w) => { const ph = w.phone || 1; seen[ph] = (seen[ph] || 0) + 1; const perPhone = list.filter((x) => (x.phone || 1) === ph).length;
    return (many ? `Phone ${ph}` : "") + (perPhone > 1 ? (many ? " · " : "") + `Day ${seen[ph]}` : (many ? "" : wifiLen(w.minutes))); }); };
// deno-lint-ignore no-explicit-any
async function wifiFor(sb: any, bookingId: string): Promise<{ code: string; ssid: string; minutes: number; phone?: number }[]> {
  try {
    const r = await sb.rpc("wifi_assign", { p_booking: bookingId });
    if (r.error) { if (!/wifi_assign|does not exist|schema cache/i.test(r.error.message || "")) console.error("wifi:", r.error.message); return []; }
    return Array.isArray(r.data) ? r.data : [];
  } catch (e) { console.error("wifi:", e); return []; }
}

// deno-lint-ignore no-explicit-any
async function sendKeyEmail(sb: any, bookingId: string, force: boolean) {
  const { data: bk, error: bkErr } = await sb.from("bookings").select("id,booking_no,property_id,discreet,guests(first_name,last_name,email,phone)").eq("id", bookingId).maybeSingle();
  if (bkErr) throw new Error("Could not read the booking: " + bkErr.message);
  if (!bk) throw new Error("Booking not found");
  const g = bk.discreet ? { ...(bk.guests || {}), email: "" } : (bk.guests || {});   // private booking: never email
  if (!g.email && !g.phone) { if (force) throw new Error("This guest has no email or mobile number."); return null; }
  const { data: keys } = await sb.from("guest_access").select("id,pin,status,valid_from,valid_to,notified_at,doors(name,kind,locks(model))")
    .eq("booking_id", bookingId).eq("status", "active");
  const list = keys ?? [];
  if (!list.length) { if (force) throw new Error("No working key yet — the door lock is not paired or not sent yet."); return null; }
  // deno-lint-ignore no-explicit-any
  if (!force && !list.some((k: any) => !k.notified_at)) return null;
  const apiKey = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM");
  const { data: prop } = await sb.from("properties").select("name").eq("id", bk.property_id).maybeSingle();
  const pname = prop?.name || "your stay";
  const wifi = await wifiFor(sb, bookingId);
  const wifiHtml = wifi.length ? `<div style="margin:16px 0 0;padding:14px;background:#EEF4FF;border-radius:12px">
<div style="font-size:12px;letter-spacing:1.5px;color:#1D4E89;font-weight:700">FREE WI-FI</div>
<div style="font-size:14px;margin:6px 0 10px;line-height:1.5">Join the Wi-Fi <b>${escH(wifi[0].ssid)}</b>. A page opens: type the code below.${wifi.length > 1 ? " Each code works for 1 day on 1 phone: when it ends, use the next one." : ""}</div>
${wifi.map((w, i) => `<div style="display:flex;justify-content:space-between;align-items:center;background:#fff;border-radius:10px;padding:10px 12px;margin-top:6px"><span style="font-size:13px;color:#4A4D52">${escH(wifiLabels(wifi)[i])}</span><b style="font:700 20px/1 monospace;letter-spacing:2px">${escH(w.code)}</b></div>`).join("")}
<div style="font-size:12px;color:#6B6E74;margin-top:8px">The day starts when you first log in. One phone per code. Need codes for more phones (up to 6)? Ask the chat on your key page.</div></div>` : "";
  // deno-lint-ignore no-explicit-any
  list.sort((a: any, b: any) => (a.doors?.kind === "common" ? 0 : 1) - (b.doors?.kind === "common" ? 0 : 1));
  const from0 = list[0].valid_from, to0 = list[0].valid_to;
  // v= makes phones load the newest guest page (with offline key), not an old saved copy
  const link = "https://book.8hostel.com/staylock/guest.html?code=" + encodeURIComponent(String(bk.booking_no)) + "&v=" + Date.now();
  // deno-lint-ignore no-explicit-any
  const rows = list.map((k: any) => `<tr><td style="padding:12px 14px;border-top:1px solid #E4E5E8;font-size:15px">${escH(k.doors?.name || "Door")}${k.doors?.kind === "common" ? '<div style="font-size:12px;color:#6B6E74">Shared door</div>' : ""}</td><td style="padding:12px 14px;border-top:1px solid #E4E5E8;text-align:right;font:700 22px/1 monospace;letter-spacing:3px">${escH(k.pin)}<span style="color:#8A8D93">#</span></td></tr>`).join("");
  const html = `<div style="background:#F5F5F6;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#111">
<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #E4E5E8">
<div style="background:#111;color:#fff;padding:20px 22px"><div style="font-size:12px;letter-spacing:2px;opacity:.7">YOUR DOOR KEY</div><div style="font-size:22px;font-weight:700;margin-top:4px">${escH(pname)}</div></div>
<div style="padding:20px 22px">
<p style="margin:0 0 12px;font-size:15px">Hi ${escH(g.first_name || "Guest")},</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.5">Your booking is confirmed. Here are the codes for your doors. Type the code on the keypad, then press <b>#</b>.</p>
<table style="width:100%;border-collapse:collapse;border:1px solid #E4E5E8;border-radius:12px">${rows}</table>
${new Date(from0).getTime() > Date.now() + 5 * 60 * 1000 ? `<div style="margin:16px 0 0;padding:12px 14px;background:#FFF4DB;border-radius:12px;font-size:14px;color:#6B4A00"><b>Note:</b> your code is ready, but it only opens the door from your <b>check-in time: ${escH(fmtW(from0))}</b>. Before that time the door stays locked.</div>` : ""}
${wifiHtml}
<p style="margin:16px 0 4px;font-size:14px;color:#4A4D52">Works from <b>${escH(fmtW(from0))}</b><br>until <b>${escH(fmtW(to0))}</b></p>
<p style="margin:4px 0 18px;font-size:13px;color:#6B6E74">Booking #${escH(bk.booking_no)}</p>
<a href="${link}" style="display:block;text-align:center;background:#111;color:#fff;text-decoration:none;padding:14px;border-radius:999px;font-weight:700">Open my key</a>
<p style="margin:14px 0 0;font-size:12px;color:#8A8D93;line-height:1.5">Keep this code private. It stops working at check-out time.</p>
</div></div></div>`;
  let sentTo = "";
  // 1st choice: YOUR "Door key & Wi-Fi" template from Staylo > Automated emails (send-email function)
  if (g.email) {
    try {
      const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
      if (sec?.v) {
        const extra = {
          // deno-lint-ignore no-explicit-any
          keys: list.map((k: any) => ({ door: k.doors?.name || "Door", pin: k.pin, common: k.doors?.kind === "common", model: k.doors?.locks?.model || "lever" })),
          wifi: wifi.map((w, i) => ({ ssid: w.ssid, code: w.code, label: wifiLabels(wifi)[i] })),
          from: fmtW(from0), to: fmtW(to0), early: new Date(from0).getTime() > Date.now() + 5 * 60 * 1000, link,
        };
        const rr = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/send-email`, {
          method: "POST", headers: { "Content-Type": "application/json", "x-sync-secret": sec.v },
          body: JSON.stringify({ booking_id: bk.id, type: "key", extra }) });
        const jj = await rr.json().catch(() => ({}));
        if (rr.ok && jj.sent) sentTo = g.email; else console.error("template key email failed:", rr.status, jj.error || "");
      }
    } catch (e) { console.error("template key email:", e); }
  }
  if (g.email && !sentTo && apiKey && from) {   // fallback: the built-in key email
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST", headers: { "api-key": apiKey, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: { email: from, name: pname }, to: [{ email: g.email, name: `${g.first_name || ""} ${g.last_name || ""}`.trim() || g.email }],
        subject: `Your door key — ${pname}`, htmlContent: html }),
    });
    if (!r.ok) throw new Error("Email failed: " + (await r.text()).slice(0, 200));
    sentTo = g.email;
  }
  // one SMS: booking confirmed + door code (guests cannot see a hostel name as sender on a normal SIM, so the text starts with it)
  if (g.phone) {
    // deno-lint-ignore no-explicit-any
    const pins = [...new Set(list.map((k: any) => k.pin))];
    // deno-lint-ignore no-explicit-any
    // the key after the code: square keypad (glass door) = #, lever lock = the check button in the middle (plain text: SMS stays cheap)
    // deno-lint-ignore no-explicit-any
    const endW = (m: string) => m === "keypad" ? "then #" : "then middle check button", mods = [...new Set(list.map((k: any) => k.doors?.locks?.model || "lever"))];
    const endAll = mods.length === 1 ? endW(String(mods[0])) : "glass door: then #, room lock: then middle check button";
    // deno-lint-ignore no-explicit-any
    const codeTxt = pins.length === 1 ? `Door code: ${pins[0]} ${endAll} (all your doors)` : "Door codes: " + list.map((k: any) => `${k.doors?.name || "Door"} ${k.pin} ${endW(k.doors?.locks?.model)}`).join(", ");
    // private (discreet) booking: no hostel name, no booking number, no WiFi name
    const sms = bk.discreet ? `Your code: ${pins.length === 1 ? pins[0] + " " + endAll : list.map((k: any) => k.pin + " " + endW(k.doors?.locks?.model)).join(", ")} valid ${fmtS(from0)} to ${fmtS(to0)}.`
      : `${pname}: Booking #${bk.booking_no} confirmed. ${fmtS(from0)} to ${fmtS(to0)}. ${codeTxt}.${wifi.length ? ` WiFi ${wifi[0].ssid} code: ${wifi.map((w) => w.code).join(" then ")}.` : ""} Works only from check-in time.${g.email ? " Your key app link is in your email." : ""} Automatic message, please do not reply.`;
    if (await sendSms(g.phone, sms)) sentTo = sentTo ? sentTo + " + SMS" : "SMS " + g.phone;
  }
  if (!sentTo) { if (force) throw new Error("Email/SMS is not set up."); return null; }
  // deno-lint-ignore no-explicit-any
  await sb.from("guest_access").update({ notified_at: new Date().toISOString() }).in("id", list.map((k: any) => k.id));
  return sentTo;
}

// slow down guessing: too many wrong booking code + email/mobile tries from one address are blocked for 15 minutes
const TRIES = new Map<string, { n: number; t: number }>();
function ipOf(req: Request) { return (req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "?").split(",")[0].trim(); }
function blocked(ip: string) { const x = TRIES.get(ip); if (!x) return false; if (Date.now() - x.t > 15 * 60e3) { TRIES.delete(ip); return false; } return x.n >= 12; }
function wrongTry(ip: string) { const x = TRIES.get(ip); if (!x || Date.now() - x.t > 15 * 60e3) TRIES.set(ip, { n: 1, t: Date.now() }); else x.n++; if (TRIES.size > 5000) TRIES.clear(); }

// a key shared by the guest: the share code (8 letters) works like the guest's email/mobile until it ends or is stopped
// deno-lint-ignore no-explicit-any
async function shareOk(sb: any, bks: any[], code: string, bookingNo = "") {
  const t = String(code || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(t) || !bks?.length) return null;
  const { data, error } = await sb.from("sl_shares").select("booking_id").eq("token", t).is("revoked_at", null).gt("expires_at", new Date().toISOString()).in("booking_id", bks.map((x: any) => x.id)).limit(1);
  if (error) console.log("share check:", error.message);
  if (data?.[0]) return bks.find((x: any) => x.id === data[0].booking_id) || null;
  // same check as the guest page sign-in (guest_stay accepts the share code)
  if (bookingNo) {
    const { data: st, error: e2 } = await sb.rpc("guest_stay", { p_code: bookingNo, p_email: t });
    if (e2) console.log("share check 2:", e2.message);
    if (st && st.shared) return bks[0];
  }
  console.log("share code not accepted for booking", bookingNo);
  return null;
}

// name for the door log: the guest who booked, or the friend with a shared key (and mark the share as used)
// deno-lint-ignore no-explicit-any
async function whoOpened(sb: any, bk: any, email: string, door = "") {
  const t = String(email || "").trim().toUpperCase();
  if (/^[A-Z0-9]{8}$/.test(t)) {
    const { data } = await sb.from("sl_shares").select("id,label").eq("booking_id", bk.id).eq("token", t).limit(1);
    if (data?.[0]) {
      await sb.from("sl_shares").update({ last_used_at: new Date().toISOString(), last_door: door || null }).eq("id", data[0].id);
      return (data[0].label || "Friend") + " · Shared key (" + t + ")";
    }
  }
  const g = bk.guests || {};
  const nm = [g.first_name, g.last_name].filter(Boolean).join(" ");
  return (nm || "Guest") + " · Guest (booked)";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const body = await req.json().catch(() => ({}));
    const { action = "sync", property_id } = body;
    const ip = ipOf(req);
    if (String(action).startsWith("guest_") && blocked(ip)) return reply({ error: "Too many tries. Please wait 15 minutes, or ask the front desk." }, 429);
    let propIds: string[] = [];
    let userEmail = "";
    // deno-lint-ignore no-explicit-any
    let asUserDb: any = null;

    // ---------- guest app: open my door over the internet (doors with a StayLock Air) ----------
    // guest key app: ShoutOut pop-ups for this booking (same check as opening a door: booking code + email/mobile)
    if (action === "guest_news" || action === "guest_news_seen") {
      const code = String(body.code ?? "").trim(), email = String(body.email ?? "").trim().toLowerCase();
      if (!code || !email) return reply({ ok: true, news: [] });
      const { data: bks } = await sb.from("bookings").select("id,status,property_id,guests(email,phone)").eq("booking_no", code).limit(5);
      const d10 = (v: string) => String(v ?? "").replace(/\D/g, "").slice(-10);
      // deno-lint-ignore no-explicit-any
      const bk = ((bks ?? []).find((x: any) => String(x.guests?.email ?? "").trim().toLowerCase() === email || (d10(email).length === 10 && d10(x.guests?.phone) === d10(email))) || await shareOk(sb, bks ?? [], email, code)) as any;
      if (!bk) return reply({ ok: true, news: [] });
      if (action === "guest_news_seen") {
        const ids = (Array.isArray(body.ids) ? body.ids : []).filter((x: unknown) => /^[0-9a-f-]{36}$/i.test(String(x))).slice(0, 50);
        if (ids.length) await sb.from("sl_shout_inbox").update({ seen_at: new Date().toISOString() }).eq("booking_id", bk.id).in("id", ids);
        return reply({ ok: true });
      }
      const { data: news } = await sb.from("sl_shout_inbox").select("id,subject,message,created_at").eq("booking_id", bk.id).is("seen_at", null).order("created_at").limit(10);
      const { data: pr } = await sb.from("properties").select("name").eq("id", bk.property_id).maybeSingle();
      return reply({ ok: true, property: pr?.name || "", news: news ?? [] });
    }
    // guest app (StayLock Key, Bluetooth): personal key for one door, valid only for the stay
    if (action === "guest_ekey") {
      const code = String(body.code ?? "").trim(), email = String(body.email ?? "").trim().toLowerCase(), door = String(body.door ?? "");
      if (!code || !email || !door) return reply({ error: "Missing booking code, email/mobile or door." }, 400);
      const { data: bks } = await sb.from("bookings").select("id,status,guests(email,phone,first_name,last_name)").eq("booking_no", code).limit(5);
      const d10 = (v: string) => String(v ?? "").replace(/\D/g, "").slice(-10);
      // deno-lint-ignore no-explicit-any
      const same = (g: any) => String(g?.email ?? "").trim().toLowerCase() === email || (d10(email).length === 10 && d10(g?.phone) === d10(email));
      // deno-lint-ignore no-explicit-any
      const live = (bks ?? []).filter((x: any) => !["cancelled", "no_show", "checked_out"].includes(x.status));
      const bk = live.find((x: any) => same(x.guests)) || await shareOk(sb, live, email, code);
      if (!bk) { wrongTry(ip); return reply({ error: "Booking not found or already finished." }, 404); }
      const { data: keys } = await sb.from("guest_access").select("id,pin,valid_from,valid_to,door_id,doors(id,name,property_id,locks(ttlock_lock_id,model))").eq("booking_id", bk.id).eq("status", "active");
      // deno-lint-ignore no-explicit-any
      const k = (keys ?? []).find((x: any) => x.doors?.name === door) as any;
      if (!k) return reply({ error: "Your key for this door is not ready yet." }, 400);
      const lk = k.doors?.locks, start = new Date(k.valid_from).getTime(), end = new Date(k.valid_to).getTime();
      if (!lk?.ttlock_lock_id) return reply({ error: "This door opens with your PIN on the keypad." }, 400);
      if (end < Date.now()) return reply({ error: "Your key has ended." }, 400);
      try {
        const o: { mac?: string } = {};
        const lockData = await ekeyData(sb, await token(), "g", bk.id, lk.ttlock_lock_id, k.door_id, "Guest " + code + " " + door, start, end, o);
        return reply({ ok: true, lockData, lockMac: o.mac || "", from: k.valid_from, to: k.valid_to, model: lk.model || "lever" });
      } catch (e) { return reply({ error: (e as Error).message }, 502); }
    }
    // log a Bluetooth open done by the guest app (the lock itself also keeps its own record)
    if (action === "guest_bt_log") {
      const code = String(body.code ?? "").trim(), door = String(body.door ?? "");
      const { data: bk } = await sb.from("bookings").select("id,guests(first_name,last_name)").eq("booking_no", code).maybeSingle();
      if (!bk) return reply({ ok: true });
      const who = await whoOpened(sb, bk, String(body.email ?? ""), door);
      const at = Number(body.at) > 0 && Date.now() - Number(body.at) < 3 * 864e5 ? new Date(Number(body.at)) : null;
      const late = at && Date.now() - at.getTime() > 120e3 ? " · at " + fmtW(at.toISOString()) + " (phone was offline)" : "";
      const { data: ga } = await sb.from("guest_access").select("id,door_id,doors(name,property_id)").eq("booking_id", bk.id).limit(20);
      // deno-lint-ignore no-explicit-any
      const k = (ga ?? []).find((x: any) => x.doors?.name === door) as any;
      if (k) await sb.from("door_logs").insert({ property_id: k.doors.property_id, door_id: k.door_id, access_id: k.id, who, method: "app_bt", detail: (body.ok ? "Opened with the phone key (Bluetooth)" : "Phone key failed: " + String(body.error || "").slice(0, 80)) + late, success: !!body.ok });
      return reply({ ok: true });
    }

    if (action === "guest_open") {
      const code = String(body.code ?? "").trim(), email = String(body.email ?? "").trim().toLowerCase(), door = String(body.door ?? "");
      if (!code || !email || !door) return reply({ error: "Missing booking code, email/mobile or door." }, 400);
      const { data: bks } = await sb.from("bookings").select("id,status,guests(email,phone,first_name,last_name)").eq("booking_no", code).limit(5);
      // the guest may sign in with their email OR their mobile number (last 10 digits compared)
      const d10 = (v: string) => String(v ?? "").replace(/\D/g, "").slice(-10);
      // deno-lint-ignore no-explicit-any
      const same = (g: any) => String(g?.email ?? "").trim().toLowerCase() === email || (d10(email).length === 10 && d10(g?.phone) === d10(email));
      // deno-lint-ignore no-explicit-any
      const live = (bks ?? []).filter((x: any) => !["cancelled", "no_show", "checked_out"].includes(x.status));
      const bk = live.find((x: any) => same(x.guests)) || await shareOk(sb, live, email, code);
      if (!bk) { wrongTry(ip); return reply({ error: "Booking not found or already finished." }, 404); }
      const { data: keys } = await sb.from("guest_access").select("id,pin,status,valid_from,valid_to,door_id,doors(id,name,property_id,locks(ttlock_lock_id,has_gateway,model))").eq("booking_id", bk.id).eq("status", "active");
      // deno-lint-ignore no-explicit-any
      const k = (keys ?? []).find((x: any) => x.doors?.name === door) as any;
      if (!k) return reply({ error: "Your key for this door is not ready yet." }, 400);
      const now = Date.now();
      if (k.valid_from && new Date(k.valid_from).getTime() > now) return reply({ error: "Your key starts at " + fmtW(k.valid_from) + "." }, 400);
      if (k.valid_to && new Date(k.valid_to).getTime() < now) return reply({ error: "Your key has ended." }, 400);
      const lk = k.doors?.locks;
      if (!lk?.ttlock_lock_id || !lk.has_gateway) return reply({ error: "This door opens with your PIN on the keypad: " + (k.pin ?? "") + (lk?.model === "keypad" ? " then #" : " then the ✓ button in the middle"), pinOnly: true }, 400);
      const at0 = await token();
      await tt("/v3/lock/unlock", { clientId: CID, accessToken: at0, lockId: lk.ttlock_lock_id, date: Date.now() });
      await sb.from("door_logs").insert({ property_id: k.doors.property_id, door_id: k.door_id, access_id: k.id, who: await whoOpened(sb, bk, email, k.doors?.name || ""), method: "remote", detail: "Opened from the guest app (internet)", success: true });
      return reply({ ok: true });
    }

    // ---------- short stay website: send a 6-digit login code by email ----------
    // ================= StayLock staff app (staylock/staff.html) =================
    // Staff are added by the admin (table sl_staff). They sign in with email + password (first time: code by email),
    // any time; the session ends by itself at the next duty change (6 AM / 2 PM / 10 PM).
    if (action.startsWith("sl_")) {
      const NAME: Record<string, string> = { A: "6 AM – 2 PM", B: "2 PM – 10 PM", C: "10 PM – 6 AM" };
      const MNL = 8 * 3600e3;
      // the shift window that "now" belongs to (from 30 minutes before the start), or null
      // sessions end at the next duty change (6 AM, 2 PM, 10 PM Manila), so each shift signs in fresh
      const nextChange = () => {
        const t = Date.now(), day = Math.floor((t + MNL) / 864e5) * 864e5 - MNL, h = (t - day) / 3600e3;
        for (const b of [6, 14, 22, 30]) if (h < b) return day + b * 3600e3;
        return day + 30 * 3600e3;
      };
      const em = String(body.email || "").trim().toLowerCase();
      const enc = new TextEncoder(), hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join("");
      const hashPass = async (pw: string, salt: string) => hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]), 256));
      const sha = async (x: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(x)));
      const staffBy = async (e: string) => (await sb.from("sl_staff").select("*").eq("email", e).eq("active", true).limit(1).maybeSingle()).data;
      const startSession = async (st: Record<string, any>) => {
        const win = { end: nextChange() };
        const tok = crypto.randomUUID() + crypto.randomUUID();
        await sb.from("sl_sessions").delete().lt("expires_at", new Date().toISOString());
        await sb.from("sl_sessions").insert({ token_hash: await sha(tok), staff_id: st.id, expires_at: new Date(win.end).toISOString() });
        await sb.from("sl_staff").update({ last_login: new Date().toISOString() }).eq("id", st.id);
        try { await sb.from("door_logs").insert({ property_id: st.property_id, who: st.name, method: "staff_login", detail: "Signed in · shift " + (NAME[st.shift] || ""), success: true }); } catch (_) { /* optional */ }
        return reply({ ok: true, token: tok, expires: new Date(win.end).toISOString(), name: st.name, shift: NAME[st.shift] || "" });
      };
      // the same person in Staylo (Team, same email, same organization) -> one password for both apps
      // the Staylo account of this staff, only when it is active and not an owner / manager
      const stayloPlain = async (st: Record<string, any>) => {
        const uid = await stayloUser(st); if (!uid) return null;
        const { data: s3 } = await sb.from("staff").select("role,active").eq("id", uid).maybeSingle();
        return s3 && s3.active !== false && !["owner", "manager"].includes(s3.role) ? uid : null;
      };
      const stayloUser = async (st: Record<string, any>) => {
        const { data: pr } = await sb.from("properties").select("organization_id").eq("id", st.property_id).maybeSingle();
        for (let page = 1; page <= 10; page++) {
          const { data } = await sb.auth.admin.listUsers({ page, perPage: 200 });
          const list = data?.users ?? [];
          const u = list.find((x) => (x.email || "").toLowerCase() === String(st.email).toLowerCase());
          if (u) { const { data: s2 } = await sb.from("staff").select("id").eq("id", u.id).eq("organization_id", pr?.organization_id).maybeSingle(); return s2 ? u.id : null; }
          if (list.length < 200) break;
        }
        return null;
      };
      const who = async () => {
        const tok = String(body.token || ""); if (!tok) return null;
        const { data: ss } = await sb.from("sl_sessions").select("staff_id,expires_at").eq("token_hash", await sha(tok)).maybeSingle();
        if (!ss || Date.parse(ss.expires_at) <= Date.now()) return null;
        const { data: st } = await sb.from("sl_staff").select("*").eq("id", ss.staff_id).eq("active", true).maybeSingle();
        return st ? { ...st, expires_at: ss.expires_at } : null;
      };

      if (action === "sl_code") {
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return reply({ error: "Please enter a valid email." }, 400);
        const st = await staffBy(em);
        if (!st) return reply({ error: "This email is not on the staff list. Ask the admin to add you." }, 404);
        const { data: last } = await sb.from("sl_login_codes").select("sent_at").eq("email", em).maybeSingle();
        if (last && Date.now() - Date.parse(last.sent_at) < 60e3) return reply({ error: "Please wait 1 minute before asking for a new code." }, 429);
        const code = String(Math.floor(100000 + Math.random() * 900000));
        await sb.from("sl_login_codes").upsert({ email: em, code_hash: await sha(em + ":" + code), expires: new Date(Date.now() + 10 * 60e3).toISOString(), tries: 0, sent_at: new Date().toISOString() });
        const apiKey = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM");
        if (!apiKey || !from) return reply({ error: "Email is not set up." }, 500);
        const { data: pr } = await sb.from("properties").select("name").eq("id", st.property_id).maybeSingle();
        const pname = pr?.name || "StayLock";
        const html = `<div style="background:#F5F5F6;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#111"><div style="max-width:420px;margin:0 auto;background:#fff;border-radius:16px;border:1px solid #E4E5E8;padding:24px;text-align:center">
<div style="font-size:12px;letter-spacing:2px;color:#6B6E74">${escH(pname).toUpperCase()} · STAYLOCK STAFF</div>
<div style="font:700 36px/1 monospace;letter-spacing:8px;margin:18px 0">${code}</div>
<div style="font-size:14px;color:#4A4D52">Hi ${escH(st.name)}, type this code in StayLock Staff to make your password. It works for 10 minutes.</div></div></div>`;
        const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": apiKey, "Content-Type": "application/json", accept: "application/json" },
          body: JSON.stringify({ sender: { email: from, name: pname }, to: [{ email: em }], subject: `${code} is your StayLock Staff code`, htmlContent: html }) });
        if (!r.ok) return reply({ error: "Email failed: " + (await r.text()).slice(0, 200) }, 500);
        return reply({ ok: true });
      }
      if (action === "sl_setpass") {
        const pw = String(body.password || "");
        if (pw.length < 6) return reply({ error: "Use at least 6 characters for the password." }, 400);
        const { data: c } = await sb.from("sl_login_codes").select("*").eq("email", em).maybeSingle();
        if (!c || Date.parse(c.expires) < Date.now() || c.tries >= 5) return reply({ error: "The code has expired. Ask for a new code." }, 400);
        if (c.code_hash !== await sha(em + ":" + String(body.code || "").replace(/\D/g, ""))) { await sb.from("sl_login_codes").update({ tries: c.tries + 1 }).eq("email", em); return reply({ error: "Wrong code." }, 400); }
        const st = await staffBy(em); if (!st) return reply({ error: "This email is not on the staff list." }, 404);
        const salt = crypto.randomUUID();
        await sb.from("sl_staff").update({ pass_hash: "pbkdf2$" + salt + "$" + await hashPass(pw, salt), fail_count: 0, locked_until: null }).eq("id", st.id);
        await sb.from("sl_sessions").delete().eq("staff_id", st.id);   // old sign-ins end
        await sb.from("sl_login_codes").delete().eq("email", em);
        try { const uid = await stayloUser(st); if (uid) await sb.auth.admin.updateUserById(uid, { password: pw }); } catch (_) { /* Staylo password stays as it was */ }
        return await startSession(st);
      }
      if (action === "sl_login") {
        const st = await staffBy(em);
        if (st?.locked_until && Date.parse(st.locked_until) > Date.now()) return reply({ error: "Too many wrong passwords. Try again in 15 minutes, or use \"Forgot password\"." }, 429);
        const parts = String(st?.pass_hash || "").split("$");
        if (!st || parts.length !== 3 || parts[2] !== await hashPass(String(body.password || ""), parts[1])) {
          if (st) { const n = (st.fail_count || 0) + 1; await sb.from("sl_staff").update(n >= 5 ? { fail_count: 0, locked_until: new Date(Date.now() + 15 * 60e3).toISOString() } : { fail_count: n }).eq("id", st.id); }
          return reply({ error: "Wrong email or password." }, 401);
        }
        if (st.fail_count) await sb.from("sl_staff").update({ fail_count: 0, locked_until: null }).eq("id", st.id);
        // one password: the correct StayLock password becomes the Staylo password too (never for an owner or manager)
        try {
          const uid = await stayloPlain(st);
          if (uid) {
            const chk = createClient(Deno.env.get("SUPABASE_URL")!, req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
            const { error: pe } = await chk.auth.signInWithPassword({ email: String(st.email), password: String(body.password) });
            if (pe && /invalid login/i.test(pe.message)) await sb.auth.admin.updateUserById(uid, { password: String(body.password) });
          }
        } catch (_) { /* Staylo password stays as it was */ }
        return await startSession(st);
      }
      const me = await who();
      if (!me) return reply({ error: "Your session ended. Please sign in again.", ended: true }, 401);
      // what this staff may do (set by the admin in Staff > Permissions; empty list = nothing, not set = everything)
      const PERMS = ["rooms", "common", "pin", "attendance", "messages", "alerts", "staylo"];
      const can = (k: string) => !Array.isArray(me.perms) || me.perms.includes(k);
      const NOPE = (what: string) => reply({ error: "You have no permission to " + what + ". Ask the admin." }, 403);
      // "Front Desk" button: open Staylo already signed in, with this staff's own Staylo account (one-time code, used once)
      if (action === "sl_staylo") {
        if (!can("staylo")) return NOPE("open Staylo");
        if (!(await stayloUser(me))) return reply({ error: "You are not in Staylo yet. Ask the admin to add " + me.email + " in Staylo → Settings → Staff & roles." }, 404);
        if (!(await stayloPlain(me))) return reply({ error: "Please sign in to Staylo with your password.", manual: true }, 403);
        const { data: gl, error: ge } = await sb.auth.admin.generateLink({ type: "magiclink", email: String(me.email).toLowerCase() });
        const code = gl?.properties?.hashed_token;
        if (ge || !code) return reply({ error: "Could not open Staylo. Try again.", manual: true }, 502);
        return reply({ ok: true, code });
      }
      if (action === "sl_logout") { await sb.from("sl_sessions").delete().eq("token_hash", await sha(String(body.token))); return reply({ ok: true }); }

      // shared rooms (dorm / capsule pods): admin lets staff open them even while guests stay inside
      const sharedDoors = async (pid: string) => { const { data } = await sb.from("sl_settings").select("shared_doors").eq("property_id", pid).maybeSingle(); return (data?.shared_doors || []) as string[]; };
      // is a guest staying in this room right now and has the guest already opened the door once?
      const guestInside = async (doorId: string, lockId: number | null) => {
        const nowIso = new Date().toISOString();
        const { data: keys } = await sb.from("guest_access").select("id,pin,valid_from,booking_id,bookings!inner(status)").eq("door_id", doorId)
          .not("booking_id", "is", null).in("status", ["active", "pending", "failed"]).lte("valid_from", nowIso).gt("valid_to", nowIso);
        const live = (keys ?? []).filter((k: Record<string, any>) => !["checked_out", "cancelled", "no_show"].includes(k.bookings?.status));
        if (!live.length) return false;
        if (live.some((k: Record<string, any>) => k.bookings?.status === "checked_in")) return true;
        for (const k of live as Record<string, any>[]) {
          const { data: used } = await sb.from("door_logs").select("id").eq("access_id", k.id).eq("success", true).limit(1);
          if (used && used.length) return true;
          if (lockId && k.pin) {
            try {
              const j = await tt("/v3/lockRecord/list", { clientId: CID, accessToken: await token(), lockId, startDate: Date.parse(k.valid_from), endDate: Date.now(), pageNo: 1, pageSize: 100, date: Date.now() });
              if ((j.list ?? []).some((x: Record<string, any>) => String(x.keyboardPwd) === String(k.pin) && x.success === 1)) return true;
            } catch (_) { return true; } // cannot check the lock: keep the guest safe
          }
        }
        return false;
      };

      if (action === "sl_me") {
        const ids: string[] = me.door_ids || [];
        const { data: doors } = ids.length ? await sb.from("doors").select("id,name,kind,lock_id,location_id,locks(ttlock_lock_id,has_gateway,battery,model)").in("id", ids).order("name") : { data: [] };
        const { data: locs } = await sb.from("locations").select("id,floor_label");
        const floorOf: Record<string, string> = {}; (locs ?? []).forEach((l: Record<string, any>) => { floorOf[l.id] = l.floor_label || ""; });
        const list = [], shared = await sharedDoors(me.property_id).catch(() => [] as string[]);
        for (const d of (doors ?? []) as Record<string, any>[]) {
          const nowIso = new Date().toISOString();
          const { data: g } = await sb.from("guest_access").select("id,bookings!inner(status)").eq("door_id", d.id).not("booking_id", "is", null)
            .in("status", ["active", "pending", "failed"]).lte("valid_from", nowIso).gt("valid_to", nowIso).limit(5);
          const stay = (g ?? []).some((x: Record<string, any>) => !["checked_out", "cancelled", "no_show"].includes(x.bookings?.status));
          list.push({ id: d.id, name: d.name, common: d.kind === "common", shared: shared.includes(d.id), floor: floorOf[d.location_id] || "", lock: !!d.locks?.ttlock_lock_id, gateway: !!d.locks?.has_gateway, battery: d.locks?.battery ?? null, model: d.locks?.model || null, stay });
        }
        let staylo = false; try { staylo = !!(await stayloUser(me)); } catch (_) { /* unknown */ }
        return reply({ ok: true, name: me.name, email: me.email, shift: NAME[me.shift] || "", expires: me.expires_at, doors: list, staylo: staylo && can("staylo"), perms: PERMS.filter(can) });
      }
      // ---------- attendance: time in with a selfie (the shift is the one nearest to now) ----------
      const shiftFor = (t: number) => {
        const day = Math.floor((t + MNL) / 864e5) * 864e5 - MNL; let best: { code: string; start: number } | null = null;
        for (const base of [day - 864e5, day, day + 864e5]) for (const [code, h] of [["A", 6], ["B", 14], ["C", 22]] as [string, number][]) {
          const st = base + h * 3600e3;
          if (t >= st - 90 * 60e3 && t < st + 8 * 3600e3 && (!best || Math.abs(t - st) < Math.abs(t - best.start))) best = { code, start: st };
        }
        return best!;
      };
      if (action === "sl_att_me") {
        if (!can("attendance")) return NOPE("time in");
        const sh = shiftFor(Date.now());
        const { data: a } = await sb.from("sl_attendance").select("time_in,late_min,deduction,shift").eq("staff_id", me.id).eq("shift_start", new Date(sh.start).toISOString()).maybeSingle();
        return reply({ ok: true, shift: NAME[sh.code], shift_start: new Date(sh.start).toISOString(), done: a || null });
      }
      if (action === "sl_timein") {
        if (!can("attendance")) return NOPE("time in");
        const pic = String(body.selfie || "");
        if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(pic) || pic.length < 2000) return reply({ error: "Please take a selfie first." }, 400);
        if (pic.length > 300000) return reply({ error: "The picture is too big. Try again." }, 400);
        const now = Date.now(), sh = shiftFor(now);
        const late = Math.max(0, Math.floor((now - sh.start) / 60e3));
        const counted = late === 0 ? 0 : late <= 30 ? 30 : late;      // 1-30 minutes late counts as 30
        const pay = Number(me.day_pay) || 700;
        const ded = Math.round(counted * (pay / 480) * 100) / 100;     // pay for 8 hours = 480 minutes
        const ins = await sb.from("sl_attendance").insert({ property_id: me.property_id, staff_id: me.id, staff_name: me.name, shift: sh.code,
          shift_start: new Date(sh.start).toISOString(), time_in: new Date(now).toISOString(), late_min: late, counted_min: counted, day_pay: pay, deduction: ded, selfie: pic });
        if (ins.error) return reply({ error: /duplicate|unique/i.test(ins.error.message) ? "You already timed in for this shift." : ins.error.message }, 400);
        return reply({ ok: true, shift: NAME[sh.code], time_in: new Date(now).toISOString(), late_min: late, deduction: ded });
      }
      // ---------- messages + new booking alerts (staff side) ----------
      if (action === "sl_poll") {
        const { count } = can("messages") ? await sb.from("sl_messages").select("id", { count: "exact", head: true }).eq("staff_id", me.id).eq("from_admin", true).is("read_at", null) : { count: 0 };
        const since = String(body.since || "") || new Date(Date.now() - 60e3).toISOString();
        const { data: bks } = await sb.from("bookings").select("id,booking_no,status,created_at,guests(first_name,last_name),booking_rooms(check_in,check_out,units(name))")
          .eq("property_id", me.property_id).gt("created_at", since).order("created_at", { ascending: false }).limit(5);
        return reply({ ok: true, unread: count ?? 0, now: new Date().toISOString(), bookings: can("alerts") ? (bks ?? []) : [] });
      }
      if (action === "sl_chat") {
        if (!can("messages")) return NOPE("send messages");
        const { data: set } = await sb.from("sl_settings").select("admin_phone").eq("property_id", me.property_id).maybeSingle();
        return reply({ ok: true, admin_phone: set?.admin_phone || null, messages: await chatRows(sb, me.id, true) });
      }
      if (action === "sl_chat_send") {
        if (!can("messages")) return NOPE("send messages");
        let row; try { row = await chatSave(sb, body, me.property_id); } catch (e) { return reply({ error: (e as Error).message }, 400); }
        const ins = await sb.from("sl_messages").insert({ ...row, property_id: me.property_id, staff_id: me.id, from_admin: false, sender: me.name });
        if (ins.error) return reply({ error: ins.error.message }, 500);
        return reply({ ok: true });
      }
      // staff app: keys for offline use until the end of this shift, only for common and shared doors
      // (private rooms need internet, so "guest already inside" is always checked)
      if (action === "sl_offline_keys") {
        const ids: string[] = me.door_ids || [];
        if (!ids.length || (!can("rooms") && !can("common"))) return reply({ ok: true, keys: [] });
        const { data: doors } = await sb.from("doors").select("id,name,kind,location_id,locks(ttlock_lock_id,model,battery)").in("id", ids);
        const shared = await sharedDoors(me.property_id).catch(() => [] as string[]), at = await token(), out = [];
        const now0 = Date.now(), end = Date.parse(me.expires_at);
        for (const d of (doors ?? []) as Record<string, any>[]) {
          const isCommon = d.kind === "common", isShared = shared.includes(d.id);
          if (!d.locks?.ttlock_lock_id || !(isCommon || isShared) || !can(isCommon ? "common" : "rooms")) continue;
          try { out.push({ doorId: d.id, door: d.name, common: isCommon, shared: isShared, model: d.locks.model || "lever", battery: d.locks.battery ?? null, to: me.expires_at,
            lockData: await ekeyData(sb, at, "s", me.id, d.locks.ttlock_lock_id, d.id, "Staff " + me.name, now0 - 60e3, end) }); } catch (_) { /* skip this door */ }
        }
        return reply({ ok: true, keys: out });
      }
      if (action === "sl_open") {
        if (!(me.door_ids || []).includes(body.door_id)) return reply({ error: "You have no access to this door." }, 403);
        if (!can("rooms") && !can("common")) return NOPE("open doors");
        const { data: d } = await sb.from("doors").select("id,name,kind,property_id,locks(ttlock_lock_id,has_gateway,model)").eq("id", body.door_id).maybeSingle();
        // deno-lint-ignore no-explicit-any
        const lk = (d as any)?.locks;
        if (!d || !lk?.ttlock_lock_id) return reply({ error: "This door has no lock linked yet." }, 400);
        if (!can(d.kind === "common" ? "common" : "rooms")) return NOPE(d.kind === "common" ? "open common doors" : "open rooms");
        if ((body.mode === "pin" || (!lk.has_gateway && body.mode !== "bt")) && !can("pin")) return NOPE("make a 15-minute PIN");
        const isShared = (await sharedDoors(d.property_id).catch(() => [] as string[])).includes(d.id);
        if (d.kind !== "common" && !isShared && await guestInside(d.id, lk.ttlock_lock_id)) {
          await sb.from("door_logs").insert({ property_id: d.property_id, door_id: d.id, who: me.name, method: "staff_blocked", detail: "Blocked: guest is staying in this room", success: false });
          return reply({ error: "A guest is staying in this room and has already come in. Only the admin can open it now. After check-out in Staylo you can open it again.", blocked: true }, 403);
        }
        const at = await token();
        if (body.mode === "bt") {   // staff phone app: 15-minute personal Bluetooth key for this door only
          try {
            const now0 = Date.now(), lockData = await ekeyData(sb, at, "s", me.id, lk.ttlock_lock_id, d.id, "Staff " + me.name, now0 - 60e3, now0 + 15 * 60e3);
            await sb.from("door_logs").insert({ property_id: d.property_id, door_id: d.id, who: me.name, method: "staff_bt", detail: "Phone key (Bluetooth) given for 15 minutes", success: true });
            return reply({ ok: true, lockData, door: d.name, model: lk.model || "lever" });
          } catch (e) { return reply({ error: (e as Error).message }, 502); }
        }
        if (body.mode !== "pin" && lk.has_gateway) {
          await tt("/v3/lock/unlock", { clientId: CID, accessToken: at, lockId: lk.ttlock_lock_id, date: Date.now() });
          await sb.from("door_logs").insert({ property_id: d.property_id, door_id: d.id, who: me.name, method: "staff_remote", detail: isShared ? "Opened shared room from StayLock Staff (guests may be inside)" : "Opened from StayLock Staff", success: true });
          return reply({ ok: true, opened: true, door: d.name });
        }
        // 15-minute PIN (works without StayLock Air too)
        const a = Date.now() - 60e3, b = Date.now() + 15 * 60e3;
        let pin = "";
        if (lk.has_gateway) {
          pin = String(Math.floor(100000 + Math.random() * 900000));
          await tt("/v3/keyboardPwd/add", { clientId: CID, accessToken: at, lockId: lk.ttlock_lock_id, keyboardPwd: pin, keyboardPwdName: ("Staff " + me.name).slice(0, 30), startDate: a, endDate: b, addType: 2, date: Date.now() });
        } else {
          const j = await tt("/v3/keyboardPwd/get", { clientId: CID, accessToken: at, lockId: lk.ttlock_lock_id, keyboardPwdVersion: 4, keyboardPwdType: 3, keyboardPwdName: ("Staff " + me.name).slice(0, 30), startDate: a, endDate: b, date: Date.now() });
          pin = String(j.keyboardPwd || "");
        }
        if (!pin) return reply({ error: "The lock gave no code. Try again." }, 500);
        await sb.from("door_logs").insert({ property_id: d.property_id, door_id: d.id, who: me.name, method: "staff_pin", detail: (isShared ? "Shared room · " : "") + "15-minute PIN from StayLock Staff", success: true });
        return reply({ ok: true, pin, until: new Date(b).toISOString(), door: d.name, model: lk.model || "lever" });
      }
      return reply({ error: "Unknown staff action." }, 400);
    }

    // ---------- guest SELF CHECK-IN (staylo/checkin.html): from the email link (booking no + access code) or at the desk (booking no + last name) ----------
    // guest typed a wrong email: find the booking with booking number + last name + mobile, save the right email, send the confirmation again
    if (action === "contact_fix") {
      const no = String(body.booking_no || "").trim().replace(/^#/, ""), last = String(body.last_name || "").trim().toLowerCase();
      const d10 = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-10), ph = d10(body.phone), em = String(body.email || "").trim().toLowerCase();
      if (!no || !last || ph.length < 10) return reply({ error: "Type your booking number, last name and mobile number." }, 400);
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(em)) return reply({ error: "Please check the new email." }, 400);
      const { data: bks } = await sb.from("bookings").select("id,status,guest_id,notes,guests(last_name,phone,email)").eq("booking_no", no).limit(5);
      // deno-lint-ignore no-explicit-any
      const bk = (bks ?? []).find((x: any) => String(x.guests?.last_name || "").trim().toLowerCase() === last && d10(x.guests?.phone) === ph) as any;
      if (!bk || !bk.guest_id) { await new Promise((r) => setTimeout(r, 900)); return reply({ error: "We could not find this booking. Check the booking number, last name and mobile number, or ask the front desk." }, 404); }
      if (["cancelled", "no_show", "checked_out"].includes(bk.status)) return reply({ error: "This booking is " + String(bk.status).replace("_", " ") + "." }, 400);
      const old = bk.guests?.email || "";
      await sb.from("guests").update({ email: em }).eq("id", bk.guest_id);
      await sb.from("bookings").update({ notes: ((bk.notes ? bk.notes + " | " : "") + "Email corrected by guest (" + (old || "none") + " → " + em + ")").slice(0, 2000) }).eq("id", bk.id);
      let sent = false;
      if (["confirmed", "checked_in"].includes(bk.status)) {
        const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
        if (sec?.v) {
          const r = await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/send-email", { method: "POST", headers: { "Content-Type": "application/json", "x-sync-secret": sec.v },
            body: JSON.stringify({ booking_id: bk.id, type: "confirm", force: true }) }).catch(() => null);
          sent = !!r && r.ok;
        }
      }
      return reply({ ok: true, sent, email: em });
    }

    // walk-in (short stay QR page): selfie required, ID photo optional, only right after booking
    if (action === "sci_short") {
      const { data: bk } = await sb.from("bookings").select("id,property_id,guest_id,source,booked_at,self_checkin_at").eq("id", body.booking_id).maybeSingle();
      const fresh = !!bk?.booked_at && Date.now() - new Date(bk.booked_at).getTime() <= 20 * 60 * 1000;
      if (!bk || bk.source !== "walk_in" || !fresh || bk.self_checkin_at) return reply({ error: "Check-in photos can only be added right after booking." }, 403);
      const img = (v: unknown, max: number) => { const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(v || "")); if (!m || m[1].length < 1500) return null; const b = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)); return b.length <= max ? b : null; };
      const self = img(body.selfie, 3e6), idp = img(body.id_photo, 4e6);
      if (!self) return reply({ error: "Please take a selfie." }, 400);
      const t = Date.now(), selfPath = bk.property_id + "/selfie/" + bk.id + "-" + t + ".jpg";
      const r1 = await sb.storage.from("staylo-private").upload(selfPath, self, { contentType: "image/jpeg", upsert: true });
      if (r1.error) return reply({ error: "Upload failed: " + r1.error.message }, 500);
      if (idp && bk.guest_id) {
        const idPath = bk.property_id + "/ids/" + bk.guest_id + "-" + t + ".jpg";
        const r2 = await sb.storage.from("staylo-private").upload(idPath, idp, { contentType: "image/jpeg", upsert: true });
        if (!r2.error) await sb.from("guests").update({ id_photo_path: idPath }).eq("id", bk.guest_id);
      }
      // checked in by the 5-minute job as soon as the stay has started and it is paid
      await sb.from("bookings").update({ self_checkin_at: new Date().toISOString(), selfie_path: selfPath }).eq("id", bk.id);
      if (body.discreet) {   // private (discreet) booking: no email, no promos, SMS without the hostel name
        const { data: nb } = await sb.from("bookings").select("notes").eq("id", bk.id).maybeSingle();
        const up = await sb.from("bookings").update({ discreet: true, notes: ["🔒 PRIVATE booking: no email, no promo, SMS code only", nb?.notes].filter(Boolean).join(" | ") }).eq("id", bk.id);
        if (up.error) console.error("discreet:", up.error.message);
      }
      return reply({ ok: true });
    }

    // ---------- private short stay: show the door code on the guest's screen (only the browser that booked knows the booking id) ----------
    if (action === "short_pin") {
      const { data: bk } = await sb.from("bookings").select("id,source,booked_at,discreet,status").eq("id", body.booking_id).maybeSingle();
      const fresh = !!bk?.booked_at && Date.now() - new Date(bk.booked_at).getTime() <= 12 * 3600e3;
      if (!bk || bk.source !== "walk_in" || !bk.discreet || !fresh || ["cancelled", "no_show"].includes(bk.status)) return reply({ error: "Not available." }, 403);
      const { data: keys } = await sb.from("guest_access").select("pin,valid_from,valid_to,doors(name,kind,locks(model))").eq("booking_id", bk.id).eq("status", "active");
      if (!keys?.length) return reply({ wait: true });
      // deno-lint-ignore no-explicit-any
      return reply({ keys: keys.map((k: any) => ({ door: k.doors?.name || "Door", pin: k.pin, common: k.doors?.kind === "common", model: k.doors?.locks?.model || "lever" })), from: keys[0].valid_from, to: keys[0].valid_to });
    }

    if (action === "sci_find" || action === "sci_submit") {
      const no = String(body.booking_no || "").trim().replace(/^#/, ""), code = String(body.code || "").trim(), last = String(body.ref_last || body.last_name || "").trim().toLowerCase();
      if (!no || (!code && !last)) return reply({ error: "Type your booking number and last name." }, 400);
      const { data: bk } = await sb.from("bookings").select("id,property_id,booking_no,status,access_code,guest_id,self_checkin_at,total,paid,guests(first_name,last_name,email,phone,nationality,date_of_birth,id_type,id_number),booking_rooms(check_in,check_out,adults,active,units(name),room_types(name))")
        .eq("booking_no", no).limit(1).maybeSingle();
      // deno-lint-ignore no-explicit-any
      const g: any = bk?.guests || {};
      const ok = bk && (code ? String(bk.access_code || "").toUpperCase() === code.toUpperCase() : String(g.last_name || "").trim().toLowerCase() === last || String(g.email || "").trim().toLowerCase() === last);
      if (!ok) { await new Promise((r) => setTimeout(r, 800)); return reply({ error: "We could not find this booking. Check the booking number and last name." }, 404); }
      if (["cancelled", "no_show", "checked_out"].includes(bk.status)) return reply({ error: "This booking is " + bk.status.replace("_", " ") + ". Please see the front desk." }, 400);
      // deno-lint-ignore no-explicit-any
      const br: any = (bk.booking_rooms || []).filter((x: any) => x.active !== false)[0] || {};
      const { data: ps } = await sb.from("property_settings").select("settings").eq("property_id", bk.property_id).maybeSingle();
      const { data: pr } = await sb.from("properties").select("name").eq("id", bk.property_id).maybeSingle();
      if (action === "sci_find") {
        return reply({ ok: true, booking_no: bk.booking_no, done: bk.self_checkin_at || null, status: bk.status, property: pr?.name || "",
          guest: { first_name: g.first_name || "", last_name: g.last_name || "", email: g.email || "", phone: g.phone || "", nationality: g.nationality || "" },   // ID number and birth date are never sent back
          room: br.units?.name || br.room_types?.name || "", check_in: br.check_in || null, check_out: br.check_out || null, guests: br.adults || 1,
          balance: Math.max(0, Number(bk.total || 0) - Number(bk.paid || 0)),
          terms: (ps?.settings || {}).reg_terms || "" });
      }
      // submit: every field is required
      const f = (k: string) => String(body[k] || "").trim().slice(0, 120);
      for (const [k, l] of [["first_name", "first name"], ["last_name", "last name"], ["phone", "mobile number"], ["email", "email"], ["nationality", "nationality"], ["date_of_birth", "birth date"], ["id_type", "ID type"], ["id_number", "ID number"]]) if (!f(k)) return reply({ error: "Please fill in your " + l + "." }, 400);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f("email"))) return reply({ error: "Please check your email." }, 400);
      if (!body.agree) return reply({ error: "Please read and accept the house rules." }, 400);
      const pic = (k: string, type: string, max: number) => {
        const m = new RegExp("^data:" + type + ";base64,([A-Za-z0-9+/=]+)$").exec(String(body[k] || ""));
        if (!m || m[1].length < 1500) return null; const b = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)); return b.length <= max ? b : null;
      };
      const idp = pic("id_photo", "image/jpeg", 4e6), self = pic("selfie", "image/jpeg", 3e6), sig = pic("signature", "image/png", 1e6);
      if (!idp) return reply({ error: "Please take a photo of your ID." }, 400);
      if (!self) return reply({ error: "Please take a selfie." }, 400);
      if (!sig) return reply({ error: "Please sign in the box." }, 400);
      const base = bk.property_id + "/", t = Date.now();
      const put = async (path: string, bytes: Uint8Array, type: string) => { const r = await sb.storage.from("staylo-private").upload(path, bytes, { contentType: type, upsert: true }); if (r.error) throw new Error("Upload failed: " + r.error.message); return path; };
      let idPath = "", selfPath = "", sigPath = "";
      try {
        idPath = await put(base + "ids/" + (bk.guest_id || bk.id) + "-" + t + ".jpg", idp, "image/jpeg");
        selfPath = await put(base + "selfie/" + bk.id + "-" + t + ".jpg", self, "image/jpeg");
        sigPath = await put(base + "sign/" + bk.id + ".png", sig, "image/png");
      } catch (e) { return reply({ error: (e as Error).message }, 500); }
      const gv = { first_name: f("first_name"), last_name: f("last_name"), phone: f("phone"), email: f("email"), nationality: f("nationality"), date_of_birth: f("date_of_birth"), id_type: f("id_type"), id_number: f("id_number"), id_photo_path: idPath };
      if (bk.guest_id) await sb.from("guests").update(gv).eq("id", bk.guest_id);
      else { const gi = await sb.from("guests").insert({ ...gv, property_id: bk.property_id }).select("id").single(); if (!gi.error) await sb.from("bookings").update({ guest_id: gi.data.id }).eq("id", bk.id); }
      // checked in now if the stay has started; otherwise the system checks the guest in at check-in time (staylo_self_checkin.sql)
      const started = br.check_in && Date.parse(br.check_in) <= Date.now();
      const up: Record<string, unknown> = { self_checkin_at: new Date().toISOString(), selfie_path: selfPath, reg_signature_path: sigPath, purpose: f("purpose") || null };
      if (started && ["confirmed", "new"].includes(bk.status) && Number(bk.paid || 0) >= Number(bk.total || 0)) Object.assign(up, { status: "checked_in", checked_in_at: new Date().toISOString() });
      const u = await sb.from("bookings").update(up).eq("id", bk.id);
      if (u.error) return reply({ error: u.error.message }, 500);
      return reply({ ok: true, checked_in: up.status === "checked_in", check_in: br.check_in || null, balance: Math.max(0, Number(bk.total || 0) - Number(bk.paid || 0)) });
    }

    if (action === "short_code") {
      const em = String(body.email || "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return reply({ error: "Please enter a valid email." }, 400);
      const { data: last } = await sb.from("short_login").select("sent_at").eq("email", em).maybeSingle();
      if (last && Date.now() - new Date(last.sent_at).getTime() < 60 * 1000) return reply({ error: "Please wait 1 minute before asking for a new code." }, 429);
      const { data: salt } = await sb.from("staylock_private").select("v").eq("k", "otp_salt").maybeSingle();
      if (!salt?.v) return reply({ error: "Login is not set up yet." }, 500);
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const up = await sb.from("short_login").upsert({ email: em, code_hash: md5(em + ":" + code + ":" + salt.v), expires: new Date(Date.now() + 10 * 60 * 1000).toISOString(), tries: 0, sent_at: new Date().toISOString() });
      if (up.error) return reply({ error: up.error.message }, 500);
      const apiKey = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM");
      if (!apiKey || !from) return reply({ error: "Email is not set up." }, 500);
      const { data: info } = await sb.from("properties").select("name").order("created_at").limit(1);
      const pname = (info && info[0]?.name) || "Short stay";
      const html = `<div style="background:#F5F5F6;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#111"><div style="max-width:420px;margin:0 auto;background:#fff;border-radius:16px;border:1px solid #E4E5E8;padding:24px;text-align:center">
<div style="font-size:12px;letter-spacing:2px;color:#6B6E74">${escH(pname).toUpperCase()} · MEMBER LOGIN</div>
<div style="font:700 36px/1 monospace;letter-spacing:8px;margin:18px 0">${code}</div>
<div style="font-size:14px;color:#4A4D52">Type this code on the short stay page. It works for 10 minutes.</div></div></div>`;
      const r = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST", headers: { "api-key": apiKey, "Content-Type": "application/json", accept: "application/json" },
        body: JSON.stringify({ sender: { email: from, name: pname }, to: [{ email: em }], subject: `${code} is your login code — ${pname}`, htmlContent: html }),
      });
      if (!r.ok) return reply({ error: "Email failed: " + (await r.text()).slice(0, 200) }, 500);
      return reply({ ok: true });
    }

    // ---------- short stay QR page: booking confirmation email (no login, only right after booking) ----------
    if (action === "short_confirm") {
      const { data: bk } = await sb.from("bookings")
        .select("id,booking_no,source,booked_at,total,paid,emails_sent,property_id,guests(first_name,last_name,email),booking_rooms(check_in,check_out,room_type_id,rate_plan_id)")
        .eq("id", body.booking_id).maybeSingle();
      const fresh = !bk?.booked_at || Date.now() - new Date(bk.booked_at).getTime() <= 20 * 60 * 1000;
      if (!bk || bk.source !== "walk_in" || !fresh) return reply({ error: "This confirmation can only be sent right after booking." }, 403);
      const sent = bk.emails_sent || {};
      if (sent.confirm) return reply({ ok: true, already: true });
      const g = bk.guests || {}; if (!g.email) return reply({ ok: true, skipped: "no email" });
      // 1st choice: YOUR "Booking confirmation" template from Staylo > Automated emails (send-email function)
      try {
        const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
        if (sec?.v) {
          const rr = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/send-email`, {
            method: "POST", headers: { "Content-Type": "application/json", "x-sync-secret": sec.v },
            body: JSON.stringify({ booking_id: bk.id, type: "confirm" }) });
          const jj = await rr.json().catch(() => ({}));
          if (rr.ok && !jj.error) return reply({ ok: true, template: true, ...jj });
          console.error("template confirm failed:", rr.status, jj.error || "");
        }
      } catch (e) { console.error("template confirm:", e); }
      // fallback (send-email not deployed yet): the built-in short stay email
      const apiKey = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM");
      if (!apiKey || !from) return reply({ error: "Email is not set up." }, 500);
      const { data: prop } = await sb.from("properties").select("name").eq("id", bk.property_id).maybeSingle();
      const br = (bk.booking_rooms || [])[0] || {};
      const { data: rt } = br.room_type_id ? await sb.from("room_types").select("name").eq("id", br.room_type_id).maybeSingle() : { data: null };
      const mins = br.check_in ? Math.round((new Date(br.check_out).getTime() - new Date(br.check_in).getTime()) / 6e4) : 0;
      const hrs = Math.floor(mins / 60) + (mins % 60 ? ` h ${mins % 60} min` : "");
      const pname = prop?.name || "our hostel", online = body.pay === "online";
      const peso = (n: number) => "₱" + Number(n || 0).toLocaleString("en-PH", { maximumFractionDigits: 2 });
      const html = `<div style="background:#F5F5F6;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#111">
<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #E4E5E8">
<div style="background:#111;color:#fff;padding:20px 22px"><div style="font-size:12px;letter-spacing:2px;opacity:.7">SHORT STAY CONFIRMED</div><div style="font-size:22px;font-weight:700;margin-top:4px">${escH(pname)}</div></div>
<div style="padding:20px 22px;font-size:15px;line-height:1.6">
<p style="margin:0 0 12px">Hi ${escH(g.first_name || "Guest")}, thank you! Booking <b>#${escH(bk.booking_no)}</b>.</p>
<table style="width:100%;border-collapse:collapse">
<tr><td style="padding:6px 0;color:#6B6E74">Room</td><td style="text-align:right"><b>${escH(rt?.name || "Room")}</b></td></tr>
<tr><td style="padding:6px 0;color:#6B6E74">Time</td><td style="text-align:right"><b>${mins % 60 ? hrs : hrs + " hours"}</b></td></tr>
<tr><td style="padding:6px 0;color:#6B6E74">From</td><td style="text-align:right">${br.check_in ? escH(fmtW(br.check_in)) : ""}</td></tr>
<tr><td style="padding:6px 0;color:#6B6E74">Until</td><td style="text-align:right">${br.check_out ? escH(fmtW(br.check_out)) : ""}</td></tr>
<tr><td style="padding:10px 0 6px;border-top:1px solid #E4E5E8;color:#6B6E74">Total</td><td style="padding-top:10px;border-top:1px solid #E4E5E8;text-align:right;font-size:18px"><b>${peso(bk.total)}</b></td></tr>
</table>
<p style="margin:14px 0 0;padding:12px 14px;background:#F5F5F6;border-radius:12px">${body.pay === "paid" ? "<b>Paid in full.</b> Your <b>door code</b> comes in a separate email and works from the start time above." : online ? "You chose to <b>pay online</b>. As soon as the payment is confirmed, your <b>door code</b> is sent to this email." : "Please <b>pay at the front desk</b>. Your <b>door code</b> is sent to this email right after payment."}</p>
</div></div></div>`;
      const r = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST", headers: { "api-key": apiKey, "Content-Type": "application/json", accept: "application/json" },
        body: JSON.stringify({ sender: { email: from, name: pname }, to: [{ email: g.email, name: `${g.first_name || ""} ${g.last_name || ""}`.trim() || g.email }],
          subject: `Short stay confirmed #${bk.booking_no} — ${pname}`, htmlContent: html }),
      });
      if (!r.ok) return reply({ error: "Email failed: " + (await r.text()).slice(0, 200) }, 500);
      await sb.from("bookings").update({ emails_sent: { ...sent, confirm: new Date().toISOString() } }).eq("id", bk.id);
      return reply({ ok: true });
    }

    // automatic call from the database (new key waiting) - checked with a secret kept in the database
    const cronSecret = req.headers.get("x-sync-secret");
    if (cronSecret) {
      const { data: sec } = await sb.from("staylock_private").select("v").eq("k", "cron_secret").maybeSingle();
      if (!sec?.v || sec.v !== cronSecret) return reply({ error: "Bad secret." }, 401);
      // a guest left 1-3 stars: tell the owner by email + SMS (contacts from Staylo > Reputation > Reviews)
      if (action === "review_alert") {
        const { data: rv } = await sb.from("guest_reviews").select("id,property_id,guest_name,stars,comment,booking_id,bookings(booking_no)").eq("id", body.review_id).maybeSingle();
        if (!rv) return reply({ error: "Review not found" }, 404);
        const [{ data: prop }, { data: pst }] = await Promise.all([
          sb.from("properties").select("name").eq("id", rv.property_id).maybeSingle(),
          sb.from("property_settings").select("settings").eq("property_id", rv.property_id) ]);
        // deno-lint-ignore no-explicit-any
        const st: any = ((pst ?? []).map((x: any) => x.settings).filter(Boolean).sort((a: any, b: any) => JSON.stringify(b).length - JSON.stringify(a).length)[0]) || {};
        const al = st.rv_alert || {}, toMail = al.email || st.pmain?.email_guest || "", toPhone = al.phone || "";
        const pname = prop?.name || "Staylo";
        // deno-lint-ignore no-explicit-any
        const bno = (rv as any).bookings?.booking_no || "";
        const txt = `${pname}: new ${rv.stars}-star review${bno ? ` (booking #${bno})` : ""} from ${rv.guest_name || "a guest"}. "${String(rv.comment || "no comment").slice(0, 160)}" It is NOT on the website. Answer it in Staylo > Reputation > Reviews.`;
        const done: string[] = [];
        const apiKey = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM");
        if (toMail && apiKey && from) {
          const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": apiKey, "Content-Type": "application/json", accept: "application/json" },
            body: JSON.stringify({ sender: { email: from, name: "Staylo" }, to: [{ email: toMail }], subject: `⚠️ ${rv.stars}-star review — ${pname}`,
              htmlContent: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5"><p><b>${escH(rv.stars)} ★</b> from <b>${escH(rv.guest_name || "a guest")}</b>${bno ? ` · booking #${escH(bno)}` : ""}</p><p style="background:#F4F4F5;padding:12px;border-radius:10px">${escH(rv.comment || "(no comment)")}</p><p>This review is <b>not</b> posted on the website. Open Staylo › Reputation › Reviews to reply, post or hide it.</p></div>` }) });
          if (r.ok) done.push("email");
        }
        if (toPhone && await sendSms(toPhone, txt)) done.push("sms");
        return reply({ ok: true, sent: done });
      }
      if (action === "shout_auto") {
        const { data: sets } = await sb.from("sl_settings").select("property_id,shout_auto");
        const now = Date.now(), H = 3600e3, iso = (t: number) => new Date(t).toISOString(); let sent = 0;
        for (const st of (sets ?? []) as Record<string, any>[]) {
          const cfg = st.shout_auto || {}; if (!Object.keys(cfg).some((k) => cfg[k]?.on)) continue;
          const { data: pr } = await sb.from("properties").select("name").eq("id", st.property_id).maybeSingle(); const pname = pr?.name || "8 Hostel";
          const { data: rows } = await sb.from("booking_rooms").select("id,check_in,check_out,active,units(name),room_types(name),bookings!inner(id,status,guest_id,discreet,guests(first_name,email))")
            .eq("property_id", st.property_id).not("bookings.status", "in", "(cancelled,no_show)")
            .or(`and(check_in.gte.${iso(now - 3 * H)},check_in.lte.${iso(now + 26 * H)}),and(check_out.gte.${iso(now - 26 * H)},check_out.lte.${iso(now + 4 * H)})`).limit(400);
          for (const r of (rows ?? []) as Record<string, any>[]) {
            const b = r.bookings, email = b?.guests?.email || ""; if (r.active === false || !b || b.discreet) continue;
            const ci = Date.parse(r.check_in), co = Date.parse(r.check_out), want: string[] = [];
            const started = ci <= now && ci > now - 3 * H && b.status !== "checked_out";
            if (cfg.rules?.on && started) want.push("rules");
            if (cfg.returning?.on && started && b.guest_id) { const { count } = await sb.from("bookings").select("id", { count: "exact", head: true }).eq("guest_id", b.guest_id).eq("status", "checked_out").neq("id", b.id); if ((count || 0) > 0) want.push("returning"); }
            if (cfg.extend?.on && co > now && co <= now + 3 * H && b.status === "checked_in") want.push("extend");
            if (cfg.loyalty?.on && co <= now - H && co > now - 24 * H && b.status === "checked_out") want.push("loyalty");
            if (cfg.promo?.on && ci > now + 20 * H && ci <= now + 26 * H) want.push("promo");
            for (const kind of want) {
              const ins = await sb.from("sl_shout_sent").insert({ booking_id: b.id, kind });
              if (ins.error) continue;   // already sent
              const subj = { rules: "Welcome! Our house rules", returning: "Welcome back!", extend: "Stay a little longer?", loyalty: "Thank you for staying with us", promo: "See you tomorrow!" }[kind] || pname;
              const txt = shoutFill(cfg[kind]?.text || SHOUT_DEFAULT[kind], r, pname);
              if (kind !== "loyalty") await sb.from("sl_shout_inbox").insert({ booking_id: b.id, property_id: st.property_id, subject: subj, message: txt });
              if (await shoutMail(email, subj + " · " + pname, txt, pname)) sent++;
            }
          }
          if (sent) await sb.from("sl_shoutouts").insert({ property_id: st.property_id, kind: "auto", message: "Automatic messages", emails: sent });
        }
        return reply({ ok: true, sent });
      }
      const { data: all } = await sb.from("properties").select("id");
      propIds = (all ?? []).map((p: { id: string }) => p.id);
    } else {
      // a person in Staylo / StayLock app: must be signed in
      const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
      const { data: who } = await sb.auth.getUser(jwt);
      if (!who?.user) return reply({ error: "Please sign in to Staylo again." }, 401);
      userEmail = who.user.email ?? "";
      // the properties this person can see in Staylo (Staylo's own security decides)
      const asUser = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
        global: { headers: { Authorization: "Bearer " + jwt } },
      });
      asUserDb = asUser;
      // door PINs, lock keys, gateways, staff messages: owner/manager only (not reception)
      const BOSS_ONLY = ["lock_refresh", "lock_opt", "pin_list", "pin_create", "pin_delete", "lock_key", "init_lock", "import_locks", "delete_lock", "gw_cred", "gw_delete", "gw_done", "gw_list", "gw_locks", "gw_info", "gw_rename", "chat_threads", "chat_list", "chat_send", "chat_settings", "staff_settings", "shout_preview", "shout_send", "shout_list", "shout_auto_save", "shout_ai", "test_sms"];
      if (BOSS_ONLY.includes(action)) {
        const { data: boss } = await sb.from("staff").select("role,active").eq("id", who.user.id).maybeSingle();
        if (!boss || boss.active === false || !["owner", "manager"].includes(boss.role)) return reply({ error: "Only the owner or a manager can do this." }, 403);
      }
      if (action === "send_key") {   // staff need "Send door keys" ticked on their role (staylo_staff_perms.sql)
        const { data: can, error: ce } = await asUser.rpc("staylo_can", { p_perm: "send_key" });
        if (!ce && can === false) return reply({ error: "Your role cannot send door keys. Ask the owner." }, 403);
      }
      const { data: props, error: pErr } = await asUser.from("properties").select("id");
      if (pErr) return reply({ error: "Could not read your property: " + pErr.message }, 403);
      propIds = (props ?? []).map((p: { id: string }) => p.id);
    }
    if (!propIds.length) return reply({ error: "This account has no Staylo property." }, 403);
    if (cronSecret && action !== "sync" && action !== "monitor") return reply({ error: "Not allowed." }, 403);

    const propId = property_id && propIds.includes(property_id) ? property_id : propIds[0];
    // ---------- messages (admin side) ----------
    if (action === "chat_threads") {
      const { data: staff } = await sb.from("sl_staff").select("id,name,phone,active").in("property_id", propIds).order("name");
      const { data: last } = await sb.from("sl_messages").select("staff_id,from_admin,kind,body,read_at,created_at").in("property_id", propIds).order("created_at", { ascending: false }).limit(500);
      const { data: set } = await sb.from("sl_settings").select("admin_phone").eq("property_id", propId).maybeSingle();
      let total = 0;
      const threads = (staff ?? []).map((st: Record<string, any>) => {
        const mine = (last ?? []).filter((m: Record<string, any>) => m.staff_id === st.id);
        const unread = mine.filter((m: Record<string, any>) => !m.from_admin && !m.read_at).length; total += unread;
        return { ...st, unread, last: mine[0] || null };
      }).sort((a: Record<string, any>, b: Record<string, any>) => String(b.last?.created_at || "").localeCompare(String(a.last?.created_at || "")));
      return reply({ ok: true, threads, unread: total, admin_phone: set?.admin_phone || null });
    }
    if (action === "chat_list" || action === "chat_send") {
      const { data: st } = await sb.from("sl_staff").select("id,property_id,name,phone").eq("id", body.staff_id).maybeSingle();
      if (!st || !propIds.includes(st.property_id)) return reply({ error: "Staff not found." }, 404);
      if (action === "chat_send") {
        let row; try { row = await chatSave(sb, body, st.property_id); } catch (e) { return reply({ error: (e as Error).message }, 400); }
        const ins = await sb.from("sl_messages").insert({ ...row, property_id: st.property_id, staff_id: st.id, from_admin: true, sender: "Admin" });
        if (ins.error) return reply({ error: ins.error.message }, 500);
      }
      return reply({ ok: true, staff: st, messages: await chatRows(sb, st.id, false) });
    }
    if (action === "shout_preview" || action === "shout_send") {
      const who = ["inhouse", "arriving", "leaving", "upcoming", "returning"].includes(body.who) ? body.who : "inhouse";
      const rows = await shoutRows(sb, [propId], who, body.room_type || null);
      if (action === "shout_preview") {
        const { data: rts } = await sb.from("room_types").select("id,name").eq("property_id", propId).order("name");
        // deno-lint-ignore no-explicit-any
        return reply({ ok: true, count: rows.length, room_types: rts ?? [], people: rows.slice(0, 40).map((r: any) => ({ name: ((r.bookings.guests.first_name || "") + " " + (r.bookings.guests.last_name || "")).trim(), room: r.units?.name || r.room_types?.name || "" })) });
      }
      const msg = String(body.message || "").trim().slice(0, 2000);
      if (msg.length < 3) return reply({ error: "Write a message first." }, 400);
      if (!rows.length) return reply({ error: "No guests match. Change who gets it." }, 400);
      const { data: pr } = await sb.from("properties").select("name").eq("id", propId).maybeSingle(); const pname = pr?.name || "8 Hostel";
      const subject = String(body.subject || "").trim().slice(0, 120) || ("Message from " + pname);
      let n = 0; for (const r of rows) if (r.bookings.guests?.email && await shoutMail(r.bookings.guests.email, subject, shoutFill(msg, r, pname), pname)) n++;
      // also a pop-up in each guest's key app
      // deno-lint-ignore no-explicit-any
      await sb.from("sl_shout_inbox").insert(rows.map((r: any) => ({ booking_id: r.bookings.id, property_id: propId, subject, message: shoutFill(msg, r, pname) })));
      await sb.from("sl_shoutouts").insert({ property_id: propId, kind: "manual", audience: { who, room_type: body.room_type || null }, subject, message: msg, emails: n, apps: rows.length });
      return reply({ ok: true, sent: n, of: rows.length, apps: rows.length });
    }
    if (action === "shout_list") {
      const { data: hist } = await sb.from("sl_shoutouts").select("id,kind,audience,subject,message,emails,apps,created_at").eq("property_id", propId).order("created_at", { ascending: false }).limit(30);
      const { data: set } = await sb.from("sl_settings").select("shout_auto").eq("property_id", propId).maybeSingle();
      return reply({ ok: true, history: hist ?? [], auto: set?.shout_auto || {}, defaults: SHOUT_DEFAULT });
    }
    if (action === "shout_auto_save") {
      const cfg: Record<string, unknown> = {};
      for (const k of Object.keys(SHOUT_DEFAULT)) { const v = (body.auto || {})[k] || {}; cfg[k] = { on: !!v.on, text: String(v.text || "").slice(0, 1500) }; }
      const up = await sb.from("sl_settings").upsert({ property_id: propId, shout_auto: cfg });
      if (up.error) return reply({ error: up.error.message }, 500);
      return reply({ ok: true });
    }
    if (action === "shout_ai") {
      const key = Deno.env.get("ANTHROPIC_API_KEY");
      if (!key) return reply({ error: "AI is not set up: add the secret ANTHROPIC_API_KEY in Supabase." }, 400);
      const { data: pr } = await sb.from("properties").select("name").eq("id", propId).maybeSingle();
      const topic = String(body.topic || "custom").slice(0, 40), notes = String(body.notes || "").slice(0, 600);
      const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 400,
          system: `You write short, friendly guest messages for ${pr?.name || "8 Hostel"}, a hostel in Quiapo, Manila. Plain text only, 2 to 4 sentences, warm and clear, no emojis overload (one at most), no made-up prices or dates. You may use the tokens {name} (guest first name), {room}, {checkout}, {property}. Reply with the message only.`,
          messages: [{ role: "user", content: `Topic: ${topic}.${notes ? " Details from the owner: " + notes : ""}` }] }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return reply({ error: "AI: " + (j?.error?.message || r.status) }, 502);
      // deno-lint-ignore no-explicit-any
      return reply({ ok: true, text: (j.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim() });
    }
    if (action === "staff_settings") {
      if (Array.isArray(body.shared_doors)) {
        const ids = body.shared_doors.filter((x: unknown) => /^[0-9a-f-]{36}$/i.test(String(x))).slice(0, 200);
        const up = await sb.from("sl_settings").upsert({ property_id: propId, shared_doors: ids });
        if (up.error) return reply({ error: up.error.message }, 500);
      }
      const { data } = await sb.from("sl_settings").select("shared_doors").eq("property_id", propId).maybeSingle();
      return reply({ ok: true, shared_doors: data?.shared_doors || [] });
    }
    if (action === "chat_settings") {
      const ph = String(body.admin_phone || "").replace(/[^\d+]/g, "").slice(0, 20) || null;
      const up = await sb.from("sl_settings").upsert({ property_id: propId, admin_phone: ph });
      if (up.error) return reply({ error: up.error.message }, 500);
      return reply({ ok: true, admin_phone: ph });
    }
    const at = await token();

    // ---------- PIN codes made in StayLock admin (staff, cleaner, visitor) ----------
    if (action === "pin_list") {
      const { data: d } = await sb.from("doors").select("id,property_id").eq("id", body.door_id).maybeSingle();
      if (!d || !propIds.includes(d.property_id)) return reply({ error: "Door not found." }, 404);
      const { data: rows } = await sb.from("guest_access").select("id,label,pin,valid_from,valid_to,status,last_error,booking_id,bookings(booking_no)")
        .eq("door_id", d.id).neq("status", "deleted").gt("valid_to", new Date(Date.now() - 86400e3).toISOString()).order("valid_from").limit(100);
      return reply({ ok: true, pins: rows ?? [] });
    }
    if (action === "pin_create") {
      const { data: d } = await sb.from("doors").select("id,name,property_id,lock_id").eq("id", body.door_id).maybeSingle();
      if (!d || !propIds.includes(d.property_id)) return reply({ error: "Door not found." }, 404);
      if (!d.lock_id) return reply({ error: "This door has no lock linked yet." }, 400);
      const pin = String(body.pin ?? "").replace(/\D/g, ""), from = Date.parse(String(body.from ?? "")), to = Date.parse(String(body.to ?? ""));
      if (pin.length < 4 || pin.length > 9) return reply({ error: "The PIN must be 4 to 9 numbers." }, 400);
      if (!isFinite(from) || !isFinite(to) || to <= from) return reply({ error: "Please check the start and end time." }, 400);
      if (to < Date.now()) return reply({ error: "The end time is already past." }, 400);
      const label = String(body.label ?? "").trim().slice(0, 30) || "Staff";
      const ins = await sb.from("guest_access").insert({ property_id: d.property_id, door_id: d.id, label, kind: "pin", pin, valid_from: new Date(from).toISOString(), valid_to: new Date(to).toISOString(), status: "pending", needs_sync: true }).select("id").single();
      if (ins.error) return reply({ error: "Saving the PIN failed: " + ins.error.message }, 500);
      try { await sb.from("door_logs").insert({ property_id: d.property_id, door_id: d.id, who: userEmail || "Admin", method: "pin", detail: "PIN made for " + label, success: true }); } catch (_) { /* log is optional */ }
      // goes on below: the new PIN is sent to the lock right now
    }
    if (action === "pin_delete") {
      const { data: g } = await sb.from("guest_access").select("id,property_id,booking_id,label,door_id").eq("id", body.id).maybeSingle();
      if (!g || !propIds.includes(g.property_id)) return reply({ error: "PIN not found." }, 404);
      if (g.booking_id) return reply({ error: "This is a guest key. Change the booking in Staylo instead." }, 400);
      await sb.from("guest_access").update({ status: "deleted", needs_sync: true }).eq("id", g.id);
      try { await sb.from("door_logs").insert({ property_id: g.property_id, door_id: g.door_id, who: userEmail || "Admin", method: "pin", detail: "PIN removed: " + (g.label || ""), success: true }); } catch (_) { /* log is optional */ }
      // goes on below: removed from the lock right now
    }

    // ---------- import locks from the TTLock account ----------
    if (action === "import_locks") {
      let page = 1, saved = 0;
      while (page < 20) {
        const j = await tt("/v3/lock/list", { clientId: CID, accessToken: at, pageNo: page, pageSize: 100, date: Date.now() });
        const list = j.list ?? [];
        for (const l of list) {
          const name = l.lockAlias || l.lockName || ("Lock " + l.lockId);
          const row = {
            property_id: propId,
            ttlock_lock_id: l.lockId,
            name,
            mac: l.lockMac ?? null,
            battery: l.electricQuantity ?? null,
            has_gateway: l.hasGateway === 1,
            model: /glass|access|keypad|door ?lock pro/i.test(name) ? "keypad" : "lever",
            synced_at: new Date().toISOString(),
          };
          const { data: ex } = await sb.from("locks").select("id,model").eq("ttlock_lock_id", l.lockId).maybeSingle();
          let w;
          if (ex) { delete (row as Record<string, unknown>).model; w = await sb.from("locks").update(row).eq("id", ex.id); }
          else w = await sb.from("locks").insert(row);
          if (w.error) throw new Error("Saving lock " + name + " failed: " + w.error.message);
          saved++;
        }
        if (list.length < 100) break;
        page++;
      }
      return reply({ ok: true, locks: saved });
    }

    // ---------- staff: test SMS ----------
    if (action === "test_sms") {
      const u = Deno.env.get("SMSGATE_USER"), pw = Deno.env.get("SMSGATE_PASS");
      if (!u || !pw) return reply({ error: "SMS is not set up: add SMSGATE_USER and SMSGATE_PASS in Edge Function secrets." }, 400);
      const to = phPhone(body.to || "");
      if (!to || !/^\+639\d{9}$/.test(to)) return reply({ error: "Enter a Philippine mobile number, like 09171234567." }, 400);
      const { data: pr } = await sb.from("properties").select("name").eq("id", propId).maybeSingle();
      const r = await fetch("https://api.sms-gate.app/3rdparty/v1/message", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(u + ":" + pw) },
        body: JSON.stringify({ textMessage: { text: `${pr?.name || "StayLock"}: test message. SMS is working.` }, phoneNumbers: [to] }),
      });
      const t = await r.text();
      if (!r.ok) return reply({ error: "SMS Gate said " + r.status + ": " + t.slice(0, 200) }, 400);
      return reply({ ok: true, to });
    }

    // ---------- staff button: send the key email now ----------
    if (action === "send_key") {
      const { data: b, error: bErr } = await sb.from("bookings").select("id,property_id").eq("id", body.booking_id).maybeSingle();
      if (bErr) return reply({ error: "Could not read the booking: " + bErr.message + ". Run staylock_grants2.txt in SQL Editor." }, 500);
      if (!b) return reply({ error: "Booking not found (no booking with this id)." }, 404);
      if (!propIds.includes(b.property_id)) {
        // Staylo's own security decides: if this person can open the booking in Staylo, they may send its key
        const { data: vis } = asUserDb ? await asUserDb.from("bookings").select("id").eq("id", b.id).maybeSingle() : { data: null };
        if (!vis) return reply({ error: "Booking not found for your account (property " + String(b.property_id).slice(0, 8) + ")." }, 404);
      }
      const to = await sendKeyEmail(sb, b.id, true);
      return reply({ ok: true, to });
    }

    // ---------- door log + battery from the locks ----------
    if (action === "monitor") {
      const TYPES: Record<number, [string, string]> = {
        1: ["app", "Opened with app"], 4: ["pin", "Opened with PIN"], 7: ["card", "Opened with card"],
        8: ["fingerprint", "Opened with fingerprint"], 10: ["key", "Opened with metal key"],
        11: ["app", "Locked with app"], 12: ["remote", "Opened from Staylo (remote)"],
        29: ["alarm", "Forced open (alarm)"], 32: ["inside", "Opened from inside"],
        44: ["alarm", "Tamper alarm"], 45: ["auto", "Locked by itself"], 48: ["alarm", "Too many wrong PINs - lock blocked"],
      };
      const { data: locks } = await sb.from("locks").select("id,name,property_id,ttlock_lock_id")
        .in("property_id", propIds).not("ttlock_lock_id", "is", null);
      let checked = 0, logs = 0;
      const low: string[] = [], errs: string[] = [];
      for (const l of locks ?? []) {
        try {
          const d = await tt("/v3/lock/detail", { clientId: CID, accessToken: at, lockId: l.ttlock_lock_id, date: Date.now() });
          const up: Record<string, unknown> = { battery: d.electricQuantity ?? null, battery_at: new Date().toISOString(), synced_at: new Date().toISOString() };
          if (d.hasGateway !== undefined) up.has_gateway = d.hasGateway === 1;
          await sb.from("locks").update(up).eq("id", l.id);
          if (typeof d.electricQuantity === "number" && d.electricQuantity <= 20) low.push(`${l.name} ${d.electricQuantity}%`);
          checked++;
          const { data: door } = await sb.from("doors").select("id").eq("lock_id", l.id).maybeSingle();
          const { data: last } = await sb.from("door_logs").select("at").eq("property_id", l.property_id)
            .not("ttlock_record_id", "is", null).eq("door_id", door?.id ?? "00000000-0000-0000-0000-000000000000")
            .order("at", { ascending: false }).limit(1).maybeSingle();
          const since = last ? new Date(last.at).getTime() - 60_000 : Date.now() - 7 * 864e5;
          const j = await tt("/v3/lockRecord/list", { clientId: CID, accessToken: at, lockId: l.ttlock_lock_id, startDate: since, endDate: Date.now(), pageNo: 1, pageSize: 100, date: Date.now() });
          const list = j.list ?? [];
          if (!list.length) continue;
          const { data: acc } = door ? await sb.from("guest_access").select("id,pin,label").eq("door_id", door.id).not("pin", "is", null) : { data: [] };
          const rows = list.map((x: Record<string, any>) => {
            const t = TYPES[x.recordType] ?? ["other", "Lock event #" + x.recordType];
            const a = x.keyboardPwd ? (acc ?? []).find((g: { pin: string }) => g.pin === String(x.keyboardPwd)) : null;
            return {
              property_id: l.property_id, door_id: door?.id ?? null, access_id: a?.id ?? null,
              who: a?.label ?? (x.username || (x.keyboardPwd ? "PIN " + String(x.keyboardPwd).slice(0, 2) + "•••" : null)),
              method: t[0], detail: t[1], success: x.success !== 0,
              at: new Date(x.lockDate ?? x.serverDate ?? Date.now()).toISOString(), ttlock_record_id: x.recordId,
            };
          });
          const w = await sb.from("door_logs").upsert(rows, { onConflict: "ttlock_record_id", ignoreDuplicates: true });
          if (w.error) throw new Error(w.error.message);
          logs += rows.length;
        } catch (e) { errs.push(`${l.name}: ${(e as Error).message}`.slice(0, 160)); }
      }
      return reply({ ok: true, checked, logs, low, errors: errs });
    }

    // ---------- open a door from Staylo (needs a gateway at the lock) ----------
    if (action === "remote_open") {
      const { data: d } = await sb.from("doors").select("id,name,property_id,locks(ttlock_lock_id,has_gateway)").eq("id", body.door_id).maybeSingle();
      if (!d || !propIds.includes(d.property_id)) return reply({ error: "Door not found." }, 404);
      // deno-lint-ignore no-explicit-any
      const lk = (d as any).locks;
      if (!lk?.ttlock_lock_id) return reply({ error: "This door has no lock linked yet." }, 400);
      // try even if our copy says "no gateway": a StayLock Air added later reaches the lock before the next lock sync
      try { await tt("/v3/lock/unlock", { clientId: CID, accessToken: at, lockId: lk.ttlock_lock_id, date: Date.now() }); }
      catch (e) {
        if (lk.has_gateway) await sb.from("locks").update({ has_gateway: false }).eq("ttlock_lock_id", lk.ttlock_lock_id).then(() => {}, () => {});
        const m = String((e as Error).message || e);
        return reply({ error: /-3003|-2012|gateway|offline|busy|time/i.test(m) || !lk.has_gateway
          ? "No StayLock Air gateway reaches this lock (or it is offline). Put a gateway on the same floor, near the door, and check its WiFi." : m }, 400);
      }
      if (!lk.has_gateway) await sb.from("locks").update({ has_gateway: true }).eq("ttlock_lock_id", lk.ttlock_lock_id).then(() => {}, () => {});
      await sb.from("door_logs").insert({ property_id: d.property_id, door_id: d.id, who: userEmail || "Staff", method: "remote", detail: "Opened from Staylo (remote)", success: true });
      return reply({ ok: true, door: d.name });
    }

    // ---------- StayLock Air (gateway) ----------
    if (action.startsWith("gw_") && cronSecret) return reply({ error: "Not allowed." }, 403);
    if (action === "gw_cred") {
      // shortcut: the gateway needs the cloud account uid + md5 password over Bluetooth (vendor design); staff only, never stored on the phone
      return reply({ ok: true, uid: TT_UID, pwd: md5(Deno.env.get("TTLOCK_PASSWORD") ?? "") });
    }
    if (action === "gw_done") {
      const mac = String(body.mac ?? "");
      if (!mac) return reply({ error: "No device address." }, 400);
      let gid = 0;
      for (let i = 0; i < 6 && !gid; i++) {          // the cloud needs a few seconds after setup
        try { const r = await tt("/v3/gateway/isInitSuccess", { clientId: CID, accessToken: at, gatewayNetMac: mac, date: Date.now() }); gid = r.gatewayId ?? 0; }
        catch (_) { await new Promise((ok) => setTimeout(ok, 2500)); }
      }
      if (!gid) return reply({ error: "StayLock Air is set up but not online yet. Check the Wi-Fi name and password, then try again." }, 400);
      try { await tt("/v3/gateway/uploadDetail", { clientId: CID, accessToken: at, gatewayId: gid, modelNum: body.modelNum ?? "", hardwareRevision: body.hardwareRevision ?? "", firmwareRevision: body.firmwareRevision ?? "", networkName: body.network ?? "", date: Date.now() }); } catch (_) { /* optional */ }
      const name = String(body.name || mac).slice(0, 40);
      const { data: ex } = await sb.from("gateways").select("id").eq("ttlock_gateway_id", gid).maybeSingle();
      const row = { property_id: propId, name, ttlock_gateway_id: gid, network: body.network ?? null, online: true, last_seen_at: new Date().toISOString() };
      const w = ex ? await sb.from("gateways").update(row).eq("id", ex.id) : await sb.from("gateways").insert(row);
      if (w.error) throw new Error("Saving StayLock Air failed: " + w.error.message);
      return reply({ ok: true, gatewayId: gid });
    }
    if (action === "gw_list") {
      const { data: gws } = await sb.from("gateways").select("id,name,ttlock_gateway_id,network,online,last_seen_at").in("property_id", propIds).order("name");
      let cloud: Record<string, any>[] = [];
      try { cloud = (await tt("/v3/gateway/list", { clientId: CID, accessToken: at, pageNo: 1, pageSize: 100, date: Date.now() })).list ?? []; } catch (_) { /* show saved list */ }
      const out = [];
      for (const g of gws ?? []) {
        const c = cloud.find((x) => x.gatewayId === g.ttlock_gateway_id);
        if (c) { g.online = c.isOnline === 1; await sb.from("gateways").update({ online: g.online, last_seen_at: new Date().toISOString() }).eq("id", g.id); }
        // the cloud's lockNum lags behind, so count the locks this gateway reaches now
        let lockCount: number | null = c?.lockNum ?? null;
        if (g.ttlock_gateway_id) {
          try {
            const ll = (await tt("/v3/gateway/listLock", { clientId: CID, accessToken: at, gatewayId: g.ttlock_gateway_id, date: Date.now() })).list ?? [];
            lockCount = ll.length;
            const ids = ll.map((x: { lockId: number }) => x.lockId);
            if (ids.length) await sb.from("locks").update({ has_gateway: true }).in("ttlock_lock_id", ids).in("property_id", propIds);
          } catch (_) { /* keep cloud count */ }
        }
        out.push({ ...g, lockCount });
      }
      return reply({ ok: true, gateways: out });
    }
    if (action === "gw_locks") {
      const { data: g } = await sb.from("gateways").select("id,property_id,ttlock_gateway_id").eq("id", body.id).maybeSingle();
      if (!g || !propIds.includes(g.property_id)) return reply({ error: "StayLock Air not found." }, 404);
      const r = await tt("/v3/gateway/listLock", { clientId: CID, accessToken: at, gatewayId: g.ttlock_gateway_id, date: Date.now() });
      const ids = (r.list ?? []).map((x: { lockId: number }) => x.lockId);
      if (ids.length) await sb.from("locks").update({ has_gateway: true }).in("ttlock_lock_id", ids).in("property_id", propIds);
      const { data: mine } = ids.length ? await sb.from("locks").select("ttlock_lock_id,name,doors(name)").in("ttlock_lock_id", ids) : { data: [] };
      return reply({ ok: true, locks: (r.list ?? []).map((x: Record<string, any>) => {
        // deno-lint-ignore no-explicit-any
        const m = (mine ?? []).find((y: any) => y.ttlock_lock_id === x.lockId) as any;
        return { name: m?.doors?.[0]?.name ?? m?.name ?? ((/goki|ttlock|smartlock/i.test(String(x.lockAlias || "")) ? "" : x.lockAlias) || "StayLock (not set up)"), mac: x.lockMac ?? null, rssi: x.rssi ?? null };
      }) });
    }
    if (action === "gw_info" || action === "gw_rename") {
      const { data: g } = await sb.from("gateways").select("id,property_id,name,ttlock_gateway_id,network,online").eq("id", body.id).maybeSingle();
      if (!g || !propIds.includes(g.property_id)) return reply({ error: "StayLock Air not found." }, 404);
      if (action === "gw_rename") {
        const name = String(body.name ?? "").trim().slice(0, 40);
        if (!name) return reply({ error: "Enter a name." }, 400);
        if (g.ttlock_gateway_id) await tt("/v3/gateway/rename", { clientId: CID, accessToken: at, gatewayId: g.ttlock_gateway_id, gatewayName: name, date: Date.now() });
        await sb.from("gateways").update({ name }).eq("id", g.id);
        return reply({ ok: true, name });
      }
      let c: Record<string, any> = {}, fw: Record<string, any> = {};
      if (g.ttlock_gateway_id) {
        try { c = ((await tt("/v3/gateway/list", { clientId: CID, accessToken: at, pageNo: 1, pageSize: 100, date: Date.now() })).list ?? []).find((x: { gatewayId: number }) => x.gatewayId === g.ttlock_gateway_id) ?? {}; } catch (_) { /* saved data only */ }
        try { fw = await tt("/v3/gateway/upgradeCheck", { clientId: CID, accessToken: at, gatewayId: g.ttlock_gateway_id, date: Date.now() }); } catch (_) { /* unknown */ }
      }
      return reply({ ok: true, name: g.name, network: c.networkName ?? g.network ?? null, online: c.isOnline != null ? c.isOnline === 1 : !!g.online,
        lockNum: c.lockNum ?? null, mac: c.gatewayMac ?? null, model: c.gatewayVersion != null ? "G" + c.gatewayVersion : null,
        firmware: fw.version ?? null, needUpgrade: fw.needUpgrade ?? null });
    }
    if (action === "gw_delete") {
      const { data: g } = await sb.from("gateways").select("id,property_id,ttlock_gateway_id").eq("id", body.id).maybeSingle();
      if (!g || !propIds.includes(g.property_id)) return reply({ error: "StayLock Air not found." }, 404);
      let warning: string | null = null;
      if (g.ttlock_gateway_id) { try { await tt("/v3/gateway/delete", { clientId: CID, accessToken: at, gatewayId: g.ttlock_gateway_id, date: Date.now() }); } catch (e) { warning = (e as Error).message; } }
      await sb.from("gateways").delete().eq("id", g.id);
      return reply({ ok: true, warning });
    }

    // ---------- Bluetooth key for the StayLock admin app (staff only) ----------
    if (action === "lock_key") {
      if (cronSecret) return reply({ error: "Not allowed." }, 403);
      const { data: d } = await sb.from("doors").select("id,property_id,locks(ttlock_lock_id,mac)").eq("id", body.door_id).maybeSingle();
      if (!d || !propIds.includes(d.property_id)) return reply({ error: "Door not found." }, 404);
      // deno-lint-ignore no-explicit-any
      const lid = (d as any).locks?.ttlock_lock_id, savedMac = (d as any).locks?.mac ?? null;
      if (!lid) return reply({ error: "This door has no lock paired yet." }, 400);
      const det = await tt("/v3/lock/detail", { clientId: CID, accessToken: at, lockId: lid, date: Date.now() });
      let lockData = det.lockData;
      if (!lockData) {
        const kl = await tt("/v3/key/list", { clientId: CID, accessToken: at, pageNo: 1, pageSize: 100, date: Date.now() });
        lockData = (kl.list ?? []).find((k: { lockId: number }) => k.lockId === lid)?.lockData;
      }
      if (!lockData) return reply({ error: "No Bluetooth key for this lock. Pair it again." }, 400);
      return reply({ ok: true, lockData, mac: det.lockMac || savedMac });
    }

    // ---------- disconnect: remove the lock from the cloud + StayLock ----------
    // ---------- one lock: read battery from the lock cloud now (lock detail screen "Sync now") ----------
    if (action === "lock_refresh") {
      const { data: d } = await sb.from("doors").select("id,property_id,lock_id,locks(id,ttlock_lock_id)").eq("id", body.door_id).maybeSingle();
      if (!d || !propIds.includes(d.property_id)) return reply({ error: "Door not found." }, 404);
      // deno-lint-ignore no-explicit-any
      const lk = (d as any).locks;
      if (!lk?.ttlock_lock_id) return reply({ error: "This door has no lock linked yet." }, 400);
      let det;
      try { det = await tt("/v3/lock/detail", { clientId: CID, accessToken: at, lockId: lk.ttlock_lock_id, date: Date.now() }); }
      catch (e) { return reply({ error: "Could not reach the lock: " + (e as Error).message }, 502); }
      const nowIso = new Date().toISOString();
      const up: Record<string, unknown> = { battery: det.electricQuantity ?? null, battery_at: nowIso, synced_at: nowIso };
      if (det.hasGateway !== undefined) up.has_gateway = det.hasGateway === 1;
      await sb.from("locks").update(up).eq("id", lk.id);
      return reply({ ok: true, battery: det.electricQuantity ?? null, synced_at: nowIso, gateway: det.hasGateway === 1 });
    }

    // ---------- lock Options menu (3 dots): everything the lock cloud can do through the gateway ----------
    // op: info | time | passage_get | passage | admin_pin | cards | autolock
    if (action === "lock_opt") {
      const { data: d } = await sb.from("doors").select("id,property_id,lock_id,locks(id,ttlock_lock_id,has_gateway,model)").eq("id", body.door_id).maybeSingle();
      if (!d || !propIds.includes(d.property_id)) return reply({ error: "Door not found." }, 404);
      // deno-lint-ignore no-explicit-any
      const lk = (d as any).locks, op = String(body.op || "");
      if (!lk?.ttlock_lock_id) return reply({ error: "This door has no lock linked yet." }, 400);
      const base = { clientId: CID, accessToken: at, lockId: lk.ttlock_lock_id };
      const call = (path: string, extra: Record<string, string | number> = {}) => tt(path, { ...base, ...extra, date: Date.now() } as Record<string, string | number>);
      const NOGW = "This lock has no gateway, so it cannot be changed from far away. Stand next to the lock and use the StayLock app (Bluetooth).";
      try {
        if (op === "info") {
          // deno-lint-ignore no-explicit-any
          const [det, gws, tm, up]: any[] = await Promise.all([
            call("/v3/lock/detail"),
            call("/v3/gateway/listByLock").catch(() => ({ list: [] })),
            call("/v3/lock/queryDate").catch(() => null),
            call("/v3/lock/upgradeCheck").catch(() => null),
          ]);
          // deno-lint-ignore no-explicit-any
          const gw = ((gws?.list) || []).map((g: any) => ({ mac: g.gatewayMac || "", rssi: g.rssi ?? null, at: g.rssiUpdateDate || null }));
          const nowIso = new Date().toISOString();
          await sb.from("locks").update({ battery: det.electricQuantity ?? null, battery_at: nowIso, synced_at: nowIso, has_gateway: gw.length > 0, firmware: det.firmwareRevision || null }).eq("id", lk.id);
          return reply({ ok: true, battery: det.electricQuantity ?? null, synced_at: nowIso, lockId: lk.ttlock_lock_id, mac: det.lockMac || "", model: det.modelNum || "", hardware: det.hardwareRevision || "",
            firmware: det.firmwareRevision || "", name: det.lockAlias || det.lockName || "", gateways: gw, lockTime: tm?.date ?? null,
            upgrade: up ? { need: up.needUpgrade ?? 2, version: up.version || "" } : null });
        }
        if (op === "cards") {
          const j = await call("/v3/identityCard/list", { pageNo: 1, pageSize: 100 });
          // deno-lint-ignore no-explicit-any
          return reply({ ok: true, cards: (j?.list || []).map((c: any) => ({ name: c.cardName || "Card", number: String(c.cardNumber || "").slice(-4), from: c.startDate, to: c.endDate })) });
        }
        // what the lock cloud says about a feature: true / false, null = unknown
        const bit = (v: unknown, n: number): boolean | null => { try { return v ? ((BigInt("0x" + String(v)) >> BigInt(n)) & 1n) === 1n : null; } catch (_) { return null; } };
        if (op === "passage_get") {
          const [det, c] = await Promise.all([call("/v3/lock/detail"), call("/v3/lock/getPassageModeConfiguration").catch(() => null)]);
          // deno-lint-ignore no-explicit-any
          let L: any[] = []; try { L = typeof c?.cyclicConfig === "string" ? JSON.parse(c.cyclicConfig) : c?.cyclicConfig || []; } catch (_) { /* no schedule */ }
          const hm = (m: number) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
          const all = L.find((x) => x.isAllDay === 1), late = L.find((x) => x.isAllDay !== 1 && x.endTime >= 1439), early = L.find((x) => x.isAllDay !== 1 && x.startTime === 0 && x !== late);
          const p = all || late || L[0] || null;
          return reply({ ok: true, supported: bit(det.featureValue, 22), auto_supported: bit(det.featureValue, 46) === true, on: (c?.passageMode ?? det.passageMode) === 1,
            auto_unlock: (c?.autoUnlock ?? det.passageModeAutoUnlock) === 1, all_day: p ? p.isAllDay === 1 : true, days: p?.weekDays?.length ? p.weekDays : [1, 2, 3, 4, 5, 6, 7],
            start: p && p.isAllDay !== 1 ? hm(p.startTime) : "08:00", end: p && p.isAllDay !== 1 ? (p === late ? (early ? hm(early.endTime) : "00:00") : hm(p.endTime)) : "18:00" });
        }
        // everything below writes to the lock: needs the gateway
        if (!lk.has_gateway) {
          const g = await call("/v3/gateway/listByLock").catch(() => ({ list: [] }));
          if (!(g?.list || []).length) return reply({ error: NOGW }, 400);
          await sb.from("locks").update({ has_gateway: true }).eq("id", lk.id);
        }
        if (op === "time") {
          const r = await call("/v3/lock/updateDate");
          await sb.from("locks").update({ synced_at: new Date().toISOString() }).eq("id", lk.id);
          return reply({ ok: true, lockTime: r?.date ?? Date.now() });
        }
        if (op === "passage") {
          const on = !!body.on, D7 = [1, 2, 3, 4, 5, 6, 7];
          const toMin = (t: unknown) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || "")); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; };
          const days: number[] = Array.isArray(body.days) ? D7.filter((x) => body.days.map(Number).includes(x)) : D7;
          const allDay = body.all_day !== false, st = toMin(body.start), en = toMin(body.end);
          const cfg: Record<string, unknown>[] = [];
          if (on) {
            if (!days.length) return reply({ error: "Please choose at least one day." }, 400);
            if (allDay) cfg.push({ isAllDay: 1, weekDays: days });
            else if (st === null || en === null || st === en) return reply({ error: "Please choose a start time and an end time." }, 400);
            else if (st < en) cfg.push({ isAllDay: 2, startTime: st, endTime: en, weekDays: days });
            else {   // over midnight, e.g. 10 PM to 6 AM: until 11:59 PM, then from 12 AM the next day
              cfg.push({ isAllDay: 2, startTime: st, endTime: 1439, weekDays: days });
              if (en > 0) cfg.push({ isAllDay: 2, startTime: 0, endTime: en, weekDays: days.map((x) => x % 7 + 1).sort() });
            }
          }
          const det = await call("/v3/lock/detail"), can = bit(det.featureValue, 22), canAuto = bit(det.featureValue, 46) === true;
          if (can === false) return reply({ error: "This lock model has no Passage Mode." }, 400);
          const auto = on && canAuto && !!body.auto_unlock;
          // the gateway talks to the lock by Bluetooth, so one try can fail: try 3 times
          let bad = "";
          for (let n = 0; n < 3; n++) {
            if (n) await new Promise((r) => setTimeout(r, 3000));
            try {
              await call("/v3/lock/configurePassageMode", { passageMode: on ? 1 : 2, type: 2, ...(on ? { cyclicConfig: JSON.stringify(cfg) } : {}), ...(canAuto ? { autoUnlock: auto ? 1 : 2 } : {}) });
              bad = ""; break;
            } catch (e) { bad = (e as Error).message; if (!/error (1|-3002|-3003|-3037|-2012|-4037):/.test(bad)) break; }
          }
          if (bad) {
            const g = await call("/v3/gateway/listByLock").catch(() => ({ list: [] }));
            // deno-lint-ignore no-explicit-any
            const sig = ((g?.list) || []).map((x: any) => x.rssi).filter((x: unknown) => typeof x === "number").sort((a: number, b: number) => b - a)[0];
            const why = /error 1:/.test(bad) ? "The gateway could not finish it on the lock (tried 3 times)." : bad;
            return reply({ error: `Not changed. ${why}${sig !== undefined ? ` Gateway signal: ${sig} dBm (${sig > -75 ? "strong" : sig >= -85 ? "medium" : "weak"}).` : ""} Do not touch the keypad while saving. Check the batteries and the gateway, then try again.` }, 502);
          }
          await sb.from("locks").update({ passage_mode: on, passage_from: on && !allDay ? body.start : null, passage_to: on && !allDay ? body.end : null }).eq("id", lk.id);
          // On: open the door now only when asked. Off: the lock can still be open, so lock it now.
          let now = "";
          if (on && body.open_now) { try { await call("/v3/lock/unlock"); now = "opened"; } catch (_) { now = "open_failed"; } }
          if (!on) { try { await call("/v3/lock/lock"); now = "locked"; } catch (_) { now = "lock_failed"; } }
          return reply({ ok: true, now, auto });
        }
        if (op === "admin_pin") {
          const pw = String(body.pin || "");
          if (!/^\d{4,9}$/.test(pw)) return reply({ error: "The admin PIN must be 4 to 9 numbers." }, 400);
          await call("/v3/lock/changeAdminKeyboardPwd", { password: pw, changeType: 2 });   // the PIN is never saved in Staylo
          await sb.from("locks").update({ admin_pin_set: true }).eq("id", lk.id);
          return reply({ ok: true });
        }
        if (op === "autolock") {
          const sec = Math.round(Number(body.seconds));
          if (!(sec >= 0 && sec <= 900)) return reply({ error: "Auto-lock time must be 0 to 900 seconds." }, 400);
          await call("/v3/lock/setAutoLockTime", { seconds: sec, type: 2 });
          return reply({ ok: true });
        }
        return reply({ error: "Unknown option." }, 400);
      } catch (e) { return reply({ error: "The lock did not answer: " + (e as Error).message }, 502); }
    }

    if (action === "delete_lock") {
      if (cronSecret) return reply({ error: "Not allowed." }, 403);
      const { data: d } = await sb.from("doors").select("id,property_id,lock_id,locks(ttlock_lock_id)").eq("id", body.door_id).maybeSingle();
      if (!d || !propIds.includes(d.property_id)) return reply({ error: "Door not found." }, 404);
      // deno-lint-ignore no-explicit-any
      const lid = (d as any).locks?.ttlock_lock_id;
      let warning: string | null = null;
      if (lid) {
        try { await tt("/v3/lock/delete", { clientId: CID, accessToken: at, lockId: lid, date: Date.now() }); }
        catch (e) { warning = (e as Error).message; } // already gone from the cloud is fine
      }
      // keys on this door get made again after the next pairing
      await sb.from("guest_access").update({ ttlock_pwd_id: null, pin: null, needs_sync: true, notified_at: null }).eq("door_id", d.id);
      await sb.from("doors").update({ lock_id: null }).eq("id", d.id);
      if (d.lock_id) await sb.from("locks").delete().eq("id", d.lock_id);
      return reply({ ok: true, warning });
    }

    // ---------- a lock just paired in the StayLock app ----------
    let newLockId: number | null = null;
    if (action === "init_lock") {
      if (!body.lockData) return reply({ error: "No lock data from the app." }, 400);
      const alias = String(body.alias || "StayLock lock").slice(0, 40);
      const j = await tt("/v3/lock/initialize", { clientId: CID, accessToken: at, lockData: body.lockData, lockAlias: alias, date: Date.now() });
      if (!j.lockId) throw new Error("The lock cloud did not accept this lock. Reset the lock and pair again.");
      newLockId = j.lockId;
      const row = { property_id: propId, ttlock_lock_id: j.lockId, name: alias, mac: body.mac ?? null,
        model: body.model === "keypad" ? "keypad" : "lever", has_gateway: false, synced_at: new Date().toISOString() };
      const { data: ex } = await sb.from("locks").select("id").eq("ttlock_lock_id", j.lockId).maybeSingle();
      const w = ex ? await sb.from("locks").update(row).eq("id", ex.id).select("id").single()
                   : await sb.from("locks").insert(row).select("id").single();
      if (w.error) throw new Error("Saving lock failed: " + w.error.message);
      if (body.door_id) {
        await sb.from("doors").update({ lock_id: null }).eq("lock_id", w.data.id).neq("id", body.door_id);
        const d = await sb.from("doors").update({ lock_id: w.data.id }).eq("id", body.door_id).in("property_id", propIds);
        if (d.error) throw new Error("Linking door failed: " + d.error.message);
      }
    }

    // ---------- removed keys on doors without a lock: nothing to delete at a lock ----------
    {
      const { data: gone } = await sb.from("guest_access").select("id,doors!inner(lock_id)").in("property_id", propIds)
        .eq("needs_sync", true).eq("status", "deleted").is("doors.lock_id", null).limit(500);
      if (gone && gone.length) await sb.from("guest_access").update({ needs_sync: false }).in("id", gone.map((x) => x.id));
    }

    // ---------- send waiting keys to the locks ----------
    // the gateway can be busy for a moment (-3003): try again up to 3 times; if it still fails, the 2-minute job tries again
    // deno-lint-ignore no-explicit-any
    // one gateway does one job at a time: wait at least 4 seconds between two jobs on the same lock
    const lastAt: Record<string, number> = {};
    const ttRetry = async (path: string, b: any) => {
      for (let i = 0; ; i++) {
        const k = String(b.lockId), gap = (lastAt[k] || 0) + 4000 - Date.now();
        if (gap > 0) await new Promise((r) => setTimeout(r, gap));
        try { const res = await tt(path, b); lastAt[k] = Date.now(); return res; }
        catch (e) { lastAt[k] = Date.now(); if (i >= 2 || !/-3003|-3002|busy|timeout|timed out|network/i.test(String((e as Error).message ?? e))) throw e; await new Promise((r) => setTimeout(r, 4000 * (i + 1))); b = { ...b, date: Date.now() }; }
      }
    };
    const { data: rows, error } = await sb.from("guest_access")
      .select("id,status,pin,label,valid_from,valid_to,ttlock_pwd_id,door_id,booking_id,doors!inner(name,lock_id,locks(ttlock_lock_id,has_gateway))")
      .in("property_id", propIds).eq("needs_sync", true).not("doors.lock_id", "is", null)   // only doors that have a lock: keys for doors without a lock just wait
      .order("status", { ascending: false }).order("valid_from").limit(25); // "pending" before "failed": new keys first
    if (error) throw error;

    let done = 0, waiting = 0, failed = 0;
    // mail: bookings whose email / phone came after the key was made (from exely-import)
    const toMail = new Set<string>(cronSecret && Array.isArray(body.mail) ? body.mail.map(String).slice(0, 20) : []);
    // doors with no gateway get their code from the lock cloud (we cannot choose it): do those first,
    // so the other doors of the same booking (common doors with a gateway) get that same PIN — one PIN for the guest
    // deno-lint-ignore no-explicit-any
    (rows ?? []).sort((x: any, y: any) => (x.doors?.locks?.has_gateway ? 1 : 0) - (y.doors?.locks?.has_gateway ? 1 : 0));
    for (const r of rows ?? []) {
      // deno-lint-ignore no-explicit-any
      const lock = (r as any).doors?.locks;
      const lockId = lock?.ttlock_lock_id;
      const live = r.status !== "deleted";
      // only one run works on a key at a time (the booking page, payment, the 2-minute job and the PMS can all start a run)
      if (lockId) {
        const free = new Date(Date.now() - 3 * 60000).toISOString();
        const { data: got, error: ge } = await sb.from("guest_access").update({ sync_lock: new Date().toISOString() }).eq("id", r.id).eq("needs_sync", true)
          .or("sync_lock.is.null,sync_lock.lt." + free).select("id");
        if (!ge && (!got || !got.length)) continue; // another run has it
      }
      try {
        if (!lockId) {
          if (live) { await sb.from("guest_access").update({ last_error: "Door has no lock linked yet" }).eq("id", r.id); waiting++; }
          else { await sb.from("guest_access").update({ needs_sync: false }).eq("id", r.id); done++; }
          continue;
        }
        const start = new Date(r.valid_from).getTime(), end = new Date(r.valid_to).getTime();
        if (!live) {
          if (lock.has_gateway && r.ttlock_pwd_id) {
            await ttRetry("/v3/keyboardPwd/delete", { clientId: CID, accessToken: at, lockId, keyboardPwdId: r.ttlock_pwd_id, deleteType: 2, date: Date.now() });
          }
          await sb.from("guest_access").update({ needs_sync: false, last_error: null }).eq("id", r.id);
          done++; continue;
        }
        if (lock.has_gateway) {
          let pwdId = r.ttlock_pwd_id;
          if (pwdId) {
            try {
              await ttRetry("/v3/keyboardPwd/change", { clientId: CID, accessToken: at, lockId, keyboardPwdId: pwdId, startDate: start, endDate: end, changeType: 2, date: Date.now() });
              await sb.from("guest_access").update({ status: "active", needs_sync: false, last_error: null }).eq("id", r.id);
            } catch (ce) {
              // the lock cloud will not change a code that was never used on the lock (-3008) or that is gone:
              // remove the old code and put the same PIN on again with the new times
              if (!/-3008|never been used|not exist/i.test(String((ce as Error).message ?? ce))) throw ce;
              try { await ttRetry("/v3/keyboardPwd/delete", { clientId: CID, accessToken: at, lockId, keyboardPwdId: pwdId, deleteType: 2, date: Date.now() }); } catch (_) { /* already gone */ }
              await sb.from("guest_access").update({ ttlock_pwd_id: null }).eq("id", r.id);
              pwdId = null;
            }
          }
          if (!pwdId && r.ttlock_pwd_id) {
            const j = await ttRetry("/v3/keyboardPwd/add", { clientId: CID, accessToken: at, lockId, keyboardPwd: r.pin, keyboardPwdName: (r.label || "Guest").slice(0, 30), startDate: start, endDate: end, addType: 2, date: Date.now() });
            await sb.from("guest_access").update({ status: "active", ttlock_pwd_id: j.keyboardPwdId, needs_sync: false, last_error: null }).eq("id", r.id);
          } else if (!pwdId) {
            const j = await ttRetry("/v3/keyboardPwd/add", { clientId: CID, accessToken: at, lockId, keyboardPwd: r.pin, keyboardPwdName: (r.label || "Guest").slice(0, 30), startDate: start, endDate: end, addType: 2, date: Date.now() });
            await sb.from("guest_access").update({ status: "active", ttlock_pwd_id: j.keyboardPwdId, needs_sync: false, last_error: null }).eq("id", r.id);
            if (r.booking_id) toMail.add(r.booking_id);
          }
        } else {
          // no gateway: timed code made by TTLock, works without internet at the lock
          const j = await ttRetry("/v3/keyboardPwd/get", { clientId: CID, accessToken: at, lockId, keyboardPwdVersion: 4, keyboardPwdType: 3, keyboardPwdName: (r.label || "Guest").slice(0, 30), startDate: start, endDate: end, date: Date.now() });
          if (!j.keyboardPwd) throw new Error("No code from the lock cloud");
          await sb.from("guest_access").update({ status: "active", pin: String(j.keyboardPwd), ttlock_pwd_id: j.keyboardPwdId ?? null, needs_sync: false, last_error: null, notified_at: null }).eq("id", r.id);
          if (r.booking_id) toMail.add(r.booking_id);
          // same PIN on this booking's doors that have a gateway (common doors), so the guest has one PIN
          if (r.booking_id) {
            const pin = String(j.keyboardPwd);
            const { data: sib } = await sb.from("guest_access").select("id,pin,ttlock_pwd_id,doors!inner(locks(ttlock_lock_id,has_gateway))")
              .eq("booking_id", r.booking_id).neq("id", r.id).in("status", ["pending", "active", "failed"]);
            // deno-lint-ignore no-explicit-any
            for (const x of (sib ?? []) as any[]) {
              const xl = x.doors?.locks;
              if (!xl?.has_gateway || x.pin === pin) continue;
              if (x.ttlock_pwd_id) { try { await ttRetry("/v3/keyboardPwd/delete", { clientId: CID, accessToken: at, lockId: xl.ttlock_lock_id, keyboardPwdId: x.ttlock_pwd_id, deleteType: 2, date: Date.now() }); } catch (_) { /* already gone */ } }
              await sb.from("guest_access").update({ pin, ttlock_pwd_id: null, status: "pending", needs_sync: true, last_error: null }).eq("id", x.id);
              // deno-lint-ignore no-explicit-any
              const mem = (rows ?? []).find((y: any) => y.id === x.id) as any;
              if (mem) { mem.pin = pin; mem.ttlock_pwd_id = null; }
            }
          }
        }
        done++;
      } catch (e) {
        failed++;
        await sb.from("guest_access").update({ status: live ? "failed" : r.status, last_error: String((e as Error).message ?? e).slice(0, 300) }).eq("id", r.id);
      } finally {
        if (lockId) { try { await sb.from("guest_access").update({ sync_lock: null }).eq("id", r.id); } catch (_) {} }
      }
    }
    let mailed = 0;
    for (const bid of toMail) { try { if (await sendKeyEmail(sb, bid, false)) mailed++; } catch (e) { console.error("key email:", e); } }
    return reply({ ok: true, done, waiting, failed, sent: done, mailed, lockId: newLockId });
  } catch (err) {
    console.error("staylock-sync error:", err);
    return reply({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
