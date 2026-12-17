-- Developer platform, step 2: what the apps may read about the rules. Safe to run more than once.
create or replace function public.platform_client_policy() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'offline_seat_hours', coalesce((select (value #>> '{}')::int from public.platform_settings where key = 'offline_seat_hours'), 72)
  )
$$;
grant execute on function public.platform_client_policy() to authenticated;
