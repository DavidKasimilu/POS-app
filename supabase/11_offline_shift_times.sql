-- Phase 5 - offline shifts keep their real times. Safe to run more than once; nothing is deleted.
--   open_shift_as(..., p_opened_at)   a shift opened while offline is saved with the time it was opened, not the time the
--                                     phone got back online (so the sales made in between fall inside the shift)
--   close_shift_as(..., p_closed_at)  same for closing
-- The POS app keeps working if this file is not run yet (it sends the old arguments instead).

drop function if exists public.open_shift_as(uuid, uuid, numeric, text, text);
create or replace function public.open_shift_as(p_by uuid, p_shop_id uuid, p_opening_cash numeric default 0,
                                                p_notes text default null, p_device text default null,
                                                p_opened_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_res jsonb;
  v_id  uuid;
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  if p_by is distinct from auth.uid() then
    if not public.qs_can_act_as(p_by, p_shop_id) then
      raise exception 'This person is not allowed to start a shift in this store' using errcode = '42501';
    end if;
    perform set_config('request.jwt.claim.sub', p_by::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', p_by, 'role', 'authenticated')::text, true);
  end if;
  v_res := public.open_shift(p_shop_id, p_opening_cash, p_notes, p_device);

  if p_opened_at is not null and p_opened_at <= now() and p_opened_at > now() - interval '60 days'
     and v_res is not null and jsonb_typeof(v_res->'shift') = 'object' and (v_res->'shift'->>'id') is not null then
    v_id := (v_res->'shift'->>'id')::uuid;
    -- only a shift that was JUST opened is moved back in time (never one that already existed)
    update public.shifts set opened_at = p_opened_at where id = v_id and opened_at >= now() - interval '5 minutes' and closed_at is null;
    if found then v_res := jsonb_set(v_res, '{shift,opened_at}', to_jsonb(p_opened_at)); end if;
  end if;
  return v_res;
end $$;
grant execute on function public.open_shift_as(uuid, uuid, numeric, text, text, timestamptz) to authenticated;

drop function if exists public.close_shift_as(uuid, uuid, numeric, text);
create or replace function public.close_shift_as(p_by uuid, p_shift_id uuid, p_actual_cash numeric, p_notes text default null, p_closed_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_shift      record;
  v_j          jsonb;
  v_opener     uuid;
  v_actor      uuid;
  v_session    uuid := auth.uid();
  v_run_as     uuid;
  v_old_sub    text;
  v_old_claims text;
  v_res        jsonb;
  v_name       text;
  v_col        text;
begin
  if v_session is null then raise exception 'Not signed in' using errcode = '42501'; end if;

  select * into v_shift from public.shifts s where s.id = p_shift_id;
  if not found then raise exception 'This shift could not be found.'; end if;
  v_j := to_jsonb(v_shift);
  if coalesce(v_j->>'status', 'open') <> 'open' or v_j->>'closed_at' is not null then
    raise exception 'This shift is already closed.';
  end if;

  v_opener := coalesce(nullif(v_j->>'opened_by', ''), nullif(v_j->>'staff_id', ''))::uuid;
  v_actor  := coalesce(p_by, v_session);

  -- the signed-in session may only record a close as another person when that person belongs to the store
  if v_actor is distinct from v_session and not public.qs_can_act_as(v_actor, v_shift.shop_id) then
    raise exception 'This person is not allowed to close a shift in this store' using errcode = '42501';
  end if;
  if v_shift.shop_id not in (select public.my_shop_ids()) then
    raise exception 'You are not allowed to close shifts in this store' using errcode = '42501';
  end if;

  -- the rule: the person who started it, or someone with the right
  if v_actor is distinct from v_opener and not public.qs_can_close_others_shift(v_actor, v_shift.shop_id) then
    raise exception 'Only the person who started this shift, or someone allowed to close shifts started by others, can close it.'
      using errcode = '42501';
  end if;

  -- close_shift decides by auth.uid(): run it as the opener (or as the actor when they are the opener)
  v_run_as := coalesce(v_opener, v_actor);
  v_old_sub    := current_setting('request.jwt.claim.sub', true);
  v_old_claims := current_setting('request.jwt.claims', true);
  if v_run_as is distinct from v_session then
    perform set_config('request.jwt.claim.sub', v_run_as::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', v_run_as, 'role', 'authenticated')::text, true);
  end if;
  begin
    v_res := public.close_shift(p_shift_id, p_actual_cash, p_notes);
  exception when others then
    perform set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);
    perform set_config('request.jwt.claims', coalesce(v_old_claims, ''), true);
    raise;
  end;
  perform set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);
  perform set_config('request.jwt.claims', coalesce(v_old_claims, ''), true);

  -- a shift closed while the phone was offline keeps the time it was really closed (never in the future, never before it opened)
  if p_closed_at is not null and p_closed_at <= now() and p_closed_at >= v_shift.opened_at then
    update public.shifts set closed_at = p_closed_at where id = p_shift_id;
    if v_res is not null and jsonb_typeof(v_res->'shift') = 'object' then
      v_res := jsonb_set(v_res, '{shift,closed_at}', to_jsonb(p_closed_at));
    end if;
  end if;

  -- record the person who REALLY closed it
  select coalesce(nullif(trim(p.full_name), ''), p.email) into v_name from public.profiles p where p.id = v_actor;
  update public.shifts set closed_by = v_actor where id = p_shift_id;
  for v_col in
    select c.column_name from information_schema.columns c
    where c.table_schema = 'public' and c.table_name = 'shifts' and c.column_name in ('closed_by_user', 'closed_by_name')
  loop
    execute format('update public.shifts set %I = $1 where id = $2', v_col) using v_name, p_shift_id;
  end loop;

  insert into public.shift_close_audit (shift_id, shop_id, opened_by, closed_by, closed_for_other)
  values (p_shift_id, v_shift.shop_id, v_opener, v_actor, v_actor is distinct from v_opener)
  on conflict (shift_id) do nothing;

  -- the answer the apps read straight away shows the real closer too
  if v_res is not null and jsonb_typeof(v_res->'shift') = 'object' then
    v_res := jsonb_set(v_res, '{shift,closed_by}', to_jsonb(v_actor::text));
    v_res := jsonb_set(v_res, '{shift,closed_by_name}', to_jsonb(coalesce(v_name, '')));
    v_res := jsonb_set(v_res, '{shift,closed_by_user}', to_jsonb(coalesce(v_name, '')));
  end if;
  return v_res;
end;
$$;

grant execute on function public.close_shift_as(uuid, uuid, numeric, text, timestamptz) to authenticated;
