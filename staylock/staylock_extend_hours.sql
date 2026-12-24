-- Extend by hours from the front desk chat (guest-ai).
-- The booking engine leaves a 60-minute cleaning gap after every stay, so the guest's OWN room looked
-- "not free" right after their check-out. For an extension by the same guest no cleaning is needed:
-- this keeps the same room/bed when nobody else needs it (cleaning gap kept before the NEXT guest).
-- Only the server (service role) can run it. Safe to run more than once.
create or replace function public.guest_extend_hours(p_booking_no text, p_room_type uuid, p_plan uuid, p_start timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare ob bookings; pr properties; rp rate_plans; last record; u uuid; b uuid; bno bigint; t_in timestamptz; t_out timestamptz; off jsonb; gap interval;
begin
  select * into ob from bookings where booking_no::text = trim(p_booking_no) and status not in ('cancelled', 'no_show') limit 1;
  if ob.id is null then raise exception 'Booking not found'; end if;
  select * into pr from properties where id = ob.property_id;
  select * into rp from rate_plans where id = p_plan and property_id = ob.property_id and active and stay_type = 'hourly';
  if rp.id is null then raise exception 'This short time rate is not available'; end if;
  select br.unit_id, br.room_type_id, br.adults, br.check_out into last
    from booking_rooms br where br.booking_id = ob.id and coalesce(br.active, true) and br.unit_id is not null
    order by br.check_out desc limit 1;
  t_in := greatest(coalesce(p_start, now()), now() - interval '5 minutes');
  if t_in > now() + interval '48 hours' then raise exception 'Choose a start time within the next 2 days'; end if;
  t_out := t_in + make_interval(hours => rp.duration_hours);
  off := short_offer(ob.property_id, p_room_type, rp.id, t_in, coalesce(last.adults, 1), null, null);
  if off is null then raise exception 'No price set for this time'; end if;
  gap := make_interval(mins => coalesce(pr.clean_gap_minutes, 60));
  -- same room/bed: free if no other active booking overlaps (keep the cleaning gap before the next guest)
  if last.unit_id is not null and last.room_type_id = p_room_type and not exists (
      select 1 from booking_rooms x join bookings y on y.id = x.booking_id
      where x.unit_id = last.unit_id and coalesce(x.active, true) and x.booking_id <> ob.id
        and y.status not in ('cancelled', 'no_show')
        and x.check_in < t_out + gap and x.check_out > t_in) then
    u := last.unit_id;
  else
    select id into u from available_units(p_room_type, t_in, t_out) order by name limit 1;
  end if;
  if u is null then raise exception 'Sorry, no room free for this time'; end if;
  insert into bookings(property_id, guest_id, status, source, currency, total, notes)
    values (ob.property_id, ob.guest_id, 'new', 'walk_in', pr.currency, (off->>'total')::numeric,
            'EXTEND #' || ob.booking_no || ' | +' || rp.duration_hours || 'h added by the front desk chat for the guest')
    returning id, booking_no into b, bno;
  insert into booking_rooms(booking_id, property_id, room_type_id, unit_id, rate_plan_id, check_in, check_out, adults, price)
    values (b, ob.property_id, p_room_type, u, rp.id, t_in, t_out, coalesce(last.adults, 1), (off->>'total')::numeric);
  return jsonb_build_object('booking_id', b, 'booking_no', bno, 'total', (off->>'total')::numeric, 'currency', pr.currency,
    'check_in', t_in, 'check_out', t_out, 'same_room', u = last.unit_id);
exception when exclusion_violation then raise exception 'Sorry, this room was just taken. Please try again.';
end $$;
revoke all on function public.guest_extend_hours(text, uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.guest_extend_hours(text, uuid, uuid, timestamptz) to service_role;
