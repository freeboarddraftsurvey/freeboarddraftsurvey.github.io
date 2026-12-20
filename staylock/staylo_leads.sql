-- Incomplete booking reminders (Staylo)
-- When a guest types their email on the booking page but does not finish, the booking page saves a "lead".
-- The hourly email job (send-email) sends ONE reminder with a "Finish my booking" button and,
-- if you chose one, a promo code. When the guest books, the lead is marked booked and no reminder is sent.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.

create table if not exists booking_leads (
  id           uuid primary key default gen_random_uuid(),
  property_id  uuid not null references properties(id) on delete cascade,
  email        text not null,
  first_name   text,
  last_name    text,
  phone        text,
  check_in     date not null,
  nights       int  not null default 1,
  adults       int  not null default 1,
  room_type_id uuid,
  room_name    text,
  total        numeric,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  booked       boolean not null default false,
  sent_at      timestamptz,
  unique (property_id, email, check_in)
);
create index if not exists booking_leads_due on booking_leads (property_id, booked, sent_at, updated_at);
alter table booking_leads enable row level security;
drop policy if exists booking_leads_org on booking_leads;
create policy booking_leads_org on booking_leads for select to authenticated
  using (property_id in (select id from properties where organization_id = my_org()));
grant select on booking_leads to authenticated;
grant all on booking_leads to service_role;

-- called by the booking page (anyone) when the guest has typed a valid email
create or replace function public_lead(p_property uuid, p_email text, p_first text, p_last text, p_phone text,
  p_in date, p_nights int, p_adults int, p_rt uuid, p_room text, p_total numeric)
returns void language plpgsql security definer set search_path = public as $$
declare em text := lower(trim(coalesce(p_email, '')));
begin
  if em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(em) > 120 then return; end if;
  if p_in is null or p_in < current_date or p_in > current_date + 400 then return; end if;
  if not exists (select 1 from properties where id = p_property) then return; end if;
  if (select count(*) from booking_leads where property_id = p_property and created_at > now() - interval '1 day') > 500 then return; end if;
  insert into booking_leads (property_id, email, first_name, last_name, phone, check_in, nights, adults, room_type_id, room_name, total)
  values (p_property, em, left(p_first, 60), left(p_last, 60), left(p_phone, 30), p_in, greatest(1, least(coalesce(p_nights, 1), 60)),
          greatest(1, least(coalesce(p_adults, 1), 20)), p_rt, left(p_room, 120), p_total)
  on conflict (property_id, email, check_in) do update set
    first_name = coalesce(nullif(excluded.first_name, ''), booking_leads.first_name),
    last_name  = coalesce(nullif(excluded.last_name, ''), booking_leads.last_name),
    phone      = coalesce(nullif(excluded.phone, ''), booking_leads.phone),
    nights = excluded.nights, adults = excluded.adults, room_type_id = coalesce(excluded.room_type_id, booking_leads.room_type_id),
    room_name = coalesce(excluded.room_name, booking_leads.room_name), total = coalesce(excluded.total, booking_leads.total), updated_at = now()
  where booking_leads.booked = false and booking_leads.sent_at is null;
end $$;
grant execute on function public_lead(uuid, text, text, text, text, date, int, int, uuid, text, numeric) to anon, authenticated;

-- a real booking with the same email = no reminder
create or replace function staylo_trg_lead_booked() returns trigger language plpgsql security definer set search_path = public as $$
begin
  update booking_leads set booked = true
   where property_id = new.property_id and booked = false
     and email = (select lower(trim(email)) from guests where id = new.guest_id);
  return new;
exception when others then return new;
end $$;
drop trigger if exists staylo_lead_booked on bookings;
create trigger staylo_lead_booked after insert or update of guest_id on bookings for each row execute function staylo_trg_lead_booked();

select 'ok' as staylo_leads;
