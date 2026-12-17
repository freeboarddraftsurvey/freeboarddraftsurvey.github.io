-- =====================================================================
-- CUSTOM STAY: staff books any start + end time (day, hour, minute)
-- Used by Staylo > Front desk > "+ Custom stay". Works with auto
-- check-in/out, cleaning and the door key (key starts at the start time).
-- HOW TO RUN: Supabase > SQL Editor > New query > paste ALL > Run.
-- =====================================================================

create or replace function staff_custom_stay(p_unit uuid, p_from timestamptz, p_to timestamptz,
  p_first text, p_last text, p_email text, p_phone text, p_total numeric, p_paid boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare un units; pr properties; rp rate_plans; g uuid; b uuid; bno bigint; gap int; hrs numeric;
begin
  select * into un from units where id = p_unit;
  if un.id is null then raise exception 'Room not found'; end if;
  select * into pr from properties where id = un.property_id;
  if pr.organization_id is distinct from my_org() then raise exception 'Not allowed'; end if;
  if p_from is null or p_to is null or p_to <= p_from then raise exception 'The end must be after the start'; end if;
  if p_to - p_from > interval '30 days' then raise exception 'Too long for a custom stay (max 30 days)'; end if;
  if p_to < now() then raise exception 'This time is already over'; end if;
  if coalesce(trim(p_first), '') = '' then raise exception 'Type the guest name'; end if;
  gap := coalesce(pr.clean_gap_minutes, 60);
  if exists (select 1 from booking_rooms o join bookings ob on ob.id = o.booking_id
              where o.unit_id = p_unit and coalesce(o.active, true)
                and ob.status not in ('cancelled','no_show','checked_out')
                and o.check_in < p_to + make_interval(mins => gap)
                and o.check_out + make_interval(mins => gap) > p_from) then
    raise exception 'This room is booked at that time (or within the % minute cleaning gap)', gap;
  end if;
  -- the short time plan closest to this length (needed for auto check-in/out)
  hrs := extract(epoch from (p_to - p_from)) / 3600;
  select * into rp from rate_plans where property_id = pr.id and active and stay_type = 'hourly'
   order by abs(coalesce(duration_hours, 0) - hrs) limit 1;
  if rp.id is null then
    select * into rp from rate_plans where property_id = pr.id and active limit 1;
  end if;
  if rp.id is null then raise exception 'Make at least one rate plan first'; end if;
  insert into guests(property_id, first_name, last_name, email, phone)
    values (pr.id, trim(p_first), trim(coalesce(p_last, '')), nullif(lower(trim(coalesce(p_email, ''))), ''), nullif(trim(coalesce(p_phone, '')), ''))
    returning id into g;
  insert into bookings(property_id, guest_id, status, source, currency, total, paid, notes)
    values (pr.id, g, case when p_paid then 'confirmed' else 'new' end, 'walk_in',  -- unpaid: key waits for payment
            pr.currency, coalesce(p_total, 0), 0,
            'Custom stay ' || to_char(p_from at time zone 'Asia/Manila', 'Mon DD HH24:MI') || ' to ' || to_char(p_to at time zone 'Asia/Manila', 'Mon DD HH24:MI'))
    returning id, booking_no into b, bno;
  insert into booking_rooms(booking_id, property_id, room_type_id, unit_id, rate_plan_id, check_in, check_out, adults, price)
    values (b, pr.id, un.room_type_id, p_unit, rp.id, p_from, p_to, 1, coalesce(p_total, 0));
  if p_paid and coalesce(p_total, 0) > 0 then
    insert into payments(booking_id, property_id, amount, method, status) values (b, pr.id, p_total, 'cash', 'paid');
    update bookings set paid = p_total where id = b;   -- paid in full: the door key is made now
  end if;
  return jsonb_build_object('booking_id', b, 'booking_no', bno);
exception when exclusion_violation then
  raise exception 'This room is booked at that time';
end $$;
grant execute on function staff_custom_stay(uuid, timestamptz, timestamptz, text, text, text, text, numeric, boolean) to authenticated;
