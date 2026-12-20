-- Check-in form fix (Staylo): adds every guest / booking column the check-in form and guest card use,
-- creates the private bucket for ID photos and signatures, and refreshes the API.
-- Fixes: "Could not find the 'date_of_birth' column of 'guests' in the schema cache".
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again. Deletes nothing.

alter table guests add column if not exists date_of_birth date;
alter table guests add column if not exists nationality text;
alter table guests add column if not exists id_type text;
alter table guests add column if not exists id_number text;
alter table guests add column if not exists id_photo_path text;
alter table guests add column if not exists address text;
alter table guests add column if not exists country text;
alter table guests add column if not exists city text;
alter table guests add column if not exists region text;
alter table guests add column if not exists id_series text;
alter table guests add column if not exists notes text;
alter table guests add column if not exists deposit numeric default 0;
alter table guests add column if not exists status text;

alter table bookings add column if not exists checked_in_at timestamptz;
alter table bookings add column if not exists checked_in_by uuid;
alter table bookings add column if not exists checked_out_at timestamptz;
alter table bookings add column if not exists purpose text;
alter table bookings add column if not exists reg_signature_path text;

-- private bucket: ID photos and signatures (staff of the property only, never public)
insert into storage.buckets (id, name, public) values ('staylo-private', 'staylo-private', false)
on conflict (id) do update set public = false;

drop policy if exists staylo_private_read on storage.objects;
drop policy if exists staylo_private_write on storage.objects;
drop policy if exists staylo_private_update on storage.objects;
create policy staylo_private_read on storage.objects for select to authenticated
  using (bucket_id = 'staylo-private' and (storage.foldername(name))[1] in (select id::text from properties where organization_id = my_org()));
create policy staylo_private_write on storage.objects for insert to authenticated
  with check (bucket_id = 'staylo-private' and (storage.foldername(name))[1] in (select id::text from properties where organization_id = my_org()));
create policy staylo_private_update on storage.objects for update to authenticated
  using (bucket_id = 'staylo-private' and (storage.foldername(name))[1] in (select id::text from properties where organization_id = my_org()));

notify pgrst, 'reload schema';
select 'ok' as staylo_checkin_fix;
