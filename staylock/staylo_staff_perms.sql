-- Staylo staff roles: "guest_contact" (add / edit the guest's email and phone) and
-- "send_key" (send the door key to the guest, copy the key link). Tick them in Staff & roles.
-- Run once in Supabase > SQL Editor. Safe to run again.

-- may the signed-in person do this? owner/manager: yes. Staff: only if their role has it ticked.
create or replace function public.staylo_can(p_perm text)
returns boolean language sql stable security definer set search_path = public as $$
  select case
    when s.id is null then true                                   -- not a Staylo staff login (other checks decide)
    when s.active is false then false
    when s.role in ('owner','manager') then true
    when s.access_role is not null then coalesce((select to_jsonb(ar.perms) ? p_perm from access_roles ar where ar.id = s.access_role), false)
    else p_perm = 'guest_contact'                                 -- built-in Reception role
  end
  from (select 1) one left join staff s on s.id = auth.uid();
$$;
revoke all on function public.staylo_can(text) from public, anon;
grant execute on function public.staylo_can(text) to authenticated;

-- Key link: only for people allowed to send keys
create or replace function public.staff_key_link(p_booking uuid)
returns json language plpgsql security definer set search_path = public as $$
declare b record; v_end timestamptz; v_tok text;
begin
  if not staylo_can('send_key') then raise exception 'Your role cannot send door keys. Ask the owner.'; end if;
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
    update sl_shares set expires_at = v_end where token = v_tok;
  end if;
  return json_build_object('token', v_tok, 'no', b.booking_no, 'until', v_end);
end $$;
revoke all on function public.staff_key_link(uuid) from public, anon;
grant execute on function public.staff_key_link(uuid) to authenticated;

notify pgrst, 'reload schema';
select 'OK: staff permissions for guest contact and door keys' as result;
