-- Staylo: staff see a guest's door PIN only with their password + a selfie. Every view is saved here.
-- Run once in Supabase > SQL Editor. Safe to run again.

create table if not exists public.pin_views (
  id              bigserial primary key,
  organization_id uuid not null,
  booking_id      uuid not null references public.bookings(id) on delete cascade,
  staff_id        uuid,
  staff_name      text,
  at              timestamptz not null default now(),
  selfie          text            -- path in the private storage bucket "pin-selfies"
);
create index if not exists pin_views_booking on public.pin_views (booking_id, at desc);

alter table public.pin_views enable row level security;
drop policy if exists pin_views_boss on public.pin_views;
create policy pin_views_boss on public.pin_views for select to authenticated
  using (organization_id = my_org() and exists (select 1 from public.staff s where s.id = auth.uid() and s.role in ('owner','manager') and s.active is not false));
grant select on public.pin_views to authenticated;
grant select, insert on public.pin_views to service_role;
grant usage, select on sequence public.pin_views_id_seq to service_role;
revoke all on public.pin_views from anon;

-- private bucket for the selfies (only the server function reads and writes it)
insert into storage.buckets (id, name, public) values ('pin-selfies', 'pin-selfies', false)
  on conflict (id) do update set public = false;

notify pgrst, 'reload schema';
select 'OK: PIN views log ready' as result;
