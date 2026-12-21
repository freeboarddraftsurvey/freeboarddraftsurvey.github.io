-- =====================================================================
-- SHORT STAY WEBSITE: member login, loyalty card, promos, "free from" time
-- Run ALL in Supabase > SQL Editor > Run (after staylock_short).  Safe to run again.
-- Uses the SAME loyalty levels and promotions as your website booking engine.
-- =====================================================================

-- ---------- 1) member login (email + 6-digit code) ----------
create table if not exists short_login (email text primary key, code_hash text not null, expires timestamptz not null, tries int not null default 0, sent_at timestamptz not null default now());
create table if not exists short_session (token text primary key, email text not null, expires timestamptz not null, created_at timestamptz not null default now());
alter table short_login enable row level security;     -- no policies: only the functions below use them
alter table short_session enable row level security;
grant select, insert, update, delete on short_login, short_session to service_role;
insert into staylock_private (k, v) values ('otp_salt', md5(random()::text || clock_timestamp()::text)) on conflict (k) do nothing;

create or replace function public.public_short_verify(p_email text, p_code text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r short_login; salt text; tok text; em text := lower(trim(coalesce(p_email,'')));
begin
  select * into r from short_login where email = em;
  if not found or r.expires < now() then raise exception 'The code expired. Ask for a new code.'; end if;
  if r.tries >= 5 then raise exception 'Too many tries. Ask for a new code.'; end if;
  select v into salt from staylock_private where k = 'otp_salt';
  if md5(em || ':' || trim(coalesce(p_code,'')) || ':' || salt) <> r.code_hash then
    update short_login set tries = tries + 1 where email = em;
    raise exception 'Wrong code. Please check your email.';
  end if;
  delete from short_login where email = em;
  tok := md5(random()::text || clock_timestamp()::text || em) || md5(random()::text);
  insert into short_session (token, email, expires) values (tok, em, now() + interval '60 days');
  return jsonb_build_object('token', tok, 'email', em);
end $$;
grant execute on function public.public_short_verify(text, text) to anon, authenticated;

create or replace function short_email(p_token text) returns text
language sql stable security definer set search_path = public as $$
  select email from short_session where token = p_token and expires > now()
$$;

-- ---------- 2) loyalty level for an email (same rules as the website) ----------
create or replace function short_loyalty(p_property uuid, p_email text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare st jsonb; lp jsonb; lv jsonb; nx jsonb; done numeric := 0; gname text;
begin
  select settings into st from property_settings where property_id = p_property; st := coalesce(st, '{}');
  lp := coalesce(st->'lp_set', '{"on":true,"earn":"nights","levels":[{"name":"Classic Level","disc":0},{"name":"Silver Level","disc":5,"n":2},{"name":"Gold Level","disc":10,"n":8},{"name":"Premium Level","disc":15,"n":15}]}');
  if coalesce(trim(p_email),'') = '' then return null; end if;
  if coalesce(lp->>'earn','nights') = 'nights' then
    select coalesce(sum(greatest(1, br.check_out::date - br.check_in::date)),0) into done
      from bookings b join guests gu on gu.id = b.guest_id join booking_rooms br on br.booking_id = b.id
     where b.property_id = p_property and b.status = 'checked_out' and lower(gu.email) = lower(trim(p_email));
  else
    select count(*) into done from bookings b join guests gu on gu.id = b.guest_id
     where b.property_id = p_property and b.status = 'checked_out' and lower(gu.email) = lower(trim(p_email));
  end if;
  select x into lv from jsonb_array_elements(coalesce(lp->'levels','[]')) x
   where coalesce((x->>'n')::numeric, 0) <= done order by coalesce((x->>'n')::numeric, 0) desc limit 1;
  select x into nx from jsonb_array_elements(coalesce(lp->'levels','[]')) x
   where coalesce((x->>'n')::numeric, 0) > done order by coalesce((x->>'n')::numeric, 0) limit 1;
  select trim(coalesce(gu.first_name,'') || ' ' || coalesce(gu.last_name,'')) into gname
    from guests gu where gu.property_id = p_property and lower(gu.email) = lower(trim(p_email)) limit 1;
  return jsonb_build_object('on', coalesce((lp->>'on')::boolean, true), 'earn', coalesce(lp->>'earn','nights'), 'done', done,
    'level', coalesce(lv->>'name', 'Member'), 'disc', case when coalesce((lp->>'on')::boolean, true) then coalesce((lv->>'disc')::numeric, 0) else 0 end,
    'next', nx->>'name', 'next_n', (nx->>'n')::numeric, 'next_disc', (nx->>'disc')::numeric, 'name', nullif(gname,''),
    'levels', coalesce(lp->'levels','[]'));
end $$;

-- ---------- 3) price for one short stay with promo + member discount ----------
create or replace function short_offer(p_property uuid, p_room_type uuid, p_plan uuid, p_start timestamptz, p_adults int, p_email text, p_code text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare pr properties; st jsonb; base numeric; pm jsonb; best numeric := 0; bname text; lpct numeric := 0; lname text; loy jsonb;
        code text := upper(trim(coalesce(p_code,''))); d date; pct numeric; total numeric;
begin
  select * into pr from properties where id = p_property;
  select settings into st from property_settings where property_id = p_property; st := coalesce(st, '{}');
  d := (p_start at time zone pr.timezone)::date;
  base := short_price(p_plan, p_room_type, d, p_adults);
  if base is null then return null; end if;
  for pm in select * from jsonb_array_elements(coalesce(st->'promos','[]')) loop
    if coalesce((pm->>'active')::boolean, true) = false then continue; end if;
    if not ((pm->>'type' = 'date') or (pm->>'type' = 'promo' and code <> '' and upper(coalesce(pm->>'code','')) = code) or (pm->>'type' = 'mobile')) then continue; end if;
    if nullif(pm->>'stay_from','') is not null and d < (pm->>'stay_from')::date then continue; end if;
    if nullif(pm->>'stay_to','') is not null and d > (pm->>'stay_to')::date then continue; end if;
    if nullif(pm->>'disp_from','') is not null and current_date < (pm->>'disp_from')::date then continue; end if;
    if nullif(pm->>'disp_to','') is not null and current_date > (pm->>'disp_to')::date then continue; end if;
    if jsonb_array_length(coalesce(pm->'plans','[]')) > 0 and not (pm->'plans') ? p_plan::text then continue; end if;
    if jsonb_array_length(coalesce(pm->'rts','[]')) > 0 and not (pm->'rts') ? p_room_type::text then continue; end if;
    if coalesce((pm->>'amount')::numeric,0) > best then best := (pm->>'amount')::numeric; bname := pm->>'name'; end if;
  end loop;
  if coalesce(p_email,'') <> '' then
    loy := short_loyalty(p_property, p_email);
    if loy is not null then lpct := coalesce((loy->>'disc')::numeric, 0); lname := loy->>'level'; end if;
  end if;
  pct := least(best + lpct, 90);
  total := round(ceil(base * (1 - pct/100) * 100) / 100, 2);
  return jsonb_build_object('base', base, 'total', total, 'pct', pct, 'promo', bname, 'promo_pct', best, 'loyalty_pct', lpct, 'loyalty', lname);
end $$;

-- ---------- 4) short stay website: rooms, prices, free now / free from ----------
create or replace function public.public_short_quote(p_property uuid, p_start timestamptz default null, p_adults int default 1,
  p_token text default null, p_code text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare pr properties; t0 timestamptz; em text; rows jsonb := '[]'; r record; off jsonb; free int; nf timestamptz; tt timestamptz; i int;
begin
  select * into pr from properties where id = p_property;
  if not found then return jsonb_build_object('rooms', '[]'::jsonb); end if;
  t0 := coalesce(p_start, now());
  if t0 < now() - interval '15 minutes' or t0 > now() + interval '48 hours' then return jsonb_build_object('rooms', '[]'::jsonb); end if;
  em := short_email(p_token);
  for r in
    select rt.id rt_id, rt.code, rt.name, rt.description, rt.max_guests, rt.sort_order, rp.id plan_id, rp.name plan_name, rp.duration_hours hrs
      from rate_plans rp join rate_plan_room_types x on x.rate_plan_id = rp.id join room_types rt on rt.id = x.room_type_id
     where rp.property_id = p_property and rp.active and rp.stay_type = 'hourly' and rp.duration_hours > 0
       and 'front_desk' = any(rp.sales_channels) and rt.active and rt.max_guests >= coalesce(p_adults, 1)
     order by rp.duration_hours, rt.sort_order, rt.code
  loop
    off := short_offer(p_property, r.rt_id, r.plan_id, t0, coalesce(p_adults,1), em, p_code);
    if off is null then continue; end if;
    select count(*)::int into free from available_units(r.rt_id, t0, t0 + make_interval(hours => r.hrs));
    nf := null;
    if free = 0 then
      for i in 1..48 loop
        tt := date_trunc('hour', t0) + make_interval(mins => 30 * i);
        if exists (select 1 from available_units(r.rt_id, tt, tt + make_interval(hours => r.hrs))) then nf := tt; exit; end if;
      end loop;
    end if;
    rows := rows || (jsonb_build_object('room_type_id', r.rt_id, 'code', r.code, 'name', r.name, 'description', r.description,
      'max_guests', r.max_guests, 'rate_plan_id', r.plan_id, 'plan_name', r.plan_name, 'hours', r.hrs, 'free', free, 'free_from', nf) || off);
  end loop;
  return jsonb_build_object('rooms', rows, 'member', case when em is null then null else short_loyalty(p_property, em) || jsonb_build_object('email', em) end);
end $$;
grant execute on function public.public_short_quote(uuid, timestamptz, int, text, text) to anon, authenticated;

create or replace function public.public_short_me(p_property uuid, p_token text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare em text;
begin
  em := short_email(p_token);
  if em is null then return null; end if;
  return short_loyalty(p_property, em) || jsonb_build_object('email', em,
    'stays', (select coalesce(jsonb_agg(jsonb_build_object('no', b.booking_no, 'in', br.check_in, 'out', br.check_out, 'status', b.status) order by br.check_in desc), '[]')
                from (select b0.id, b0.booking_no, b0.status, b0.booked_at from bookings b0 join guests gu on gu.id = b0.guest_id
                       where b0.property_id = p_property and lower(gu.email) = em order by b0.booked_at desc limit 5) b
                join booking_rooms br on br.booking_id = b.id));
end $$;
grant execute on function public.public_short_me(uuid, text) to anon, authenticated;

-- ---------- 5) book with promo + member price ----------
drop function if exists public.public_short_book(uuid, uuid, uuid, timestamptz, int, text, text, text, text);
create or replace function public.public_short_book(p_property uuid, p_room_type uuid, p_plan uuid, p_start timestamptz,
  p_adults int, p_first text, p_last text, p_email text, p_phone text, p_token text default null, p_code text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pr properties; rp rate_plans; u uuid; g uuid; b uuid; bno bigint; t_in timestamptz; t_out timestamptz; off jsonb; em text; nt text;
begin
  em := coalesce(short_email(p_token), lower(trim(coalesce(p_email,''))));
  if coalesce(trim(p_first),'') = '' or em = '' or coalesce(trim(p_phone),'') = '' then raise exception 'Please fill in name, email and phone'; end if;
  select * into pr from properties where id = p_property;
  select * into rp from rate_plans where id = p_plan and property_id = p_property and active and stay_type = 'hourly';
  if rp.id is null then raise exception 'This short time rate is not available'; end if;
  t_in := coalesce(p_start, now());
  if t_in < now() - interval '15 minutes' or t_in > now() + interval '48 hours' then raise exception 'Choose a start time within the next 2 days'; end if;
  t_out := t_in + make_interval(hours => rp.duration_hours);
  -- member price only for a signed-in member; promo code for everyone
  off := short_offer(p_property, p_room_type, rp.id, t_in, coalesce(p_adults, 1), short_email(p_token), p_code);
  if off is null then raise exception 'No price set for this time'; end if;
  select id into u from available_units(p_room_type, t_in, t_out) order by name limit 1;
  if u is null then raise exception 'Sorry, no room free for this time'; end if;
  insert into guests(property_id, first_name, last_name, email, phone) values (p_property, trim(p_first), trim(p_last), em, trim(p_phone)) returning id into g;
  nt := 'Short time ' || rp.duration_hours || 'h (QR)'
        || case when (off->>'promo') is not null then ' · promo ' || (off->>'promo') else '' end
        || case when coalesce((off->>'loyalty_pct')::numeric,0) > 0 then ' · member ' || (off->>'loyalty') || ' -' || (off->>'loyalty_pct') || '%' else '' end;
  insert into bookings(property_id, guest_id, status, source, currency, total, notes)
    values (p_property, g, 'new', 'walk_in', pr.currency, (off->>'total')::numeric, nt) returning id, booking_no into b, bno;
  insert into booking_rooms(booking_id, property_id, room_type_id, unit_id, rate_plan_id, check_in, check_out, adults, price)
    values (b, p_property, p_room_type, u, rp.id, t_in, t_out, coalesce(p_adults, 1), (off->>'total')::numeric);
  return jsonb_build_object('booking_id', b, 'booking_no', bno, 'total', (off->>'total')::numeric, 'currency', pr.currency, 'check_in', t_in, 'check_out', t_out);
exception when exclusion_violation then raise exception 'Sorry, this room was just taken. Please try again.';
end $$;
grant execute on function public.public_short_book(uuid, uuid, uuid, timestamptz, int, text, text, text, text, text, text) to anon, authenticated;
