-- =====================================================================
-- StayLock tables for the Staylo Supabase project ("staylo")
-- HOW TO RUN: Supabase > SQL Editor > New query > paste ALL > Run.
-- Safe to run again: it skips what already exists.
--
-- How it fits Staylo:
--   units          = Staylo sellable room/bed (already exists)
--   locations      = Staylo floor/building (already exists)
--   booking_rooms  = Staylo stay of a booking in a unit (already exists)
--
--   locks          = one physical smart lock (TTLock)
--   doors          = one physical door: a room door or a common door
--   door_units     = which units (rooms/beds) a door opens for
--                    -> room door: its beds; common door: every unit on the floor
--   gateways       = StayLock Air boxes
--   guest_access   = one PIN / app key per guest stay per door
--   door_logs      = every open / failed try
--   lock_settings  = per-property switches (auto PIN, PIN length, times)
-- =====================================================================

-- ---------- gateways (StayLock Air) ----------
create table if not exists gateways (
  id            uuid primary key default gen_random_uuid(),
  property_id   uuid not null references properties(id) on delete cascade,
  name          text not null,                 -- e.g. "02"
  location_id   uuid references locations(id) on delete set null,
  ttlock_gateway_id bigint,                    -- id from TTLock cloud
  network       text,                          -- Wi-Fi name or "Ethernet"
  online        boolean default false,
  last_seen_at  timestamptz,
  created_at    timestamptz default now()
);

-- ---------- locks ----------
create table if not exists locks (
  id              uuid primary key default gen_random_uuid(),
  property_id     uuid not null references properties(id) on delete cascade,
  ttlock_lock_id  bigint unique,               -- id from TTLock cloud
  mac             text,                        -- Bluetooth address
  model           text check (model in ('lever','keypad')) default 'lever',
                                               -- lever = Smart Lock, keypad = Smart Access
  battery         int,                         -- 0-100
  best_gateway_id uuid references gateways(id) on delete set null,
  signal          int,                         -- 0-100 from best gateway
  firmware        text,
  admin_pin_set   boolean default false,       -- the PIN itself stays in TTLock, never here
  passage_mode    boolean default false,
  passage_from    time,
  passage_to      time,
  paired_at       timestamptz default now(),
  paired_by       uuid references staff(id) on delete set null
);

-- ---------- doors ----------
create table if not exists doors (
  id            uuid primary key default gen_random_uuid(),
  property_id   uuid not null references properties(id) on delete cascade,
  name          text not null,                 -- "Room 806", "Main Entrance Ground Floor"
  kind          text not null check (kind in ('room','common')),
  location_id   uuid references locations(id) on delete set null,   -- floor
  lock_id       uuid unique references locks(id) on delete set null, -- null = not paired yet
  sort_order    int default 0,
  created_at    timestamptz default now()
);

-- which units (rooms / beds) a door opens for
create table if not exists door_units (
  door_id   uuid not null references doors(id) on delete cascade,
  unit_id   uuid not null references units(id) on delete cascade,
  hours     text default 'all',                -- 'all' or '06:00-23:00' for common doors
  primary key (door_id, unit_id)
);

-- ---------- guest access (PIN / app key) ----------
create table if not exists guest_access (
  id               uuid primary key default gen_random_uuid(),
  property_id      uuid not null references properties(id) on delete cascade,
  booking_room_id  uuid references booking_rooms(id) on delete cascade, -- null = staff / cleaner PIN
  door_id          uuid not null references doors(id) on delete cascade,
  label            text,                       -- guest name or "Cleaner - Ate Lorna"
  kind             text not null check (kind in ('pin','app_key')) default 'pin',
  pin              text,                       -- shown to staff with "View PIN" permission only
  valid_from       timestamptz not null,
  valid_to         timestamptz not null,
  ttlock_pwd_id    bigint,                     -- id of the PIN inside the lock
  status           text not null default 'pending'
                   check (status in ('pending','active','failed','deleted')),
                                               -- pending = waiting to reach the lock
  last_error       text,
  created_at       timestamptz default now(),
  updated_at       timestamptz default now()
);
create index if not exists guest_access_booking_idx on guest_access(booking_room_id);
create index if not exists guest_access_status_idx on guest_access(status);

-- ---------- door logs ----------
create table if not exists door_logs (
  id          bigint generated always as identity primary key,
  property_id uuid not null references properties(id) on delete cascade,
  door_id     uuid references doors(id) on delete set null,
  access_id   uuid references guest_access(id) on delete set null,
  who         text,                            -- guest / staff name
  method      text,                            -- 'pin','app','bluetooth_admin','remote','card'
  success     boolean default true,
  at          timestamptz not null default now()
);
create index if not exists door_logs_door_idx on door_logs(door_id, at desc);

