-- =====================================================================
-- WI-FI CODES (Omada voucher pool)
-- Staff import the voucher codes made in Omada (Hotspot > Vouchers).
-- When a booking is paid and the door key is sent, Staylo gives the
-- guest the Wi-Fi code(s) that cover the whole stay, from the right
-- Wi-Fi (102 or 614) for the room. Shown in the email, SMS and guest key.
-- HOW TO RUN: Supabase > SQL Editor > New query > paste ALL > Run.
-- =====================================================================

-- the Wi-Fi networks (one per Omada controller)
create table if not exists wifi_sites (
  property_id uuid not null references properties(id) on delete cascade,
  site        text not null,                 -- short name, e.g. 102 or 614
  ssid        text not null default 'Guest WiFi',
  is_default  boolean not null default false, -- rooms not listed use this Wi-Fi
  primary key (property_id, site)
);

-- which rooms use which Wi-Fi (rooms not listed use the default Wi-Fi)
create table if not exists wifi_rooms (
  property_id uuid not null references properties(id) on delete cascade,
  room        text not null,                 -- room number as in the room name, e.g. 807
  site        text not null,
  primary key (property_id, room)
);

-- the voucher codes
create table if not exists wifi_codes (
  id          bigserial primary key,
  property_id uuid not null references properties(id) on delete cascade,
  site        text not null,
  minutes     int  not null check (minutes > 0),   -- how long the code works (1 day = 1440)
  code        text not null,
  status      text not null default 'free' check (status in ('free','given','void')),
  booking_id  uuid references bookings(id) on delete set null,
  given_at    timestamptz,
  created_at  timestamptz not null default now(),
  unique (property_id, site, code)
);
create index if not exists wifi_codes_pick on wifi_codes (property_id, site, status, minutes);
create index if not exists wifi_codes_booking on wifi_codes (booking_id);

alter table wifi_sites enable row level security;
alter table wifi_rooms enable row level security;
alter table wifi_codes enable row level security;

drop policy if exists wifi_sites_org on wifi_sites;
create policy wifi_sites_org on wifi_sites for all to authenticated
  using (property_id in (select id from properties where organization_id = my_org()))
  with check (property_id in (select id from properties where organization_id = my_org()));
drop policy if exists wifi_rooms_org on wifi_rooms;
create policy wifi_rooms_org on wifi_rooms for all to authenticated
  using (property_id in (select id from properties where organization_id = my_org()))
  with check (property_id in (select id from properties where organization_id = my_org()));
drop policy if exists wifi_codes_org on wifi_codes;
create policy wifi_codes_org on wifi_codes for all to authenticated
  using (property_id in (select id from properties where organization_id = my_org()))
  with check (property_id in (select id from properties where organization_id = my_org()));

grant select, insert, update, delete on wifi_sites, wifi_rooms, wifi_codes to authenticated;
grant usage, select on sequence wifi_codes_id_seq to authenticated;
grant select on wifi_sites, wifi_rooms to service_role;
grant select, update on wifi_codes to service_role;

-- 8 Hostel: two Wi-Fi controllers. 102 = default, 614 = rooms 807-811
insert into wifi_sites (property_id, site, ssid, is_default)
  select p.id, '102', '8Hostel WIFI', true from properties p on conflict do nothing;
insert into wifi_sites (property_id, site, ssid, is_default)
  select p.id, '614', '8Hostel WIFI', false from properties p on conflict do nothing;
insert into wifi_rooms (property_id, room, site)
  select p.id, r, '614' from properties p, unnest(array['807','808','809','810','811']) r on conflict do nothing;

-- which Wi-Fi a room uses: the room number must appear in the room name (e.g. "Room 807")
create or replace function wifi_site_of(p_property uuid, p_unit_name text)
returns text language sql stable security definer set search_path = public as $$
  select coalesce(
    (select site from wifi_rooms
      where property_id = p_property
        and coalesce(p_unit_name, '') ~ ('(^|[^0-9])' || room || '([^0-9]|$)')
      order by length(room) desc limit 1),
    (select site from wifi_sites where property_id = p_property order by is_default desc, site limit 1),
    'main');
$$;

