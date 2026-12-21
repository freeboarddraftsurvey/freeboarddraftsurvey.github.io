-- =====================================================================
-- Exely live sync → Staylo (door keys for Exely / OTA bookings)
-- 1) remembers which Exely bookings are already copied
-- 2) runs the edge function "exely-import" every 5 minutes (backup for the Exely webhook)
-- 3) "Staylo-only rooms": when Exely live sync is ON, Staylo's own selling
--    (short-stay QR page, website, front desk new booking) uses ONLY the rooms you tick.
--    Every other room is sold by Exely, so nothing is sold twice.
-- HOW TO RUN: Supabase > SQL Editor > New query > paste ALL > Run. Safe to run again.
-- Needs: staylock_private with k = 'cron_secret' (already made for door keys).
-- =====================================================================

-- ---------- 1) memory ----------
alter table bookings add column if not exists import_ref text;
alter table bookings add column if not exists ex_modified timestamptz;
create index if not exists bookings_import_ref on bookings(property_id, import_ref);

create table if not exists exely_sync_state (
  property_id uuid primary key references properties(id) on delete cascade,
  since timestamptz,
  last jsonb,
  updated_at timestamptz default now()
);
alter table exely_sync_state enable row level security;
drop policy if exists exely_sync_state_read on exely_sync_state;
create policy exely_sync_state_read on exely_sync_state for select to authenticated
  using (exists (select 1 from properties p where p.id = exely_sync_state.property_id and p.organization_id = my_org()));
grant select on exely_sync_state to authenticated;
grant all on exely_sync_state to service_role;

-- the sync function saves bookings, rooms and guests with the server key
grant select, insert, update, delete on bookings, booking_rooms, guests to service_role;
grant select on units, property_settings, staylock_private to service_role;

-- ---------- 2) every 5 minutes ----------
create extension if not exists pg_cron;
create extension if not exists pg_net;
create or replace function staylo_exely_tick() returns void
language plpgsql security definer set search_path = public, extensions as $$
declare sec text;
begin
  if not exists (select 1 from property_settings s where coalesce((s.settings->'ex_sync'->>'on')::boolean, false)) then return; end if;
  select v into sec from staylock_private where k = 'cron_secret';
  perform net.http_post(
    url := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/exely-import/run',
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-secret', sec),
    timeout_milliseconds := 60000);
end $$;
revoke execute on function staylo_exely_tick() from public, anon, authenticated;

do $$ begin perform cron.unschedule('staylo-exely-sync'); exception when others then null; end $$;
select cron.schedule('staylo-exely-sync', '*/5 * * * *', 'select staylo_exely_tick()');

-- ---------- 3) Staylo-only rooms ----------
-- same as before (time overlap + cleaning gap + maintenance + early checkout),
-- plus: with Exely live sync ON, only the ticked "Staylo-only" rooms
create or replace function public.available_units(p_room_type uuid, p_from timestamp with time zone, p_to timestamp with time zone)
 returns setof units
 language sql
 stable
as $function$
  select u.* from units u
  left join properties pr on pr.id = u.property_id
  left join property_settings ps on ps.property_id = u.property_id
  where u.room_type_id = p_room_type and u.active and u.status <> 'out_of_order'
    and (not coalesce((ps.settings->'ex_sync'->>'on')::boolean, false)
         or coalesce(ps.settings->'ex_sync'->'own', '[]'::jsonb) ? u.id::text)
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

notify pgrst, 'reload schema';
select 'ok' as staylo_exely_sync;
