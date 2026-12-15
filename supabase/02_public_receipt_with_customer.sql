-- 02_public_receipt_with_customer.sql
-- Makes the online receipt page (receipt.html, the "Link" share option and the link inside emails) show the
-- customer's details and the item remarks.
--
-- BEFORE running: save your current version so you can go back:
--   select pg_get_functiondef('public.get_public_receipt(uuid)'::regprocedure);
-- It replaces get_public_receipt(p_order_id uuid). The result keeps the same shape the page already reads
-- (order, shop, items, payments) and adds "customer". Everything runs in one transaction: if any column name
-- below does not match your tables, nothing changes.

begin;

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
    'customer', case when c.id is null then null else jsonb_build_object(
      'name', c.name, 'phone', c.phone, 'email', c.email, 'address', c.address, 'city', c.city) end,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_name', i.product_name, 'quantity', i.quantity, 'unit_price', i.unit_price,
        'total', i.total, 'remark', i.remark))
      from public.order_items i where i.order_id = o.id), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'payment_method', p.payment_method, 'amount', p.amount, 'reference_code', p.reference_code))
      from public.payments p where p.order_id = o.id), '[]'::jsonb)
  )
  from public.orders o
  left join public.shops s on s.id = o.shop_id
  left join public.customers c on c.id = o.customer_id
  where o.id = p_order_id;
$$;

grant execute on function public.get_public_receipt(uuid) to anon, authenticated;

commit;
