-- Early check-out frees the room right away (Staylo)
-- 1. When a booking is Checked out BEFORE its end time, the stay now ends at the real check-out time,
--    so the room can be sold again (website, QR short stay, front desk). The door key stops too.
--    The planned end is kept in booking_rooms.planned_check_out. The price is NOT changed.
--    If the check-out was a mistake (status set back), the planned end comes back.
-- 2. Cleaning gap: after a check-out the room waits the cleaning gap (60 min) — but as soon as
--    Housekeeping marks the room Clean (or Inspected), it is free at once.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.

alter table booking_rooms add column if not exists planned_check_out timestamptz;

create or replace function staylo_trg_early_out() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'checked_out' and old.status is distinct from 'checked_out' then
    update booking_rooms set planned_check_out = coalesce(planned_check_out, check_out),
                             check_out = greatest(check_in + interval '1 minute', now())
     where booking_id = new.id and active and check_out > now() + interval '5 minutes';
  elsif old.status = 'checked_out' and new.status in ('checked_in', 'confirmed', 'new') then
    update booking_rooms set check_out = planned_check_out, planned_check_out = null
     where booking_id = new.id and planned_check_out is not null and planned_check_out > check_out;
  end if;
  -- if "stay" is a plain column (not computed from check_in/check_out), keep it in step
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'booking_rooms'
             and column_name = 'stay' and is_generated = 'NEVER') then
    execute 'update booking_rooms set stay = tstzrange(check_in, check_out, ''[)'') where booking_id = $1 and stay is distinct from tstzrange(check_in, check_out, ''[)'')' using new.id;
  end if;
  return new;
end $$;
drop trigger if exists staylo_early_out on bookings;
create trigger staylo_early_out after update of status on bookings for each row execute function staylo_trg_early_out();

-- same as before (time overlap + cleaning gap + maintenance), but no gap after a finished stay once the room is Clean
create or replace function public.available_units(p_room_type uuid, p_from timestamp with time zone, p_to timestamp with time zone)
 returns setof units
 language sql
 stable
as $function$
  select u.* from units u
  left join properties pr on pr.id = u.property_id
  where u.room_type_id = p_room_type and u.active and u.status <> 'out_of_order'
    and not exists (
      select 1 from booking_rooms b join bookings bk on bk.id = b.booking_id
      where b.unit_id = u.id and b.active
        and b.stay && tstzrange(
              p_from - case when bk.status = 'checked_out' and u.status in ('clean', 'inspected') then interval '0'
                            else make_interval(mins => coalesce(pr.clean_gap_minutes, 60)) end,
              p_to + make_interval(mins => coalesce(pr.clean_gap_minutes, 60)), '[)'))
    and not exists (
      select 1 from cleaning_tasks c
      where c.unit_id = u.id and c.kind = 'maintenance' and c.status <> 'done'
        and c.due_at is not null and c.end_at is not null and c.end_at > c.due_at
        and tstzrange(c.due_at, c.end_at, '[)') && tstzrange(p_from, p_to, '[)'))
$function$;

select 'ok' as staylo_early_out;
