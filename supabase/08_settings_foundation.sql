-- =============================================================================
-- Settings foundation (Phase 1)            Run ONCE in Supabase > SQL Editor.
-- SAFE TO RUN AGAIN, and safe on a database that already has some or all of these tables:
--   * every table is "create table if not exists", every column "add column if not exists"
--   * no table, column, row or function that already exists is dropped or changed
--   * the only things replaced are the access POLICIES named qs_<table>_* (created here) and the old
--     charge_settings_rw policy (any shop member could write; now only people with the Settings "manage" right)
--   * a unique rule that cannot be added because of duplicate rows is SKIPPED with a NOTICE instead of failing
-- Copy of this file is in the POS repo as supabase/08_settings_foundation.sql.
--
-- WHAT IT DOES
--   1. Makes sure every table Back Office > Settings uses exists, with the columns the screens read and write.
--   2. Adds the subscription columns on store_settings as EMPTY (null). The Developer dashboard will fill them later.
--   3. A trigger stops a shop from writing its own subscription_* columns (only the Developer dashboard / service role can).
--   4. Row level security: people of a shop can READ its settings (the POS needs that); only people with the
--      Settings "manage" right (administrator, owner, or a role that has settings.manage) can ADD / CHANGE / DELETE.
--
-- NOT CREATED HERE: pos_terminals and pos_terminal_events. The POS functions (register_pos_terminal_auto,
--   link_pos_terminal ...) own them and they come from an earlier migration that is in neither repo.
--
-- TO GO BACK: drop policy qs_<table>_select / _insert / _update / _delete on each table, and
--   drop trigger qs_protect_subscription on public.store_settings, and
--   drop function public.qs_can_manage_settings(uuid), public.qs_protect_subscription_columns(). No data is touched by this file.
-- =============================================================================

begin;

