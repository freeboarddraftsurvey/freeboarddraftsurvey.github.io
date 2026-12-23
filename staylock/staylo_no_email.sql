-- Staylo: guests can book without an email (Filipino guests with a PH mobile get the SMS instead).
-- The website / short-stay pages decide who must give an email (foreign guests always must).
-- This edits the live booking functions in place, so nothing else in them changes.
-- Safe to run more than once. At the end it shows one row per function: OK or NOT CHANGED.

do $$
declare r record; d text; n text;
begin
  for r in select p.oid from pg_proc p join pg_namespace s on s.oid = p.pronamespace
           where s.nspname = 'public' and p.proname in ('public_book', 'public_book2', 'public_short_book')
  loop
    d := pg_get_functiondef(r.oid); n := d;
    -- website booking
    n := replace(n, $q$coalesce(trim(p_first),'') = '' or coalesce(trim(p_email),'') = '' or coalesce(trim(p_phone),'') = ''$q$,
                    $q$coalesce(trim(p_first),'') = '' or coalesce(trim(p_phone),'') = ''$q$);
    n := replace(n, $q$'Please fill in name, email and phone'$q$, $q$'Please fill in your name and phone'$q$);
    -- a guest with no email is never matched to another guest with no email
    n := replace(n, $q$where property_id = p_property and lower(email) = lower(trim(p_email))$q$,
                    $q$where property_id = p_property and coalesce(trim(p_email),'') <> '' and lower(email) = lower(trim(p_email))$q$);
    n := replace(n, $q$values (p_property, trim(p_first), trim(p_last), trim(p_email), trim(p_phone))$q$,
                    $q$values (p_property, trim(p_first), trim(p_last), nullif(trim(p_email),''), trim(p_phone))$q$);
    -- short stay booking
    n := replace(n, $q$coalesce(trim(p_first),'') = '' or em = '' or coalesce(trim(p_phone),'') = ''$q$,
                    $q$coalesce(trim(p_first),'') = '' or coalesce(trim(p_phone),'') = ''$q$);
    n := replace(n, $q$values (p_property, trim(p_first), trim(p_last), em, trim(p_phone))$q$,
                    $q$values (p_property, trim(p_first), trim(p_last), nullif(em,''), trim(p_phone))$q$);
    if n <> d then execute n; end if;
  end loop;
end $$;

-- check: every row should say OK
select p.proname as function_name,
       case when p.prosrc like '%p_email),'''') = '''' or%' or p.prosrc like '%or em = '''' or%' then 'NOT CHANGED' else 'OK' end as result
from pg_proc p join pg_namespace s on s.oid = p.pronamespace
where s.nspname = 'public' and p.proname in ('public_book', 'public_book2', 'public_short_book');
