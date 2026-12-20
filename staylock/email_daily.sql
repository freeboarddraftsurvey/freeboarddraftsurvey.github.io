-- Automatic emails, every hour at :05 (Manila time decides what is sent):
--   9:00  Welcome (before arrival) and Feedback (after check-out) emails to guests
--   your report times (Main settings › Email › Send reports): Arrivals and New bookings reports to you
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
select cron.unschedule('staylo-emails') where exists (select 1 from cron.job where jobname = 'staylo-emails');
select cron.schedule('staylo-emails', '5 * * * *', $job$
  select net.http_post(
    url     := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/send-email',
    body    := jsonb_build_object('cron', true),
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'x-sync-secret', (select v from staylock_private where k = 'cron_secret')));
$job$);
select jobname, schedule, active from cron.job where jobname = 'staylo-emails';