-- ---------------------------------------------------------------------------
-- 0. Who may change settings
--    Administrator / owner always. Any other role only when its rights list holds "settings.manage" (or "*").
--    If the roles table is shaped differently than expected the function falls back to administrator / owner only.
-- ---------------------------------------------------------------------------
create or replace function public.qs_can_manage_settings(p_shop uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ok boolean := false;
begin
  if auth.uid() is null or p_shop is null then return false; end if;
  if p_shop not in (select public.my_shop_ids()) then return false; end if;
  begin
    select (lower(coalesce(p.role, '')) in ('admin', 'owner'))
        or coalesce((to_jsonb(ar.rights) ? '*') or (to_jsonb(ar.rights) ? 'settings.manage'), false)
      into v_ok
    from public.profiles p
    left join public.access_roles ar on ar.id = p.role_id and ar.deleted_at is null
    where p.id = auth.uid();
  exception when others then
    select coalesce(lower(p.role) in ('admin', 'owner'), false) into v_ok
    from public.profiles p where p.id = auth.uid();
  end;
  return coalesce(v_ok, false);
end;
$$;
grant execute on function public.qs_can_manage_settings(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 1. Shop settings: one row per shop. Holds the feature switches and the saved forms.
-- ---------------------------------------------------------------------------
create table if not exists public.store_settings (
  shop_id    uuid primary key references public.shops(id) on delete cascade,
  updated_at timestamptz not null default now()
);
alter table public.store_settings add column if not exists features                  jsonb not null default '{}'::jsonb;  -- switches + embedded_barcodes_config
alter table public.store_settings add column if not exists software_setup            jsonb;   -- Settings > Business settings > Software setup
alter table public.store_settings add column if not exists qr_receipt_config         jsonb;   -- Print QR code in receipt
alter table public.store_settings add column if not exists email_notifications_config jsonb;  -- Email notification settings
-- Subscription: EMPTY on purpose. The Developer dashboard writes these; Back Office only displays them.
alter table public.store_settings add column if not exists subscription_plan         text;
alter table public.store_settings add column if not exists subscription_status       text;
alter table public.store_settings add column if not exists subscription_period       text;
alter table public.store_settings add column if not exists subscription_price        numeric(14,2);
alter table public.store_settings add column if not exists subscription_currency     text;
alter table public.store_settings add column if not exists subscription_started_at   timestamptz;
alter table public.store_settings add column if not exists subscription_expires_at   timestamptz;
do $$ begin
  create unique index if not exists store_settings_shop_uq on public.store_settings (shop_id);
exception when others then raise notice 'store_settings: could not add unique(shop_id): %', sqlerrm; end $$;

-- A shop must not be able to give itself a plan. From the browser / POS (roles authenticated / anon) the subscription_*
-- columns are ignored on insert and kept as they were on update. The Developer dashboard (service role, or the SQL editor)
-- can change them freely. Saving the feature switches etc. still works, the subscription values are just left alone.
create or replace function public.qs_protect_subscription_columns()
returns trigger
language plpgsql
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.subscription_plan := null;       new.subscription_status := null;      new.subscription_period := null;
      new.subscription_price := null;      new.subscription_currency := null;
      new.subscription_started_at := null; new.subscription_expires_at := null;
    else
      new.subscription_plan := old.subscription_plan;           new.subscription_status := old.subscription_status;
      new.subscription_period := old.subscription_period;       new.subscription_price := old.subscription_price;
      new.subscription_currency := old.subscription_currency;
      new.subscription_started_at := old.subscription_started_at; new.subscription_expires_at := old.subscription_expires_at;
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists qs_protect_subscription on public.store_settings;
create trigger qs_protect_subscription before insert or update on public.store_settings
  for each row execute function public.qs_protect_subscription_columns();

-- ---------------------------------------------------------------------------
-- 2. Taxes and charges (the charge columns are the same as the POS file 07_charges.sql)
-- ---------------------------------------------------------------------------
create table if not exists public.store_taxes (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  name       text not null,
  created_at timestamptz not null default now()
);
alter table public.store_taxes add column if not exists tax_type         text           not null default 'tax';       -- tax | charge
alter table public.store_taxes add column if not exists rate             numeric(14,4)  not null default 0;
alter table public.store_taxes add column if not exists application_mode text           not null default 'included';  -- included | excluded | attached
alter table public.store_taxes add column if not exists is_active        boolean        not null default true;
alter table public.store_taxes add column if not exists apply_mode       text           not null default 'auto';
alter table public.store_taxes add column if not exists amount_type      text           not null default 'percent';
alter table public.store_taxes add column if not exists calc_basis       text           not null default 'before_tax';
alter table public.store_taxes add column if not exists taxable          boolean        not null default false;

create table if not exists public.charge_settings (
  shop_id    uuid primary key references public.shops(id) on delete cascade,
  settings   jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 3. Payment types, currencies, order types, service areas
-- ---------------------------------------------------------------------------
create table if not exists public.store_payment_methods (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.store_payment_methods add column if not exists display_name   text;
alter table public.store_payment_methods add column if not exists method_key     text;
alter table public.store_payment_methods add column if not exists account_number text;
alter table public.store_payment_methods add column if not exists is_enabled     boolean not null default true;
do $$ begin
  create unique index if not exists store_payment_methods_shop_key_uq on public.store_payment_methods (shop_id, method_key);
exception when others then raise notice 'store_payment_methods: duplicate keys exist, unique(shop_id, method_key) skipped: %', sqlerrm; end $$;

create table if not exists public.store_currencies (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.store_currencies add column if not exists currency_code text;
alter table public.store_currencies add column if not exists symbol        text;
alter table public.store_currencies add column if not exists exchange_rate numeric(18,6) not null default 1;
alter table public.store_currencies add column if not exists is_base       boolean       not null default false;
do $$ begin
  create unique index if not exists store_currencies_shop_code_uq on public.store_currencies (shop_id, currency_code);
exception when others then raise notice 'store_currencies: duplicates exist, unique(shop_id, currency_code) skipped: %', sqlerrm; end $$;
do $$ begin
  create unique index if not exists store_currencies_one_base_uq on public.store_currencies (shop_id) where is_base;
exception when others then raise notice 'store_currencies: more than one base currency exists, rule skipped: %', sqlerrm; end $$;

create table if not exists public.store_order_types (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.store_order_types add column if not exists name       text;
alter table public.store_order_types add column if not exists code       text;
alter table public.store_order_types add column if not exists is_default boolean not null default false;
alter table public.store_order_types add column if not exists is_active  boolean not null default true;
do $$ begin
  create unique index if not exists store_order_types_one_default_uq on public.store_order_types (shop_id) where is_default;
exception when others then raise notice 'store_order_types: more than one default exists, rule skipped: %', sqlerrm; end $$;

create table if not exists public.store_service_areas (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.store_service_areas add column if not exists name       text;
alter table public.store_service_areas add column if not exists area_group text default 'Main Floor';
alter table public.store_service_areas add column if not exists capacity   integer default 4;
alter table public.store_service_areas add column if not exists is_active  boolean not null default true;

-- ---------------------------------------------------------------------------
-- 4. Addon apps, kitchen / bar, drawer reasons, printers
-- ---------------------------------------------------------------------------
create table if not exists public.store_addons (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  addon_key  text not null,
  created_at timestamptz not null default now()
);
alter table public.store_addons add column if not exists name         text;
alter table public.store_addons add column if not exists description  text;
alter table public.store_addons add column if not exists is_installed boolean not null default false;
alter table public.store_addons add column if not exists updated_at   timestamptz not null default now();
do $$ begin
  create unique index if not exists store_addons_shop_key_uq on public.store_addons (shop_id, addon_key);
exception when others then raise notice 'store_addons: duplicates exist, unique(shop_id, addon_key) skipped: %', sqlerrm; end $$;

create table if not exists public.kot_groups (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.kot_groups add column if not exists name       text;
alter table public.kot_groups add column if not exists group_type text not null default 'kitchen';   -- kitchen | bar

create table if not exists public.kot_notes (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.kot_notes add column if not exists note text;

create table if not exists public.drawer_reasons (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.drawer_reasons add column if not exists reason    text;
alter table public.drawer_reasons add column if not exists direction text not null default 'both';  -- in | out | both

create table if not exists public.pos_devices (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.pos_devices add column if not exists device_name  text;
alter table public.pos_devices add column if not exists device_code  text;
alter table public.pos_devices add column if not exists printer_type text    default 'usb';   -- network | bluetooth | usb
alter table public.pos_devices add column if not exists paper_width  integer default 80;
alter table public.pos_devices add column if not exists printer_ip   text;

-- ---------------------------------------------------------------------------
-- 5. Row level security on all of the above
-- ---------------------------------------------------------------------------
drop policy if exists charge_settings_rw on public.charge_settings;   -- let any shop member write; replaced below

do $$
declare
  t text;
begin
  foreach t in array array[
    'store_settings', 'store_taxes', 'charge_settings', 'store_payment_methods', 'store_currencies',
    'store_order_types', 'store_service_areas', 'store_addons', 'kot_groups', 'kot_notes', 'drawer_reasons', 'pos_devices'
  ] loop
    execute format('alter table public.%I enable row level security', t);

    execute format('drop policy if exists %I on public.%I', 'qs_' || t || '_select', t);
    execute format('drop policy if exists %I on public.%I', 'qs_' || t || '_insert', t);
    execute format('drop policy if exists %I on public.%I', 'qs_' || t || '_update', t);
    execute format('drop policy if exists %I on public.%I', 'qs_' || t || '_delete', t);

    execute format('create policy %I on public.%I for select to authenticated using (shop_id in (select public.my_shop_ids()))',
                   'qs_' || t || '_select', t);
    execute format('create policy %I on public.%I for insert to authenticated with check (public.qs_can_manage_settings(shop_id))',
                   'qs_' || t || '_insert', t);
    execute format('create policy %I on public.%I for update to authenticated using (public.qs_can_manage_settings(shop_id)) with check (public.qs_can_manage_settings(shop_id))',
                   'qs_' || t || '_update', t);
    execute format('create policy %I on public.%I for delete to authenticated using (public.qs_can_manage_settings(shop_id))',
                   'qs_' || t || '_delete', t);
  end loop;
end $$;

commit;

notify pgrst, 'reload schema';
