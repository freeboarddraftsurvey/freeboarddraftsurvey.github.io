-- =====================================================================
-- STAYLO SHORT TIME (QR walk-in) + 60 min cleaning gap + auto key sync
-- Run ALL in Supabase > SQL Editor > Run.  Safe to run again.
-- =====================================================================

-- ---------- 1) cleaning gap between two stays in the same room ----------
alter table properties add column if not exists clean_gap_minutes int not null default 60;

create or replace function public.available_units(p_room_type uuid, p_from timestamp with time zone, p_to timestamp with time zone)
 returns setof units
 language sql
 stable
as $function$
  select u.* from units u
  left join properties pr on pr.id = u.property_id
  where u.room_type_id = p_room_type and u.active and u.status <> 'out_of_order'
    and not exists (
      select 1 from booking_rooms b
      where b.unit_id = u.id and b.active
        and b.stay && tstzrange(p_from - make_interval(mins => coalesce(pr.clean_gap_minutes, 60)),
                                p_to   + make_interval(mins => coalesce(pr.clean_gap_minutes, 60)), '[)'))
    and not exists (
      select 1 from cleaning_tasks c
      where c.unit_id = u.id and c.kind = 'maintenance' and c.status <> 'done'
        and c.due_at is not null and c.end_at is not null and c.end_at > c.due_at
        and tstzrange(c.due_at, c.end_at, '[)') && tstzrange(p_from, p_to, '[)'))
$function$;

-- ---------- 2) short time price for one plan / room type / day ----------
create or replace function public.short_price(p_plan uuid, p_room_type uuid, p_day date, p_adults int)
returns numeric language plpgsql stable security definer set search_path = public as $$
declare rp rate_plans; base numeric;
begin
  select * into rp from rate_plans where id = p_plan;
  if not found then return null; end if;
  select case when p_adults >= 2 then coalesce(d.price_2, d.price_1) else d.price_1 end into base
    from daily_rates d
   where d.rate_plan_id = coalesce(case when rp.kind = 'derived' then rp.parent_id end, rp.id)
     and d.room_type_id = p_room_type and d.rate_date = p_day and not coalesce(d.closed, false);
  if base is null then return null; end if;
  if rp.kind = 'derived' then
    base := case when rp.derive_mode = 'percent' then base * (1 + coalesce(rp.derive_value, 0) / 100.0)
                 else base + coalesce(rp.derive_value, 0) end;
  end if;
  return round(base, 2);
end $$;

-- ---------- 3) QR page: what can be booked now ----------
create or replace function public.public_short_search(p_property uuid, p_start timestamptz default null, p_adults int default 1)
returns table(room_type_id uuid, code text, name text, description text, max_guests int,
              rate_plan_id uuid, plan_name text, hours int, price numeric, free int)
language plpgsql stable security definer set search_path = public as $$
declare pr properties; t0 timestamptz;
begin
  select * into pr from properties where id = p_property;
  if not found then return; end if;
  t0 := coalesce(p_start, now());
  if t0 < now() - interval '15 minutes' or t0 > now() + interval '24 hours' then return; end if;
  return query
  select rt.id, rt.code, rt.name, rt.description, rt.max_guests,
         rp.id, rp.name, rp.duration_hours,
         short_price(rp.id, rt.id, (t0 at time zone pr.timezone)::date, p_adults),
         (select count(*)::int from available_units(rt.id, t0, t0 + make_interval(hours => rp.duration_hours)))
    from rate_plans rp
    join rate_plan_room_types x on x.rate_plan_id = rp.id
    join room_types rt on rt.id = x.room_type_id
   where rp.property_id = p_property and rp.active and rp.stay_type = 'hourly' and rp.duration_hours > 0
     and 'front_desk' = any(rp.sales_channels)
     and rt.active and rt.max_guests >= p_adults
   order by rp.duration_hours, rt.sort_order, rt.code;
end $$;
grant execute on function public.public_short_search(uuid, timestamptz, int) to anon, authenticated;

