-- StayLock Key app: photos, name and reception phone from Staylo → Settings → Guest key app.
-- Same guest_stay as before, it now also returns property.app = { name, phone, photos[], logo }
-- and terms = the cancellation / early-late rules of the rate the guest booked.
-- Keys: only doors that have a lock connected are shown to the guest.
-- Share my key: sl_shares + guest_share_create / guest_share_stop (a friend signs in with the share code).
-- Safe to run more than once.

-- ---------- Share my key: a friend gets the same key with a share code (8 letters) instead of the email ----------
create table if not exists sl_shares (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references bookings(id) on delete cascade,
  token text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
alter table sl_shares add column if not exists label text;          -- who the key is for (name the guest typed)
alter table sl_shares add column if not exists last_used_at timestamptz;
alter table sl_shares add column if not exists last_door text;
alter table sl_shares enable row level security;   -- no policies: only these functions and the server can read it
revoke all on sl_shares from anon, authenticated;

-- the guest (booking code + their own email/mobile) makes a share code; it ends at check-out
drop function if exists guest_share_create(text, text);
create or replace function guest_share_create(p_code text, p_email text, p_label text default null)
returns json language plpgsql security definer set search_path = public as $$
declare b record; v_end timestamptz; v_tok text; n int;
begin
  select bk.id into b from bookings bk join guests g on g.id = bk.guest_id
   where upper(trim(bk.booking_no::text)) = upper(trim(p_code)) and bk.status not in ('cancelled', 'no_show', 'checked_out')
     and ( lower(trim(coalesce(g.email, ''))) = lower(trim(p_email))
           or ( length(regexp_replace(p_email, '\D', '', 'g')) >= 10
                and right(regexp_replace(coalesce(g.phone, ''), '\D', '', 'g'), 10) = right(regexp_replace(p_email, '\D', '', 'g'), 10) ) )
   limit 1;
  if b.id is null then raise exception 'Only the person who booked can share the key'; end if;
  select max(check_out) into v_end from booking_rooms where booking_id = b.id and coalesce(active, true);
  if v_end is null or v_end < now() then raise exception 'This stay has ended'; end if;
  select count(*) into n from sl_shares where booking_id = b.id and revoked_at is null and expires_at > now();
  if n >= 6 then raise exception 'You already shared this key 6 times. Stop sharing first to make a new one.'; end if;
  loop
    v_tok := (select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '') from generate_series(1, 8));
    exit when not exists (select 1 from sl_shares where token = v_tok);
  end loop;
  insert into sl_shares (booking_id, token, expires_at, label) values (b.id, v_tok, v_end, nullif(left(trim(coalesce(p_label, '')), 40), ''));
  return json_build_object('token', v_tok, 'until', v_end, 'active', n + 1);
end $$;

-- stop every share of this booking (the friends' keys stop at once)
create or replace function guest_share_stop(p_code text, p_email text)
returns int language plpgsql security definer set search_path = public as $$
declare b uuid; n int;
begin
  select bk.id into b from bookings bk join guests g on g.id = bk.guest_id
   where upper(trim(bk.booking_no::text)) = upper(trim(p_code))
     and ( lower(trim(coalesce(g.email, ''))) = lower(trim(p_email))
           or ( length(regexp_replace(p_email, '\D', '', 'g')) >= 10
                and right(regexp_replace(coalesce(g.phone, ''), '\D', '', 'g'), 10) = right(regexp_replace(p_email, '\D', '', 'g'), 10) ) )
   limit 1;
  if b is null then raise exception 'Only the person who booked can stop sharing'; end if;
  update sl_shares set revoked_at = now() where booking_id = b and revoked_at is null;
  get diagnostics n = row_count; return n;
end $$;
-- the guest who booked sees who has their key and when it was last used
create or replace function guest_share_list(p_code text, p_email text)
returns json language sql stable security definer set search_path = public as $$
  select coalesce(json_agg(json_build_object('label', coalesce(s.label, 'Friend'), 'token', s.token, 'created', s.created_at,
           'last_used', s.last_used_at, 'last_door', s.last_door, 'active', s.revoked_at is null and s.expires_at > now()) order by s.created_at desc), '[]'::json)
    from sl_shares s join bookings bk on bk.id = s.booking_id join guests g on g.id = bk.guest_id
   where upper(trim(bk.booking_no::text)) = upper(trim(p_code))
     and ( lower(trim(coalesce(g.email, ''))) = lower(trim(p_email))
           or ( length(regexp_replace(p_email, '\D', '', 'g')) >= 10
                and right(regexp_replace(coalesce(g.phone, ''), '\D', '', 'g'), 10) = right(regexp_replace(p_email, '\D', '', 'g'), 10) ) );
$$;
grant execute on function guest_share_list(text, text) to anon, authenticated;
grant execute on function guest_share_create(text, text, text) to anon, authenticated;
grant execute on function guest_share_stop(text, text) to anon, authenticated;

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
                 and right(regexp_replace(coalesce(g.phone, ''), '\D', '', 'g'), 10) = right(regexp_replace(p_email, '\D', '', 'g'), 10) )
            or exists (select 1 from sl_shares s where s.booking_id = bk.id and s.token = upper(trim(p_email))
                         and s.revoked_at is null and s.expires_at > now()) )
      and bk.status not in ('cancelled', 'no_show')
    limit 1
  )
  select case when not exists (select 1 from b) then null else json_build_object(
    'booking_no', (select booking_no from b),
    'status',     (select status from b),
    'first_name', (select first_name from b),
    'last_name',  (select last_name from b),
    'shared',     exists (select 1 from sl_shares s where s.booking_id = (select id from b) and s.token = upper(trim(p_email))),
    'property',   (select json_build_object('name', p.name,
                    'app', (select ps.settings->'gkey' from property_settings ps where ps.property_id = p.id))
                  from properties p where p.id = (select property_id from b)),
    -- the rules of the rate the guest booked (Staylo → rate plans → cancellation policy / early-late rule)
    'terms', coalesce((
      select json_agg(distinct jsonb_build_object(
               'plan', rp.name, 'hourly', rp.stay_type = 'hourly', 'hours', rp.duration_hours,
               'cancel_name', cp.name, 'cancel_desc', cp.description, 'free_hours', cp.free_until_hours_before, 'penalty', cp.penalty_percent,
               'ci_name', cr.name, 'ci_desc', cr.description, 'early_fee', cr.early_checkin_fee, 'late_fee', cr.late_checkout_fee))
      from booking_rooms br
      join rate_plans rp on rp.id = br.rate_plan_id
      left join cancellation_policies cp on cp.id = rp.cancellation_policy_id
      left join checkin_rules cr on cr.id = rp.checkin_rule_id
      where br.booking_id = (select id from b) and coalesce(br.active, true)
    ), '[]'::json),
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
      join locks l on l.id = d.lock_id   -- only doors with a connected lock (a door without a lock is not shown)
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
