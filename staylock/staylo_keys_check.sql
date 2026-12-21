-- Check: are the automatic jobs running? (door keys every 2 min, Exely copy every 5 min)
-- Supabase > SQL Editor > paste ALL > Run. Only reads, changes nothing.
select jobname, schedule, active from cron.job where jobname in ('staylock-send', 'staylo-exely-sync');

select j.jobname, d.status, d.start_time at time zone 'Asia/Manila' as manila_time, left(d.return_message, 120) as message
  from cron.job_run_details d join cron.job j on j.jobid = d.jobid
 where j.jobname in ('staylock-send', 'staylo-exely-sync')
 order by d.start_time desc limit 10;

-- keys still waiting, and why
select b.booking_no, d.name as door, ga.status, ga.needs_sync, ga.last_error, ga.updated_at at time zone 'Asia/Manila' as since
  from guest_access ga join bookings b on b.id = ga.booking_id left join doors d on d.id = ga.door_id
 where ga.status in ('pending', 'failed') order by ga.updated_at desc limit 20;
