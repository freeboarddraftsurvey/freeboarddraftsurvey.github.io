-- Staylo: paid extras from the guest chat (AI front desk) and from Staylo "Online pay link"
-- Early check-in, late check-out, extra services and room upgrade. Prices come from the same places as the booking page
-- (check-in rules, services table, daily rates). Nothing changes on the booking until the guest pays: the extras wait on the
-- Xendit invoice (column "apply") and xendit-webhook adds them after payment.
-- Only the server (Edge Functions with the service key) can call these functions.
-- Safe to run more than once. At the end it shows 3 rows: OK.

alter table xendit_invoices add column if not exists apply jsonb;

-- price check (p_apply = false) or add to the booking (p_apply = true)
-- p_extras: { "early": "11:00", "late": "17:00", "svc": [{ "id": "...", "q": 1 }], "upgrade": "<room type id>", "unit": "<room id the guest chose>" }
create or replace function public.guest_extras_core(p_booking uuid, p_extras jsonb, p_apply boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare b bookings; br record; pr properties; st jsonb; rul jsonb; rid uuid; night numeric; nights int; it jsonb; qn int; mul int; sv record;
        emin int; lmin int; eb jsonb; lb jsonb; e_amt numeric := 0; l_amt numeric := 0; u_amt numeric := 0; ext numeric := 0;
        t_in timestamptz; t_out timestamptz; d_in date; d_out date; txt text := ''; lines jsonb := '[]';
        up_rt uuid; up_unit uuid; up_name text; np numeric; nd int; hourly boolean; old_unit text;
begin
  select * into b from bookings where id = p_booking; if b.id is null then raise exception 'Booking not found'; end if;
  select * into br from booking_rooms where booking_id = b.id and coalesce(active, true) order by check_in limit 1;
  select * into pr from properties where id = b.property_id;
  if br.id is null or b.status not in ('new', 'confirmed', 'checked_in') or br.check_out <= now() then raise exception 'This stay has ended or is cancelled.'; end if;
  select coalesce(settings, '{}') into st from property_settings where property_id = b.property_id; st := coalesce(st, '{}');
  d_in := (br.check_in at time zone pr.timezone)::date; d_out := (br.check_out at time zone pr.timezone)::date;
  nights := greatest(1, d_out - d_in); night := coalesce(br.price, 0) / nights;
  t_in := br.check_in; t_out := br.check_out;
  select checkin_rule_id, stay_type = 'hourly' into rid, hourly from rate_plans where id = br.rate_plan_id;

  -- early check-in / late check-out: the rule of this rate plan, else the main rule
  rul := st->'ci_rules'->(coalesce(rid::text, st->>'ci_main', ''));
  if rul is null then rul := st->'ci_rules'->(st->>'ci_main'); end if;
  if coalesce(p_extras->>'early', '') ~ '^\d{1,2}:\d{2}$' then
    if br.check_in <= now() then raise exception 'Your check-in time has already started.'; end if;
    if exists (select 1 from booking_services where booking_id = b.id and description like 'Early check-in%') then raise exception 'Early check-in is already on your booking.'; end if;
    emin := split_part(p_extras->>'early', ':', 1)::int * 60 + split_part(p_extras->>'early', ':', 2)::int;
    select bd into eb from jsonb_array_elements(coalesce(rul->'early'->'bands', '[]')) bd
      where (bd->>'from')::int <= emin and (bd->>'to')::int >= emin and coalesce((bd->>'avail')::boolean, true) limit 1;
    if eb is null or not coalesce((rul->'early'->>'allow')::boolean, true) then raise exception 'Early check-in at % is not offered.', p_extras->>'early'; end if;
    e_amt := case eb->>'type' when 'percent' then round(night * coalesce((eb->'rt'->>(br.room_type_id::text))::numeric, (eb->>'val')::numeric) / 100, 2)
                             when 'fixed' then coalesce((eb->'rt'->>(br.room_type_id::text))::numeric, (eb->>'val')::numeric) else 0 end;
    t_in := (d_in + make_interval(mins => emin)) at time zone pr.timezone;
    if t_in < now() then t_in := now(); end if;
    if t_in >= br.check_in then raise exception 'Please choose a time before your check-in time.'; end if;
    lines := lines || jsonb_build_object('d', 'Early check-in from ' || (p_extras->>'early'), 'a', e_amt);
  end if;
  if coalesce(p_extras->>'late', '') ~ '^\d{1,2}:\d{2}$' then
    if exists (select 1 from booking_services where booking_id = b.id and description like 'Late check-out%') then raise exception 'Late check-out is already on your booking.'; end if;
    lmin := split_part(p_extras->>'late', ':', 1)::int * 60 + split_part(p_extras->>'late', ':', 2)::int;
    select bd into lb from jsonb_array_elements(coalesce(rul->'late'->'bands', '[]')) bd
      where (bd->>'from')::int <= lmin and (bd->>'to')::int >= lmin and coalesce((bd->>'avail')::boolean, true) limit 1;
    if lb is null or not coalesce((rul->'late'->>'allow')::boolean, true) then raise exception 'Late check-out until % is not offered.', p_extras->>'late'; end if;
    l_amt := case lb->>'type' when 'percent' then round(night * coalesce((lb->'rt'->>(br.room_type_id::text))::numeric, (lb->>'val')::numeric) / 100, 2)
                             when 'fixed' then coalesce((lb->'rt'->>(br.room_type_id::text))::numeric, (lb->>'val')::numeric) else 0 end;
    t_out := (d_out + make_interval(mins => lmin)) at time zone pr.timezone;
    if t_out <= br.check_out then raise exception 'Please choose a time after your check-out time.'; end if;
    lines := lines || jsonb_build_object('d', 'Late check-out until ' || (p_extras->>'late'), 'a', l_amt);
  end if;
  if (t_in <> br.check_in or t_out <> br.check_out) and exists (
      select 1 from booking_rooms x join bookings xb on xb.id = x.booking_id
      where x.unit_id = br.unit_id and x.id <> br.id and coalesce(x.active, true) and xb.status not in ('cancelled', 'no_show')
        and x.check_in < t_out and x.check_out > t_in) then
    raise exception 'Sorry, the room is not free for that time. Please choose another time.';
  end if;

  -- room upgrade: the same stay in another room type (same rate plan and guests), a free room for the whole stay
  if coalesce(p_extras->>'upgrade', '') ~ '^[0-9a-f-]{36}$' then
    up_rt := (p_extras->>'upgrade')::uuid;
    if up_rt = br.room_type_id then raise exception 'You are already in that room type.'; end if;
    select name into up_name from room_types where id = up_rt and property_id = b.property_id and coalesce(active, true);
    if up_name is null then raise exception 'That room type is not available.'; end if;
    select u.id into up_unit from units u where u.room_type_id = up_rt and u.property_id = b.property_id and coalesce(u.active, true)
      and coalesce(u.status, '') not in ('out_of_order', 'ooo')
      and not exists (select 1 from booking_rooms x join bookings xb on xb.id = x.booking_id
        where x.unit_id = u.id and coalesce(x.active, true) and xb.status not in ('cancelled', 'no_show', 'checked_out')
          and x.check_in < t_out and x.check_out > t_in)
      order by (u.id::text = coalesce(p_extras->>'unit', '')) desc, u.name limit 1;   -- the room the guest chose first
    if up_unit is null then raise exception 'Sorry, no % room is free for your whole stay.', up_name; end if;
    -- before payment the chosen room must be free. After payment: if it was taken meanwhile, another room of the same type.
    if not p_apply and coalesce(p_extras->>'unit', '') <> '' and up_unit::text <> p_extras->>'unit' then raise exception 'Sorry, this room was just taken. Please choose another room.'; end if;
    nd := case when hourly then 1 else nights end;
    select sum(case when coalesce(br.adults, 1) >= 2 then coalesce(price_2, price_1) else price_1 end), count(*)
      into np, qn from daily_rates
      where rate_plan_id = br.rate_plan_id and room_type_id = up_rt
        and rate_date in (select (d_in + g)::date from generate_series(0, nd - 1) g);
    if np is null or qn < nd then raise exception 'There is no price for % on your dates. Please message us.', up_name; end if;
    u_amt := greatest(0, round(np - coalesce(br.price, 0), 2));
    lines := lines || jsonb_build_object('d', 'Room upgrade to ' || up_name || (select case when name ~ '^\d+$' then ' · Room ' else ' · ' end || name from units where id = up_unit), 'a', u_amt);
  end if;

  -- extra services: price from the services table
  for it in select * from jsonb_array_elements(coalesce(p_extras->'svc', '[]')) loop
    qn := least(greatest(coalesce((it->>'q')::int, 0), 0), 50);
    if qn < 1 then continue; end if;
    select id, name, price into sv from services where id::text = it->>'id' and property_id = b.property_id and active;
    if sv.id is null or coalesce(sv.price, 0) <= 0 then continue; end if;
    mul := case coalesce(st->'svc_meta'->(sv.id::text)->>'charge', '')
             when 'room_night' then nights when 'guest_night' then nights * coalesce(br.adults, 1) when 'guest' then coalesce(br.adults, 1) else 1 end;
    lines := lines || jsonb_build_object('d', sv.name || case when qn * mul > 1 then ' ×' || (qn * mul) else '' end, 'a', round(sv.price * qn * mul, 2), 'id', sv.id, 'q', qn * mul);
  end loop;
  if jsonb_array_length(lines) = 0 then raise exception 'Please choose something to add.'; end if;
  select coalesce(sum((x->>'a')::numeric), 0), string_agg(x->>'d', ', ') into ext, txt from jsonb_array_elements(lines) x;

  if p_apply then
    if up_unit is not null then
      select name into old_unit from units where id = br.unit_id;
      update booking_rooms set unit_id = up_unit, room_type_id = up_rt, price = coalesce(br.price, 0) + u_amt where id = br.id;
      if b.status = 'checked_in' then update units set status = 'dirty' where id = br.unit_id; end if;
    end if;
    if t_in <> br.check_in or t_out <> br.check_out then
      update booking_rooms set check_in = t_in, check_out = t_out where id = br.id;
    end if;
    for it in select * from jsonb_array_elements(lines) loop
      if it->>'d' like 'Room upgrade%' then continue; end if;   -- the upgrade is in the room price
      insert into booking_services(booking_id, property_id, service_id, description, quantity, amount)
      values (b.id, b.property_id, nullif(it->>'id', '')::uuid, it->>'d', coalesce((it->>'q')::int, 1), (it->>'a')::numeric);
    end loop;
    update bookings set total = total + ext, prepay_due = case when prepay_due is not null then prepay_due + ext end,
      notes = concat_ws(' | ', notes, 'Paid online from the guest chat on ' || to_char(now() at time zone pr.timezone, 'DD Mon HH24:MI') || ': ' || txt
        || case when old_unit is not null then ' (room ' || old_unit || ' → ' || (select name from units where id = up_unit) || ')' else '' end)
      where id = b.id;
  end if;
  return jsonb_build_object('ok', true, 'amount', ext, 'text', txt, 'lines', lines,
    'check_in', t_in, 'check_out', t_out, 'new_unit', (select name from units where id = up_unit));
exception when exclusion_violation then raise exception 'Sorry, the room is not free for that time. Please choose another time.';
end $$;

-- what this guest can add, with prices (for the AI front desk)
create or replace function public.guest_extras_options(p_booking uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare b bookings; br record; pr properties; st jsonb; rul jsonb; rid uuid; night numeric; nights int; hourly boolean; d_in date; d_out date;
        early jsonb := '[]'; late jsonb := '[]'; svc jsonb := '[]'; ups jsonb := '[]'; bd jsonb; r record; np numeric; nc int; nd int;
        fmt text := 'HH24:MI'; rooms jsonb;
begin
  select * into b from bookings where id = p_booking; if b.id is null then return null; end if;
  select * into br from booking_rooms where booking_id = b.id and coalesce(active, true) order by check_in limit 1;
  select * into pr from properties where id = b.property_id;
  if br.id is null or b.status not in ('new', 'confirmed', 'checked_in') or br.check_out <= now() then return jsonb_build_object('can_add', false); end if;
  select coalesce(settings, '{}') into st from property_settings where property_id = b.property_id; st := coalesce(st, '{}');
  d_in := (br.check_in at time zone pr.timezone)::date; d_out := (br.check_out at time zone pr.timezone)::date;
  nights := greatest(1, d_out - d_in); night := coalesce(br.price, 0) / nights;
  select checkin_rule_id, stay_type = 'hourly' into rid, hourly from rate_plans where id = br.rate_plan_id;
  rul := st->'ci_rules'->(coalesce(rid::text, st->>'ci_main', ''));
  if rul is null then rul := st->'ci_rules'->(st->>'ci_main'); end if;
  if br.check_in > now() and coalesce((rul->'early'->>'allow')::boolean, true)
     and not exists (select 1 from booking_services where booking_id = b.id and description like 'Early check-in%') then
    for bd in select * from jsonb_array_elements(coalesce(rul->'early'->'bands', '[]')) loop
      if not coalesce((bd->>'avail')::boolean, true) then continue; end if;
      early := early || jsonb_build_object('from', to_char(make_interval(mins => (bd->>'from')::int), fmt), 'to', to_char(make_interval(mins => (bd->>'to')::int), fmt),
        'price', case bd->>'type' when 'percent' then round(night * coalesce((bd->'rt'->>(br.room_type_id::text))::numeric, (bd->>'val')::numeric) / 100, 2)
                                  when 'fixed' then coalesce((bd->'rt'->>(br.room_type_id::text))::numeric, (bd->>'val')::numeric) else 0 end);
    end loop;
  end if;
  if coalesce((rul->'late'->>'allow')::boolean, true)
     and not exists (select 1 from booking_services where booking_id = b.id and description like 'Late check-out%') then
    for bd in select * from jsonb_array_elements(coalesce(rul->'late'->'bands', '[]')) loop
      if not coalesce((bd->>'avail')::boolean, true) then continue; end if;
      late := late || jsonb_build_object('from', to_char(make_interval(mins => (bd->>'from')::int), fmt), 'to', to_char(make_interval(mins => (bd->>'to')::int), fmt),
        'price', case bd->>'type' when 'percent' then round(night * coalesce((bd->'rt'->>(br.room_type_id::text))::numeric, (bd->>'val')::numeric) / 100, 2)
                                  when 'fixed' then coalesce((bd->'rt'->>(br.room_type_id::text))::numeric, (bd->>'val')::numeric) else 0 end);
    end loop;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'price', s.price,
           'charged', coalesce(st->'svc_meta'->(s.id::text)->>'charge', 'once')) order by s.name), '[]')
    into svc from services s where s.property_id = b.property_id and s.active and coalesce(s.price, 0) > 0;
  nd := case when hourly then 1 else nights end;
  for r in select t.id, t.name, t.max_guests from room_types t where t.property_id = b.property_id and coalesce(t.active, true) and t.id <> br.room_type_id loop
    select jsonb_agg(jsonb_build_object('id', u.id, 'room', u.name, 'clean_now', coalesce(u.status, '') <> 'dirty') order by u.name) into rooms
      from units u where u.room_type_id = r.id and u.property_id = b.property_id and coalesce(u.active, true) and coalesce(u.status, '') not in ('out_of_order', 'ooo')
        and not exists (select 1 from booking_rooms x join bookings xb on xb.id = x.booking_id
          where x.unit_id = u.id and coalesce(x.active, true) and xb.status not in ('cancelled', 'no_show', 'checked_out')
            and x.check_in < br.check_out and x.check_out > br.check_in);
    if rooms is null then continue; end if;
    select sum(case when coalesce(br.adults, 1) >= 2 then coalesce(price_2, price_1) else price_1 end), count(*) into np, nc from daily_rates
      where rate_plan_id = br.rate_plan_id and room_type_id = r.id and rate_date in (select (d_in + g)::date from generate_series(0, nd - 1) g);
    if np is null or nc < nd then continue; end if;
    ups := ups || jsonb_build_object('room_type_id', r.id, 'name', r.name, 'max_guests', r.max_guests, 'free_rooms', rooms, 'extra_cost', greatest(0, round(np - coalesce(br.price, 0), 2)));
  end loop;
  return jsonb_build_object('can_add', true, 'started', br.check_in <= now(),
    'check_in', to_char(br.check_in at time zone pr.timezone, 'YYYY-MM-DD HH24:MI'), 'check_out', to_char(br.check_out at time zone pr.timezone, 'YYYY-MM-DD HH24:MI'),
    'room_type', (select name from room_types where id = br.room_type_id), 'nights', nights, 'guests', br.adults,
    'early_checkin', early, 'late_checkout', late, 'services', svc, 'upgrades', ups);
end $$;

revoke all on function public.guest_extras_core(uuid, jsonb, boolean) from public, anon, authenticated;
revoke all on function public.guest_extras_options(uuid) from public, anon, authenticated;

-- check: 3 rows, all OK
select f as item, case when ok then 'OK' else 'MISSING' end as result from (values
  ('xendit_invoices.apply', exists (select 1 from information_schema.columns where table_name = 'xendit_invoices' and column_name = 'apply')),
  ('guest_extras_core', to_regprocedure('public.guest_extras_core(uuid,jsonb,boolean)') is not null),
  ('guest_extras_options', to_regprocedure('public.guest_extras_options(uuid)') is not null)) v(f, ok);
