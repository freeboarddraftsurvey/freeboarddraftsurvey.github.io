-- StayLock Key app: photos, name and reception phone from Staylo → Settings → Guest key app.
-- Same guest_stay as before, it now also returns property.app = { name, phone, photos[] }.
-- Safe to run more than once.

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
    'property',   (select json_build_object('name', p.name,
                    'app', (select ps.settings->'gkey' from property_settings ps where ps.property_id = p.id))
                  from properties p where p.id = (select property_id from b)),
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
