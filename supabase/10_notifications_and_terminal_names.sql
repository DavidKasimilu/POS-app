-- Phase 4 - safe to run more than once, on top of the existing tables. Nothing is dropped or deleted.
--   1) notification_log: remembers which emails were already sent (so an alert is never sent twice)
--   2) shifts.closed_by is filled for shifts closed before "close by someone else": the person who opened them closed them
--   3) POS device names: trimmed, 1-8 characters, one name per shop (checked by the database, not only by the screens)

-- 1) ---------------------------------------------------------------------------------------------------------------
create table if not exists public.notification_log (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null,
  kind text not null,            -- daily_summary | low_stock | shift_opened | shift_closed | test
  ref text not null,             -- the day, the shift id, ...
  sent_at timestamptz not null default now(),
  detail jsonb
);
create unique index if not exists notification_log_once on public.notification_log (shop_id, kind, ref);
alter table public.notification_log enable row level security;
-- no policies on purpose: only the email function (service role) reads or writes this table

-- 2) ---------------------------------------------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.shifts') is not null
     and exists (select 1 from information_schema.columns where table_schema='public' and table_name='shifts' and column_name='closed_by')
     and exists (select 1 from information_schema.columns where table_schema='public' and table_name='shifts' and column_name='staff_id')
     and exists (select 1 from information_schema.columns where table_schema='public' and table_name='shifts' and column_name='closed_at') then
    update public.shifts set closed_by = staff_id
     where closed_at is not null and closed_by is null and staff_id is not null;
  end if;
end $$;

-- 3) ---------------------------------------------------------------------------------------------------------------
create or replace function public.qs_check_pos_name() returns trigger
language plpgsql as $$
begin
  new.name := btrim(coalesce(new.name, ''));
  -- only checked when the name is new or changed, so older, longer names keep working until someone renames them
  if tg_op = 'INSERT' or new.name is distinct from old.name then
    if new.name = '' then raise exception 'Give the POS a name.'; end if;
    if char_length(new.name) > 8 then raise exception 'A POS name can have at most 8 characters.'; end if;
  end if;
  return new;
end $$;

do $$
begin
  if to_regclass('public.pos_terminals') is null then
    raise notice 'pos_terminals not found: POS name rules skipped';
    return;
  end if;

  if not exists (select 1 from pg_trigger where tgname = 'qs_pos_name_rules' and tgrelid = 'public.pos_terminals'::regclass) then
    create trigger qs_pos_name_rules before insert or update of name on public.pos_terminals
      for each row execute function public.qs_check_pos_name();
  end if;

  if not exists (select 1 from pg_indexes where schemaname='public' and indexname='pos_terminals_name_per_shop') then
    if exists (select 1 from public.pos_terminals where deleted_at is null group by shop_id, lower(btrim(name)) having count(*) > 1) then
      raise notice 'Two POS devices in one shop share a name: rename one, then run this file again to switch on the one-name-per-shop rule.';
    else
      create unique index pos_terminals_name_per_shop on public.pos_terminals (shop_id, lower(btrim(name))) where deleted_at is null;
    end if;
  end if;
end $$;
