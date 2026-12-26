-- =====================================================================
-- WI-FI CODES: 1-day codes, one code per phone per day of the stay,
-- up to 6 phones per booking (the guest AI can add more phones).
-- Omada: make the vouchers with Duration 1 day and 1 device per code.
-- HOW TO RUN: Supabase > SQL Editor > New query > paste ALL > Run. Safe to run again.
-- =====================================================================

alter table wifi_codes add column if not exists phone_set int not null default 1;   -- 1 = first phone, 2 = second phone, …

drop function if exists wifi_assign(uuid);
drop function if exists wifi_assign(uuid, int);

-- give a booking its Wi-Fi codes: for each phone, codes that cover the whole stay (1-day codes: one per day).
-- p_phones: how many phones the guest wants now (null = keep what they have, at least 1). Never more than 6.
-- Codes already given stay; a longer stay (extension) gets more codes.
create or replace function wifi_assign(p_booking uuid, p_phones int default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare bk bookings; s record; c wifi_codes; need int; n int; k int; phones int;
begin
  select * into bk from bookings where id = p_booking;
  if bk.id is null then return '[]'::jsonb; end if;
  if auth.uid() is not null and not exists (select 1 from properties where id = bk.property_id and organization_id = my_org()) then
    raise exception 'Not allowed';
  end if;
  phones := least(6, greatest(1, coalesce(p_phones, 0),
              coalesce((select max(phone_set) from wifi_codes where booking_id = p_booking and status = 'given'), 1)));
  if bk.status not in ('cancelled', 'no_show') then
    for s in
      select wifi_site_of(br.property_id, u.name) as site, min(br.check_in) as cin, max(br.check_out) as cout
      from booking_rooms br join units u on u.id = br.unit_id
      where br.booking_id = p_booking and coalesce(br.active, true)
      group by 1
    loop
      for k in 1..phones loop
        need := greatest(60, ceil(extract(epoch from (s.cout - s.cin)) / 60)::int)
                - coalesce((select sum(minutes) from wifi_codes where booking_id = p_booking and site = s.site and status = 'given' and phone_set = k), 0);
        n := 0;
        while need > 0 and n < 40 loop
          select * into c from wifi_codes
            where property_id = bk.property_id and site = s.site and status = 'free' and minutes >= need
            order by minutes, id limit 1 for update skip locked;
          if c.id is null then
            select * into c from wifi_codes
              where property_id = bk.property_id and site = s.site and status = 'free'
              order by minutes desc, id limit 1 for update skip locked;
          end if;
          exit when c.id is null;  -- no codes left for this Wi-Fi
          update wifi_codes set status = 'given', booking_id = p_booking, given_at = now(), phone_set = k where id = c.id;
          need := need - c.minutes; n := n + 1;
        end loop;
      end loop;
    end loop;
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('code', w.code, 'site', w.site, 'minutes', w.minutes, 'phone', w.phone_set,
            'ssid', coalesce(ws.ssid, 'Wi-Fi')) order by w.phone_set, w.given_at, w.id)
          from wifi_codes w left join wifi_sites ws on ws.property_id = w.property_id and ws.site = w.site
          where w.booking_id = p_booking and w.status = 'given'), '[]'::jsonb);
end $$;
revoke all on function wifi_assign(uuid, int) from public, anon;
grant execute on function wifi_assign(uuid, int) to authenticated, service_role;

notify pgrst, 'reload schema';
select 'OK: Wi-Fi codes per phone (max 6)' as result;
