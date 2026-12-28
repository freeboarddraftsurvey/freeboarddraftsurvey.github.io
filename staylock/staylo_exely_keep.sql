-- =====================================================================
-- Staylo: a room, date or price changed by staff in Staylo is no longer undone by the Exely copy.
-- (Before: the copy ran every 5 minutes and put an upgraded guest back to the old room type, so the door key was lost.)
-- Supabase > SQL Editor > paste ALL > Run, then deploy the new exely-import. Safe to run again. No booking is moved or deleted.
-- =====================================================================
alter table public.booking_rooms add column if not exists ex_sig text;
alter table public.bookings add column if not exists ex_money text;

-- guests here now or coming, copied from Exely: keep the room they have in Staylo now
update public.booking_rooms br set ex_sig = 'keep'
  from public.bookings b
 where b.id = br.booking_id and b.import_ref like 'exely:%' and b.status in ('new', 'confirmed', 'checked_in')
   and br.active and br.unit_id is not null and br.ex_sig is null and br.check_out > now();

-- make a missing key now, where the guest has a room and a door
select count(public.staylock_sync_booking(b.id)) as bookings_checked
  from public.bookings b
 where b.status = 'checked_in' and exists (select 1 from public.booking_rooms r where r.booking_id = b.id and r.active and r.check_out > now())
   and not exists (select 1 from public.guest_access g where g.booking_id = b.id and g.status in ('pending', 'active', 'failed'));

notify pgrst, 'reload schema';

-- RESULT: guests checked in now without a key, and why
select b.booking_no as booking, trim(coalesce(g.first_name, '') || ' ' || coalesce(g.last_name, '')) as guest,
       coalesce(u.name, 'NO ROOM') as room_now,
       case when r.id is null or r.unit_id is null then 'This booking has no room: tap Move room or Upgrade and choose it again'
            when r.check_out <= now() then 'Check-out time passed: tap Extend or Check-out'
            when not exists (select 1 from public.door_units d where d.unit_id = r.unit_id) then 'This bed is not ticked for a door: Smart locks > Doors'
            else 'Other: send a screenshot' end as why,
       to_char(r.check_out at time zone 'Asia/Manila', 'DD Mon HH24:MI') as check_out,
       (select string_agg(to_char(l.at at time zone 'Asia/Manila', 'HH24:MI') || ' ' || coalesce(l.who, '?') || ': ' || split_part(l.info, ' · ', 2), '  >  ' order by l.at)
          from public.activity_log l where l.booking_id = b.id and l.action = 'Room changed') as room_history
  from public.bookings b
  left join public.guests g on g.id = b.guest_id
  left join public.booking_rooms r on r.booking_id = b.id and r.active
  left join public.units u on u.id = r.unit_id
 where b.status = 'checked_in' and not exists (select 1 from public.guest_access a where a.booking_id = b.id and a.status in ('pending', 'active', 'failed'))
 order by b.booking_no desc limit 30;
