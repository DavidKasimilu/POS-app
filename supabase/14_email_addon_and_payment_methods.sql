-- 1) Payment methods a business allows on its POS devices   2) The Email add-on (switched and priced by the developers).
-- Safe to run more than once. Needs 20261219 (store_settings) and 20261223 .. 20261229 (developer platform) to have run first.
-- Nothing changes for a business until someone acts: every payment method stays on, and email stays ON for every existing business.

-- 1) PAYMENT METHODS --------------------------------------------------------------------------------------------------------
-- One switch per method the POS has built in: cash, mpesa (shown as "Mobile Money"), card. The business owner changes them in
-- Back Office > Settings > Payment types. The POS reads them with the other store settings.
alter table public.store_settings
  add column if not exists payment_methods jsonb not null default '{"cash": true, "mpesa": true, "card": true}'::jsonb;

-- 2) EMAIL ADD-ON -----------------------------------------------------------------------------------------------------------
-- The price of the add-on, per business per month, in the base currency. Test and live are separate like the device price.
alter table public.platform_pricing add column if not exists email_addon_price_month numeric(12,2);

-- One row per business that a developer has configured. No row = email is ON (every business today) at the list price.
create table if not exists public.platform_business_addons (
  organization_id   uuid primary key,
  email_enabled     boolean not null default true,
  email_price_month numeric(12,2),            -- this business's own price; empty = use the list price from platform_pricing
  updated_by        uuid,
  updated_at        timestamptz not null default now()
);
alter table public.platform_business_addons enable row level security;
drop policy if exists platform_business_addons_dev_all on public.platform_business_addons;
create policy platform_business_addons_dev_all on public.platform_business_addons for all to authenticated
  using (public.is_platform_admin()) with check (public.is_platform_admin());
drop policy if exists platform_business_addons_own_select on public.platform_business_addons;
create policy platform_business_addons_own_select on public.platform_business_addons for select to authenticated
  using (organization_id = public.my_org_id());

do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'qs_audit_platform_business_addons' and tgrelid = 'public.platform_business_addons'::regclass) then
    create trigger qs_audit_platform_business_addons after insert or update or delete on public.platform_business_addons
      for each row when (public.is_platform_admin()) execute function public.platform_audit_trg();
  end if;
end $$;

-- is email on for this business? (no row = on)
create or replace function public.qs_org_email_enabled(p_org uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select a.email_enabled from public.platform_business_addons a where a.organization_id = p_org), true)
$$;
revoke all on function public.qs_org_email_enabled(uuid) from public, anon;
grant execute on function public.qs_org_email_enabled(uuid) to authenticated, service_role;

-- what the apps ask: "which add-ons does this shop's business have?"  Used by Back Office and the POS.
create or replace function public.shop_addons(p_shop uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  if p_shop not in (select public.my_shop_ids()) then raise exception 'You are not allowed to use this store' using errcode = '42501'; end if;
  return jsonb_build_object('email', public.qs_org_email_enabled(public.qs_shop_org(p_shop)));
end $$;
grant execute on function public.shop_addons(uuid) to authenticated;

-- for the edge functions (service role): may this shop send email?
create or replace function public.qs_email_enabled_for_shop(p_shop uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.qs_org_email_enabled(public.qs_shop_org(p_shop))
$$;
revoke all on function public.qs_email_enabled_for_shop(uuid) from public, anon, authenticated;
grant execute on function public.qs_email_enabled_for_shop(uuid) to service_role;

-- a developer switches email on / off and sets this business's own price (empty price = list price)
create or replace function public.dev_set_addons(p_org uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.platform_business_addons;
begin
  perform public.qs_dev_guard(true);
  if not exists (select 1 from public.shops s where public.qs_shop_org(s.id) = p_org) then raise exception 'That business does not exist.'; end if;
  if nullif(p->>'email_price_month', '') is not null and (p->>'email_price_month')::numeric < 0 then raise exception 'The price must be 0 or more.'; end if;
  insert into public.platform_business_addons (organization_id, email_enabled, email_price_month, updated_by)
  values (p_org, coalesce((p->>'email_enabled')::boolean, true), nullif(p->>'email_price_month', '')::numeric, auth.uid())
  on conflict (organization_id) do update set
    email_enabled = excluded.email_enabled, email_price_month = excluded.email_price_month, updated_by = excluded.updated_by, updated_at = now()
  returning * into r;
  return to_jsonb(r);
end $$;
grant execute on function public.dev_set_addons(uuid, jsonb) to authenticated;

-- One business in detail: the same as before, plus its add-ons.
create or replace function public.dev_business_detail(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.qs_dev_guard();
  return jsonb_build_object(
    'organization_id', p_org,
    'shops', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) order by s.name) from public.shops s where public.qs_shop_org(s.id) = p_org), '[]'),
    'staff', (select count(*) from public.profiles p where nullif(to_jsonb(p)->>'organization_id', '')::uuid = p_org),
    'people', coalesce((select jsonb_agg(jsonb_build_object('name', to_jsonb(p)->>'full_name', 'email', to_jsonb(p)->>'email', 'role', to_jsonb(p)->>'role') order by to_jsonb(p)->>'full_name')
                         from public.profiles p where nullif(to_jsonb(p)->>'organization_id', '')::uuid = p_org), '[]'),
    'subscription', (select to_jsonb(sub) from public.platform_subscriptions sub where sub.organization_id = p_org),
    'state', public.org_billing_state(p_org),
    'seats', coalesce((select jsonb_agg(to_jsonb(z) - 'user_id' order by z.last_seen_at desc) from public.platform_seats z where z.seat_owner = p_org), '[]'),
    'payments', coalesce((select jsonb_agg(to_jsonb(x) - 'raw' order by x.created_at desc) from (select * from public.platform_payments where organization_id = p_org order by created_at desc limit 50) x), '[]'),
    'grants', coalesce((select jsonb_agg(to_jsonb(g) order by g.created_at desc) from public.platform_free_grants g where g.organization_id = p_org), '[]'),
    'discounts', coalesce((select jsonb_agg(to_jsonb(d) order by d.created_at desc) from public.platform_discounts d where d.organization_id = p_org), '[]'),
    'addons', jsonb_build_object(
      'email_enabled', public.qs_org_email_enabled(p_org),
      'email_price_month', (select a.email_price_month from public.platform_business_addons a where a.organization_id = p_org))
  );
