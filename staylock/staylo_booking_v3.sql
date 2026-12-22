-- Staylo booking engine v3  (run once in Supabase > SQL Editor; safe to run again)
-- Same as your live public_quote / public_book2, plus:
--  1. Promo codes (Promo codes page): must be Active, under the usage limit, and inside its period of stay.
--     The booking page is told if a code is valid, used up, or not for these dates.
--  2. "Used" = bookings made with the code (not cancelled / no-show).
--  3. Extra services and transfers chosen on the booking page are added to the booking
--     (folio lines + booking total). Prices come from Staylo, never from the browser.
--  4. A returning guest (same email) is linked to the existing guest record, no duplicate.
--  5. Early check-in / late check-out picked on the booking page: price added, and the booking
--     (and the door code) starts earlier / ends later. Only if the room is free at that time.
--     The price can be different for each room type.
--  6. Extra services follow their charge type: per night, per guest, per guest per night, per stay, per item.
--  7. Smart pricing (Staylo › Smart pricing): each night's price goes up or down by the season %
--     and by how full the hostel is that night (occupancy %). Booking page and booking use the same price.
--  8. Rounding policy: the total is rounded (e.g. to whole pesos) by the rate plan's rule, or the default rule.
-- 12. Promotions: Early bird (book N+ days ahead), Last minute (within N days), Long stay (N+ nights) work on the booking page.
-- 11. Availability page: a room type closed online for a night is not sold on the website / API for stays with that night.
-- 10. Booking for tonight after the check-in time: rooms are counted from NOW, so a room freed by an
--     early check-out (and cleaned) can be sold again at once.
--  9. Keep last rooms for walk-ins (Room management › Availability rules): when only N rooms of a type are
--     free, the website booking page and the API show it as sold out. Front desk and the short-stay QR page still sell them.

-- how many rooms of this type to keep for walk-ins for this stay (0 = none)
create or replace function public.keep_walkin(st jsonb, p_rt uuid, p_in date, p_nights int, p_today date)
returns int language sql immutable as $$
  select case
    when not coalesce((st->'avail_keep'->>'on')::boolean, false) then 0
    when nullif(st->'avail_keep'->>'within', '') is not null and p_in > p_today + (st->'avail_keep'->>'within')::int then 0
    when jsonb_array_length(coalesce(st->'avail_keep'->'days', '[]')) > 0
         and not exists (select 1 from generate_series(p_in, p_in + greatest(p_nights, 1) - 1, interval '1 day') d
                         where (st->'avail_keep'->'days') @> to_jsonb(extract(isodow from d)::int)) then 0
    else greatest(0, coalesce((st->'avail_keep'->'rooms'->>(p_rt::text))::int, 0)) end
$$;

-- % change for one night: season + occupancy level
create or replace function public.smart_pct(p_property uuid, p_day date)
returns numeric language plpgsql stable security definer set search_path = public as $$
declare sm jsonb; pct numeric := 0; occ numeric; cap int; used int; b jsonb; s jsonb; t0 timestamptz;
begin
  select settings->'pa_set'->'smart' into sm from property_settings where property_id = p_property;
  if sm is null or not coalesce((sm->>'on')::boolean, false) then return 0; end if;
  for s in select * from jsonb_array_elements(coalesce(sm->'seasons', '[]')) loop
    if nullif(s->>'from', '') is not null and nullif(s->>'to', '') is not null and p_day between (s->>'from')::date and (s->>'to')::date then pct := pct + coalesce((s->>'pct')::numeric, 0); end if;
  end loop;
  if jsonb_array_length(coalesce(sm->'bands', '[]')) > 0 then
    select count(*) into cap from units where property_id = p_property and active;
    t0 := (p_day + time '20:00') at time zone 'Asia/Manila';   -- who sleeps here that night
    select count(*) into used from booking_rooms br join bookings bk on bk.id = br.booking_id
      where bk.property_id = p_property and coalesce(br.active, true) and bk.status not in ('cancelled', 'no_show') and br.check_in <= t0 and br.check_out > t0;
    occ := case when cap > 0 then used * 100.0 / cap else 0 end;
    select x into b from jsonb_array_elements(sm->'bands') x where occ <= coalesce((x->>'to')::numeric, 100) order by (x->>'to')::numeric limit 1;
    pct := pct + coalesce((b->>'pct')::numeric, 0);
  end if;
  return greatest(-50, least(100, pct));
