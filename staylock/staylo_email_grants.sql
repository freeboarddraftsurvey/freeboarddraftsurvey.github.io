-- Booking emails: let the email server read extras (early check-in, late check-out, services, transfer) for the price breakdown.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
grant select on booking_services, booking_rooms, booking_room_prices, room_types, rate_plans, cancellation_policies, guests, properties, property_settings to service_role;
select 'ok' as staylo_email_grants;
