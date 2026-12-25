-- Staylo: fix "permission denied for table staff" when adding staff (Staff & roles).
-- Run once in Supabase > SQL Editor. Safe to run again.

-- 1) The staff-admin server function may write staff logins and read roles.
grant select, insert, update, delete on public.staff, public.access_roles to service_role;

-- 2) The app reads staff and roles of its own hotel only (RLS).
grant select on public.staff to authenticated;
-- Staff rows are changed only by the staff-admin function (owner/manager checked there),
-- so a staff member can never give himself a higher role from the app.
revoke insert, update, delete on public.staff from authenticated, anon;

-- 3) Roles (Reception, Housekeeping, your own roles): everyone in the hotel can read them,
--    only the owner or a manager can add, change or delete them.
alter table public.access_roles enable row level security;
grant select, insert, update, delete on public.access_roles to authenticated;
revoke all on public.access_roles from anon;
drop policy if exists access_roles_read on public.access_roles;
create policy access_roles_read on public.access_roles for select to authenticated
  using (organization_id = my_org());
drop policy if exists access_roles_write on public.access_roles;
create policy access_roles_write on public.access_roles for all to authenticated
  using (organization_id = my_org() and exists (select 1 from public.staff s where s.id = auth.uid() and s.role in ('owner','manager') and s.active is not false))
  with check (organization_id = my_org() and exists (select 1 from public.staff s where s.id = auth.uid() and s.role in ('owner','manager') and s.active is not false));

notify pgrst, 'reload schema';

-- Check: other old policies on access_roles also count (they add access). Look at this list:
select policyname, cmd, roles, qual from pg_policies where schemaname = 'public' and tablename = 'access_roles';