end $$;
grant execute on function public.dev_business_detail(uuid) to authenticated;

-- The price. Same as before (20261229) plus the email add-on: price per business per month x months, added before the period and
-- client discounts so every discount applies to it. A business with email switched off pays nothing for it.
create or replace function public.platform_compute_price(p_org uuid, p_months int default null, p_devices int default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  s public.platform_subscriptions;
  v_months int; v_devices int;
  v_price numeric; v_cur text; v_pd numeric; v_base numeric; v_total numeric;
  v_email numeric := 0; v_email_on boolean; v_email_list numeric; v_email_own numeric;
  v_ids jsonb := '[]'::jsonb;
  d record;
  v_loc text; v_scale int; v_k numeric; v_usd numeric; v_per_usd numeric;
begin
  select * into s from public.platform_subscriptions where organization_id = p_org;
  if not found then raise exception 'No subscription for this business.'; end if;
  v_months := coalesce(p_months, s.period_months);
  v_devices := coalesce(p_devices, s.devices_allowed);
  select coalesce(s.price_per_device_month, pr.price_per_device_month), coalesce(pr.currency, public.platform_base_currency()), pr.email_addon_price_month
    into v_price, v_cur, v_email_list
    from (select 1) x left join public.platform_pricing pr on pr.mode = s.mode;
  if v_price is null then raise exception 'The % price is not set.', s.mode; end if;
  select discount_percent into v_pd from public.platform_pricing_periods where mode = s.mode and months = v_months and active;
  if not found then raise exception 'A % month period is not offered.', v_months; end if;

  v_email_on := public.qs_org_email_enabled(p_org);
  select a.email_price_month into v_email_own from public.platform_business_addons a where a.organization_id = p_org;
  if v_email_on then v_email := coalesce(v_email_own, v_email_list, 0); end if;

  v_base := v_price * v_devices * v_months + v_email * v_months;
  v_total := v_base * (1 - v_pd / 100) * (1 - s.discount_percent / 100);
  for d in select * from public.platform_discounts
            where organization_id = p_org and (ends_at is null or ends_at > now()) and (renewals_left is null or renewals_left > 0)
            order by created_at loop
    v_total := case d.kind when 'percent' then v_total * (1 - d.value / 100) else v_total - d.value end;
    v_ids := v_ids || to_jsonb(d.id);
  end loop;
  v_total := greatest(round(v_total, 2), 0);

  v_loc := public.platform_org_currency(p_org);
  v_k := case when v_loc = v_cur then 1 else public.platform_fx(1, v_cur, v_loc) end;
  if v_k is null then v_loc := v_cur; v_k := 1; end if;
  v_scale := case when v_loc in ('TZS', 'UGX', 'RWF') then 0 else 2 end;
  v_usd := public.platform_fx(v_total, v_cur, 'USD');
  if v_usd is null then raise exception 'The USD exchange rate is not set.'; end if;
  v_per_usd := public.platform_fx(1, 'USD', v_loc);

  return jsonb_build_object('mode', s.mode, 'currency', v_loc, 'price_per_device', round(v_price * v_k, v_scale), 'devices', v_devices, 'months', v_months,
    'email_enabled', v_email_on, 'email_price_month', round(v_email * v_k, v_scale),
    'base', round(v_base * v_k, v_scale), 'period_discount', v_pd, 'client_discount', s.discount_percent, 'discount_ids', v_ids,
    'total', round(v_total * v_k, v_scale),
    'base_currency', v_cur, 'base_total', v_total,
    'charge_currency', 'USD', 'charge_total', round(v_usd, 2), 'usd_rate', round(v_per_usd, 4));
end $$;
revoke all on function public.platform_compute_price(uuid, int, int) from public, anon, authenticated;
grant execute on function public.platform_compute_price(uuid, int, int) to service_role;
