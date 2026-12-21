-- =====================================================================
-- Xendit online payment: remembers each payment link and its result.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
-- =====================================================================
create table if not exists xendit_invoices (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid references bookings(id) on delete cascade,
  property_id uuid references properties(id) on delete cascade,
  external_id text unique,
  xendit_id text,
  amount numeric(12,2),
  invoice_url text,
  status text default 'pending',   -- pending / paid / expired
  channel text,
  created_at timestamptz default now(),
  paid_at timestamptz
);
create index if not exists xendit_invoices_booking on xendit_invoices(booking_id);
alter table xendit_invoices enable row level security;
drop policy if exists xendit_invoices_read on xendit_invoices;
create policy xendit_invoices_read on xendit_invoices for select to authenticated
  using (exists (select 1 from properties p where p.id = xendit_invoices.property_id and p.organization_id = my_org()));
grant select on xendit_invoices to authenticated;
grant all on xendit_invoices to service_role;
-- the two Xendit functions read bookings and save payments with the server key
grant select, update on bookings to service_role;
grant select, insert on payments to service_role;
grant select on guests, properties to service_role;
notify pgrst, 'reload schema';
select 'ok' as staylo_xendit;
