-- =====================================================================
-- STAYLOCK GRANTS 2: let the staylock-sync function read Staylo bookings
-- (fixes "Booking not found" + missing confirmation and key emails)
-- HOW TO RUN: Supabase > SQL Editor > New query > paste ALL > Run.
-- =====================================================================
grant select, update on bookings to service_role;
grant select on guests, properties, room_types, booking_rooms, units, rate_plans to service_role;
grant select, insert on payments to service_role;