end $$;
grant execute on function public.smart_pct(uuid, date) to anon, authenticated;

-- how many times a promo code was used
create or replace function public.promo_used(p_property uuid, p_code text)
returns int language sql stable security definer set search_path = public as $$
  select count(*)::int from bookings
  where property_id = p_property and upper(coalesce(promo_code, '')) = upper(trim(coalesce(p_code, '')))
    and status not in ('cancelled', 'no_show')
$$;
grant execute on function public.promo_used(uuid, text) to authenticated;

-- is a code valid?  ok / off / used / dates / invalid  (null when no code)
create or replace function public.promo_state(p_property uuid, st jsonb, p_code text, p_in date, p_nights int)
returns text language plpgsql stable security definer set search_path = public as $$
declare code text := upper(trim(coalesce(p_code, ''))); c jsonb;
begin
  if code = '' then return null; end if;
  select x into c from jsonb_array_elements(coalesce(st->'pc_codes', '[]')) x where upper(x->>'code') = code limit 1;
  if c is null then
    if exists (select 1 from jsonb_array_elements(coalesce(st->'promos', '[]')) pm
               where pm->>'type' = 'promo' and upper(coalesce(pm->>'code', '')) = code and coalesce((pm->>'active')::boolean, true))
    then return 'ok'; end if;
    return 'invalid';
  end if;
  if not coalesce((c->>'on')::boolean, true) then return 'off'; end if;
  if nullif(c->>'lim', '') is not null and promo_used(p_property, code) >= (c->>'lim')::int then return 'used'; end if;
  if nullif(c->'stay'->>'from', '') is not null and p_in < (c->'stay'->>'from')::date then return 'dates'; end if;
  if nullif(c->'stay'->>'to', '') is not null and p_in + p_nights - 1 > (c->'stay'->>'to')::date then return 'dates'; end if;
  return 'ok';
end $$;

