-- =====================================================================
-- STAYLO + STAYLOCK MERGE  (run once in Supabase > SQL Editor > Run)
-- Safe to run again. Needs staylock_setup.sql first (already done).
--
-- What it does:
--  1) StayLock tables use the same security as Staylo (organization)
--  2) Door keys are made / moved / removed AUTOMATICALLY from bookings:
--       check-in            -> key (PIN) for every door of the unit
--       room move           -> old door keys removed, new door keys made
--       dates changed       -> key valid times follow the booking
--       check-out / no-show / cancel -> keys removed
--     Works from every place that changes a booking (front desk,
--     calendar, channel import, website).
--  3) "needs_sync" marks keys that must still be sent to the real lock
--     (TTLock) - the lock sync function comes when we pair the locks.
-- =====================================================================

-- ---------- 1) security: same organization as Staylo ----------
do $$
declare t text;
begin
  foreach t in array array['gateways','locks','doors','guest_access','door_logs','lock_settings'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists %I on %I', t || '_staff', t);
    execute format('drop policy if exists %I on %I', t || '_org', t);
    execute format($p$create policy %I on %I for all
      using (exists (select 1 from properties p where p.id = %I.property_id and p.organization_id = my_org()))
      with check (exists (select 1 from properties p where p.id = %I.property_id and p.organization_id = my_org()))$p$,
      t || '_org', t, t, t);
  end loop;
end $$;

alter table door_units enable row level security;
drop policy if exists door_units_staff on door_units;
drop policy if exists door_units_org on door_units;
create policy door_units_org on door_units for all
  using (exists (select 1 from doors d join properties p on p.id = d.property_id where d.id = door_units.door_id and p.organization_id = my_org()))
  with check (exists (select 1 from doors d join properties p on p.id = d.property_id where d.id = door_units.door_id and p.organization_id = my_org()));

-- ---------- 2) extra columns ----------
alter table guest_access add column if not exists needs_sync boolean not null default true;
alter table guest_access add column if not exists booking_id uuid references bookings(id) on delete cascade;
create index if not exists guest_access_bk_idx on guest_access(booking_id);

-- ---------- 3) the key maker ----------
create or replace function staylock_sync_booking(p_booking uuid)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  b        record;
  s        record;
  v_pin    text;
  v_len    int;
  v_live   boolean;
  v_label  text;
  n        int := 0;
begin
  select bk.id, bk.status, bk.property_id,
         trim(coalesce(g.first_name,'') || ' ' || coalesce(g.last_name,'')) as gname
    into b
    from bookings bk left join guests g on g.id = bk.guest_id
   where bk.id = p_booking;
  if not found then return 0; end if;

  select * into s from lock_settings where property_id = b.property_id;
  v_len := coalesce(s.pin_length, 6);
  v_live := b.status = 'checked_in'
         or (coalesce(s.make_pin_when, 'checkin') = 'before_arrival' and b.status in ('new','confirmed'));
  v_label := nullif(b.gname, '');

  -- booking is over / not active: remove every key
  if not v_live then
    update guest_access
       set status = 'deleted', valid_to = least(valid_to, now()), needs_sync = true, updated_at = now()
     where booking_id = b.id and status in ('pending','active','failed');
    get diagnostics n = row_count;
    return n;
  end if;

  -- one PIN per booking (same for all its doors)
  select pin into v_pin from guest_access
   where booking_id = b.id and status in ('pending','active','failed') and pin is not null
   limit 1;
  if v_pin is null then
    v_pin := lpad(floor(random() * power(10, v_len))::bigint::text, v_len, '0');
  end if;

  -- keys that are no longer right (room moved, room removed): remove
  update guest_access ga
     set status = 'deleted', valid_to = least(ga.valid_to, now()), needs_sync = true, updated_at = now()
   where ga.booking_id = b.id and ga.status in ('pending','active','failed')
     and not exists (
       select 1 from booking_rooms br join door_units du on du.unit_id = br.unit_id
        where br.id = ga.booking_room_id and br.booking_id = b.id
          and coalesce(br.active, true) and du.door_id = ga.door_id);

  -- keys that are still right: follow the booking dates
  update guest_access ga
     set valid_from = least(br.check_in, ga.valid_from), valid_to = br.check_out,
         label = coalesce(v_label, ga.label), needs_sync = true, updated_at = now()
    from booking_rooms br
   where ga.booking_id = b.id and ga.booking_room_id = br.id
     and ga.status in ('pending','active','failed')
     and (ga.valid_to is distinct from br.check_out or ga.valid_from > br.check_in);

  -- new keys for doors that have none yet
  insert into guest_access (property_id, booking_id, booking_room_id, door_id, label, kind, pin,
                            valid_from, valid_to, status, needs_sync)
  select b.property_id, b.id, br.id, du.door_id, coalesce(v_label, 'Guest'), 'pin', v_pin,
         least(br.check_in, now()), br.check_out, 'pending', true
    from booking_rooms br
    join door_units du on du.unit_id = br.unit_id
   where br.booking_id = b.id and coalesce(br.active, true) and br.check_out > now()
     and not exists (select 1 from guest_access ga
                      where ga.booking_room_id = br.id and ga.door_id = du.door_id
                        and ga.status in ('pending','active','failed'));
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------- 4) automatic triggers ----------
create or replace function staylock_trg_bookings() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform staylock_sync_booking(new.id);
  return null;
end $$;

drop trigger if exists staylock_bookings_status on bookings;
create trigger staylock_bookings_status
  after update of status on bookings
  for each row when (old.status is distinct from new.status)
  execute function staylock_trg_bookings();

create or replace function staylock_trg_booking_rooms() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    perform staylock_sync_booking(old.booking_id);
  else
    perform staylock_sync_booking(new.booking_id);
    if tg_op = 'UPDATE' and old.booking_id is distinct from new.booking_id then
      perform staylock_sync_booking(old.booking_id);
    end if;
  end if;
  return null;
end $$;

drop trigger if exists staylock_booking_rooms_chg on booking_rooms;
create trigger staylock_booking_rooms_chg
  after insert or delete or update of unit_id, check_in, check_out, active, booking_id on booking_rooms
  for each row execute function staylock_trg_booking_rooms();

-- when a door's beds change (Doors page), fix keys of guests staying now
create or replace function staylock_trg_door_units() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record; v_unit uuid;
begin
  v_unit := case when tg_op = 'DELETE' then old.unit_id else new.unit_id end;
  for r in select distinct br.booking_id from booking_rooms br join bookings bk on bk.id = br.booking_id
            where br.unit_id = v_unit and coalesce(br.active, true) and br.check_out > now()
              and bk.status in ('new','confirmed','checked_in') loop
    perform staylock_sync_booking(r.booking_id);
  end loop;
  return null;
end $$;

drop trigger if exists staylock_door_units_chg on door_units;
create trigger staylock_door_units_chg
  after insert or delete on door_units
  for each row execute function staylock_trg_door_units();

-- ---------- 5) button "Make keys again" for staff ----------
create or replace function staylock_resync(p_booking uuid)
returns int language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from bookings bk join properties p on p.id = bk.property_id
                  where bk.id = p_booking and p.organization_id = my_org()) then
    raise exception 'Booking not found';
  end if;
  return staylock_sync_booking(p_booking);
end $$;
grant execute on function staylock_resync(uuid) to authenticated;
revoke execute on function staylock_sync_booking(uuid) from public, anon, authenticated;

-- ---------- 6) guests already checked in right now get keys ----------
select staylock_sync_booking(id) from bookings where status = 'checked_in';