-- give a booking its Wi-Fi code(s). Codes already given stay; if the stay is longer
-- than the codes given (stay extended, or codes ran out before), more codes are added.
-- Picks the shortest code that covers what is missing; for long stays, several codes in a row.
create or replace function wifi_assign(p_booking uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare bk bookings; s record; c wifi_codes; need int; n int;
begin
  select * into bk from bookings where id = p_booking;
  if bk.id is null then return '[]'::jsonb; end if;
  -- a signed-in person may only do this for their own hostel
  if auth.uid() is not null and not exists (select 1 from properties where id = bk.property_id and organization_id = my_org()) then
    raise exception 'Not allowed';
  end if;
  if bk.status not in ('cancelled', 'no_show') then
    for s in
      select wifi_site_of(br.property_id, u.name) as site, min(br.check_in) as cin, max(br.check_out) as cout
      from booking_rooms br join units u on u.id = br.unit_id
      where br.booking_id = p_booking and coalesce(br.active, true)
      group by 1
    loop
      need := greatest(60, ceil(extract(epoch from (s.cout - s.cin)) / 60)::int)
              - coalesce((select sum(minutes) from wifi_codes where booking_id = p_booking and site = s.site and status = 'given'), 0);
      n := 0;
      while need > 0 and n < 6 loop
        select * into c from wifi_codes
          where property_id = bk.property_id and site = s.site and status = 'free' and minutes >= need
          order by minutes, id limit 1 for update skip locked;
        if c.id is null then   -- no single code is long enough: take the longest, then add more
          select * into c from wifi_codes
            where property_id = bk.property_id and site = s.site and status = 'free'
            order by minutes desc, id limit 1 for update skip locked;
        end if;
        exit when c.id is null;  -- no codes left for this Wi-Fi
        update wifi_codes set status = 'given', booking_id = p_booking, given_at = now() where id = c.id;
        need := need - c.minutes; n := n + 1;
      end loop;
    end loop;
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('code', w.code, 'site', w.site, 'minutes', w.minutes,
            'ssid', coalesce(ws.ssid, 'Wi-Fi')) order by w.given_at, w.id)
          from wifi_codes w left join wifi_sites ws on ws.property_id = w.property_id and ws.site = w.site
          where w.booking_id = p_booking and w.status = 'given'), '[]'::jsonb);
end $$;
grant execute on function wifi_assign(uuid) to authenticated, service_role;

-- free codes left, per Wi-Fi and length (for the Staylo page)
create or replace function wifi_stock(p_property uuid)
returns table (site text, minutes int, free bigint, given bigint)
language sql stable security definer set search_path = public as $$
  select w.site, w.minutes, count(*) filter (where w.status = 'free'), count(*) filter (where w.status = 'given')
  from wifi_codes w
  where w.property_id = p_property
    and p_property in (select id from properties where organization_id = my_org())
  group by w.site, w.minutes order by w.site, w.minutes;
$$;
grant execute on function wifi_stock(uuid) to authenticated;

-- GUEST KEY LOGIN (same as before) + the Wi-Fi codes of the booking
create or replace function guest_stay(p_code text, p_email text)
returns json
language sql
security definer
set search_path = public
stable
as $$
  with b as (
    select bk.id, bk.booking_no, bk.status, bk.property_id,
           g.first_name, g.last_name
    from bookings bk
    join guests g on g.id = bk.guest_id
    where upper(trim(bk.booking_no::text)) = upper(trim(p_code))
      and ( lower(trim(coalesce(g.email, ''))) = lower(trim(p_email))
            or ( length(regexp_replace(p_email, '\D', '', 'g')) >= 10
                 and right(regexp_replace(coalesce(g.phone, ''), '\D', '', 'g'), 10) = right(regexp_replace(p_email, '\D', '', 'g'), 10) ) )
      and bk.status not in ('cancelled', 'no_show')
    limit 1
  )
  select case when not exists (select 1 from b) then null else json_build_object(
    'booking_no', (select booking_no from b),
    'status',     (select status from b),
    'first_name', (select first_name from b),
    'last_name',  (select last_name from b),
    'property',   (select json_build_object('name', p.name) from properties p where p.id = (select property_id from b)),
    'rooms', coalesce((
      select json_agg(json_build_object(
               'unit', u.name, 'check_in', br.check_in, 'check_out', br.check_out
             ) order by br.check_in)
      from booking_rooms br join units u on u.id = br.unit_id
      where br.booking_id = (select id from b) and coalesce(br.active, true)
    ), '[]'::json),
    'keys', coalesce((
      select json_agg(json_build_object(
               'door', d.name, 'kind', d.kind, 'model', coalesce(l.model, 'lever'),
               'pin', ga.pin, 'valid_from', ga.valid_from, 'valid_to', ga.valid_to, 'status', ga.status
             ) order by d.kind desc, d.name)
      from guest_access ga
      join doors d on d.id = ga.door_id
      left join locks l on l.id = d.lock_id
      join booking_rooms br on br.id = ga.booking_room_id
      where br.booking_id = (select id from b) and ga.status in ('pending', 'active')
    ), '[]'::json),
    'wifi', coalesce((
      select json_agg(json_build_object('ssid', coalesce(ws.ssid, 'Wi-Fi'), 'code', w.code, 'minutes', w.minutes)
             order by w.given_at, w.id)
      from wifi_codes w left join wifi_sites ws on ws.property_id = w.property_id and ws.site = w.site
      where w.booking_id = (select id from b) and w.status = 'given'
    ), '[]'::json)
  ) end;
$$;
grant execute on function guest_stay(text, text) to anon, authenticated;
