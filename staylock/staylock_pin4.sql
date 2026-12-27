-- =====================================================================
-- GUEST PIN = 4 DIGITS
-- Last 4 digits of the guest's phone. No phone (or that PIN is taken) = random 4 digits.
-- Keys already made keep their PIN; only new keys get 4 digits.
-- HOW TO RUN: Supabase > SQL Editor > New query > paste ALL > Run. Safe to run again.
-- =====================================================================
create or replace function staylock_pick_pin(p_booking uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_prop uuid; v_guest uuid; v_name text; v_tel text; v_src text; v_pin text; i int := 0;
begin
  select bk.property_id, g.id, lower(trim(coalesce(g.first_name,'') || ' ' || coalesce(g.last_name,''))), regexp_replace(coalesce(g.phone,''), '\D', '', 'g'), bk.source::text
    into v_prop, v_guest, v_name, v_tel, v_src
    from bookings bk left join guests g on g.id = bk.guest_id where bk.id = p_booking;
  -- booked with us (short stay, website, front desk): the guest typed this phone, so always use it.
  -- OTA bookings only: a phone shared by guests with other names is the OTA's support line (Trip.com...), so do not use it
  if length(v_tel) >= 7 and (coalesce(v_src,'') in ('walk_in','official_site','mobile_website','front_desk','facebook','telegram') or not exists (select 1 from guests o where o.property_id = v_prop and o.id <> v_guest
        and right(regexp_replace(coalesce(o.phone,''), '\D', '', 'g'), 9) = right(v_tel, 9)
        and lower(trim(coalesce(o.first_name,'') || ' ' || coalesce(o.last_name,''))) <> v_name)) then
    v_pin := right(v_tel, 4);
  end if;
  -- the same PIN cannot be on a lock twice: also count old keys not yet removed from the lock
  while v_pin is null or v_pin in ('0000','1234') or exists (select 1 from guest_access ga where ga.property_id = v_prop and ga.pin = v_pin
        and ga.booking_id is distinct from p_booking and (ga.status in ('pending','active','failed') or ga.needs_sync)) loop
    i := i + 1; if i > 500 then raise exception 'No free 4-digit PIN'; end if;
    v_pin := lpad(floor(random() * 10000)::int::text, 4, '0');
  end loop;
  return v_pin;
end $$;
revoke execute on function staylock_pick_pin(uuid) from public, anon, authenticated;

create or replace function staylock_sync_booking(p_booking uuid)
returns int language plpgsql security definer set search_path = public as $$
declare b record; s record; v_pin text; v_live boolean; v_in boolean; v_label text; n int := 0;
begin
  select bk.id, bk.status, bk.property_id, bk.source, coalesce(bk.paid,0) as paid, coalesce(bk.total,0) as total,
         trim(coalesce(g.first_name,'') || ' ' || coalesce(g.last_name,'')) as gname
    into b from bookings bk left join guests g on g.id = bk.guest_id where bk.id = p_booking;
  if not found then return 0; end if;
  select * into s from lock_settings where property_id = b.property_id;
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
  if v_pin is null then v_pin := staylock_pick_pin(b.id); end if;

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

-- result: the last 10 bookings with a key, and why each PIN was chosen
select k.booking_no as booking, k.guest, k.last4 as phone_last4, k.pin,
       case when k.pin = k.last4 then 'Phone number'
            when length(k.tel) < 7 then 'No phone: random'
            when u.no is not null then 'Random: ' || k.last4 || ' is still on the lock for booking #' || u.no
            else 'Random: made with the old rule' end as why
  from (select distinct on (bk.id) bk.id, bk.property_id, bk.booking_no, trim(coalesce(g.first_name,'') || ' ' || coalesce(g.last_name,'')) guest,
               regexp_replace(coalesce(g.phone,''), '\D', '', 'g') tel, right(regexp_replace(coalesce(g.phone,''), '\D', '', 'g'), 4) last4, ga.pin
          from guest_access ga join bookings bk on bk.id = ga.booking_id left join guests g on g.id = bk.guest_id
         where ga.pin is not null and ga.status in ('pending','active','failed') order by bk.id) k
  left join lateral (select b2.booking_no no from guest_access g2 left join bookings b2 on b2.id = g2.booking_id
         where g2.property_id = k.property_id and g2.pin = k.last4 and g2.booking_id is distinct from k.id
           and (g2.status in ('pending','active','failed') or g2.needs_sync) limit 1) u on true
 order by k.booking_no desc limit 10;