-- ---------- 4) QR page: book it ----------
create or replace function public.public_short_book(p_property uuid, p_room_type uuid, p_plan uuid, p_start timestamptz,
  p_adults int, p_first text, p_last text, p_email text, p_phone text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pr properties; rp rate_plans; u uuid; g uuid; b uuid; bno bigint; t_in timestamptz; t_out timestamptz; amt numeric;
begin
  if coalesce(trim(p_first),'') = '' or coalesce(trim(p_email),'') = '' or coalesce(trim(p_phone),'') = '' then
    raise exception 'Please fill in name, email and phone';
  end if;
  select * into pr from properties where id = p_property;
  select * into rp from rate_plans where id = p_plan and property_id = p_property and active and stay_type = 'hourly';
  if rp.id is null then raise exception 'This short time rate is not available'; end if;
  t_in := coalesce(p_start, now());
  if t_in < now() - interval '15 minutes' or t_in > now() + interval '24 hours' then raise exception 'Choose a start time within today'; end if;
  t_out := t_in + make_interval(hours => rp.duration_hours);
  amt := short_price(rp.id, p_room_type, (t_in at time zone pr.timezone)::date, coalesce(p_adults, 1));
  if amt is null then raise exception 'No price set for this time'; end if;
  select id into u from available_units(p_room_type, t_in, t_out) order by name limit 1;
  if u is null then raise exception 'Sorry, no room free for this time'; end if;
  insert into guests(property_id, first_name, last_name, email, phone)
    values (p_property, trim(p_first), trim(p_last), trim(p_email), trim(p_phone)) returning id into g;
  insert into bookings(property_id, guest_id, status, source, currency, total, notes)
    values (p_property, g, 'new', 'walk_in', pr.currency, amt, 'Short time ' || rp.duration_hours || 'h (QR)')
    returning id, booking_no into b, bno;
  insert into booking_rooms(booking_id, property_id, room_type_id, unit_id, rate_plan_id, check_in, check_out, adults, price)
    values (b, p_property, p_room_type, u, rp.id, t_in, t_out, coalesce(p_adults, 1), amt);
  return jsonb_build_object('booking_id', b, 'booking_no', bno, 'total', amt, 'currency', pr.currency,
                            'check_in', t_in, 'check_out', t_out);
exception when exclusion_violation then raise exception 'Sorry, this room was just taken. Please try again.';
end $$;
grant execute on function public.public_short_book(uuid, uuid, uuid, timestamptz, int, text, text, text, text) to anon, authenticated;

-- ---------- 5) door key as soon as a QR walk-in is PAID ----------
create or replace function staylock_sync_booking(p_booking uuid)
returns int language plpgsql security definer set search_path = public as $$
declare b record; s record; v_pin text; v_len int; v_live boolean; v_label text; n int := 0;
begin
  select bk.id, bk.status, bk.property_id, bk.source, coalesce(bk.paid,0) as paid, coalesce(bk.total,0) as total,
         trim(coalesce(g.first_name,'') || ' ' || coalesce(g.last_name,'')) as gname
    into b from bookings bk left join guests g on g.id = bk.guest_id where bk.id = p_booking;
  if not found then return 0; end if;
  select * into s from lock_settings where property_id = b.property_id;
  v_len := coalesce(s.pin_length, 6);
  v_live := b.status = 'checked_in'
         or (coalesce(s.make_pin_when, 'checkin') = 'before_arrival' and b.status in ('new','confirmed'))
         or (b.source = 'walk_in' and b.status in ('new','confirmed') and b.total > 0 and b.paid >= b.total);
  v_label := nullif(b.gname, '');
  if not v_live then
    update guest_access set status = 'deleted', valid_to = least(valid_to, now()), needs_sync = true, last_error = null, updated_at = now()
     where booking_id = b.id and status in ('pending','active','failed');
    get diagnostics n = row_count; return n;
  end if;
  select pin into v_pin from guest_access where booking_id = b.id and status in ('pending','active','failed') and pin is not null limit 1;
  if v_pin is null then v_pin := lpad(floor(random() * power(10, v_len))::bigint::text, v_len, '0'); end if;
  update guest_access ga set status = 'deleted', valid_to = least(ga.valid_to, now()), needs_sync = true, last_error = null, updated_at = now()
   where ga.booking_id = b.id and ga.status in ('pending','active','failed')
     and not exists (select 1 from booking_rooms br join door_units du on du.unit_id = br.unit_id
                      where br.id = ga.booking_room_id and br.booking_id = b.id and coalesce(br.active, true) and du.door_id = ga.door_id);
  update guest_access ga set valid_from = least(br.check_in, ga.valid_from), valid_to = br.check_out,
         label = coalesce(v_label, ga.label), needs_sync = true, last_error = null, updated_at = now()
    from booking_rooms br
   where ga.booking_id = b.id and ga.booking_room_id = br.id and ga.status in ('pending','active','failed')
     and (ga.valid_to is distinct from br.check_out or ga.valid_from > br.check_in);
  insert into guest_access (property_id, booking_id, booking_room_id, door_id, label, kind, pin, valid_from, valid_to, status, needs_sync)
  select b.property_id, b.id, br.id, du.door_id, coalesce(v_label, 'Guest'), 'pin', v_pin,
         least(br.check_in, greatest(now(), br.check_in - interval '15 minutes')), br.check_out, 'pending', true
    from booking_rooms br join door_units du on du.unit_id = br.unit_id
   where br.booking_id = b.id and coalesce(br.active, true) and br.check_out > now()
     and not exists (select 1 from guest_access ga where ga.booking_room_id = br.id and ga.door_id = du.door_id
                       and ga.status in ('pending','active','failed'));
  get diagnostics n = row_count; return n;
end $$;
revoke execute on function staylock_sync_booking(uuid) from public, anon, authenticated;

drop trigger if exists staylock_bookings_status on bookings;
create trigger staylock_bookings_status
  after update of status, paid on bookings
  for each row when (old.status is distinct from new.status or old.paid is distinct from new.paid)
  execute function staylock_trg_bookings();

-- ---------- 6) send new keys to the locks automatically (no staff tap) ----------
create extension if not exists pg_net;
create table if not exists staylock_private (k text primary key, v text not null);
alter table staylock_private enable row level security;   -- no policies: nobody reads it from the apps
grant select on staylock_private to service_role;
insert into staylock_private (k, v) values ('cron_secret', md5(random()::text || clock_timestamp()::text) || md5(random()::text)) on conflict (k) do nothing;

create or replace function staylock_kick() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare sec text;
begin
  -- only when a key is waiting to be sent (not on the sync function's own updates)
  if not exists (select 1 from nt where nt.needs_sync and nt.last_error is null) then return null; end if;
  select v into sec from staylock_private where k = 'cron_secret';
  perform net.http_post(
    url := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/staylock-sync',
    body := jsonb_build_object('action', 'sync', 'cron', true),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-secret', sec));
  return null;
end $$;

drop trigger if exists staylock_kick_sync on guest_access;
drop trigger if exists staylock_kick_ins on guest_access;
drop trigger if exists staylock_kick_upd on guest_access;
create trigger staylock_kick_ins after insert on guest_access
  referencing new table as nt for each statement execute function staylock_kick();
create trigger staylock_kick_upd after update on guest_access
  referencing new table as nt for each statement execute function staylock_kick();
