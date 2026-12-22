-- =====================================================================
-- Guest SELF CHECK-IN (book.8hostel.com/checkin.html).
-- Saves the guest's details, ID photo, selfie and signature, and checks the guest in by itself
-- at check-in time (only when the booking is fully paid).
-- Run after staylo_checkin_fix.sql. Supabase > SQL Editor > paste ALL > Run. Safe to run again.
-- =====================================================================

alter table bookings add column if not exists self_checkin_at timestamptz;
alter table bookings add column if not exists selfie_path text;

-- the server (staylock-sync) reads and writes these for the guest
grant select, update on bookings, guests, booking_rooms to service_role;
grant insert on guests to service_role;
grant select on property_settings, properties, units, room_types to service_role;

-- every 5 minutes: guests who self checked in, whose stay has started and who have paid -> Checked in
create or replace function public.staylo_self_checkin_tick() returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update bookings b set status = 'checked_in', checked_in_at = now()
  where b.self_checkin_at is not null and b.status in ('confirmed','new')
    and coalesce(b.paid, 0) >= coalesce(b.total, 0)
    and exists (select 1 from booking_rooms r where r.booking_id = b.id and coalesce(r.active, true) and r.check_in <= now() and r.check_out > now());
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.staylo_self_checkin_tick() from public, anon, authenticated;

do $$ begin perform cron.unschedule('staylo-self-checkin'); exception when others then null; end $$;
select cron.schedule('staylo-self-checkin', '*/5 * * * *', 'select public.staylo_self_checkin_tick()');

notify pgrst, 'reload schema';
select 'ok' as staylo_self_checkin;