-- ---------- per-property lock settings ----------
create table if not exists lock_settings (
  property_id     uuid primary key references properties(id) on delete cascade,
  enabled         boolean default false,       -- StayLock add-on switched on
  pin_length      int default 4 check (pin_length between 4 and 9),
  make_pin_when   text default 'checkin'
                  check (make_pin_when in ('checkin','before_arrival')),
  hours_before    int default 24,              -- used when make_pin_when = before_arrival
  ttlock_account  text                          -- TTLock account name only; tokens live in Edge Function secrets
);

-- =====================================================================
-- Row level security: staff only see their own property
-- (same rule Staylo uses: staff.id = auth.uid())
-- =====================================================================
do $$
declare t text;
begin
  foreach t in array array['gateways','locks','doors','guest_access','door_logs','lock_settings'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists %I on %I', t || '_staff', t);
    execute format($p$create policy %I on %I for all
      using (property_id in (select property_id from staff where id = auth.uid()))
      with check (property_id in (select property_id from staff where id = auth.uid()))$p$,
      t || '_staff', t);
  end loop;
end $$;

alter table door_units enable row level security;
drop policy if exists door_units_staff on door_units;
create policy door_units_staff on door_units for all
  using (door_id in (select id from doors where property_id in (select property_id from staff where id = auth.uid())))
  with check (door_id in (select id from doors where property_id in (select property_id from staff where id = auth.uid())));

-- =====================================================================
-- Helper: "Apply to floor" - link a common door to every unit on a floor
-- =====================================================================
create or replace function staylock_apply_common_door(p_door uuid, p_location uuid)
returns int language sql security invoker as $$
  with added as (
    insert into door_units(door_id, unit_id)
    select p_door, u.id from units u
    where u.location_id = p_location and u.active
    on conflict do nothing
    returning 1
  )
  select count(*)::int from added;
$$;

-- =====================================================================
-- Automation hook (later): when a booking_rooms row is added/changed,
-- an Edge Function "staylock-access" makes / updates / deletes the
-- guest_access rows for every door linked to that unit, then calls the
-- TTLock cloud API. Status pending -> active (or failed + last_error).
-- The trigger only marks work to do; the Edge Function does the calls.
-- =====================================================================

-- =====================================================================
-- PART 2: guest app login
-- Guest app login: booking code (Staylo booking_no) + booking email.
-- Returns only that guest's own stay, rooms and door PINs.
-- =====================================================================
create or replace function guest_stay(p_code text, p_email text)
returns json
language sql
security definer
set search_path = public
stable
as $$
  with b as (
    select bk.id, bk.booking_no, bk.status, bk.property_id,
           g.first_name, g.last_name
    from bookings bk
    join guests g on g.id = bk.guest_id
    where upper(trim(bk.booking_no::text)) = upper(trim(p_code))
      and lower(trim(g.email)) = lower(trim(p_email))
      and bk.status not in ('cancelled', 'no_show')
    limit 1
  )
  select case when not exists (select 1 from b) then null else json_build_object(
    'booking_no', (select booking_no from b),
    'status',     (select status from b),
    'first_name', (select first_name from b),
    'last_name',  (select last_name from b),
    'property',   (select json_build_object('name', p.name) from properties p where p.id = (select property_id from b)),
    'rooms', coalesce((
      select json_agg(json_build_object(
               'unit', u.name, 'check_in', br.check_in, 'check_out', br.check_out
             ) order by br.check_in)
      from booking_rooms br join units u on u.id = br.unit_id
      where br.booking_id = (select id from b) and coalesce(br.active, true)
    ), '[]'::json),
    'keys', coalesce((
      select json_agg(json_build_object(
               'door', d.name, 'kind', d.kind, 'model', coalesce(l.model, 'lever'),
               'pin', ga.pin, 'valid_from', ga.valid_from, 'valid_to', ga.valid_to, 'status', ga.status
             ) order by d.kind desc, d.name)
      from guest_access ga
      join doors d on d.id = ga.door_id
      left join locks l on l.id = d.lock_id
      join booking_rooms br on br.id = ga.booking_room_id
      where br.booking_id = (select id from b) and ga.status in ('pending', 'active')
    ), '[]'::json)
  ) end;
$$;

grant execute on function guest_stay(text, text) to anon, authenticated;
