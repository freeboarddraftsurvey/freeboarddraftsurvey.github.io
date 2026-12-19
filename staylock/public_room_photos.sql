-- Staylo: room photos for the public booking page and website (read only).
-- Run once in Supabase > SQL Editor. Safe to run again.
create or replace function public_room_photos(p_property uuid)
returns table(room_type_id uuid, storage_path text, sort_order int)
language sql stable security definer set search_path = public as $$
  select p.room_type_id, p.storage_path, coalesce(p.sort_order, 0)::int
  from room_type_photos p
  join room_types t on t.id = p.room_type_id
  where t.property_id = p_property
  order by p.room_type_id, coalesce(p.sort_order, 0);
$$;
grant execute on function public_room_photos(uuid) to anon, authenticated;
