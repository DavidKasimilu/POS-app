-- Charges (service charge, packaging, delivery ...)  -  run once in the Supabase SQL editor; running it again is harmless.
-- Back Office: Settings > Taxes / charges (each charge + the small gear "Charge settings").
-- POS: reads the active charges, adds them to the ticket, saves the amount on the order.

-- how each charge behaves
alter table public.store_taxes add column if not exists apply_mode  text    not null default 'auto';     -- auto | manual (cashier ticks it per sale)
alter table public.store_taxes add column if not exists amount_type text    not null default 'percent';  -- percent | fixed
alter table public.store_taxes add column if not exists calc_basis  text    not null default 'before_tax';-- before_tax | after_tax
alter table public.store_taxes add column if not exists taxable     boolean not null default false;

-- what was charged on a sale
alter table public.orders add column if not exists charge_amount  numeric(14,2) not null default 0;
alter table public.orders add column if not exists charge_details jsonb;

-- business-wide behaviour (gear icon in the Back Office charges screen)
create table if not exists public.charge_settings (
  shop_id    uuid primary key references public.shops(id) on delete cascade,
  settings   jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.charge_settings enable row level security;
drop policy if exists charge_settings_rw on public.charge_settings;
create policy charge_settings_rw on public.charge_settings for all to authenticated
  using (shop_id in (select public.my_shop_ids())) with check (shop_id in (select public.my_shop_ids()));

-- the online receipt page also shows the charge lines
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
      'charge_amount', o.charge_amount, 'charge_details', o.charge_details,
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

notify pgrst, 'reload schema';
