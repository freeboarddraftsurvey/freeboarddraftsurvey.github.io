-- Daily automatic emails: Welcome (before arrival) and Feedback (after check-out).
-- Runs every day at 9:00 AM Manila time (01:00 UTC). Uses the same secret as the door locks.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
select cron.unschedule('staylo-emails') where exists (select 1 from cron.job where jobname = 'staylo-emails');
select cron.schedule('staylo-emails', '0 1 * * *', $job$
  select net.http_post(
    url     := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/send-email',
    body    := jsonb_build_object('cron', true),
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'x-sync-secret', (select v from staylock_private where k = 'cron_secret')));
$job$);
select jobname, schedule, active from cron.job where jobname = 'staylo-emails';
