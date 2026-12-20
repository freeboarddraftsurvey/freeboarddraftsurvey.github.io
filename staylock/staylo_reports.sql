-- Staylo reports data: cancellation date, activity log (who did what), staff per booking.
-- Run once in Supabase > SQL Editor. Safe to run again.

-- 1. when a booking was cancelled (for "Cancellations window")
alter table bookings add column if not exists cancelled_at timestamptz;
create or replace function staylo_trg_cancel_at() returns trigger language plpgsql as $$
begin
  if new.status in ('cancelled', 'no_show') and (tg_op = 'INSERT' or old.status is distinct from new.status) and new.cancelled_at is null then new.cancelled_at := now(); end if;
  if new.status not in ('cancelled', 'no_show') then new.cancelled_at := null; end if;
  return new;
end $$;
drop trigger if exists staylo_cancel_at on bookings;
create trigger staylo_cancel_at before insert or update of status on bookings for each row execute function staylo_trg_cancel_at();

-- 2. activity log: bookings, room/date changes, payments
create table if not exists activity_log (
  id          bigserial primary key,
  property_id uuid references properties(id) on delete cascade,
  at          timestamptz not null default now(),
  user_id     uuid,
  who         text,
  action      text,
  booking_id  uuid,
  booking_no  text,
  info        text
);
create index if not exists activity_log_at on activity_log (property_id, at desc);
alter table activity_log enable row level security;
drop policy if exists activity_log_org on activity_log;
create policy activity_log_org on activity_log for select to authenticated
  using (property_id in (select id from properties where organization_id = my_org()));
grant select on activity_log to authenticated;
grant all on activity_log to service_role;

create or replace function staylo_who() returns text language sql stable security definer set search_path = public as $$
  select coalesce((select coalesce(nullif(full_name, ''), email) from staff where id = auth.uid()), case when auth.uid() is null then 'Guest / system' else 'Staff' end)
$$;

create or replace function staylo_trg_log_booking() returns trigger language plpgsql security definer set search_path = public as $$
declare a text; i text;
begin
  if tg_op = 'INSERT' then a := 'Booking created'; i := concat_ws(' · ', new.source, 'total ' || new.total, new.status);
  elsif old.status is distinct from new.status then a := 'Status changed'; i := old.status || ' → ' || new.status;
  elsif old.total is distinct from new.total then a := 'Total changed'; i := old.total || ' → ' || new.total;
  elsif old.paid is distinct from new.paid then a := 'Paid amount changed'; i := old.paid || ' → ' || new.paid;
  else return new; end if;
  insert into activity_log(property_id, user_id, who, action, booking_id, booking_no, info) values (new.property_id, auth.uid(), staylo_who(), a, new.id, new.booking_no::text, i);
  return new;
end $$;
drop trigger if exists staylo_log_booking on bookings;
create trigger staylo_log_booking after insert or update of status, total, paid on bookings for each row execute function staylo_trg_log_booking();

create or replace function staylo_trg_log_room() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  if tg_op <> 'UPDATE' or (old.check_in is not distinct from new.check_in and old.check_out is not distinct from new.check_out and old.unit_id is not distinct from new.unit_id) then return new; end if;
  select * into b from bookings where id = new.booking_id;
  insert into activity_log(property_id, user_id, who, action, booking_id, booking_no, info)
  values (b.property_id, auth.uid(), staylo_who(), case when old.unit_id is distinct from new.unit_id then 'Room changed' else 'Dates changed' end, b.id, b.booking_no::text,
          to_char(new.check_in at time zone 'Asia/Manila', 'DD Mon HH24:MI') || ' → ' || to_char(new.check_out at time zone 'Asia/Manila', 'DD Mon HH24:MI') || coalesce(' · ' || (select name from units where id = new.unit_id), ''));
  return new;
end $$;
drop trigger if exists staylo_log_room on booking_rooms;
create trigger staylo_log_room after update of check_in, check_out, unit_id on booking_rooms for each row execute function staylo_trg_log_room();

create or replace function staylo_trg_log_pay() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  select * into b from bookings where id = new.booking_id;
  insert into activity_log(property_id, user_id, who, action, booking_id, booking_no, info)
  values (coalesce(new.property_id, b.property_id), auth.uid(), staylo_who(), case when new.status = 'refunded' then 'Refund' else 'Payment' end, b.id, b.booking_no::text, concat_ws(' · ', new.amount, new.method));
  return new;
end $$;
drop trigger if exists staylo_log_pay on payments;
create trigger staylo_log_pay after insert on payments for each row execute function staylo_trg_log_pay();

-- check: select at, who, action, booking_no, info from activity_log order by id desc limit 20;
