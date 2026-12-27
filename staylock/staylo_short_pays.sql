-- Short stay page: show only the payment methods ticked on each hourly rate plan.
-- Safe to run again. Changes no bookings, prices or settings.
create or replace function public.public_short_pays(p_property uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  with st as (select coalesce((select settings from property_settings where property_id = p_property), '{}'::jsonb) s),
  pm as (
    select coalesce(v->'rps', '[]'::jsonb) rps,
           (coalesce((v->>'prepay')::numeric, 0) > 0 or v->>'name' ~* 'xendit|e-payment|pay online') onl
      from st, jsonb_array_elements(coalesce(s->'paymethods', '[]'::jsonb)) v),
  pl as (
    select rp.id, exists (select 1 from pm where pm.rps ? rp.id::text) own
      from rate_plans rp where rp.property_id = p_property and rp.active and rp.stay_type = 'hourly'),
  ok as (  -- methods ticked on the plan; if none is ticked, the methods not linked to any plan
    select pl.id, pm.onl from pl left join pm
        on case when pl.own then pm.rps ? pl.id::text else jsonb_array_length(pm.rps) = 0 end)
  select coalesce(jsonb_object_agg(id, jsonb_build_object('online', o, 'desk', d)), '{}'::jsonb)
    from (select id, coalesce(bool_or(onl), true) o, coalesce(bool_or(not onl), true) d from ok group by id) z
$$;
grant execute on function public.public_short_pays(uuid) to anon, authenticated;
notify pgrst, 'reload schema';
