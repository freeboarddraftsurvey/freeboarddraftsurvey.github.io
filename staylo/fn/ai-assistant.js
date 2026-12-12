// Supabase Edge Function: ai-assistant   (turn OFF "Verify JWT" — this function checks the Staylo login itself)
// Staylo AI Assistant for the hotel owner. Uses Claude (Anthropic API).
// Secret needed: ANTHROPIC_API_KEY  (console.anthropic.com > API keys)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json" };
const ok = (o) => new Response(JSON.stringify(o), { headers: cors });
const bad = (m, s = 400) => new Response(JSON.stringify({ error: m }), { status: s, headers: cors });
const MODELS = { smart: "claude-sonnet-5-5", fast: "claude-haiku-5-5" };
const TZ = "Asia/Manila";
const day = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: TZ });

async function context(u) {
  const { data: p } = await u.from("properties").select("*").limit(1).maybeSingle();
  if (!p) throw new Error("No property found for this login");
  const now = Date.now(), from = new Date(now - 60 * 864e5).toISOString(), to = new Date(now + 45 * 864e5).toISOString();
  const [rts, units, brs, ps, plans] = await Promise.all([
    u.from("room_types").select("id,name,max_guests,active").eq("property_id", p.id),
    u.from("units").select("id,room_type_id,status,active").eq("property_id", p.id),
    u.from("booking_rooms").select("room_type_id,check_in,check_out,price,active,bookings!inner(status,source,total,paid,booked_at)").eq("property_id", p.id).lt("check_in", to).gt("check_out", from).limit(5000),
    u.from("property_settings").select("settings").eq("property_id", p.id).maybeSingle(),
    u.from("rate_plans").select("id,name,kind,stay_type,active").eq("property_id", p.id),
  ]);
  const st = ps.data?.settings || {};
  const RT = rts.data || [], U = (units.data || []).filter((x) => x.active !== false), B = brs.data || [];
  const rtName = (id) => (RT.find((r) => r.id === id) || {}).name || "Room";
  const today = day(now);
  const live = B.filter((x) => x.active && !["cancelled", "no_show"].includes(x.bookings?.status));
  // occupancy and revenue per day (last 30, next 30)
  const days = [];
  for (let i = -30; i <= 30; i++) {
    const d = day(now + i * 864e5), a = new Date(d + "T14:00:00+08:00").getTime();
    let occ = 0, rev = 0;
    for (const x of live) {
      const ci = new Date(x.check_in).getTime(), co = new Date(x.check_out).getTime();
      if (ci <= a && co > a) { occ++; const n = Math.max(1, Math.round((co - ci) / 864e5)); rev += Number(x.price || 0) / n; }
    }
    days.push({ d, occ, rev: Math.round(rev) });
  }
  const sum = (arr, k) => arr.reduce((s, x) => s + x[k], 0);
  const past30 = days.slice(0, 30), next30 = days.slice(31), units_n = U.length || 1;
  const bySource = {};
  for (const x of B.filter((x) => new Date(x.bookings?.booked_at || 0).getTime() > now - 30 * 864e5)) {
    const s = x.bookings?.source || "other"; bySource[s] = bySource[s] || { bookings: 0, cancelled: 0, value: 0 };
    bySource[s].bookings++; if (x.bookings?.status === "cancelled") bySource[s].cancelled++; else bySource[s].value += Number(x.price || 0);
  }
  const arrivals = live.filter((x) => day(x.check_in) === today).map((x) => rtName(x.room_type_id));
  const departures = live.filter((x) => day(x.check_out) === today).map((x) => rtName(x.room_type_id));
  // rates next 14 days (lowest base price per room type)
  const base = (plans.data || []).filter((x) => x.active && x.kind !== "derived" && x.stay_type !== "hourly").map((x) => x.id);
  let rates = [];
  if (base.length) {
    const r = await u.from("daily_rates").select("room_type_id,rate_date,price_1,closed").in("rate_plan_id", base).gte("rate_date", today).lte("rate_date", day(now + 13 * 864e5));
    const m = {};
    for (const x of r.data || []) { const k = rtName(x.room_type_id); m[k] = m[k] || {}; if (!x.closed && x.price_1 != null) m[k][x.rate_date] = Math.min(m[k][x.rate_date] ?? 1e9, Number(x.price_1)); }
    rates = Object.entries(m).map(([k, v]) => ({ room: k, prices: v }));
  }
  // expenses (if table exists)
  let expenses = null;
  const m0 = today.slice(0, 7) + "-01";
  const e = await u.from("expenses").select("category,amount,spent_on").eq("property_id", p.id).gte("spent_on", day(now - 62 * 864e5));
  if (!e.error) { expenses = {}; for (const x of e.data || []) { const k = x.spent_on >= m0 ? "this_month" : "earlier"; expenses[k] = expenses[k] || {}; expenses[k][x.category] = (expenses[k][x.category] || 0) + Number(x.amount); } }
  const revMonth = days.filter((x) => x.d >= m0 && x.d <= today).reduce((s, x) => s + x.rev, 0);
  return {
    property: { name: p.name, city: p.city, currency: p.currency || "PHP", check_in: p.default_check_in, check_out: p.default_check_out },
    today, rooms: RT.filter((r) => r.active !== false).map((r) => ({ name: r.name, units: U.filter((x) => x.room_type_id === r.id).length, max_guests: r.max_guests })),
    total_units: units_n,
    rooms_to_clean: U.filter((x) => x.status === "dirty").length,
    today_arrivals: arrivals.length, today_departures: departures.length, in_house_tonight: days[30].occ,
    last_30_days: { occupancy_pct: Math.round(sum(past30, "occ") / (units_n * 30) * 100), room_revenue: sum(past30, "rev"), adr: Math.round(sum(past30, "rev") / Math.max(1, sum(past30, "occ"))) },
    next_30_days: { occupancy_pct_on_books: Math.round(sum(next30, "occ") / (units_n * 30) * 100), revenue_on_books: sum(next30, "rev"), low_days: next30.filter((x) => x.occ / units_n < 0.4).map((x) => x.d).slice(0, 15) },
    this_month: { room_revenue_so_far: revMonth, expenses: expenses?.this_month || null },
    bookings_last_30_days_by_source: bySource,
    daily_last_and_next_30: days.map((x) => [x.d.slice(5), x.occ, x.rev]),
    our_rates_next_14_days: rates,
    competitor_prices: st.pm_prices ? JSON.stringify(st.pm_prices).slice(0, 2500) : null,
    promotions: (st.promos || []).map((x) => ({ name: x.name, type: x.type, pct: x.amount, active: x.active !== false, stay_from: x.stay_from, stay_to: x.stay_to })).slice(0, 15),
    recent_reviews: (st.rm_rev || []).slice(0, 8),
    loyalty_on: st.lp_set ? st.lp_set.on !== false : true,
  };
}

