-- =====================================================================
-- Staylo: the guest sees the free ROOM NUMBERS and chooses one (website booking page and short stay page).
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again. Changes no bookings, prices or settings.
-- =====================================================================

-- 1) free room numbers per room type, for nights (p_in + p_nights) or for a short stay (p_start + p_hours)
create or replace function public.public_free_rooms(p_property uuid, p_in date default null, p_nights int default null,
  p_start timestamptz default null, p_hours numeric default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare pr properties; a timestamptz; z timestamptz; o jsonb;
begin
  select * into pr from properties where id = p_property;
  if pr.id is null then return '{}'::jsonb; end if;
  if p_in is not null then
    if coalesce(p_nights, 0) not between 1 and 60 then return '{}'::jsonb; end if;
    a := greatest((p_in + pr.default_check_in) at time zone pr.timezone, now());
    z := ((p_in + p_nights) + pr.default_check_out) at time zone pr.timezone;
  else
    if coalesce(p_hours, 0) <= 0 or p_hours > 24 then return '{}'::jsonb; end if;
    a := coalesce(p_start, now()); z := a + make_interval(mins => (p_hours * 60)::int);
    if a > now() + interval '49 hours' then return '{}'::jsonb; end if;
  end if;
  if z <= a then return '{}'::jsonb; end if;
  select coalesce(jsonb_object_agg(rt.id, l.j), '{}'::jsonb) into o
    from room_types rt cross join lateral
      (select jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name) order by u.name) j from available_units(rt.id, a, z) u) l
   where rt.property_id = p_property and rt.active and l.j is not null;
  return o;
end $$;
grant execute on function public.public_free_rooms(uuid, date, int, timestamptz, numeric) to anon, authenticated;

-- 2) put a brand new booking in the room the guest chose (only used by the two functions below)
create or replace function public.staylo_put_unit(p_booking uuid, p_unit uuid, p_timed boolean) returns text
language plpgsql security definer set search_path = public as $$
declare r booking_rooms; nm text; why text;
begin
  select * into r from booking_rooms where booking_id = p_booking limit 1;
  select name into nm from units where id = p_unit and room_type_id = r.room_type_id;
  if nm is null then raise exception 'Sorry, this room was just taken. Please choose another room.'; end if;
  if r.unit_id = p_unit then return nm; end if;
  why := case when p_timed then 'Sorry, room ' || nm || ' is not free for the early check-in or late check-out. Please choose the standard time or another room.'
              else 'Sorry, room ' || nm || ' was just taken. Please choose another room.' end;
  update booking_rooms set active = false where id = r.id;
  if not exists (select 1 from available_units(r.room_type_id, r.check_in, r.check_out) u where u.id = p_unit) then raise exception '%', why; end if;
  update booking_rooms set unit_id = p_unit, active = true where id = r.id;
  return nm;
exception when exclusion_violation then raise exception '%', why;
end $$;
revoke all on function public.staylo_put_unit(uuid, uuid, boolean) from public, anon, authenticated;

-- 3) same booking functions as before + the chosen room. If the room is gone, nothing is booked.
create or replace function public.public_book_room(p_unit uuid, p_property uuid, p_room_type uuid, p_plan uuid, p_in date, p_nights integer, p_adults integer,
  p_first text, p_last text, p_email text, p_phone text, p_code text default null, p_pay integer default 0, p_mobile boolean default false,
  p_notes text default null, p_extras jsonb default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  r := public_book2(p_property => p_property, p_room_type => p_room_type, p_plan => p_plan, p_in => p_in, p_nights => p_nights, p_adults => p_adults,
    p_first => p_first, p_last => p_last, p_email => p_email, p_phone => p_phone, p_code => p_code, p_pay => p_pay, p_mobile => p_mobile, p_notes => p_notes, p_extras => p_extras);
  return r || jsonb_build_object('room', staylo_put_unit((r->>'booking_id')::uuid, p_unit, coalesce(p_extras->>'early', '') <> '' or coalesce(p_extras->>'late', '') <> ''));
end $$;
grant execute on function public.public_book_room(uuid, uuid, uuid, uuid, date, integer, integer, text, text, text, text, text, integer, boolean, text, jsonb) to anon, authenticated;

create or replace function public.public_short_book_room(p_unit uuid, p_property uuid, p_room_type uuid, p_plan uuid, p_start timestamptz,
  p_adults int, p_first text, p_last text, p_email text, p_phone text, p_token text default null, p_code text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  r := public_short_book(p_property => p_property, p_room_type => p_room_type, p_plan => p_plan, p_start => p_start, p_adults => p_adults,
    p_first => p_first, p_last => p_last, p_email => p_email, p_phone => p_phone, p_token => p_token, p_code => p_code);
  return r || jsonb_build_object('room', staylo_put_unit((r->>'booking_id')::uuid, p_unit, false));
end $$;
grant execute on function public.public_short_book_room(uuid, uuid, uuid, uuid, timestamptz, int, text, text, text, text, text, text) to anon, authenticated;

notify pgrst, 'reload schema';

-- RESULT: the rooms a guest can choose for tonight (1 night)
select rt.name as room_type, coalesce((select string_agg(x->>'name', ', ') from jsonb_array_elements(f.j->(rt.id::text)) x), 'none free') as free_rooms_tonight
  from properties p
  cross join lateral (select public_free_rooms(p.id, (now() at time zone p.timezone)::date, 1) j) f
  join room_types rt on rt.property_id = p.id and rt.active
 order by 1;
