-- Staylo: "Key link" for guests with no email or phone (OTA bookings from Agoda, Booking.com...)
-- Staff make a private key link and paste it in the OTA chat (or WhatsApp, Messenger). The link opens the guest key page
-- with the door codes, the AI front desk and payments. It stops by itself at check-out. Needs staylock_guest_app.sql first.
-- Safe to run more than once. At the end it shows 1 row: OK.

create or replace function public.staff_key_link(p_booking uuid)
returns json language plpgsql security definer set search_path = public as $$
declare b record; v_end timestamptz; v_tok text;
begin
  select bk.id, bk.booking_no into b from bookings bk join properties p on p.id = bk.property_id
   where bk.id = p_booking and p.organization_id = my_org() and bk.status not in ('cancelled', 'no_show', 'checked_out');
  if b.id is null then raise exception 'Booking not found or not active'; end if;
  select max(check_out) into v_end from booking_rooms where booking_id = b.id and coalesce(active, true);
  if v_end is null or v_end < now() then raise exception 'This stay has ended'; end if;
  select token into v_tok from sl_shares where booking_id = b.id and label = 'Guest key link' and revoked_at is null and expires_at > now() limit 1;
  if v_tok is null then
    loop
      v_tok := (select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '') from generate_series(1, 8));
      exit when not exists (select 1 from sl_shares where token = v_tok);
    end loop;
    insert into sl_shares (booking_id, token, expires_at, label) values (b.id, v_tok, v_end, 'Guest key link');
  else
    update sl_shares set expires_at = v_end where token = v_tok;   -- follows an extended stay
  end if;
  return json_build_object('token', v_tok, 'no', b.booking_no, 'until', v_end);
end $$;
revoke all on function public.staff_key_link(uuid) from public, anon;
grant execute on function public.staff_key_link(uuid) to authenticated;

select 'staff_key_link' as item, case when to_regprocedure('public.staff_key_link(uuid)') is not null then 'OK' else 'MISSING' end as result;
