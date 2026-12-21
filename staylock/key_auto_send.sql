-- Staylo: door keys go out by themselves.
-- 1) A booking that becomes fully PAID gets its keys (not only when the status changes).
-- 2) Every 2 minutes, any key still waiting is sent to the lock, then the key email + SMS go out.
-- Run once in Supabase > SQL Editor. Safe to run again.

drop trigger if exists staylock_bookings_paid on bookings;
create trigger staylock_bookings_paid
  after update of paid, total on bookings
  for each row when (coalesce(old.paid,0) is distinct from coalesce(new.paid,0) or coalesce(old.total,0) is distinct from coalesce(new.total,0))
  execute function staylock_trg_bookings();

create or replace function staylock_send_waiting() returns void
language plpgsql security definer set search_path = public, extensions as $$
declare sec text;
begin
  if not exists (select 1 from guest_access where needs_sync and (status in ('pending','deleted') or (status = 'failed' and valid_to > now()))) then return; end if;
  select v into sec from staylock_private where k = 'cron_secret';
  perform net.http_post(
    url := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/staylock-sync',
    body := jsonb_build_object('action', 'sync', 'cron', true),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-secret', sec),
    timeout_milliseconds := 120000);
end $$;
revoke execute on function staylock_send_waiting() from public, anon, authenticated;

create extension if not exists pg_cron;
select cron.unschedule(jobid) from cron.job where jobname = 'staylock-send';
select cron.schedule('staylock-send', '*/2 * * * *', 'select staylock_send_waiting()');

-- check: shows the waiting keys and why they wait
select b.booking_no, d.name as door, ga.status, ga.needs_sync, ga.last_error
  from guest_access ga join bookings b on b.id = ga.booking_id left join doors d on d.id = ga.door_id
 where ga.status in ('pending','failed') order by b.booking_no desc limit 20;
