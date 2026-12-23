-- =====================================================================
-- ONE UPDATE (Dec 23): self check-in + shared rooms + Team permissions + ShoutOut (email + guest app pop-up).
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again (also if you already ran a part).
-- =====================================================================

-- ########## staylo_self_checkin ##########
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


-- ########## staylock_staff_shared ##########
-- StayLock Staff: shared rooms (female dorm, male capsule pods) that staff may open even while guests stay inside.
-- Every opening is still saved in the door log with the staff name and time.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
alter table sl_settings add column if not exists shared_doors uuid[] not null default '{}';

-- ########## staylock_team_shoutout ##########
-- =====================================================================
-- StayLock: staff permissions (Team page) + ShoutOut messages to guests (email + pop-up in the guest key app, manual, automatic, AI).
-- Run after staylock_staff_app.sql and staylock_staff_chat.sql. Supabase > SQL Editor > paste ALL > Run. Safe to run again.
-- =====================================================================

-- staff permissions: rooms, common, pin, attendance, messages, alerts, staylo (empty = nothing allowed, null = everything)
alter table sl_staff add column if not exists perms text[];
alter table sl_staff add column if not exists last_login timestamptz;
grant select (perms, last_login, created_at) on sl_staff to authenticated;
grant insert (perms) on sl_staff to authenticated;
grant update (perms) on sl_staff to authenticated;

-- ShoutOut history and automatic message settings
create table if not exists sl_shoutouts (
  id          uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  kind        text not null default 'manual',      -- manual | auto
  audience    jsonb,
  subject     text,
  message     text,
  emails      int not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists sl_shoutouts_time on sl_shoutouts (property_id, created_at desc);
create table if not exists sl_shout_sent (            -- each automatic message only once per booking
  booking_id uuid not null,
  kind       text not null,
  sent_at    timestamptz not null default now(),
  primary key (booking_id, kind)
);
alter table sl_settings add column if not exists shout_auto jsonb not null default '{}';
alter table sl_shoutouts add column if not exists apps int not null default 0;
-- pop-ups in the guest key app (one row per booking, shown until the guest taps OK)
create table if not exists sl_shout_inbox (
  id          uuid primary key default gen_random_uuid(),
  booking_id  uuid not null,
  property_id uuid not null,
  subject     text,
  message     text not null,
  seen_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists sl_shout_inbox_bk on sl_shout_inbox (booking_id, created_at);
alter table sl_shout_inbox enable row level security;
grant all on sl_shout_inbox to service_role;
alter table sl_shoutouts enable row level security;
alter table sl_shout_sent enable row level security;
grant all on sl_shoutouts, sl_shout_sent to service_role;
grant select on bookings, booking_rooms, guests, units, room_types, properties to service_role;

-- every 15 minutes: send the automatic messages that are due (house rules, welcome back, extend, loyalty, before arrival)
create or replace function public.staylock_shout_tick() returns void
language plpgsql security definer set search_path = public as $$
declare sec text;
begin
  if not exists (select 1 from sl_settings where shout_auto::text like '%"on": true%' or shout_auto::text like '%"on":true%') then return; end if;
  select v into sec from staylock_private where k = 'cron_secret';
  perform net.http_post(
    url := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/staylock-sync',
    body := jsonb_build_object('action', 'shout_auto', 'cron', true),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-secret', sec),
    timeout_milliseconds := 120000);
end $$;
revoke all on function public.staylock_shout_tick() from public, anon, authenticated;
do $$ begin perform cron.unschedule('staylock-shout'); exception when others then null; end $$;
select cron.schedule('staylock-shout', '*/15 * * * *', 'select public.staylock_shout_tick()');


notify pgrst, 'reload schema';
select 'ok' as dec23_update;
