-- 06_receipt_design_and_auto_pos_name.sql
-- Run ONCE in Supabase > SQL Editor (safe to run again). Copy of this file is also in the Back Office repo as
-- supabase/migrations/20261213_receipt_design.sql.
--
-- PART A  Receipt design (Back Office > Settings > Business settings > Design receipt)
--         new columns on receipt_templates, a public bucket for the two logos, and a function the POS app uses to read
--         the design of its own shop.
-- PART B  The online receipt page / link now also gets the design, the cashier name and each item's product code.
--         (Replaces get_public_receipt(uuid) from 02_...sql. Same shape as before, plus the keys "template", "cashier".)
-- PART C  A phone gets its own POS name (POS 01, POS 02 ...) the first time the app is signed in. It can be renamed
--         later in the app (Settings > POS device) or in the back office. Nothing existing is changed.
--
-- Before running, to be able to go back:  select pg_get_functiondef('public.get_public_receipt(uuid)'::regprocedure);

begin;

-- ---------------------------------------------------------------------------
-- PART A
-- ---------------------------------------------------------------------------
create table if not exists public.receipt_templates (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null unique references public.shops(id) on delete cascade
);
alter table public.receipt_templates add column if not exists business_name       text;
alter table public.receipt_templates add column if not exists tax_pin             text;
alter table public.receipt_templates add column if not exists header_text         text;
alter table public.receipt_templates add column if not exists footer_text         text;
alter table public.receipt_templates add column if not exists show_tax_breakdown  boolean default true;
alter table public.receipt_templates add column if not exists show_cashier_name   boolean default true;
alter table public.receipt_templates add column if not exists updated_at          timestamptz default now();
-- new
alter table public.receipt_templates add column if not exists logo_url            text;                   -- printed receipt logo
alter table public.receipt_templates add column if not exists ereceipt_logo_url   text;                   -- email / online receipt logo
alter table public.receipt_templates add column if not exists ereceipt_format     text default 'standard'; -- standard | professional
alter table public.receipt_templates add column if not exists ereceipt_attach_pdf boolean default false;  -- attach a PDF to the receipt email
alter table public.receipt_templates add column if not exists design              jsonb default '{}'::jsonb; -- the on/off settings

do $$ begin
  alter table public.receipt_templates add constraint receipt_templates_ereceipt_format_chk
    check (ereceipt_format in ('standard', 'professional'));
exception when duplicate_object then null; end $$;

-- Logos: one public bucket, a folder per shop (<shop_id>/receipt.png and <shop_id>/ereceipt.png).
-- Public so an email program can show the e-receipt logo. Only people of that shop can change the files.
insert into storage.buckets (id, name, public) values ('receipt-logos', 'receipt-logos', true)
on conflict (id) do update set public = true;

drop policy if exists "receipt logos read"   on storage.objects;
drop policy if exists "receipt logos insert" on storage.objects;
drop policy if exists "receipt logos update" on storage.objects;
drop policy if exists "receipt logos delete" on storage.objects;

create policy "receipt logos read" on storage.objects for select
  using (bucket_id = 'receipt-logos');
create policy "receipt logos insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'receipt-logos'
    and (storage.foldername(name))[1] in (select s::text from public.my_shop_ids() as s));
create policy "receipt logos update" on storage.objects for update to authenticated
  using (bucket_id = 'receipt-logos'
    and (storage.foldername(name))[1] in (select s::text from public.my_shop_ids() as s));
create policy "receipt logos delete" on storage.objects for delete to authenticated
  using (bucket_id = 'receipt-logos'
    and (storage.foldername(name))[1] in (select s::text from public.my_shop_ids() as s));

-- The POS app reads its shop's design through this function (so cashiers need no table rights).
-- Returns null when the shop never saved a design: the app then prints exactly as before.
create or replace function public.get_receipt_settings(p_shop_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'business_name', t.business_name, 'tax_pin', t.tax_pin,
    'header_text', t.header_text, 'footer_text', t.footer_text,
    'show_tax_breakdown', coalesce(t.show_tax_breakdown, true),
    'show_cashier_name', coalesce(t.show_cashier_name, true),
    'logo_url', t.logo_url, 'ereceipt_logo_url', t.ereceipt_logo_url,
    'ereceipt_format', coalesce(t.ereceipt_format, 'standard'),
    'ereceipt_attach_pdf', coalesce(t.ereceipt_attach_pdf, false),
    'design', coalesce(t.design, '{}'::jsonb),
    'updated_at', t.updated_at)
  from public.receipt_templates t
  where t.shop_id = p_shop_id
    and p_shop_id in (select public.my_shop_ids());
