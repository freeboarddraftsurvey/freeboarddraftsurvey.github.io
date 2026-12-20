-- Staylo "Manage my booking" (links in the confirmation email): change dates, change room,
-- change contact details, cancel. The email link carries a hidden access code; typed in, the guest uses booking number + booking email.
-- Run once in Supabase > SQL Editor. Safe to run again.
-- Rules: only new/confirmed bookings, before check-in, one room per booking.
--        If the new price is higher the guest pays the difference at the hostel.
--        If it is lower the guest keeps the price already agreed (no refund).
--        Door keys follow by themselves (the StayLock trigger on booking_rooms).

alter table bookings add column if not exists access_code text;
update bookings set access_code = upper(substr(md5(random()::text || id::text), 1, 8)) where access_code is null;
alter table bookings alter column access_code set default upper(substr(md5(random()::text), 1, 8));

-- the booking, if number + code match
create or replace function public.manage_find(p_no text, p_code text)
returns bookings language sql stable security definer set search_path = public as $$
  -- the link in the email carries the hidden access code; a guest typing it in uses the booking email instead
  select b.* from bookings b left join guests g on g.id = b.guest_id
  where b.booking_no::text = trim(coalesce(p_no, '')) and coalesce(trim(p_code), '') <> ''
    and (upper(b.access_code) = upper(trim(p_code)) or (position('@' in p_code) > 0 and lower(g.email) = lower(trim(p_code))))
  limit 1
$$;
revoke execute on function public.manage_find(text, text) from public, anon, authenticated;

-- cancellation fee if the guest cancels now
create or replace function public.manage_fee(b bookings)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare br record; cp cancellation_policies; st jsonb; t jsonb; hrs numeric; first numeric; fee numeric := 0; txt text;
begin
  select * into br from booking_rooms where booking_id = b.id order by check_in limit 1;
  select c.* into cp from rate_plans rp join cancellation_policies c on c.id = rp.cancellation_policy_id where rp.id = br.rate_plan_id;
  select settings into st from property_settings where property_id = b.property_id;
  hrs := extract(epoch from (br.check_in - now())) / 3600;
  select coalesce((select amount from booking_room_prices where booking_room_id = br.id order by price_date limit 1), br.price) into first;
  if cp.id is null then return jsonb_build_object('fee', 0, 'text', 'Free cancellation.', 'name', null); end if;
  t := (select x from jsonb_array_elements(coalesce(st->'cx_rules'->(cp.id::text)->'terms', '[]')) x where x->>'bef' in ('less', 'any') limit 1);
  if t is null then
    t := case when cp.free_until_hours_before is null then jsonb_build_object('bef', 'any', 'pen', 'percent', 'val', 100)
              else jsonb_build_object('bef', 'less', 'n', cp.free_until_hours_before, 'unit', 'hours', 'pen', case when coalesce(cp.penalty_percent, 100) >= 100 then 'first_night' else 'percent' end, 'val', coalesce(cp.penalty_percent, 100)) end;
  end if;
  if t->>'bef' = 'any' or hrs < (coalesce((t->>'n')::numeric, 0) * case when t->>'unit' = 'days' then 24 else 1 end) then
    fee := case t->>'pen' when 'first_night' then first when 'percent' then round(b.total * coalesce((t->>'val')::numeric, 100) / 100, 2)
                          when 'fixed' then coalesce((t->>'val')::numeric, 0) else 0 end;
  end if;
  fee := least(greatest(fee, 0), b.total);
  return jsonb_build_object('fee', fee, 'name', cp.name, 'text', coalesce(cp.description, cp.name));
end $$;
revoke execute on function public.manage_fee(bookings) from public, anon, authenticated;