create or replace function public.public_quote(p_property uuid, p_in date, p_nights integer, p_adults integer, p_code text DEFAULT NULL::text, p_email text DEFAULT NULL::text, p_mobile boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  pr properties; st jsonb; lp jsonb; lv jsonb; t_in timestamptz; t_out timestamptz;
  code text := upper(trim(coalesce(p_code,''))); lpct numeric := 0; lname text; done numeric := 0;
  rt record; pl record; pm jsonb; g jsonb; free int; base numeric; cnt int; src uuid; ok boolean;
  best numeric; bname text; pct numeric; total numeric; pays jsonb; plans jsonb; rooms jsonb := '[]'; pol record;
  cstate text; cok boolean; inpc boolean; smart jsonb := '{}'; dd date; rr jsonb;
begin
  if p_nights < 1 or p_nights > 60 or p_in < current_date or p_adults < 1 then return jsonb_build_object('rooms','[]'::jsonb); end if;
  select * into pr from properties where id = p_property; if not found then return jsonb_build_object('rooms','[]'::jsonb); end if;
  select settings into st from property_settings where property_id = p_property; st := coalesce(st, '{}');
  t_in := (p_in + pr.default_check_in) at time zone pr.timezone;
  t_out := ((p_in + p_nights) + pr.default_check_out) at time zone pr.timezone;
  if t_in < now() then t_in := now(); end if;  -- booking tonight after check-in time: count from now (early check-outs free the room)

  -- smart pricing: % per night
  for dd in select generate_series(p_in, p_in + p_nights - 1, interval '1 day')::date loop
    smart := smart || jsonb_build_object(dd::text, smart_pct(p_property, dd));
  end loop;

  -- promo code check (Promo codes page)
  cstate := promo_state(p_property, st, code, p_in, p_nights);
  cok := coalesce(cstate = 'ok', false);
  inpc := code <> '' and exists (select 1 from jsonb_array_elements(coalesce(st->'pc_codes','[]')) x where upper(x->>'code') = code);

  -- loyalty level (by guest email, counts past stays that were checked out)
  lp := coalesce(st->'lp_set', '{"on":true,"earn":"nights","levels":[{"name":"Classic Level","disc":0},{"name":"Silver Level","disc":5,"n":2},{"name":"Gold Level","disc":10,"n":8},{"name":"Premium Level","disc":15,"n":15}]}');
  if coalesce(trim(p_email),'') <> '' and coalesce((lp->>'on')::boolean, true) then
    if coalesce(lp->>'earn','nights') = 'nights' then
      select coalesce(sum(greatest(1, br.check_out::date - br.check_in::date)),0) into done
      from bookings b join guests gu on gu.id = b.guest_id join booking_rooms br on br.booking_id = b.id
      where b.property_id = p_property and b.status = 'checked_out' and lower(gu.email) = lower(trim(p_email));
    else
      select count(*) into done from bookings b join guests gu on gu.id = b.guest_id
      where b.property_id = p_property and b.status = 'checked_out' and lower(gu.email) = lower(trim(p_email));
    end if;
    if done > 0 then
      select x into lv from jsonb_array_elements(coalesce(lp->'levels','[]')) x
      where coalesce((x->>'n')::numeric, 0) <= done order by coalesce((x->>'n')::numeric, 0) desc limit 1;
      if lv is not null and coalesce((lv->>'disc')::numeric,0) > 0 then lpct := (lv->>'disc')::numeric; lname := lv->>'name'; end if;
    end if;
  end if;

  for rt in select * from room_types r where r.property_id = p_property and r.active and r.max_guests >= p_adults order by r.sort_order, r.code loop
    select count(*)::int into free from available_units(rt.id, t_in, t_out);
    free := free - keep_walkin(st, rt.id, p_in, p_nights, (now() at time zone pr.timezone)::date);
    if exists (select 1 from generate_series(p_in, p_in + p_nights - 1, interval '1 day') d
               where coalesce((st->'avail_closed'->(rt.id::text)->>(d::date::text))::boolean, false)) then continue; end if;  -- closed online (Availability page)
    if free < 1 then continue; end if;
    plans := '[]';
    for pl in select rp.* from rate_plans rp join rate_plan_room_types x on x.rate_plan_id = rp.id and x.room_type_id = rt.id
              where rp.property_id = p_property and rp.active and rp.stay_type = 'nightly' and 'official_site' = any(rp.sales_channels)
                and (rp.display_from is null or current_date >= rp.display_from) and (rp.display_to is null or current_date <= rp.display_to)
              order by rp.created_at loop
      -- plans hidden behind promo codes (code must be valid now)
      g := st->'pc_rp'->(pl.id::text);
      if g is not null and g->>'mode' = 'with' then
        if not cok or not exists (
          select 1 from jsonb_array_elements(coalesce(st->'pc_groups','[]')) gg
          cross join jsonb_array_elements_text(coalesce(gg->'codes','[]')) cid
          join jsonb_array_elements(coalesce(st->'pc_codes','[]')) cc on cc->>'id' = cid
          where gg->>'id' in (select jsonb_array_elements_text(coalesce(g->'groups','[]')))
            and coalesce((gg->>'on')::boolean, true) and coalesce((cc->>'on')::boolean, true) and upper(cc->>'code') = code)
        then continue; end if;
      end if;
      -- price for every night, not closed
      select round(sum((case when p_adults >= 2 then coalesce(e.price_2, e.price_1) else e.price_1 end) * (1 + coalesce((smart->>(e.rate_date::text))::numeric, 0) / 100)), 2),
             count(*) filter (where not coalesce(e.closed,false) and e.price_1 is not null)
        into base, cnt from effective_rates e
        where e.rate_plan_id = pl.id and e.room_type_id = rt.id and e.rate_date >= p_in and e.rate_date < p_in + p_nights;
      if base is null or cnt <> p_nights then continue; end if;
      -- restrictions (from the plan itself, or its parent for derived plans)
      src := case when pl.kind = 'derived' and pl.parent_id is not null then pl.parent_id else pl.id end;
      select not exists (select 1 from daily_rates d where d.rate_plan_id = src and d.room_type_id = rt.id and d.rate_date >= p_in and d.rate_date < p_in + p_nights
                          and ((d.min_los is not null and d.min_los > p_nights) or (d.max_los is not null and d.max_los < p_nights)))
         and not exists (select 1 from daily_rates d where d.rate_plan_id = src and d.room_type_id = rt.id and d.rate_date = p_in
                          and (d.closed_to_arrival or (d.min_adv_days is not null and p_in - current_date < d.min_adv_days) or (d.max_adv_days is not null and p_in - current_date > d.max_adv_days)))
         and not exists (select 1 from daily_rates d where d.rate_plan_id = src and d.room_type_id = rt.id and d.rate_date = p_in + p_nights and d.closed_to_departure)
        into ok;
      if not ok then continue; end if;
      -- best promotion
      best := 0; bname := null;
      for pm in select * from jsonb_array_elements(coalesce(st->'promos','[]')) loop
        if coalesce((pm->>'active')::boolean, true) = false then continue; end if;
        if not ((pm->>'type' = 'date') or (pm->>'type' = 'promo' and code <> '' and upper(coalesce(pm->>'code','')) = code and (cok or not inpc)) or (pm->>'type' = 'mobile' and p_mobile)
                or (pm->>'type' = 'early' and p_in - current_date >= coalesce(nullif(pm->>'days','')::int, 30))
                or (pm->>'type' = 'last' and p_in - current_date <= coalesce(nullif(pm->>'days','')::int, 3))
                or (pm->>'type' = 'long' and p_nights >= coalesce(nullif(pm->>'nights','')::int, 7))) then continue; end if;
        if nullif(pm->>'stay_from','') is not null and p_in < (pm->>'stay_from')::date then continue; end if;
        if nullif(pm->>'stay_to','') is not null and p_in > (pm->>'stay_to')::date then continue; end if;
        if nullif(pm->>'disp_from','') is not null and current_date < (pm->>'disp_from')::date then continue; end if;
        if nullif(pm->>'disp_to','') is not null and current_date > (pm->>'disp_to')::date then continue; end if;
        if jsonb_array_length(coalesce(pm->'plans','[]')) > 0 and not (pm->'plans') ? pl.id::text then continue; end if;
        if jsonb_array_length(coalesce(pm->'rts','[]')) > 0 and not (pm->'rts') ? rt.id::text then continue; end if;
        if coalesce((pm->>'amount')::numeric,0) > best then best := (pm->>'amount')::numeric; bname := pm->>'name'; end if;
      end loop;
      pct := least(best + lpct, 90);
      total := round(ceil(base * (1 - pct/100) * 100) / 100, 2);
      -- rounding policy (rate plan's own rule, else the default = first rule)
      rr := coalesce((select x from jsonb_array_elements(coalesce(st->'round_rules', '[]')) x where x->>'id' = st->'rp_meta'->(pl.id::text)->>'rounding' limit 1), st->'round_rules'->0);
      if rr is not null and coalesce((rr->>'step')::numeric, 0) > 0 then
        total := case rr->>'rule' when 'up' then ceil(total / (rr->>'step')::numeric) * (rr->>'step')::numeric
                                  when 'down' then floor(total / (rr->>'step')::numeric) * (rr->>'step')::numeric
                                  else round(total / (rr->>'step')::numeric) * (rr->>'step')::numeric end;
      end if;
      -- payment methods linked to this plan (else methods without plans, else pay at hostel)
      select coalesce(jsonb_agg(jsonb_build_object('i', o.ord - 1, 'name', o.v->>'name', 'prepay', coalesce((o.v->>'prepay')::numeric,0),
               'online', (o.v->>'name') ilike '%xendit%' or (o.v->>'name') ilike '%e-payment%') order by o.ord), '[]')
        into pays from jsonb_array_elements(coalesce(st->'paymethods','[]')) with ordinality o(v, ord)
        where (o.v->'rps') ? pl.id::text;
      if jsonb_array_length(pays) = 0 then
        select coalesce(jsonb_agg(jsonb_build_object('i', o.ord - 1, 'name', o.v->>'name', 'prepay', coalesce((o.v->>'prepay')::numeric,0),
                 'online', (o.v->>'name') ilike '%xendit%' or (o.v->>'name') ilike '%e-payment%') order by o.ord), '[]')
          into pays from jsonb_array_elements(coalesce(st->'paymethods','[]')) with ordinality o(v, ord)
          where jsonb_array_length(coalesce(o.v->'rps','[]')) = 0;
      end if;
      if jsonb_array_length(pays) = 0 then pays := '[{"i":-1,"name":"Pay at the hostel","prepay":0,"online":false}]'; end if;
      select name, description, free_until_hours_before into pol from cancellation_policies where id = pl.cancellation_policy_id;
      plans := plans || jsonb_build_object('id', pl.id, 'name', pl.name, 'base', base, 'total', total, 'pct', pct,
        'promo', bname, 'promo_pct', best, 'loyalty_pct', lpct, 'pays', pays,
        'cancel', case when pol.name is null then null else jsonb_build_object('name', pol.name, 'desc', pol.description, 'free_h', pol.free_until_hours_before) end);
    end loop;
    if jsonb_array_length(plans) = 0 then continue; end if;
    rooms := rooms || jsonb_build_object('room_type_id', rt.id, 'name', rt.name, 'description', rt.description, 'max_guests', rt.max_guests,
      'free', free, 'from', (select min((p->>'total')::numeric) from jsonb_array_elements(plans) p), 'plans', plans);
  end loop;
  return jsonb_build_object('rooms', rooms, 'code', cstate,
    'loyalty', case when lpct > 0 then jsonb_build_object('name', lname, 'pct', lpct) else null end);
end $function$;

-- the old public_book2 had no p_extras; remove it so the booking page finds exactly one
drop function if exists public.public_book2(uuid, uuid, uuid, date, integer, integer, text, text, text, text, text, integer, boolean, text);

create or replace function public.public_book2(p_property uuid, p_room_type uuid, p_plan uuid, p_in date, p_nights integer, p_adults integer, p_first text, p_last text, p_email text, p_phone text, p_code text DEFAULT NULL::text, p_pay integer DEFAULT 0, p_mobile boolean DEFAULT false, p_notes text DEFAULT NULL::text, p_extras jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare pr properties; st jsonb; q jsonb; rm jsonb; pl jsonb; py jsonb; u uuid; g uuid; b uuid; br uuid; bno bigint;
  t_in timestamptz; t_out timestamptz; total numeric; base numeric; prepay numeric; due numeric;
  sv record; it jsonb; qn int; mul int; ext numeric := 0; v_tot numeric;
  rid uuid; rul jsonb; eb jsonb; lb jsonb; emin int; lmin int; e_amt numeric := 0; l_amt numeric := 0; night numeric; tr jsonb; fee jsonb; veh jsonb; tp numeric; cstate text;
begin
  if coalesce(trim(p_first),'') = '' or coalesce(trim(p_email),'') = '' or coalesce(trim(p_phone),'') = '' then
    raise exception 'Please fill in name, email and phone';
  end if;
  select * into pr from properties where id = p_property;
  select coalesce(settings, '{}') into st from property_settings where property_id = p_property; st := coalesce(st, '{}');
  q := public_quote(p_property, p_in, p_nights, p_adults, p_code, p_email, p_mobile);
  cstate := q->>'code';
  if cstate is not null and cstate <> 'ok' then
    raise exception '%', case cstate when 'used' then 'Sorry, this promo code has been used up.' when 'dates' then 'This promo code is not valid for these dates.'
      when 'off' then 'This promo code is no longer active.' else 'This promo code is not valid.' end;
  end if;
  select x into rm from jsonb_array_elements(q->'rooms') x where x->>'room_type_id' = p_room_type::text;
  if rm is null then raise exception 'Sorry, this room is no longer available'; end if;
  select x into pl from jsonb_array_elements(rm->'plans') x where x->>'id' = p_plan::text;
  if pl is null then raise exception 'Sorry, this rate is no longer available. Please search again.'; end if;
  select x into py from jsonb_array_elements(pl->'pays') x where (x->>'i')::int = p_pay;
  if py is null then py := pl->'pays'->0; end if;
  total := (pl->>'total')::numeric; base := (pl->>'base')::numeric; prepay := coalesce((py->>'prepay')::numeric, 0);
  t_in := (p_in + pr.default_check_in) at time zone pr.timezone;
  t_out := ((p_in + p_nights) + pr.default_check_out) at time zone pr.timezone;

  -- early check-in / late check-out: the rule of this rate plan, else the main rule
  night := (pl->>'total')::numeric / greatest(p_nights, 1);
  select checkin_rule_id into rid from rate_plans where id = p_plan;
  rul := st->'ci_rules'->(coalesce(rid::text, st->>'ci_main', ''));
  if rul is null and rid is not null then rul := st->'ci_rules'->(st->>'ci_main'); end if;
  if coalesce(p_extras->>'early', '') ~ '^\d{1,2}:\d{2}$' then
    emin := split_part(p_extras->>'early', ':', 1)::int * 60 + split_part(p_extras->>'early', ':', 2)::int;
    select bd into eb from jsonb_array_elements(coalesce(rul->'early'->'bands', '[]')) bd
      where (bd->>'from')::int <= emin and (bd->>'to')::int >= emin and coalesce((bd->>'avail')::boolean, true) limit 1;
    if eb is null or not coalesce((rul->'early'->>'allow')::boolean, true) then raise exception 'Early check-in at % is not offered. Please choose the standard time.', p_extras->>'early'; end if;
    e_amt := case eb->>'type' when 'percent' then round(night * coalesce((eb->'rt'->>(p_room_type::text))::numeric, (eb->>'val')::numeric) / 100, 2) when 'fixed' then coalesce((eb->'rt'->>(p_room_type::text))::numeric, (eb->>'val')::numeric) else 0 end;
    t_in := (p_in + make_interval(mins => emin)) at time zone pr.timezone;
  end if;
  if coalesce(p_extras->>'late', '') ~ '^\d{1,2}:\d{2}$' then
    lmin := split_part(p_extras->>'late', ':', 1)::int * 60 + split_part(p_extras->>'late', ':', 2)::int;
    select bd into lb from jsonb_array_elements(coalesce(rul->'late'->'bands', '[]')) bd
      where (bd->>'from')::int <= lmin and (bd->>'to')::int >= lmin and coalesce((bd->>'avail')::boolean, true) limit 1;
    if lb is null or not coalesce((rul->'late'->>'allow')::boolean, true) then raise exception 'Late check-out until % is not offered. Please choose the standard time.', p_extras->>'late'; end if;
    l_amt := case lb->>'type' when 'percent' then round(night * coalesce((lb->'rt'->>(p_room_type::text))::numeric, (lb->>'val')::numeric) / 100, 2) when 'fixed' then coalesce((lb->'rt'->>(p_room_type::text))::numeric, (lb->>'val')::numeric) else 0 end;
    t_out := ((p_in + p_nights) + make_interval(mins => lmin)) at time zone pr.timezone;
  end if;

  if t_in < now() then t_in := now(); end if;  -- same-day booking after check-in time starts now
  select id into u from available_units(p_room_type, t_in, t_out) order by name limit 1;
  if u is null then
    if emin is not null or lmin is not null then raise exception 'Sorry, the room is not free for the early check-in / late check-out time. Please choose the standard time.'; end if;
    raise exception 'Sorry, this room is no longer available';
  end if;

  -- returning guest (same email) → same guest record
  select id into g from guests where property_id = p_property and lower(email) = lower(trim(p_email)) order by created_at desc nulls last limit 1;
  if g is null then
    insert into guests(property_id, first_name, last_name, email, phone) values (p_property, trim(p_first), trim(p_last), trim(p_email), trim(p_phone)) returning id into g;
  else
    update guests set phone = coalesce(nullif(trim(p_phone), ''), phone) where id = g;
  end if;

  insert into bookings(property_id, guest_id, status, source, currency, total, promo_code, prepay_due, notes)
  values (p_property, g, 'new', 'official_site', pr.currency, total, nullif(upper(trim(coalesce(p_code,''))),''), null,
          concat_ws(' | ', 'Rate plan: '||(pl->>'name'), 'Payment: '||(py->>'name'),
            case when (pl->>'pct')::numeric > 0 then 'Discount '||(pl->>'pct')||'%'||coalesce(' ('||(pl->>'promo')||')','') end, p_notes))
  returning id, booking_no into b, bno;
  insert into booking_rooms(booking_id, property_id, room_type_id, unit_id, rate_plan_id, check_in, check_out, adults, price)
  values (b, p_property, p_room_type, u, p_plan, t_in, t_out, p_adults, total) returning id into br;
  insert into booking_room_prices(booking_room_id, price_date, amount)
  select br, e.rate_date, round((case when p_adults >= 2 then coalesce(e.price_2, e.price_1) else e.price_1 end) * (1 + smart_pct(p_property, e.rate_date) / 100) * total / nullif(base,0), 2)
  from effective_rates e where e.rate_plan_id = p_plan and e.room_type_id = p_room_type and e.rate_date >= p_in and e.rate_date < p_in + p_nights;

  -- extra services: price from the services table
  for it in select * from jsonb_array_elements(coalesce(p_extras->'svc', '[]')) loop
    qn := least(greatest(coalesce((it->>'q')::int, 0), 0), 50);
    if qn < 1 then continue; end if;
    select id, name, price into sv from services where id::text = it->>'id' and property_id = p_property and active;
    if sv.id is null or coalesce(sv.price, 0) <= 0 then continue; end if;
    mul := case coalesce(st->'svc_meta'->(sv.id::text)->>'charge', '')
             when 'room_night' then p_nights when 'guest_night' then p_nights * p_adults when 'guest' then p_adults else 1 end;
    insert into booking_services(booking_id, property_id, service_id, description, quantity, amount)
    values (b, p_property, sv.id, sv.name, qn * mul, round(sv.price * qn * mul, 2));
    ext := ext + round(sv.price * qn * mul, 2);
  end loop;
  -- transfer: price from Settings > Transfers
  if p_extras ? 'tr' then
    select x into tr from jsonb_array_elements(coalesce(st->'tr_list', '[]')) x where x->>'id' = p_extras->'tr'->>'id' and coalesce((x->>'on')::boolean, false);
    if tr is not null then
      fee := tr->'fees'->(coalesce((p_extras->'tr'->>'i')::int, -1));
      if fee is not null then
        select (p->>'val')::numeric into tp from jsonb_array_elements(coalesce(fee->'prices', '[]')) p where p->>'cur' = 'PHP' limit 1;
        select v into veh from jsonb_array_elements(coalesce(st->'tr_vehicles', '[]')) v where v->>'id' = fee->>'vehicle';
        if coalesce(tp, 0) > 0 then
          insert into booking_services(booking_id, property_id, service_id, description, quantity, amount)
          values (b, p_property, null, left(concat_ws(' · ', 'Transfer ' || coalesce(tr->>'dir', '') || ' hostel', tr->>'place', veh->>'name', nullif(p_extras->'tr'->>'when', '')), 200), 1, round(tp, 2));
          ext := ext + round(tp, 2);
        end if;
      end if;
    end if;
  end if;
  if emin is not null then
    insert into booking_services(booking_id, property_id, service_id, description, quantity, amount) values (b, p_property, null, 'Early check-in from ' || (p_extras->>'early'), 1, e_amt);
    ext := ext + e_amt;
  end if;
  if lmin is not null then
    insert into booking_services(booking_id, property_id, service_id, description, quantity, amount) values (b, p_property, null, 'Late check-out until ' || (p_extras->>'late'), 1, l_amt);
    ext := ext + l_amt;
  end if;
  total := total + ext;
  due := case when prepay > 0 then round(ceil(total * prepay) / 100, 2) else null end;
  v_tot := total;
  update bookings set total = v_tot, prepay_due = due where id = b;

  return jsonb_build_object('booking_id', b, 'booking_no', bno, 'total', total, 'extras', ext, 'currency', pr.currency,
    'prepay', coalesce(due, 0), 'online', coalesce((py->>'online')::boolean, false), 'pay_name', py->>'name');
exception when exclusion_violation then raise exception 'Sorry, this room was just taken. Please search again.';
end $function$;

grant execute on function public.public_quote(uuid, date, integer, integer, text, text, boolean) to anon, authenticated;
grant execute on function public.public_book2(uuid, uuid, uuid, date, integer, integer, text, text, text, text, text, integer, boolean, text, jsonb) to anon, authenticated;

-- remove the temporary code reader from before
drop function if exists public.dev_peek();
