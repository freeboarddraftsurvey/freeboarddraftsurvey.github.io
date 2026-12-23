-- StayLock Staff: shared rooms (female dorm, male capsule pods) that staff may open even while guests stay inside.
-- Every opening is still saved in the door log with the staff name and time.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
alter table sl_settings add column if not exists shared_doors uuid[] not null default '{}';
notify pgrst, 'reload schema';
select 'ok' as staylock_staff_shared;
