-- =====================================================================
-- STAYLOCK AUTO: short stay auto check-in/out + cleaning, Extend stay,
--                door log + battery from the locks every 15 minutes
-- HOW TO RUN: Supabase > SQL Editor > New query > paste ALL > Run.
-- Safe to run again.
-- =====================================================================

-- ---------- 1) new columns ----------
alter table door_logs  add column if not exists ttlock_record_id bigint;
alter table door_logs  add column if not exists detail text;
create unique index if not exists door_logs_record_uq on door_logs(ttlock_record_id);
alter table locks      add column if not exists battery_at timestamptz;
alter table properties add column if not exists short_auto boolean not null default true;  -- auto check-in/out for short stays
grant select, insert, update, delete on door_logs, locks to service_role, authenticated;

-- ---------- 2) short stays: auto check-in when paid + time starts,
--               auto check-out when time ends (room dirty + cleaning task) ----------
create or replace function staylock_auto_run() returns jsonb
language plpgsql security definer set search_path = public as $$
declare n_in int := 0; n_out int := 0; r record;
begin
  for r in
    select b.id from bookings b
     where b.status in ('new','confirmed')
       and coalesce(b.total,0) > 0 and coalesce(b.paid,0) >= b.total
       and exists (select 1 from properties p where p.id = b.property_id and p.short_auto)
       and exists (select 1 from booking_rooms br join rate_plans rp on rp.id = br.rate_plan_id
                    where br.booking_id = b.id and coalesce(br.active,true) and rp.stay_type = 'hourly'
                      and br.check_in <= now() and br.check_out > now())
  loop
    update bookings set status = 'checked_in' where id = r.id;
    n_in := n_in + 1;
  end loop;

  for r in
    select b.id, b.property_id from bookings b
     where b.status = 'checked_in'
       and exists (select 1 from properties p where p.id = b.property_id and p.short_auto)
       and exists (select 1 from booking_rooms br join rate_plans rp on rp.id = br.rate_plan_id
                    where br.booking_id = b.id and coalesce(br.active,true) and rp.stay_type = 'hourly')
       and not exists (select 1 from booking_rooms br
                        where br.booking_id = b.id and coalesce(br.active,true) and br.check_out > now())
  loop
    update bookings set status = 'checked_out' where id = r.id;
    update units set status = 'dirty'
     where id in (select unit_id from booking_rooms where booking_id = r.id and coalesce(active,true));
    insert into cleaning_tasks (property_id, unit_id)
      select r.property_id, unit_id from booking_rooms where booking_id = r.id and coalesce(active,true);
    n_out := n_out + 1;
  end loop;
  return jsonb_build_object('checked_in', n_in, 'checked_out', n_out);
end $$;
revoke execute on function staylock_auto_run() from public, anon, authenticated;

-- ---------- 3) Extend stay (+1h / +3h / +6h ...) from the booking ----------
create or replace function staylock_extend(p_booking_room uuid, p_hours int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare br booking_rooms; bk bookings; rp rate_plans; xp rate_plans; amt numeric; new_out timestamptz; gap int;
begin
  if p_hours is null or p_hours < 1 or p_hours > 24 then raise exception 'Choose 1 to 24 hours'; end if;
  select * into br from booking_rooms where id = p_booking_room;
  if br.id is null then raise exception 'Stay not found'; end if;
  if not exists (select 1 from properties p where p.id = br.property_id and p.organization_id = my_org()) then
    raise exception 'Not allowed';
  end if;
  select * into bk from bookings where id = br.booking_id;
  if bk.status in ('cancelled','no_show','checked_out') then raise exception 'This booking is already closed'; end if;
  new_out := br.check_out + make_interval(hours => p_hours);
  select coalesce(clean_gap_minutes, 60) into gap from properties where id = br.property_id;
  if exists (select 1 from booking_rooms o join bookings ob on ob.id = o.booking_id
              where o.unit_id = br.unit_id and o.id <> br.id and coalesce(o.active,true)
                and ob.status not in ('cancelled','no_show','checked_out')
                and o.check_in < new_out + make_interval(mins => gap) and o.check_out > br.check_out) then
    raise exception 'Another guest is booked in this room after this stay. Try fewer hours, or Move room first.';
  end if;
  -- price: a short time plan with exactly these hours, else the same plan per hour
  select * into rp from rate_plans where id = br.rate_plan_id;
  select * into xp from rate_plans
   where property_id = br.property_id and active and stay_type = 'hourly' and duration_hours = p_hours limit 1;
  if xp.id is not null then
    amt := short_price(xp.id, br.room_type_id, (br.check_out at time zone 'Asia/Manila')::date, coalesce(br.adults, 1));
  end if;
  if amt is null and coalesce(rp.duration_hours, 0) > 0 then
    amt := round(coalesce(br.price, 0) / rp.duration_hours * p_hours, 2);
  end if;
  amt := coalesce(amt, 0);
  -- guest already inside: keep the door key working while the extra hours are unpaid
  if bk.status in ('new','confirmed') and br.check_in <= now() then
    update bookings set status = 'checked_in' where id = bk.id;
  end if;
  update booking_rooms set check_out = new_out, price = coalesce(price, 0) + amt where id = br.id;
  update bookings set total = coalesce(total, 0) + amt,
         notes = trim(coalesce(notes, '') || ' · Extended +' || p_hours || 'h')
   where id = bk.id;
  return jsonb_build_object('check_out', new_out, 'added', amt);
exception when exclusion_violation then
  raise exception 'Another guest is booked in this room after this stay. Try fewer hours, or Move room first.';
end $$;
grant execute on function staylock_extend(uuid, int) to authenticated;

-- ---------- 4) every 15 min: read door log + battery from the locks ----------
create or replace function staylock_monitor_kick() returns void
language plpgsql security definer set search_path = public, extensions as $$
declare sec text;
begin
  select v into sec from staylock_private where k = 'cron_secret';
  perform net.http_post(
    url := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/staylock-sync',
    body := jsonb_build_object('action', 'monitor', 'cron', true),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-secret', sec));
end $$;
revoke execute on function staylock_monitor_kick() from public, anon, authenticated;

-- ---------- 5) the timers ----------
create extension if not exists pg_cron;
select cron.unschedule(jobid) from cron.job where jobname in ('staylock-auto', 'staylock-monitor');
select cron.schedule('staylock-auto',    '*/5 * * * *',  'select staylock_auto_run()');
select cron.schedule('staylock-monitor', '*/15 * * * *', 'select staylock_monitor_kick()');

-- check: you should see 2 rows
select jobname, schedule from cron.job where jobname like 'staylock-%';
