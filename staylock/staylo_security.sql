-- =====================================================================
-- Staylo + StayLock security tightening.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
-- Run AFTER staylock_staff_app.sql, staylock_staff_attendance.sql and staylock_staff_chat.sql.
-- At the end it shows a SECURITY CHECK list. Send me a screenshot of it.
-- =====================================================================

-- 1) Who is the boss? Owner or manager in Staylo (active).
create or replace function public.staylo_is_manager() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from staff s where s.id = auth.uid() and coalesce(s.active, true) and s.role in ('owner','manager'));
$$;
revoke all on function public.staylo_is_manager() from public, anon;
grant execute on function public.staylo_is_manager() to authenticated;

-- 2) StayLock staff list and attendance (pay): owner/manager only, not reception.
drop policy if exists sl_staff_org on sl_staff;
create policy sl_staff_org on sl_staff for all to authenticated
  using (staylo_is_manager() and exists (select 1 from properties p where p.id = sl_staff.property_id and p.organization_id = my_org()))
  with check (staylo_is_manager() and exists (select 1 from properties p where p.id = sl_staff.property_id and p.organization_id = my_org()));
drop policy if exists sl_att_org on sl_attendance;
create policy sl_att_org on sl_attendance for all to authenticated
  using (staylo_is_manager() and exists (select 1 from properties p where p.id = sl_attendance.property_id and p.organization_id = my_org()))
  with check (staylo_is_manager() and exists (select 1 from properties p where p.id = sl_attendance.property_id and p.organization_id = my_org()));

-- 3) Door PINs: hidden in the database from staff. Only owner/manager can read them (through staylo_pins).
do $$
declare c record; cols text := '';
begin
  for c in select column_name from information_schema.columns where table_schema = 'public' and table_name = 'guest_access' and column_name <> 'pin' loop
    cols := cols || case when cols = '' then '' else ', ' end || quote_ident(c.column_name);
  end loop;
  execute 'revoke select on public.guest_access from anon, authenticated';
  execute 'grant select (' || cols || ') on public.guest_access to authenticated';
end $$;
create or replace function public.staylo_pins(p_ids uuid[]) returns table(id uuid, pin text)
language sql stable security definer set search_path = public as $$
  select g.id, g.pin from guest_access g join properties p on p.id = g.property_id
  where g.id = any(p_ids) and p.organization_id = my_org() and staylo_is_manager();
$$;
revoke all on function public.staylo_pins(uuid[]) from public, anon;
grant execute on function public.staylo_pins(uuid[]) to authenticated;

-- 4) StayLock staff password: lock the email for 15 minutes after 5 wrong passwords.
alter table sl_staff add column if not exists fail_count int not null default 0;
alter table sl_staff add column if not exists locked_until timestamptz;

notify pgrst, 'reload schema';

-- =====================================================================
-- SECURITY CHECK (read only). Every line here is something to fix. Empty list = good.
-- =====================================================================
select 'Table without RLS (anyone with the app key may read it)' as problem, c.relname::text as item
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
union all
select 'Policy open to everyone (anon)', tablename || ' · ' || policyname
  from pg_policies where schemaname = 'public' and ('anon' = any(roles) or 'public' = any(roles)) and cmd <> 'SELECT'
union all
select 'Staff can change their own role?', tablename || ' · ' || policyname
  from pg_policies where schemaname = 'public' and tablename = 'staff' and cmd in ('UPDATE','ALL') and coalesce(qual, '') not like '%manager%' and coalesce(qual, '') not like '%owner%'
union all
select 'Public file storage (anyone with the link)', id from storage.buckets where public
union all
select 'Door PIN still readable by staff', 'guest_access.pin'
  where has_column_privilege('authenticated', 'public.guest_access', 'pin', 'SELECT')
order by 1, 2;
