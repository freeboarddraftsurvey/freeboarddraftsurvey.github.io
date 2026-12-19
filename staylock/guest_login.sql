-- Staylo: guest sign-in on the booking page (code by email) + "My bookings and member level".
-- Run once in Supabase > SQL Editor. Safe to run again. Needs the send-email function deployed.
create table if not exists guest_login_codes (
  id bigserial primary key, property_id uuid not null, email text not null,
  code_hash text not null, expires_at timestamptz not null, tries int not null default 0, created_at timestamptz not null default now());
create table if not exists guest_sessions (
  token text primary key, property_id uuid not null, email text not null, expires_at timestamptz not null);
alter table guest_login_codes enable row level security;
alter table guest_sessions enable row level security;
revoke all on guest_login_codes, guest_sessions from anon, authenticated;

create extension if not exists pgcrypto;

-- 1) guest asks for a code (max 3 per 15 minutes per email)
create or replace function guest_code_request(p_property uuid, p_email text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare e text := lower(trim(p_email)); c text; sec text; nm text;
begin
  if e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then return json_build_object('ok', false, 'error', 'Please enter a valid email.'); end if;
  if (select count(*) from guest_login_codes where email = e and created_at > now() - interval '15 minutes') >= 3 then
    return json_build_object('ok', false, 'error', 'Too many codes asked. Please wait 15 minutes.'); end if;
  c := lpad((floor(random() * 1000000))::int::text, 6, '0');
  insert into guest_login_codes(property_id, email, code_hash, expires_at) values (p_property, e, crypt(c, gen_salt('bf')), now() + interval '10 minutes');
  select v into sec from staylock_private where k = 'cron_secret';
  select name into nm from properties where id = p_property;
  perform net.http_post(url := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/send-email',
    body := jsonb_build_object('type', 'guest_code', 'to', e, 'code', c, 'property', coalesce(nm, '8 Hostel')),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-secret', sec));
  return json_build_object('ok', true);
end $$;

-- 2) guest types the code, gets a session token (valid 30 days)
create or replace function guest_code_verify(p_property uuid, p_email text, p_code text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare e text := lower(trim(p_email)); r record; t text;
begin
  select * into r from guest_login_codes where property_id = p_property and email = e and expires_at > now() order by id desc limit 1;
  if r.id is null then return json_build_object('ok', false, 'error', 'The code has expired. Please ask for a new one.'); end if;
  if r.tries >= 5 then return json_build_object('ok', false, 'error', 'Too many wrong tries. Please ask for a new code.'); end if;
  if crypt(trim(p_code), r.code_hash) <> r.code_hash then update guest_login_codes set tries = tries + 1 where id = r.id; return json_build_object('ok', false, 'error', 'Wrong code. Please try again.'); end if;
  delete from guest_login_codes where email = e;
  t := encode(gen_random_bytes(24), 'hex');
  insert into guest_sessions(token, property_id, email, expires_at) values (t, p_property, e, now() + interval '30 days');
  return json_build_object('ok', true, 'token', t);
end $$;

-- 3) what the signed-in guest sees: bookings, nights stayed, member level and discount
create or replace function guest_portal(p_token text) returns json
language plpgsql stable security definer set search_path = public as $$
declare s record; lv jsonb; nights int; cur jsonb := null; nxt jsonb := null; x jsonb; nm text;
begin
  select * into s from guest_sessions where token = p_token and expires_at > now();
  if s.token is null then return json_build_object('ok', false); end if;
  select g.first_name into nm from bookings b join guests g on g.id = b.guest_id where b.property_id = s.property_id and lower(trim(g.email)) = s.email order by b.booking_no desc limit 1;
  select coalesce(sum(greatest(1, (br.check_out::date - br.check_in::date))), 0) into nights
    from bookings b join guests g on g.id = b.guest_id join booking_rooms br on br.booking_id = b.id
   where b.property_id = s.property_id and lower(trim(g.email)) = s.email and b.status not in ('cancelled','no_show') and br.check_out <= now() and coalesce(br.active, true);
  select coalesce(ps.settings->'lp_set'->'levels', '[{"name":"Classic Level","disc":0},{"name":"Silver Level","disc":5,"n":2},{"name":"Gold Level","disc":10,"n":8},{"name":"Premium Level","disc":15,"n":15}]'::jsonb)
    into lv from property_settings ps where ps.property_id = s.property_id order by length(ps.settings::text) desc limit 1;
  if lv is null then lv := '[{"name":"Classic Level","disc":0},{"name":"Silver Level","disc":5,"n":2},{"name":"Gold Level","disc":10,"n":8},{"name":"Premium Level","disc":15,"n":15}]'::jsonb; end if;
  for x in select * from jsonb_array_elements(lv) loop
    if coalesce((x->>'n')::int, 0) <= nights then cur := x; elsif nxt is null then nxt := x; end if;
  end loop;
  return json_build_object('ok', true, 'email', s.email, 'first_name', nm, 'nights', nights, 'level', cur, 'next', nxt,
    'bookings', coalesce((select json_agg(z order by z->>'check_in' desc) from (
      select json_build_object('booking_no', b.booking_no, 'status', b.status, 'total', b.total, 'paid', b.paid,
        'check_in', min(br.check_in), 'check_out', max(br.check_out), 'room', min(rt.name), 'plan', min(rp.name), 'adults', max(br.adults),
        'units', string_agg(distinct u.name, ', '),
        'payment', substring(b.notes from 'Payment: ([^|]+)'),
        'keys', case when max(br.check_out) > now() and b.status not in ('cancelled','no_show') then (
            select json_agg(json_build_object('door', d.name, 'pin', ga.pin, 'from', ga.valid_from, 'to', ga.valid_to, 'ready', ga.status = 'active'))
            from guest_access ga left join doors d on d.id = ga.door_id where ga.booking_id = b.id and ga.status in ('active','pending')) end,
        'wifi', case when max(br.check_out) > now() and b.status not in ('cancelled','no_show') then (
            select json_agg(json_build_object('code', w.code, 'ssid', coalesce(ws.ssid, 'Guest WiFi'), 'minutes', w.minutes))
            from wifi_codes w left join wifi_sites ws on ws.property_id = w.property_id and ws.site = w.site where w.booking_id = b.id and w.status = 'given') end) as z
      from bookings b join guests g on g.id = b.guest_id join booking_rooms br on br.booking_id = b.id
      left join room_types rt on rt.id = br.room_type_id left join rate_plans rp on rp.id = br.rate_plan_id left join units u on u.id = br.unit_id
      where b.property_id = s.property_id and lower(trim(g.email)) = s.email and coalesce(br.active, true) group by b.id order by min(br.check_in) desc limit 20) q), '[]'));
end $$;

create or replace function guest_logout(p_token text) returns void language sql security definer set search_path = public as $$ delete from guest_sessions where token = p_token; $$;
grant execute on function guest_code_request(uuid, text), guest_code_verify(uuid, text, text), guest_portal(text), guest_logout(text) to anon, authenticated;
