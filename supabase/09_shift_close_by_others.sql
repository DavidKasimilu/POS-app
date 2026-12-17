-- =============================================================================
-- Shifts: one person starts, another person closes   (Phase 2)
-- Run ONCE in Supabase > SQL Editor, AFTER 20261219_settings_foundation.sql. Safe to run again.
-- Copy of this file is in the POS repo as supabase/09_shift_close_by_others.sql.
--
-- BEFORE: only the person who started a shift could close it.
-- NOW:    the person who started it can still close it, and so can anyone who has the right
--         "Close a shift started by someone else" (key can_close_others_shift): administrators, owners,
--         and any role that has the right ticked in Back Office > Employees > Access rights.
--         The system Manager role gets the right ticked by this file (so managers keep what they could do in the app);
--         untick it there if managers should not.
--
-- WHO OPENED / WHO CLOSED is recorded two ways, so reports never guess:
--   * shifts.staff_id (unchanged) = who opened, shifts.closed_by = who closed (always the real person who closed)
--   * shift_close_audit = one row per closed shift: opened_by, closed_by, and whether it was closed by someone else
--
-- close_shift itself is NOT replaced (its text is not in either repo). close_shift_as checks the new rule, runs your
-- existing close_shift (as the person who opened the shift, which is what close_shift expects), then writes the person
-- who really closed into closed_by (and closed_by_user / closed_by_name if your shifts table has those columns).
-- If a database rule refuses that final update the whole close is cancelled: a shift is never closed under the wrong name.
--
-- TO GO BACK: re-run supabase/05_refund_stock_and_shift_people.sql in the POS repo (it holds the previous close_shift_as).
-- =============================================================================

begin;

alter table public.shifts add column if not exists closed_by uuid;

-- ---------------------------------------------------------------------------
-- 1. May this person close a shift that somebody else started?
--    administrator / owner: yes.  A role with a saved rights list: only if it holds "*" or can_close_others_shift.
--    A person with no saved role rights: managers yes (what the app did before), everyone else no.
-- ---------------------------------------------------------------------------
create or replace function public.qs_can_close_others_shift(p_actor uuid, p_shop uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role   text;
  v_rights jsonb;
begin
  if p_actor is null or p_shop is null then return false; end if;
  if p_shop not in (select public.my_shop_ids()) then return false; end if;
  begin
    select lower(coalesce(p.role::text, '')), to_jsonb(ar.rights)
      into v_role, v_rights
    from public.profiles p
    left join public.access_roles ar on ar.id = p.role_id and ar.deleted_at is null
    where p.id = p_actor;
  exception when others then
    select lower(coalesce(p.role::text, '')) into v_role from public.profiles p where p.id = p_actor;
    v_rights := null;
  end;
  if v_role is null then return false; end if;
  if v_role in ('admin', 'owner') then return true; end if;
  if v_rights is not null and jsonb_typeof(v_rights) = 'array' then
    return (v_rights ? '*') or (v_rights ? 'can_close_others_shift');
  end if;
  return v_role = 'manager';
end;
$$;
grant execute on function public.qs_can_close_others_shift(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. The audit table: who opened, who closed
-- ---------------------------------------------------------------------------
create table if not exists public.shift_close_audit (
  id               uuid primary key default gen_random_uuid(),
  shift_id         uuid not null,
  shop_id          uuid not null,
  opened_by        uuid,
  closed_by        uuid not null,
  closed_for_other boolean not null default false,   -- true = closed by someone other than the person who opened it
  created_at       timestamptz not null default now()
);
do $$ begin
  create unique index if not exists shift_close_audit_shift_uq on public.shift_close_audit (shift_id);
exception when others then raise notice 'shift_close_audit: could not add unique(shift_id): %', sqlerrm; end $$;
alter table public.shift_close_audit enable row level security;
drop policy if exists qs_shift_close_audit_select on public.shift_close_audit;
create policy qs_shift_close_audit_select on public.shift_close_audit
  for select to authenticated using (shop_id in (select public.my_shop_ids()));
-- no insert / update / delete policy: only close_shift_as (security definer) writes it

-- ---------------------------------------------------------------------------
-- 3. close_shift_as: same name and arguments the POS already calls, now allowing a different closer
-- ---------------------------------------------------------------------------
create or replace function public.close_shift_as(p_by uuid, p_shift_id uuid, p_actual_cash numeric, p_notes text default null)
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
revoke all on function public.close_shift_as(uuid, uuid, numeric, text) from public, anon;
grant execute on function public.close_shift_as(uuid, uuid, numeric, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Tick the new right on the system Manager role (managers could already close shifts in the app)
-- ---------------------------------------------------------------------------
do $$
declare
  v_type text;
begin
  select c.udt_name into v_type from information_schema.columns c
   where c.table_schema = 'public' and c.table_name = 'access_roles' and c.column_name = 'rights';
  if v_type = 'jsonb' then
    execute $q$update public.access_roles set rights = rights || '["can_close_others_shift"]'::jsonb
               where is_system and role_key = 'manager' and jsonb_typeof(rights) = 'array' and not (rights ? 'can_close_others_shift')$q$;
  elsif v_type = '_text' then
    execute $q$update public.access_roles set rights = array_append(rights, 'can_close_others_shift')
               where is_system and role_key = 'manager' and not ('can_close_others_shift' = any(rights))$q$;
  else
    raise notice 'access_roles.rights not found or has an unexpected type (%): tick "Close a shift started by someone else" on the Manager role by hand.', v_type;
  end if;
exception when others then
  raise notice 'Could not tick the right on the Manager role (%). Tick it by hand in Employees > Access rights.', sqlerrm;
end $$;

commit;

notify pgrst, 'reload schema';
