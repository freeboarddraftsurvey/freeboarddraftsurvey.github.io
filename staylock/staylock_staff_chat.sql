-- =====================================================================
-- StayLock Staff: messages between staff and admin (text, photo, file, voice).
-- Run AFTER staylock_staff_app.sql. Supabase > SQL Editor > paste ALL > Run. Safe to run again.
-- =====================================================================

create table if not exists sl_messages (
  id            uuid primary key default gen_random_uuid(),
  property_id   uuid not null references properties(id) on delete cascade,
  staff_id      uuid not null references sl_staff(id) on delete cascade,  -- the conversation (one per staff)
  from_admin    boolean not null default false,
  sender        text,
  kind          text not null default 'text' check (kind in ('text','photo','file','voice')),
  body          text,
  file_path     text,                 -- in the private "staff-chat" storage
  file_name     text,
  file_type     text,
  read_at       timestamptz,          -- when the other side opened it
  created_at    timestamptz not null default now()
);
create index if not exists sl_messages_thread on sl_messages (staff_id, created_at desc);

-- the admin's phone number, for the Call button in the staff app
create table if not exists sl_settings (
  property_id  uuid primary key references properties(id) on delete cascade,
  admin_phone  text
);

-- only the server (staylock-sync) reads and writes these
alter table sl_messages enable row level security;
alter table sl_settings enable row level security;
grant all on sl_messages, sl_settings to service_role;
grant select on bookings, booking_rooms, units, guests to service_role;

-- private file storage for pictures, files and voice messages
insert into storage.buckets (id, name, public) values ('staff-chat', 'staff-chat', false)
on conflict (id) do nothing;

notify pgrst, 'reload schema';
select 'ok' as staylock_staff_chat;
