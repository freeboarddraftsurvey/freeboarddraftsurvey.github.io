-- StayLock guest key: guests from Agoda / Booking.com / Hostelworld (no email in Staylo) sign in with their
-- booking number (Exely number, OTA confirmation number or Staylo number) + their last name.
-- The key page then works like a key link (sl_shares). Put the link in Exely's Welcome email.
-- Needs staylock_guest_app.sql first. Safe to run more than once. At the end it shows 1 row: OK.

create or replace function public.guest_find(p_ref text, p_last text)
returns json language plpgsql security definer set search_path = public as $$
declare b record; r text := upper(regexp_replace(coalesce(p_ref, ''), '\s', '', 'g')); l text := lower(trim(coalesce(p_last, ''))); v_end timestamptz; v_tok text;
begin
  if length(r) < 4 or length(l) < 2 then return null; end if;
  select bk.id, bk.booking_no into b from bookings bk join guests g on g.id = bk.guest_id
   where bk.status not in ('cancelled', 'no_show', 'checked_out')
     and (upper(bk.import_ref) = 'EXELY:' || r or upper(coalesce(bk.channel_ref, '')) = r or upper(bk.booking_no::text) = r)
     and (lower(trim(coalesce(g.last_name, ''))) = l or lower(trim(concat_ws(' ', g.first_name, g.last_name))) = l
          or lower(trim(concat_ws(' ', g.last_name, g.first_name))) = l)
   order by bk.created_at desc limit 1;
  if b.id is null then return null; end if;
  select max(check_out) into v_end from booking_rooms where booking_id = b.id and coalesce(active, true);
  if v_end is null or v_end < now() then return null; end if;
  select token into v_tok from sl_shares where booking_id = b.id and label = 'Guest key link' and revoked_at is null and expires_at > now() limit 1;
  if v_tok is null then
    loop
      v_tok := (select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '') from generate_series(1, 8));
      exit when not exists (select 1 from sl_shares where token = v_tok);
    end loop;
    insert into sl_shares (booking_id, token, expires_at, label) values (b.id, v_tok, v_end, 'Guest key link');
  end if;
  return json_build_object('code', b.booking_no, 'token', v_tok);
end $$;
grant execute on function public.guest_find(text, text) to anon, authenticated;

select 'guest_find' as item, case when to_regprocedure('public.guest_find(text,text)') is not null then 'OK' else 'MISSING' end as result;
