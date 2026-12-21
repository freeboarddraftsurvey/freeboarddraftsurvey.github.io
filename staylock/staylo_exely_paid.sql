-- Exely bookings already copied into Staylo: mark OTA bookings as fully paid (guests paid the OTA by card).
-- Hostelworld (deposit only, rest on arrival), front desk and website bookings are left as they are
-- (website: paid only when Exely shows the payment).
-- Only stays that are not finished yet. Door keys for these bookings go out by themselves.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
update bookings b set paid = b.total
 where b.import_ref like 'exely:%'
   and coalesce(b.source, '') not in ('hostelworld', 'front_desk', 'official_site')
   and b.status in ('new', 'confirmed', 'checked_in')
   and coalesce(b.paid, 0) < coalesce(b.total, 0)
   and exists (select 1 from booking_rooms br where br.booking_id = b.id and br.check_out > now());
select count(*) as now_paid_in_full from bookings
 where import_ref like 'exely:%' and source not in ('hostelworld', 'front_desk', 'official_site') and paid >= total and status in ('new','confirmed','checked_in');