-- what the guest sees on the manage page
create or replace function public.manage_get(p_no text, p_code text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare b bookings; br record; g guests; can boolean; n int;
begin
  b := manage_find(p_no, p_code); if b.id is null then return null; end if;
  select r.*, rt.name rt_name, rp.name rp_name into br from booking_rooms r left join room_types rt on rt.id = r.room_type_id left join rate_plans rp on rp.id = r.rate_plan_id
    where r.booking_id = b.id order by r.check_in limit 1;
  select * into g from guests where id = b.guest_id;
  select count(*) into n from booking_rooms where booking_id = b.id and coalesce(active, true);
  can := b.status in ('new', 'confirmed') and br.check_in > now() + interval '2 hours' and n = 1;
  return jsonb_build_object('booking_no', b.booking_no, 'status', b.status, 'can_change', can,
    'why', case when b.status = 'cancelled' then 'This booking is cancelled.' when b.status not in ('new', 'confirmed') then 'This stay has started or ended.'
                when br.check_in <= now() + interval '2 hours' then 'Check-in is too close to change online. Please message us.' when n <> 1 then 'Bookings with more than one room are changed by our team.' end,
    'check_in', br.check_in, 'check_out', br.check_out, 'nights', greatest(1, (br.check_out::date - br.check_in::date)), 'adults', br.adults,
    'room_type_id', br.room_type_id, 'room', br.rt_name, 'plan', br.rp_name, 'total', b.total, 'paid', b.paid, 'room_price', br.price,
    'guest', jsonb_build_object('first', g.first_name, 'last', g.last_name, 'email', g.email, 'phone', g.phone),
    'cancel', manage_fee(b));
end $$;

-- prices for new dates and/or another room type (own room counted as free)
create or replace function public.manage_quote(p_no text, p_code text, p_in date, p_nights int)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare b bookings; br record; g guests; q jsonb; out jsonb := '[]'; rm jsonb; pl jsonb; newp numeric;
begin
  b := manage_find(p_no, p_code); if b.id is null then raise exception 'Booking not found'; end if;
  select * into br from booking_rooms where booking_id = b.id order by check_in limit 1;
  select * into g from guests where id = b.guest_id;
  begin  -- look with this booking's room set free, then undo
    update booking_rooms set active = false where booking_id = b.id;
    q := public_quote(b.property_id, p_in, p_nights, br.adults, b.promo_code, g.email, false);
    raise exception 'manage_peek';
  exception when raise_exception then null;
  end;
  for rm in select * from jsonb_array_elements(coalesce(q->'rooms', '[]')) loop
    pl := coalesce((select x from jsonb_array_elements(rm->'plans') x where x->>'id' = br.rate_plan_id::text),
                   (select x from jsonb_array_elements(rm->'plans') x order by (x->>'total')::numeric limit 1));
    newp := (pl->>'total')::numeric;
    out := out || jsonb_build_object('room_type_id', rm->>'room_type_id', 'name', rm->>'name', 'plan', pl->>'name', 'plan_id', pl->>'id',
      'new_price', newp, 'pay_more', greatest(0, newp - coalesce(br.price, 0)), 'current', (rm->>'room_type_id') = br.room_type_id::text);
  end loop;
  return jsonb_build_object('rooms', out, 'old_price', br.price);
end $$;

-- apply the change
create or replace function public.manage_change(p_no text, p_code text, p_in date, p_nights int, p_room_type uuid)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare b bookings; info jsonb; br record; g guests; pr properties; q jsonb; rm jsonb; pl jsonb; u uuid; t_in timestamptz; t_out timestamptz; newp numeric; keep numeric; more numeric;
begin
  b := manage_find(p_no, p_code); if b.id is null then raise exception 'Booking not found'; end if;
  info := manage_get(p_no, p_code); if not (info->>'can_change')::boolean then raise exception '%', info->>'why'; end if;
  if p_nights < 1 or p_nights > 30 or p_in < current_date then raise exception 'Please choose valid dates.'; end if;
  select * into br from booking_rooms where booking_id = b.id order by check_in limit 1;
  select * into g from guests where id = b.guest_id; select * into pr from properties where id = b.property_id;
  update booking_rooms set active = false where booking_id = b.id;
  q := public_quote(b.property_id, p_in, p_nights, br.adults, b.promo_code, g.email, false);
  select x into rm from jsonb_array_elements(coalesce(q->'rooms', '[]')) x where x->>'room_type_id' = p_room_type::text;
  if rm is null then raise exception 'Sorry, that room is not free for those dates.'; end if;
  pl := coalesce((select x from jsonb_array_elements(rm->'plans') x where x->>'id' = br.rate_plan_id::text),
                 (select x from jsonb_array_elements(rm->'plans') x order by (x->>'total')::numeric limit 1));
  newp := (pl->>'total')::numeric; keep := greatest(newp, coalesce(br.price, 0)); more := keep - coalesce(br.price, 0);
  t_in := (p_in + pr.default_check_in) at time zone pr.timezone; t_out := ((p_in + p_nights) + pr.default_check_out) at time zone pr.timezone;
  select id into u from available_units(p_room_type, t_in, t_out) where id = br.unit_id;           -- same bed if free
  if u is null then select id into u from available_units(p_room_type, t_in, t_out) order by name limit 1; end if;
  if u is null then raise exception 'Sorry, that room is not free for those dates.'; end if;
  update booking_rooms set room_type_id = p_room_type, rate_plan_id = (pl->>'id')::uuid, unit_id = u, check_in = t_in, check_out = t_out, price = keep, active = true where id = br.id;
  delete from booking_room_prices where booking_room_id = br.id;
  insert into booking_room_prices(booking_room_id, price_date, amount)
  select br.id, e.rate_date, round((case when br.adults >= 2 then coalesce(e.price_2, e.price_1) else e.price_1 end) * keep / nullif((pl->>'base')::numeric, 0), 2)
  from effective_rates e where e.rate_plan_id = (pl->>'id')::uuid and e.room_type_id = p_room_type and e.rate_date >= p_in and e.rate_date < p_in + p_nights;
  update bookings set total = total + more,
    notes = concat_ws(' | ', notes, 'Changed online by guest on ' || to_char(now() at time zone pr.timezone, 'DD Mon HH24:MI') || ': ' || to_char(p_in, 'DD Mon') || ', ' || p_nights || ' night(s), ' || (rm->>'name') || case when more > 0 then ', +' || more || ' to pay' else '' end)
    where id = b.id;
  return jsonb_build_object('ok', true, 'pay_more', more, 'total', b.total + more, 'room', rm->>'name');
exception when exclusion_violation then raise exception 'Sorry, that room was just taken. Please try other dates.';
end $$;

-- contact details
create or replace function public.manage_contact(p_no text, p_code text, p_first text, p_last text, p_email text, p_phone text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare b bookings;
begin
  b := manage_find(p_no, p_code); if b.id is null then raise exception 'Booking not found'; end if;
  if coalesce(trim(p_first), '') = '' or trim(coalesce(p_email, '')) !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or coalesce(trim(p_phone), '') = '' then raise exception 'Please fill in name, a valid email and phone.'; end if;
  update guests set first_name = left(trim(p_first), 80), last_name = left(trim(coalesce(p_last, '')), 80), email = left(trim(p_email), 120), phone = left(trim(p_phone), 40) where id = b.guest_id;
  return jsonb_build_object('ok', true);
end $$;

-- cancel
create or replace function public.manage_cancel(p_no text, p_code text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare b bookings; f jsonb;
begin
  b := manage_find(p_no, p_code); if b.id is null then raise exception 'Booking not found'; end if;
  if b.status not in ('new', 'confirmed') then raise exception 'This booking can no longer be cancelled online.'; end if;
  f := manage_fee(b);
  update bookings set status = 'cancelled',
    notes = concat_ws(' | ', notes, 'Cancelled online by guest on ' || to_char(now() at time zone 'Asia/Manila', 'DD Mon HH24:MI') || ', fee ' || (f->>'fee'))
    where id = b.id;
  return jsonb_build_object('ok', true, 'fee', f->'fee', 'paid', b.paid);
end $$;

grant execute on function public.manage_get(text, text) to anon, authenticated;
grant execute on function public.manage_quote(text, text, date, int) to anon, authenticated;
grant execute on function public.manage_change(text, text, date, int, uuid) to anon, authenticated;
grant execute on function public.manage_contact(text, text, text, text, text, text) to anon, authenticated;
grant execute on function public.manage_cancel(text, text) to anon, authenticated;

-- check: select booking_no, access_code from bookings order by booking_no desc limit 5;
