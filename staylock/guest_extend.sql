-- Extend a stay from the guest key page.
-- The booking page writes "EXTEND #<old booking>" in the new booking's notes.
-- This keeps the guest in the SAME room / bed when it is free for the new nights.
-- Run once in Supabase > SQL Editor. Safe to run again. Changes nothing else.
create or replace function staylock_extend_same_unit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_notes text; v_old text; v_prop uuid; v_unit uuid;
begin
  select notes, property_id into v_notes, v_prop from bookings where id = new.booking_id;
  v_old := substring(coalesce(v_notes, '') from 'EXTEND #([A-Za-z0-9-]+)');
  if v_old is null then return new; end if;

  -- the room / bed of the old booking, same room type
  select br.unit_id into v_unit
  from booking_rooms br join bookings b on b.id = br.booking_id
  where upper(b.booking_no::text) = upper(v_old) and b.property_id = v_prop
    and br.room_type_id = new.room_type_id and br.unit_id is not null and coalesce(br.active, true)
  order by br.check_out desc limit 1;
  if v_unit is null or v_unit = new.unit_id then return new; end if;

  -- only if nobody else has it for the new dates
  if not exists (
    select 1 from booking_rooms x join bookings y on y.id = x.booking_id
    where x.unit_id = v_unit and coalesce(x.active, true)
      and y.status not in ('cancelled', 'no_show')
      and x.booking_id <> new.booking_id
      and x.check_in < new.check_out and x.check_out > new.check_in
  ) then
    new.unit_id := v_unit;
  end if;
  return new;
end $$;

drop trigger if exists staylock_extend_same_unit on booking_rooms;
create trigger staylock_extend_same_unit before insert on booking_rooms
  for each row execute function staylock_extend_same_unit();

-- check: extension bookings and their room / bed
-- select b.booking_no, b.notes, u.name, br.check_in, br.check_out from bookings b join booking_rooms br on br.booking_id = b.id left join units u on u.id = br.unit_id where b.notes like '%EXTEND #%' order by br.check_in desc limit 10;
