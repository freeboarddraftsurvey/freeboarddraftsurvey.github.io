-- Staylo: Private (discreet) short stay booking
-- 1) bookings.discreet = true → no email, no promos / ShoutOut, door code SMS without the hostel name
-- 2) short stay booking works without an email (only when the guest picks Private; the page checks that)
-- Safe to run more than once. Run this BEFORE you deploy the new staylock-sync.

alter table public.bookings add column if not exists discreet boolean not null default false;

do $$
declare r record; d text; n text;
begin
  for r in select p.oid from pg_proc p join pg_namespace s on s.oid = p.pronamespace
           where s.nspname = 'public' and p.proname = 'public_short_book'
  loop
    d := pg_get_functiondef(r.oid); n := d;
    n := replace(n, $q$coalesce(trim(p_first),'') = '' or em = '' or coalesce(trim(p_phone),'') = ''$q$,
                    $q$coalesce(trim(p_first),'') = '' or coalesce(trim(p_phone),'') = ''$q$);
    n := replace(n, $q$'Please fill in name, email and phone'$q$, $q$'Please fill in your name and mobile number'$q$);
    n := replace(n, $q$values (p_property, trim(p_first), trim(p_last), em, trim(p_phone))$q$,
                    $q$values (p_property, trim(p_first), trim(p_last), nullif(em,''), trim(p_phone))$q$);
    if n <> d then execute n; end if;
  end loop;
end $$;

-- check: both rows should say OK
select 'bookings.discreet column' as item,
       case when exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'bookings' and column_name = 'discreet') then 'OK' else 'MISSING' end as result
union all
select 'short stay without email',
       case when bool_and(p.prosrc not like '%or em = '''' or%') then 'OK' else 'NOT CHANGED' end
from pg_proc p join pg_namespace s on s.oid = p.pronamespace
where s.nspname = 'public' and p.proname = 'public_short_book';
