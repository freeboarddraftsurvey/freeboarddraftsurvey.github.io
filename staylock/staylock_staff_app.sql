-- =====================================================================
-- StayLock Staff: staff list (made by the admin), login codes, sessions.
-- Staff sign in on staylock/staff.html with email + password, only during their shift.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
-- =====================================================================

create table if not exists sl_staff (
  id          uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  name        text not null,
  email       text not null,
  phone       text,
  shift       text not null default 'A' check (shift in ('A','B','C')),   -- A 6AM-2PM, B 2PM-10PM, C 10PM-6AM
  door_ids    uuid[] not null default '{}',                                -- doors this staff may open
  active      boolean not null default true,
  pass_hash   text,                                                        -- made by the staff (code by email)
  created_at  timestamptz default now()
);
create unique index if not exists sl_staff_email on sl_staff (property_id, lower(email));

create table if not exists sl_login_codes (
  email     text primary key,
  code_hash text not null,
  expires   timestamptz not null,
  tries     int not null default 0,
  sent_at   timestamptz not null default now()
);
create table if not exists sl_sessions (
  token_hash text primary key,
  staff_id   uuid not null references sl_staff(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz default now()
);

-- admin (Staylo login) manages the staff list; codes and sessions only by the server
alter table sl_staff enable row level security;
alter table sl_login_codes enable row level security;
alter table sl_sessions enable row level security;
drop policy if exists sl_staff_org on sl_staff;
create policy sl_staff_org on sl_staff for all to authenticated
  using (exists (select 1 from properties p where p.id = sl_staff.property_id and p.organization_id = my_org()))
  with check (exists (select 1 from properties p where p.id = sl_staff.property_id and p.organization_id = my_org()));
-- the password hash is never readable from the app (select lists the other columns only)
revoke all on sl_staff from authenticated;
grant select (id, property_id, name, email, phone, shift, door_ids, active, created_at) on sl_staff to authenticated;
grant insert (property_id, name, email, phone, shift, door_ids, active) on sl_staff to authenticated;
grant update (name, email, phone, shift, door_ids, active) on sl_staff to authenticated;
grant delete on sl_staff to authenticated;
grant all on sl_staff, sl_login_codes, sl_sessions to service_role;

-- door log: a short text of what happened (staff sign-in, opened, blocked …)
alter table door_logs add column if not exists detail text;
grant select, insert on door_logs to service_role;
grant select on guest_access, doors, locks, bookings, properties, locations, staff to service_role;

notify pgrst, 'reload schema';
select 'ok' as staylock_staff_app;
