-- Door keys that failed (for example "gateway is busy") are tried again every 2 minutes
-- until they reach the lock; then the key email + SMS go out by themselves.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.

-- only one run sends a key at a time (no double jobs on one gateway)
alter table guest_access add column if not exists sync_lock timestamptz;
grant select, update on guest_access to service_role;
notify pgrst, 'reload schema';

create or replace function staylock_send_waiting() returns void
language plpgsql security definer set search_path = public, extensions as $$
declare sec text;
begin
  if not exists (select 1 from guest_access where needs_sync and (status in ('pending','deleted') or (status = 'failed' and valid_to > now()))) then return; end if;
  select v into sec from staylock_private where k = 'cron_secret';
  perform net.http_post(
    url := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/staylock-sync',
    body := jsonb_build_object('action', 'sync', 'cron', true),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-secret', sec));
end $$;
revoke execute on function staylock_send_waiting() from public, anon, authenticated;

-- make sure the 2-minute job exists and is on
do $$ begin perform cron.unschedule('staylock-send'); exception when others then null; end $$;
select cron.schedule('staylock-send', '*/2 * * * *', 'select staylock_send_waiting()');
select jobname, schedule, active from cron.job where jobname = 'staylock-send';
