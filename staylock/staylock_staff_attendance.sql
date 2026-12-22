-- =====================================================================
-- StayLock Staff: attendance (selfie + time in) and pay per day.
-- Run AFTER staylock_staff_app.sql. Supabase > SQL Editor > paste ALL > Run. Safe to run again.
-- =====================================================================

-- pay per day for each staff (8 hours)
alter table sl_staff add column if not exists day_pay numeric not null default 700;
grant select (day_pay) on sl_staff to authenticated;
grant insert (day_pay) on sl_staff to authenticated;
grant update (day_pay) on sl_staff to authenticated;

create table if not exists sl_attendance (
  id           uuid primary key default gen_random_uuid(),
  property_id  uuid not null references properties(id) on delete cascade,
  staff_id     uuid not null references sl_staff(id) on delete cascade,
  staff_name   text not null,
  shift        text not null,                 -- A 6AM-2PM, B 2PM-10PM, C 10PM-6AM
  shift_start  timestamptz not null,
  time_in      timestamptz not null default now(),
  late_min     int not null default 0,        -- real minutes late
  counted_min  int not null default 0,        -- minutes taken from pay (1-30 late = 30)
  day_pay      numeric not null default 700,
  deduction    numeric not null default 0,
  selfie       text,                          -- small JPEG picture (data URL)
  note         text,
  created_at   timestamptz default now(),
  unique (staff_id, shift_start)
);
create index if not exists sl_attendance_time on sl_attendance (property_id, shift_start desc);

alter table sl_attendance enable row level security;
drop policy if exists sl_att_org on sl_attendance;
create policy sl_att_org on sl_attendance for all to authenticated
  using (exists (select 1 from properties p where p.id = sl_attendance.property_id and p.organization_id = my_org()))
  with check (exists (select 1 from properties p where p.id = sl_attendance.property_id and p.organization_id = my_org()));
grant select, update, delete on sl_attendance to authenticated;   -- admin can fix or remove a wrong time-in
grant all on sl_attendance to service_role;

notify pgrst, 'reload schema';
select 'ok' as staylock_staff_attendance;
