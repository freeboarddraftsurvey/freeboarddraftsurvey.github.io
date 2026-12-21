-- Why is a door key still waiting? Only reads, changes nothing.
-- Put your booking number on the first line, then Run. Screenshot ALL 3 results (use the result tabs / scroll).

-- 1) the keys of this booking
select ga.status, ga.needs_sync, ga.sync_lock, left(coalesce(ga.last_error,''), 80) as last_error, d.name as door,
       (d.lock_id is not null) as lock_linked, l.has_gateway, ga.updated_at at time zone 'Asia/Manila' as updated
  from guest_access ga join bookings b on b.id = ga.booking_id
  left join doors d on d.id = ga.door_id left join locks l on l.id = d.lock_id
 where b.booking_no = 6465;            -- <== your booking number

-- 2) the 2-minute job: did it run?
select d.status, d.start_time at time zone 'Asia/Manila' as manila_time, left(d.return_message, 80) as message
  from cron.job_run_details d join cron.job j on j.jobid = d.jobid where j.jobname = 'staylock-send' order by d.start_time desc limit 5;

-- 3) what the key function answered (newest first)
select id, status_code, left(coalesce(content, error_msg, ''), 200) as answer, created at time zone 'Asia/Manila' as manila_time
  from net._http_response order by id desc limit 8;
