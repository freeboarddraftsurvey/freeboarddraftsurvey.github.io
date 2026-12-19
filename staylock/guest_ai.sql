-- StayLock guest AI front desk: log of guest questions and answers (+ daily limit).
-- Run once in Supabase > SQL Editor. Safe to run again.
create table if not exists guest_ai_log (
  id          bigserial primary key,
  property_id uuid references properties(id) on delete cascade,
  booking_id  uuid,
  booking_no  text,
  question    text,
  answer      text,
  needs_team  boolean not null default false,
  team_note   text,
  done        boolean not null default false,
  tokens      int,
  created_at  timestamptz not null default now()
);
create index if not exists guest_ai_log_bk on guest_ai_log (booking_no, created_at desc);
create index if not exists guest_ai_log_team on guest_ai_log (property_id, needs_team, done, created_at desc);

alter table guest_ai_log enable row level security;
-- staff of the hostel can read it (the guest page writes through the guest-ai function only)
drop policy if exists guest_ai_log_org on guest_ai_log;
create policy guest_ai_log_org on guest_ai_log for all to authenticated
  using (property_id in (select id from properties where organization_id = my_org()))
  with check (property_id in (select id from properties where organization_id = my_org()));

grant select, insert, update, delete on guest_ai_log to authenticated;
grant all on guest_ai_log to service_role;
grant usage, select on sequence guest_ai_log_id_seq to authenticated, service_role;

-- check: the last 20 guest chats
-- select created_at, booking_no, question, answer, needs_team, team_note from guest_ai_log order by id desc limit 20;