const BRIEF = `

TASK: Write the owner's DAILY BRIEF and up to 5 concrete PROPOSALS the owner can approve with one tap.
Return ONLY valid JSON, no other text, in this shape:
{"brief":"short brief in simple Bisaya+English, markdown bullets: today (arrivals, departures, in-house, rooms to clean), last 30 days (occupancy, revenue, ADR), next 30 days on the books and weak dates, money this month (revenue vs expenses), competitors, reviews, and the 1-3 most important things to do today",
 "proposals":[
  {"type":"price_change","title":"short title","why":"one sentence with numbers","room_type":"EXACT room name from data","date_from":"YYYY-MM-DD","date_to":"YYYY-MM-DD","change":"percent" or "amount","value":-10},
  {"type":"promotion","title":"...","why":"...","name":"promotion name guests see","pct":10,"stay_from":"YYYY-MM-DD","stay_to":"YYYY-MM-DD"},
  {"type":"review_reply","title":"...","why":"...","author":"reviewer name from data","reply":"the reply text, polite, in the review's language"},
  {"type":"task","title":"...","why":"..."}
 ]}
Rules: only propose what the data supports; dates must be in the next 60 days; price changes between -30% and +30%; promotions 5-40%; never more than 5 proposals; if nothing is needed, return an empty proposals array.`;
const SYSTEM = (ctx, lang) => `You are Staylo AI, the 24/7 business adviser inside Staylo, a property management system, for the owner of ${ctx.property.name} (${ctx.property.city || "Philippines"}).
You help a busy owner who is not technical. Be practical, specific and short: answer first, then at most 3-5 bullet points. Use peso amounts (₱) and real numbers from the data.
Reply in the same language the owner writes in (they often mix Bisaya/Cebuano and English — then reply in simple Bisaya mixed with English). ${lang ? "Preferred language: " + lang + "." : ""}
When you suggest an action (change a price, start a promotion, reply to a review, add a cost), say exactly what to do in Staylo and where (menu name). You cannot change anything yourself yet; the owner approves and does it.
Never invent numbers that are not in the data; if something is missing, say what to add in Staylo. Do not give legal or tax advice beyond general tips.
Here is the live data from Staylo (JSON). "daily_last_and_next_30" rows are [MM-DD, rooms occupied, room revenue]:
${JSON.stringify(ctx)}`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const key = Deno.env.get("ANTHROPIC_API_KEY");
    if (!key) return bad("AI is not set up yet: add the secret ANTHROPIC_API_KEY in Supabase.");
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!jwt || jwt.split(".").length !== 3) return bad("Please log in to Staylo", 401);
    const anon = Deno.env.get("SUPABASE_ANON_KEY") || (() => { try { return Object.values(JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}"))[0]; } catch (_) { return null; } })() || req.headers.get("apikey");
    const u = createClient(Deno.env.get("SUPABASE_URL"), anon, { global: { headers: { Authorization: "Bearer " + jwt } }, auth: { persistSession: false } });
    const { data: who } = await u.auth.getUser(jwt);
    if (!who?.user) return bad("Please log in to Staylo", 401);
    const { data: me } = await u.from("staff").select("role,access_role,active").eq("id", who.user.id).maybeSingle();
    if (!me || me.active === false) return bad("Your login has no access", 403);
    if (!["owner", "manager"].includes(me.role)) {
      const { data: rl } = me.access_role ? await u.from("access_roles").select("perms").eq("id", me.access_role).maybeSingle() : { data: null };
      if (!rl || !(rl.perms || []).includes("ai")) return bad("Staylo AI is only for the owner. Ask the owner to give your role access.", 403);
    }

    const body = await req.json().catch(() => ({}));
    const model0 = MODELS[body.model] || MODELS.smart;
    if (body.mode === "brief") {
      const ctx = await context(u);
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: model0, max_tokens: 2500, system: SYSTEM(ctx, body.lang) + BRIEF, messages: [{ role: "user", content: "Make today's daily brief and proposals. Return only the JSON." }] }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return bad("Claude API: " + (j?.error?.message || r.status), 502);
      const raw = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      let out = null;
      try { out = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch (_) { out = { brief: raw, proposals: [] }; }
      const rooms = new Set(ctx.rooms.map((x) => x.name));
      const P = (Array.isArray(out.proposals) ? out.proposals : []).filter((p) => p && ["price_change", "promotion", "review_reply", "task"].includes(p.type))
        .filter((p) => p.type !== "price_change" || (rooms.has(p.room_type) && /^\d{4}-\d{2}-\d{2}$/.test(p.date_from) && /^\d{4}-\d{2}-\d{2}$/.test(p.date_to) && Math.abs(Number(p.value)) > 0 && (p.change === "percent" ? Math.abs(p.value) <= 30 : true)))
        .filter((p) => p.type !== "promotion" || (Number(p.pct) > 0 && Number(p.pct) <= 40)).slice(0, 6);
      return ok({ brief: String(out.brief || ""), proposals: P, model: model0, usage: { input_tokens: j.usage?.input_tokens || 0, output_tokens: j.usage?.output_tokens || 0 } });
    }
    const msgs = (Array.isArray(body.messages) ? body.messages : []).filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .slice(-12).map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
    if (!msgs.length || msgs[msgs.length - 1].role !== "user") return bad("Type a question");
    while (msgs.length && msgs[0].role !== "user") msgs.shift();
    const model = MODELS[body.model] || MODELS.smart;
    const ctx = await context(u);

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 1200, system: SYSTEM(ctx, body.lang), messages: msgs }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return bad("Claude API: " + (j?.error?.message || r.status), 502);
    const text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
    return ok({ text, model, usage: { input_tokens: j.usage?.input_tokens || 0, output_tokens: j.usage?.output_tokens || 0 } });
  } catch (e) {
    return bad(String(e.message || e));
  }
});
