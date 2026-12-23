-- Staylo: guests add extra services, early check-in or late check-out to their booking (Manage booking page)
-- Prices come from the same places as the booking page (services table, check-in rules). Door code follows the new times.
-- Safe to run more than once. At the end it shows 2 rows: OK.

-- what the guest can still add
create or replace function public.manage_extras_info(p_no text, p_code text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare b bookings; br record; pr properties; ex jsonb;
begin
  b := manage_find(p_no, p_code); if b.id is null then return null; end if;
  select * into br from booking_rooms where booking_id = b.id and coalesce(active, true) order by check_in limit 1;
  select * into pr from properties where id = b.property_id;
  select coalesce(jsonb_agg(jsonb_build_object('d', description, 'a', amount)), '[]') into ex from booking_services where booking_id = b.id;
  return jsonb_build_object('booking_id', b.id, 'property_id', b.property_id, 'status', b.status,
    'can_add', b.status in ('new', 'confirmed', 'checked_in') and br.check_out > now(),
    'why', case when b.status = 'cancelled' then 'This booking is cancelled.' when br.check_out <= now() or b.status not in ('new', 'confirmed', 'checked_in') then 'This stay has ended.' end,
    'started', br.check_in <= now(), 'check_in', br.check_in, 'check_out', br.check_out,
    'nights', greatest(1, (br.check_out at time zone pr.timezone)::date - (br.check_in at time zone pr.timezone)::date), 'adults', br.adults,
    'room_type_id', br.room_type_id, 'room_price', br.price,
    'has_early', exists (select 1 from booking_services where booking_id = b.id and description like 'Early check-in%'),
    'has_late',  exists (select 1 from booking_services where booking_id = b.id and description like 'Late check-out%'),
    'extras', ex, 'total', b.total, 'paid', coalesce(b.paid, 0), 'due', greatest(0, b.total - coalesce(b.paid, 0)));
end $$;

-- add them: { "svc": [{ "id": "...", "q": 1 }], "early": "11:00", "late": "17:00" }
create or replace function public.manage_extras_add(p_no text, p_code text, p_extras jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare b bookings; br record; pr properties; st jsonb; rul jsonb; rid uuid; night numeric; nights int; it jsonb; qn int; mul int; sv record;
        emin int; lmin int; eb jsonb; lb jsonb; e_amt numeric := 0; l_amt numeric := 0; ext numeric := 0; t_in timestamptz; t_out timestamptz; d_in date; d_out date; txt text := '';
begin
  b := manage_find(p_no, p_code); if b.id is null then raise exception 'Booking not found'; end if;
  select * into br from booking_rooms where booking_id = b.id and coalesce(active, true) order by check_in limit 1;
  select * into pr from properties where id = b.property_id;
  if b.status not in ('new', 'confirmed', 'checked_in') or br.check_out <= now() then raise exception 'Extras cannot be added to this booking any more. Please message us.'; end if;
  select coalesce(settings, '{}') into st from property_settings where property_id = b.property_id; st := coalesce(st, '{}');
  d_in := (br.check_in at time zone pr.timezone)::date; d_out := (br.check_out at time zone pr.timezone)::date;
  nights := greatest(1, d_out - d_in); night := coalesce(br.price, 0) / nights;
  t_in := br.check_in; t_out := br.check_out;

  -- early check-in / late check-out: the rule of this rate plan, else the main rule (same as the booking page)
  select checkin_rule_id into rid from rate_plans where id = br.rate_plan_id;
  rul := st->'ci_rules'->(coalesce(rid::text, st->>'ci_main', ''));
  if rul is null and rid is not null then rul := st->'ci_rules'->(st->>'ci_main'); end if;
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
  end if;
  -- the longer stay must be free in the same room (the door code follows by itself)
  if t_in <> br.check_in or t_out <> br.check_out then
    update booking_rooms set check_in = t_in, check_out = t_out where id = br.id;
  end if;

  -- extra services: price from the services table
  for it in select * from jsonb_array_elements(coalesce(p_extras->'svc', '[]')) loop
    qn := least(greatest(coalesce((it->>'q')::int, 0), 0), 50);
    if qn < 1 then continue; end if;
    select id, name, price into sv from services where id::text = it->>'id' and property_id = b.property_id and active;
    if sv.id is null or coalesce(sv.price, 0) <= 0 then continue; end if;
    mul := case coalesce(st->'svc_meta'->(sv.id::text)->>'charge', '')
             when 'room_night' then nights when 'guest_night' then nights * br.adults when 'guest' then br.adults else 1 end;
    insert into booking_services(booking_id, property_id, service_id, description, quantity, amount)
    values (b.id, b.property_id, sv.id, sv.name, qn * mul, round(sv.price * qn * mul, 2));
    ext := ext + round(sv.price * qn * mul, 2); txt := concat_ws(', ', nullif(txt, ''), sv.name || ' ×' || qn);
  end loop;
  if emin is not null then
    insert into booking_services(booking_id, property_id, service_id, description, quantity, amount) values (b.id, b.property_id, null, 'Early check-in from ' || (p_extras->>'early'), 1, e_amt);
    ext := ext + e_amt; txt := concat_ws(', ', nullif(txt, ''), 'early check-in ' || (p_extras->>'early'));
  end if;
  if lmin is not null then
    insert into booking_services(booking_id, property_id, service_id, description, quantity, amount) values (b.id, b.property_id, null, 'Late check-out until ' || (p_extras->>'late'), 1, l_amt);
    ext := ext + l_amt; txt := concat_ws(', ', nullif(txt, ''), 'late check-out ' || (p_extras->>'late'));
  end if;
  if txt = '' then raise exception 'Please choose something to add.'; end if;

  update bookings set total = total + ext, prepay_due = case when prepay_due is not null then prepay_due + ext end,
    notes = concat_ws(' | ', notes, 'Added online by guest on ' || to_char(now() at time zone pr.timezone, 'DD Mon HH24:MI') || ': ' || txt || case when ext > 0 then ' (+' || ext || ')' else '' end)
    where id = b.id;
  return jsonb_build_object('ok', true, 'added', ext, 'booking_id', b.id, 'total', b.total + ext, 'due', greatest(0, b.total + ext - coalesce(b.paid, 0)));
exception when exclusion_violation then raise exception 'Sorry, the room is not free for that time. Please choose another time.';
end $$;

grant execute on function public.manage_extras_info(text, text) to anon, authenticated;
grant execute on function public.manage_extras_add(text, text, jsonb) to anon, authenticated;

-- check: 2 rows, both OK
select f as item, case when to_regprocedure(f) is not null then 'OK' else 'MISSING' end as result
from unnest(array['public.manage_extras_info(text,text)', 'public.manage_extras_add(text,text,jsonb)']) f;
