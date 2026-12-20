-- Staylo API connections (for n8n, your AI sales agent, or any app).
-- 1. api_log: every API call and every webhook sent (shown as "Last used" in Staylo).
-- 2. Webhooks: when a booking is created, changed or cancelled, Staylo tells the edge function
--    "staylo-api", which sends the full booking to your webhook URL (signed).
-- Needs: staylock_private (k = 'cron_secret') and pg_net — both already used by the email job.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.

create table if not exists api_log (
  id          bigserial primary key,
  property_id uuid references properties(id) on delete cascade,
  conn_id     text,
  kind        text,        -- 'call' or 'hook'
  what        text,        -- e.g. 'GET /bookings' or 'booking.created'
  status      int,
  info        text,
  at          timestamptz not null default now()
);
create index if not exists api_log_at on api_log (property_id, conn_id, at desc);
alter table api_log enable row level security;
drop policy if exists api_log_org on api_log;
create policy api_log_org on api_log for select to authenticated
  using (property_id in (select id from properties where organization_id = my_org()));
grant select on api_log to authenticated;
grant all on api_log to service_role;
grant usage, select on sequence api_log_id_seq to service_role;

-- does this property have at least one working connection with a webhook?
create or replace function staylo_api_hooks_on(p uuid) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from property_settings s, jsonb_array_elements(coalesce(s.settings->'api_conns', '[]')) c
                 where s.property_id = p and coalesce((c->>'on')::boolean, true) and coalesce((c->>'hooks')::boolean, false)
                   and coalesce(c->>'hookUrl', '') like 'https://%')
$$;

create or replace function staylo_api_hook_send(p uuid, b uuid, ev text) returns void language plpgsql security definer set search_path = public as $$
begin
  if p is null or b is null or not staylo_api_hooks_on(p) then return; end if;
  perform net.http_post(
    url     := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/staylo-api/hook',
    body    := jsonb_build_object('booking_id', b, 'event', ev),
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'x-sync-secret', (select v from staylock_private where k = 'cron_secret')));
exception when others then null;  -- a webhook problem must never stop a booking
end $$;

create or replace function staylo_trg_api_booking() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then perform staylo_api_hook_send(new.property_id, new.id, 'booking.created');
  elsif old.status is distinct from new.status then
    perform staylo_api_hook_send(new.property_id, new.id, case when new.status in ('cancelled', 'no_show') then 'booking.cancelled' else 'booking.changed' end);
  end if;
  return new;
end $$;
drop trigger if exists staylo_api_booking on bookings;
create trigger staylo_api_booking after insert or update of status on bookings for each row execute function staylo_trg_api_booking();

create or replace function staylo_trg_api_room() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.check_in is not distinct from new.check_in and old.check_out is not distinct from new.check_out
     and old.unit_id is not distinct from new.unit_id and old.room_type_id is not distinct from new.room_type_id then return new; end if;
  perform staylo_api_hook_send((select property_id from bookings where id = new.booking_id), new.booking_id, 'booking.changed');
  return new;
end $$;
drop trigger if exists staylo_api_room on booking_rooms;
create trigger staylo_api_room after update of check_in, check_out, unit_id, room_type_id on booking_rooms for each row execute function staylo_trg_api_room();

-- keep the log small: older than 60 days goes away (daily, 03:15)
select cron.unschedule('staylo-api-log') where exists (select 1 from cron.job where jobname = 'staylo-api-log');
select cron.schedule('staylo-api-log', '15 19 * * *', $job$ delete from api_log where at < now() - interval '60 days' $job$);

select 'ok' as staylo_api;
