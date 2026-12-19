-- =====================================================================
-- GUEST REVIEWS (own survey, like Exely)
-- The Feedback email has a button -> review page -> guest gives stars + comment.
-- 4-5 stars are posted on the website automatically; 1-3 stars stay hidden and
-- you get an email + SMS so you can answer quickly. You can post / hide / reply in
-- Staylo > Reputation > Reviews.
-- HOW TO RUN: Supabase > SQL Editor > New query > paste ALL > Run.
-- =====================================================================

create table if not exists guest_reviews (
  id          uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  booking_id  uuid unique references bookings(id) on delete set null,
  guest_name  text,
  stars       int  not null check (stars between 1 and 5),
  scores      jsonb not null default '{}'::jsonb,   -- clean, staff, location, comfort, value (1-5)
  comment     text,
  reply       text,
  status      text not null default 'new' check (status in ('new','published','hidden')),
  created_at  timestamptz not null default now()
);
create index if not exists guest_reviews_prop on guest_reviews (property_id, created_at desc);

alter table guest_reviews enable row level security;
drop policy if exists guest_reviews_org on guest_reviews;
create policy guest_reviews_org on guest_reviews for all to authenticated
  using (property_id in (select id from properties where organization_id = my_org()))
  with check (property_id in (select id from properties where organization_id = my_org()));
grant select, insert, update, delete on guest_reviews to authenticated;
grant select on guest_reviews to service_role;

-- what the review page shows (only for a real booking; the link carries the booking id)
create or replace function review_info(p_booking uuid)
returns json language sql stable security definer set search_path = public as $$
  select case when bk.id is null then null else json_build_object(
    'property', p.name,
    'first_name', g.first_name,
    'booking_no', bk.booking_no,
    'done', exists (select 1 from guest_reviews r where r.booking_id = bk.id),
    'logo', coalesce(ps.settings->>'ae_logo', '')
  ) end
  from bookings bk
  join properties p on p.id = bk.property_id
  left join guests g on g.id = bk.guest_id
  left join property_settings ps on ps.property_id = bk.property_id
  where bk.id = p_booking and bk.status not in ('cancelled', 'no_show')
  limit 1;
$$;
grant execute on function review_info(uuid) to anon, authenticated;

-- the guest sends the review (once per booking)
create or replace function review_submit(p_booking uuid, p_stars int, p_scores jsonb, p_comment text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare bk bookings; nm text; rid uuid; st text; sec text;
begin
  select * into bk from bookings where id = p_booking;
  if bk.id is null or bk.status in ('cancelled', 'no_show') then raise exception 'Booking not found'; end if;
  if exists (select 1 from guest_reviews where booking_id = bk.id) then raise exception 'Thank you — your review was already sent.'; end if;
  if p_stars is null or p_stars < 1 or p_stars > 5 then raise exception 'Choose 1 to 5 stars'; end if;
  select trim(coalesce(first_name, '') || ' ' || left(coalesce(last_name, ''), 1)) into nm from guests where id = bk.guest_id;
  st := case when p_stars >= 4 then 'published' else 'new' end;   -- 4-5 stars: posted automatically
  insert into guest_reviews (property_id, booking_id, guest_name, stars, scores, comment, status)
    values (bk.property_id, bk.id, nullif(nm, ''), p_stars, coalesce(p_scores, '{}'::jsonb), nullif(left(trim(coalesce(p_comment, '')), 2000), ''), st)
    returning id into rid;
  -- 1-3 stars: tell the owner by email + SMS (staylock-sync sends it)
  if p_stars <= 3 then
    select v into sec from staylock_private where k = 'cron_secret';
    if sec is not null then
      perform net.http_post(
        url := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/staylock-sync',
        body := jsonb_build_object('action', 'review_alert', 'review_id', rid),
        headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-secret', sec));
    end if;
  end if;
  return json_build_object('ok', true, 'published', st = 'published');
end $$;
grant execute on function review_submit(uuid, int, jsonb, text) to anon, authenticated;

-- website: posted reviews (guest survey + reviews you posted in Staylo), rating out of 10
create or replace function public_reviews(p_property uuid)
returns json language sql stable security definer set search_path = public as $$
  with own as (
    select (stars * 2)::numeric as r, created_at::date as d, coalesce(guest_name, 'Guest') as g, 'Staylo' as s, coalesce(comment, '') as txt, coalesce(reply, '') as resp
    from guest_reviews where property_id = p_property and status = 'published'
  ), man as (
    select (x->>'r')::numeric as r, (x->>'d')::date as d, coalesce(x->>'g', 'Guest') as g, coalesce(x->>'s', '') as s,
           case when left(coalesce(x->>'txt', ''), 1) = '(' then '' else coalesce(x->>'txt', '') end as txt, coalesce(x->>'resp', '') as resp
    from property_settings ps, jsonb_array_elements(case when jsonb_typeof(ps.settings->'rm_rev') = 'array' then ps.settings->'rm_rev' else '[]'::jsonb end) x
    where ps.property_id = p_property and (x->>'p')::boolean is true and (x->>'s') <> 'Staylo Automated emails'
  ), allr as (select * from own union all select * from man)
  select json_build_object(
    'avg', (select round(avg(r), 1) from allr),
    'n', (select count(*) from allr),
    'list', coalesce((select json_agg(json_build_object('r', r, 'd', to_char(d, 'DD Mon YYYY'), 'g', g, 's', s, 'txt', txt, 'resp', resp) order by d desc)
                      from (select * from allr order by d desc limit 30) z), '[]'::json));
$$;
grant execute on function public_reviews(uuid) to anon, authenticated;