$$;
grant execute on function public.get_receipt_settings(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- PART B  online receipt page
-- ---------------------------------------------------------------------------
drop function if exists public.get_public_receipt(uuid);

create function public.get_public_receipt(p_order_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'order', jsonb_build_object(
      'id', o.id, 'receipt_no', o.receipt_no, 'created_at', o.created_at,
      'subtotal', o.subtotal, 'discount_amount', o.discount_amount, 'tax_amount', o.tax_amount,
      'total', o.total, 'order_status', o.order_status),
    'shop', jsonb_build_object('name', s.name, 'address', s.address, 'phone', s.phone, 'currency', s.currency),
    'cashier', nullif(btrim(coalesce(pr.full_name, '')), ''),
    'template', case when t.id is null then null else jsonb_build_object(
      'business_name', t.business_name, 'tax_pin', t.tax_pin, 'header_text', t.header_text, 'footer_text', t.footer_text,
      'show_tax_breakdown', coalesce(t.show_tax_breakdown, true), 'show_cashier_name', coalesce(t.show_cashier_name, true),
      'ereceipt_logo_url', t.ereceipt_logo_url, 'ereceipt_format', coalesce(t.ereceipt_format, 'standard'),
      'design', coalesce(t.design, '{}'::jsonb)) end,
    'customer', case when c.id is null then null else jsonb_build_object(
      'name', c.name, 'phone', c.phone, 'email', c.email, 'address', c.address, 'city', c.city) end,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_name', i.product_name, 'quantity', i.quantity, 'unit_price', i.unit_price,
        'total', i.total, 'remark', i.remark, 'code', p.sku))
      from public.order_items i
      left join public.products p on p.id = i.product_id
      where i.order_id = o.id), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'payment_method', y.payment_method, 'amount', y.amount, 'reference_code', y.reference_code))
      from public.payments y where y.order_id = o.id), '[]'::jsonb)
  )
  from public.orders o
  left join public.shops s on s.id = o.shop_id
  left join public.customers c on c.id = o.customer_id
  left join public.profiles pr on pr.id = o.cashier_id
  left join public.receipt_templates t on t.shop_id = o.shop_id
  where o.id = p_order_id;
$$;

grant execute on function public.get_public_receipt(uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- PART C  a phone names itself
-- ---------------------------------------------------------------------------
-- Called by the app once it is online and signed in on a phone that is not registered yet.
--   - the phone is known already (same device id)  -> it is returned as it is
--   - otherwise a POS is created in that shop: "POS 01", "POS 02", ... (first free number, 8 characters at most),
--     with its own POS key, linked to this phone, and logged in the POS activity.
create or replace function public.register_pos_terminal_auto(
  p_fingerprint text, p_shop_id uuid, p_platform text default 'android', p_app_version text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  t        public.pos_terminals%rowtype;
  v_n      int;
  v_name   text;
  v_key    text;
  v_plat   text := case when p_platform in ('android', 'ios', 'windows', 'web') then p_platform else 'android' end;
  v_actor  text;
  v_tries  int := 0;
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  if coalesce(btrim(p_fingerprint), '') = '' then raise exception 'Device id is missing'; end if;
  if p_shop_id is null or p_shop_id not in (select public.my_shop_ids()) then
    raise exception 'You are not allowed to register a POS in this store' using errcode = '42501';
  end if;

  -- this phone is already a POS
  select * into t from public.pos_terminals
   where device_fingerprint = p_fingerprint and deleted_at is null
   order by linked_at desc nulls last limit 1;
  if found then
    return jsonb_build_object('id', t.id, 'name', t.name, 'pos_key', t.pos_key, 'shop_id', t.shop_id,
                              'is_active', coalesce(t.is_active, true), 'platform', t.platform, 'linked', true, 'created', false);
  end if;

  select count(*) + 1 into v_n from public.pos_terminals where shop_id = p_shop_id;
  loop
    v_tries := v_tries + 1;
    v_name := 'POS ' || lpad(v_n::text, 2, '0');
    v_key  := 'QS' || lpad(floor(random() * 100000000)::bigint::text, 8, '0');
    begin
      insert into public.pos_terminals (shop_id, name, pos_key, platform, is_active, device_fingerprint, linked_at, last_seen_at, app_version, created_by)
      values (p_shop_id, v_name, v_key, v_plat, true, p_fingerprint, now(), now(), p_app_version, auth.uid())
      returning * into t;
      exit;
    exception when unique_violation then
      -- the name or the key is taken (deleted POS keep their name): try the next number
      v_n := v_n + 1;
      if v_tries > 60 then raise; end if;
    end;
  end loop;

  select nullif(btrim(coalesce(full_name, '')), '') into v_actor from public.profiles where id = auth.uid();
  begin
    insert into public.pos_terminal_events (terminal_id, shop_id, event_type, details, actor_label)
    values (t.id, t.shop_id, 'linked',
            jsonb_build_object('name', t.name, 'platform', v_plat, 'app_version', p_app_version, 'auto', true),
            coalesce(v_actor, 'POS app'));
  exception when others then
    null;   -- the activity log is optional: it never blocks a registration
  end;

  return jsonb_build_object('id', t.id, 'name', t.name, 'pos_key', t.pos_key, 'shop_id', t.shop_id,
                            'is_active', true, 'platform', t.platform, 'linked', true, 'created', true);
end $$;

grant execute on function public.register_pos_terminal_auto(text, uuid, text, text) to authenticated;

commit;

-- CHECK 1 (after saving "Design receipt" once in the back office):
--   select shop_id, business_name, ereceipt_format, logo_url, design from public.receipt_templates;
-- CHECK 2 (after signing in on a phone that has no POS name yet):
--   select name, pos_key, platform, device_fingerprint is not null as linked from public.pos_terminals order by created_at desc limit 5;
