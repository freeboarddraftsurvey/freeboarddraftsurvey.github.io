-- =====================================================================
-- Staylo + StayLock security, part 2: stop guessing of guest keys and bookings.
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again. Deletes nothing.
-- Run it again after any SQL file that creates guest_stay, guest_find or manage_find.
-- 1) Too many WRONG booking number + name / email / mobile tries from one internet address: blocked for a while.
-- 2) Helper functions that only the system needs can no longer be called from outside.
-- 3) Shows a SECURITY CHECK list at the end.
-- =====================================================================

create table if not exists public.staylo_tries (
  ip text not null, what text not null, ref text not null, h text not null, at timestamptz not null default now(),
  primary key (ip, what, h));
create index if not exists staylo_tries_ref on public.staylo_tries (what, ref, at);
alter table public.staylo_tries enable row level security;
revoke all on public.staylo_tries from public, anon, authenticated;

-- the visitor's internet address; null = our own server (it has its own limit)
create or replace function public.staylo_ip() returns text language plpgsql stable set search_path = public as $$
declare h json;
begin
  if coalesce(current_setting('role', true), '') = 'service_role' then return null; end if;
  h := nullif(current_setting('request.headers', true), '')::json;
  return nullif(trim(split_part(coalesce(h->>'cf-connecting-ip', h->>'x-forwarded-for', ''), ',', 1)), '');
exception when others then return null;
end $$;

-- p_miss = false: stop here when this address guessed too much. p_miss = true: remember one wrong try.
-- The same wrong text again counts only once, so an old key page that refreshes is never blocked.
create or replace function public.staylo_guard(p_what text, p_ref text, p_try text, p_miss boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare v_ip text := staylo_ip(); r text := md5(upper(trim(coalesce(p_ref, '')))); q int; d int;
begin
  if v_ip is null then return; end if;
  if p_miss then
    insert into staylo_tries (ip, what, ref, h) values (v_ip, p_what, r, md5(upper(trim(coalesce(p_ref, ''))) || '|' || lower(trim(coalesce(p_try, '')))))
      on conflict (ip, what, h) do nothing;
    if random() < 0.02 then delete from staylo_tries where at < now() - interval '2 days'; end if;
    return;
  end if;
  select count(*) filter (where at > now() - interval '15 minutes'), count(*) into q, d from staylo_tries where ip = v_ip and at > now() - interval '24 hours';
  if q >= 25 or d >= 80 or (q >= 3 and (select count(*) from staylo_tries where what = p_what and ref = r and at > now() - interval '1 hour') >= 15) then
    raise exception 'Too many wrong tries. Please wait 15 minutes, or message the front desk.';
  end if;
end $$;

-- put the guard around the 3 look-ups (the original stays inside, with the ending _in)
do $$
declare x record; src text; res text;
begin
  for x in select * from (values ('guest_stay', 'p_code', 'p_email', true), ('guest_find', 'p_ref', 'p_last', true), ('manage_find', 'p_no', 'p_code', false)) v(f, a, b, open) loop
    if to_regprocedure('public.' || x.f || '(text,text)') is null then continue; end if;
    select prosrc, pg_get_function_result(oid) into src, res from pg_proc where oid = to_regprocedure('public.' || x.f || '(text,text)');
    if src not like '%staylo_guard%' then
      execute format('drop function if exists public.%I(text, text)', x.f || '_in');
      execute format('alter function public.%I(text, text) rename to %I', x.f, x.f || '_in');
      execute format('create function public.%I(%I text, %I text) returns %s language plpgsql volatile security definer set search_path = public as $f$
declare r %s; begin
  perform staylo_guard(%L, $1, $2, false);
  r := %I($1, $2);
  if %s then perform staylo_guard(%L, $1, $2, true); end if;
  return r;
end $f$', x.f, x.a, x.b, res, res, x.f, x.f || '_in', case when x.open then 'r is null' else 'r.id is null' end, x.f);
    end if;
    execute format('revoke all on function public.%I(text, text) from public, anon, authenticated', x.f || '_in');
    execute format('revoke all on function public.%I(text, text) from public, anon, authenticated', x.f);
    if x.open then execute format('grant execute on function public.%I(text, text) to anon, authenticated, service_role', x.f); end if;
  end loop;
  -- these read through manage_find, which now also writes down wrong tries
  for x in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.prosrc like '%manage_find(%' and p.provolatile <> 'v' loop
    execute 'alter function ' || x.sig || ' volatile';
  end loop;
  -- inside helpers: only the system and signed-in staff
  for x in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname in ('promo_state', 'promo_used', 'short_email', 'short_loyalty', 'short_offer', 'short_price', 'wifi_site_of', 'wifi_stock',
             'staylo_api_hook_send', 'staylo_api_hooks_on', 'staff_custom_stay', 'staylo_who', 'staylock_extend', 'staylock_resync') loop
    execute 'revoke execute on function ' || x.sig || ' from public, anon';
    execute 'grant execute on function ' || x.sig || ' to authenticated, service_role';
  end loop;
end $$;
revoke all on function public.staylo_guard(text, text, text, boolean) from public, anon, authenticated;

-- a signed-out visitor may never read or write the tables directly (the pages use the public functions)
revoke all on all tables in schema public from anon;
alter default privileges in schema public revoke all on tables from anon;
notify pgrst, 'reload schema';

-- ===================== SECURITY CHECK =====================
select 'OK' as result, 'Guess limit on ' || f as item from (values ('guest_stay'), ('guest_find'), ('manage_find')) v(f)
  where exists (select 1 from pg_proc where oid = to_regprocedure('public.' || f || '(text,text)') and prosrc like '%staylo_guard%')
union all
select 'CHECK', 'Table without protection (RLS): ' || c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity
union all
select 'CHECK', 'Rule open to everyone: ' || tablename || ' · ' || policyname from pg_policies
  where schemaname = 'public' and cmd <> 'SELECT' and 'anon' = any(roles)
union all
select 'CHECK', 'Function open to visitors: ' || p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege('anon', p.oid, 'EXECUTE')
    and p.proname !~ '^(public_|guest_|manage_|review_)' and p.proname <> 'smart_pct'
union all
select 'CHECK', 'Public file storage: ' || id from storage.buckets where public
order by 1 desc, 2;
