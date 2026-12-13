-- =====================================================================
-- Door key as soon as the booking is CONFIRMED or PAID
-- The key is sent right away, but it only opens the door from the
-- check-in date and time until the check-out time.
-- Early check-in by the front desk: the key starts working right away.
-- Run ALL in Supabase > SQL Editor > Run. Safe to run again.
-- =====================================================================
create or replace function staylock_sync_booking(p_booking uuid)
returns int language plpgsql security definer set search_path = public as $$
declare b record; s record; v_pin text; v_len int; v_live boolean; v_in boolean; v_label text; n int := 0;
begin
  select bk.id, bk.status, bk.property_id, bk.source, coalesce(bk.paid,0) as paid, coalesce(bk.total,0) as total,
         trim(coalesce(g.first_name,'') || ' ' || coalesce(g.last_name,'')) as gname
    into b from bookings bk left join guests g on g.id = bk.guest_id where bk.id = p_booking;
  if not found then return 0; end if;
  select * into s from lock_settings where property_id = b.property_id;
  v_len := coalesce(s.pin_length, 6);
  v_in := b.status = 'checked_in';
  v_live := v_in
         or (b.status = 'confirmed')
         or (b.status = 'new' and b.total > 0 and b.paid >= b.total)
         or (coalesce(s.make_pin_when, 'checkin') = 'before_arrival' and b.status in ('new','confirmed'));
  v_label := nullif(b.gname, '');

  -- booking over / cancelled / no-show / not paid: remove keys
  if not v_live then
    update guest_access set status = 'deleted', valid_to = least(valid_to, now()), needs_sync = true, last_error = null, updated_at = now()
     where booking_id = b.id and status in ('pending','active','failed');
    get diagnostics n = row_count; return n;
  end if;

  select pin into v_pin from guest_access where booking_id = b.id and status in ('pending','active','failed') and pin is not null limit 1;
  if v_pin is null then v_pin := lpad(floor(random() * power(10, v_len))::bigint::text, v_len, '0'); end if;

  -- room moved / door no longer linked: remove that key
  update guest_access ga set status = 'deleted', valid_to = least(ga.valid_to, now()), needs_sync = true, last_error = null, updated_at = now()
   where ga.booking_id = b.id and ga.status in ('pending','active','failed')
     and not exists (select 1 from booking_rooms br join door_units du on du.unit_id = br.unit_id
                      where br.id = ga.booking_room_id and br.booking_id = b.id and coalesce(br.active, true) and du.door_id = ga.door_id);

  -- keys follow the booking times (checked in early = works from now)
  update guest_access ga
     set valid_from = case when v_in then least(br.check_in, now(), ga.valid_from) else br.check_in end,
         valid_to = br.check_out, label = coalesce(v_label, ga.label), needs_sync = true, last_error = null, updated_at = now()
    from booking_rooms br
   where ga.booking_id = b.id and ga.booking_room_id = br.id and ga.status in ('pending','active','failed')
     and (ga.valid_to is distinct from br.check_out
          or ga.valid_from is distinct from (case when v_in then least(br.check_in, now(), ga.valid_from) else br.check_in end));

  -- new keys: from check-in time (or now if already checked in)
  insert into guest_access (property_id, booking_id, booking_room_id, door_id, label, kind, pin, valid_from, valid_to, status, needs_sync)
  select b.property_id, b.id, br.id, du.door_id, coalesce(v_label, 'Guest'), 'pin', v_pin,
         case when v_in then least(br.check_in, now()) else br.check_in end, br.check_out, 'pending', true
    from booking_rooms br join door_units du on du.unit_id = br.unit_id
   where br.booking_id = b.id and coalesce(br.active, true) and br.check_out > now()
     and not exists (select 1 from guest_access ga where ga.booking_room_id = br.id and ga.door_id = du.door_id
                       and ga.status in ('pending','active','failed'));
  get diagnostics n = row_count; return n;
end $$;
revoke execute on function staylock_sync_booking(uuid) from public, anon, authenticated;

-- give keys now to bookings that are already confirmed or paid and still to come
select count(staylock_sync_booking(id)) as bookings_checked
  from bookings
 where status in ('new','confirmed','checked_in')
   and exists (select 1 from booking_rooms br where br.booking_id = bookings.id and br.check_out > now());
