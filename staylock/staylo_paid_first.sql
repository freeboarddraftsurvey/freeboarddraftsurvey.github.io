-- =====================================================================
-- Staylo: a website booking shows in Staylo only AFTER the guest has paid online.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
-- * Guest presses "Book": the room is kept for that guest for 35 minutes, hidden from every Staylo screen.
-- * Xendit says "paid": the booking appears in the calendar and lists, confirmed.
-- * Not paid in time: the room is free again and the booking stays hidden.
-- Not changed: OTA, Exely, front desk bookings, and every booking made before today.
-- =====================================================================

-- 1) pay_hold = "waiting for online payment until ..." (empty = normal booking)
alter table public.bookings add column if not exists pay_hold timestamptz;
alter table public.booking_rooms add column if not exists unpaid boolean not null default false;
create index if not exists bookings_pay_hold on public.bookings (pay_hold) where pay_hold is not null;

-- 2) new booking from the booking page, the short stay page or the guest chat = waiting for payment
create or replace function public.staylo_trg_hold_new() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'new' and coalesce(new.paid, 0) = 0 and (
       (new.source = 'official_site' and coalesce(new.notes, '') ~* 'Payment: [^|]*(xendit|e-payment|pay online)')
    or (new.source = 'walk_in' and (coalesce(new.notes, '') ~ '^Short time [0-9.]+h \(QR\)' or coalesce(new.notes, '') ~ '^EXTEND #.*front desk chat')))
  then new.pay_hold := now() + interval '35 minutes'; end if;
  return new;
end $$;
drop trigger if exists staylo_hold_new on public.bookings;
create trigger staylo_hold_new before insert on public.bookings for each row execute function public.staylo_trg_hold_new();

create or replace function public.staylo_trg_hold_room() returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.unpaid := exists (select 1 from bookings where id = new.booking_id and pay_hold is not null);
  return new;
end $$;
drop trigger if exists staylo_hold_room on public.booking_rooms;
create trigger staylo_hold_room before insert on public.booking_rooms for each row execute function public.staylo_trg_hold_room();

-- 3) paid (or nothing has to be paid online) = a normal booking from now on
create or replace function public.staylo_trg_hold_paid() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.pay_hold is not null and new.pay_hold is not null and coalesce(new.paid, 0) > 0 then
    new.pay_hold := null; new.booked_at := now();
  end if;
  return new;
end $$;
drop trigger if exists staylo_hold_paid on public.bookings;
create trigger staylo_hold_paid before update on public.bookings for each row execute function public.staylo_trg_hold_paid();

create or replace function public.staylo_trg_hold_free() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.pay_hold is not null and new.source = 'official_site' and new.status = 'new' and coalesce(new.prepay_due, 0) <= 0 then new.pay_hold := null; end if;
  return new;
end $$;
drop trigger if exists staylo_hold_free on public.bookings;
create trigger staylo_hold_free before update of prepay_due on public.bookings for each row execute function public.staylo_trg_hold_free();

create or replace function public.staylo_trg_hold_show() returns trigger language plpgsql security definer set search_path = public as $$
declare r record; u uuid; ok boolean := true;
begin
  if old.pay_hold is null or new.pay_hold is not null then return null; end if;
  update booking_rooms set unpaid = false where booking_id = new.id and unpaid;
  -- paid too late (the room was already given free): take the same room back, else another room of the same type
  if new.status = 'cancelled' and coalesce(new.paid, 0) > 0 then
    for r in select * from booking_rooms where booking_id = new.id loop
      begin
        update booking_rooms set active = true where id = r.id;
      exception when exclusion_violation then
        select id into u from available_units(r.room_type_id, r.check_in, r.check_out) order by name limit 1;
        if u is null then ok := false;
        else
          begin update booking_rooms set unit_id = u, active = true where id = r.id;
          exception when exclusion_violation then ok := false; end;
        end if;
      end;
    end loop;
    if ok then update bookings set status = 'confirmed' where id = new.id;
    else
      update booking_rooms set active = false where booking_id = new.id;
      update bookings set notes = 'PAID LATE, NO ROOM LEFT: refund or move the guest | ' || coalesce(notes, '') where id = new.id;
    end if;
  end if;
  return null;
end $$;
drop trigger if exists staylo_hold_show on public.bookings;
create trigger staylo_hold_show after update on public.bookings for each row execute function public.staylo_trg_hold_show();

-- 4) staff do not see a booking that waits for payment (calendar, lists, reports, alerts)
drop policy if exists staylo_paid_first on public.bookings;
create policy staylo_paid_first on public.bookings as restrictive for select to authenticated using (pay_hold is null);
drop policy if exists staylo_paid_first on public.booking_rooms;
create policy staylo_paid_first on public.booking_rooms as restrictive for select to authenticated using (not unpaid);

create or replace function public.staylo_trg_hold_log() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from bookings where id = new.booking_id and pay_hold is not null) then return null; end if;
  return new;
end $$;
do $$ begin
  if to_regclass('public.activity_log') is not null then
    drop trigger if exists staylo_hold_log on public.activity_log;
    create trigger staylo_hold_log before insert on public.activity_log for each row execute function public.staylo_trg_hold_log();
  end if;
end $$;

-- 5) not paid in time: give the room free (every 2 minutes)
create or replace function public.staylo_hold_tick() returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  with x as (update bookings set status = 'cancelled' where pay_hold < now() and status = 'new' and coalesce(paid, 0) = 0 returning id)
  update booking_rooms b set active = false from x where b.booking_id = x.id and b.active;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.staylo_hold_tick() from public, anon, authenticated;
do $$ begin perform cron.unschedule('staylo-paid-first'); exception when others then null; end $$;
select cron.schedule('staylo-paid-first', '*/2 * * * *', 'select public.staylo_hold_tick()');

-- 6) short stay page, only for a rate where you allow "pay at the desk": show the booking right away
create or replace function public.public_short_desk(p_booking uuid) returns boolean language plpgsql security definer set search_path = public as $$
declare b bookings; d boolean := false;
begin
  select * into b from bookings where id = p_booking and source = 'walk_in' and status = 'new' and pay_hold is not null and notes ~ '^Short time ';
  if b.id is null then return false; end if;
  begin
    select coalesce((public_short_pays(b.property_id)->(rate_plan_id::text)->>'desk')::boolean, false) into d from booking_rooms where booking_id = b.id limit 1;
  exception when undefined_function then d := false; end;
  if d then update bookings set pay_hold = null where id = b.id; end if;
  return coalesce(d, false);
end $$;
grant execute on function public.public_short_desk(uuid) to anon, authenticated;

notify pgrst, 'reload schema';

-- RESULT: all four must say OK
select 'Hide unpaid bookings' as part, case when (select relrowsecurity from pg_class where oid = 'public.bookings'::regclass) then 'OK' else 'NOT ON - send a screenshot' end as result
union all select 'Hide unpaid rooms', case when (select relrowsecurity from pg_class where oid = 'public.booking_rooms'::regclass) then 'OK' else 'NOT ON - send a screenshot' end
union all select 'Free unpaid rooms by itself', case when exists (select 1 from cron.job where jobname = 'staylo-paid-first' and active) then 'OK' else 'NOT ON - send a screenshot' end
union all select 'Show when paid', case when exists (select 1 from pg_trigger where tgname = 'staylo_hold_show') then 'OK' else 'NOT ON - send a screenshot' end;
