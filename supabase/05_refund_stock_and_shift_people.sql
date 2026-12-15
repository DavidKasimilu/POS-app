-- 05_refund_stock_and_shift_people.sql
-- SAFE: adds NEW functions and replaces ONE trigger function body. It does not touch process_pos_sale,
-- open_shift, close_shift, shift_totals or any table. Can be run more than once.
--
-- PART A  Refunds put the stock back
--   Before: a refund was inserted straight into orders / order_items / payments. Nothing added the stock back to
--   `inventory` (the number the POS shows and sells from), AND the trigger fn_deduct_stock_on_order_item treated the
--   refunded lines like a sale and took them OFF products.stock_quantity a second time.
--   Now: process_pos_refund_as() records the refund and returns the stock in ONE transaction (all or nothing,
--   safe to retry: the same refund id is never applied twice), and the trigger adds stock back for refund lines.
--
-- PART B  Shift opened by / closed by
--   open_shift / close_shift used auth.uid() (whoever owns the current login session). After a fast PIN unlock, or
--   offline, that is not the person at the till. open_shift_as / close_shift_as take the person explicitly (checked
--   against the store) and then run your existing open_shift / close_shift as that person.

-- ---------------------------------------------------------------------------
-- helper: may the signed-in session record something AS this person in this store?
-- ---------------------------------------------------------------------------
create or replace function public.qs_can_act_as(p_by uuid, p_shop uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select p_by is not null and p_shop is not null
     and auth.uid() is not null
     and p_shop in (select public.my_shop_ids())
     and exists (
       select 1 from public.profiles p
        where p.id = p_by
          and coalesce(p.is_active, true)
          and p.role::text in ('admin', 'owner', 'manager', 'cashier', 'staff')
          and (p.shop_id = p_shop
               or (coalesce(p.all_shops, false)
                   and p.organization_id is not distinct from (select c.organization_id from public.profiles c where c.id = auth.uid())))
     );
$$;

-- ---------------------------------------------------------------------------
-- PART A
-- ---------------------------------------------------------------------------

-- Puts stock back for one refunded line. post_stock_movement keeps `inventory` and the stock ledger in step.
-- The ledger type is tried as 'return', then 'refund', 'adjustment', 'sale' - the first one your ledger accepts.
create or replace function public.qs_restock(p_shop uuid, p_product uuid, p_qty numeric, p_doc uuid, p_ref text, p_cost numeric)
returns void
language plpgsql
set search_path to 'public'
as $$
declare t text; done boolean := false;
begin
  foreach t in array array['return', 'refund', 'adjustment', 'sale'] loop
    begin
      perform public.post_stock_movement(p_shop, p_product, p_qty, t, 'refund', p_doc, p_cost, p_ref, null, true);
      done := true;
      exit;
    exception when others then
      done := false;   -- that ledger type is not allowed here: try the next one
    end;
  end loop;
  if not done then raise exception 'Could not put the refunded stock back (stock ledger refused every type)'; end if;
end $$;

-- A refund line adds stock back to products.stock_quantity; a sale line still takes it off (unchanged).
create or replace function public.fn_deduct_stock_on_order_item()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare v_status text;
begin
  select o.order_status::text into v_status from public.orders o where o.id = NEW.order_id;
  update public.products
     set stock_quantity = coalesce(stock_quantity, 0)
                          + case when v_status in ('refunded', 'returned') then NEW.quantity else -NEW.quantity end
   where id = NEW.product_id;
  return NEW;
end;
$$;

create or replace function public.process_pos_refund_as(p_cashier_id uuid, p_order jsonb, p_items jsonb, p_payments jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_shop        uuid;
  v_order_id    uuid;
  v_existing    record;
  v_receipt     text;
  v_total       numeric;
  v_cashier     uuid;
  v_customer    uuid;
  v_shift       uuid;
  v_currency    text;
  v_item        jsonb;
  v_pay         jsonb;
  v_pid         uuid;
  v_qty         numeric;
  v_track       boolean;
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  if p_order is null or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'A refund needs at least one item';
  end if;
  p_payments := coalesce(p_payments, '[]'::jsonb);

  v_shop := nullif(p_order->>'shop_id', '')::uuid;
  if v_shop is null or v_shop not in (select public.my_shop_ids()) then
    raise exception 'You are not allowed to record refunds for this store' using errcode = '42501';
  end if;

  v_receipt := nullif(trim(coalesce(p_order->>'receipt_no', '')), '');
  if v_receipt is null then raise exception 'Receipt number is required'; end if;
  v_total := (p_order->>'total')::numeric;
  if v_total is null or v_total < 0 then raise exception 'Invalid refund total'; end if;

  v_order_id := coalesce(nullif(p_order->>'id', '')::uuid, gen_random_uuid());

  -- a retried / duplicated refund must never put stock back twice
  select o.id, o.shop_id, o.receipt_no into v_existing from public.orders o where o.id = v_order_id;
  if found then
    if v_existing.shop_id is distinct from v_shop then raise exception 'Refund could not be recorded'; end if;
    return jsonb_build_object('success', true, 'order_id', v_existing.id, 'receipt_no', v_existing.receipt_no,
                              'message', 'Refund already processed (idempotent)');
  end if;

  -- the person at the till (falls back to the signed-in session if the id is not valid for this store)
  v_cashier := case when public.qs_can_act_as(p_cashier_id, v_shop) then p_cashier_id else auth.uid() end;

  v_customer := nullif(p_order->>'customer_id', '')::uuid;
  if v_customer is not null
     and not exists (select 1 from public.customers c where c.id = v_customer and c.shop_id = v_shop) then
    v_customer := null;
  end if;

  v_shift := nullif(p_order->>'shift_id', '')::uuid;
  if v_shift is not null
     and not exists (select 1 from public.shifts s where s.id = v_shift and s.shop_id = v_shop) then
    v_shift := null;
  end if;

  select s.currency into v_currency from public.shops s where s.id = v_shop;

  begin
    insert into public.orders (
      id, receipt_no, shop_id, cashier_id, customer_id, shift_id,
      subtotal, discount_amount, tax_amount, total,
      order_status, service_type, synced_from_offline, offline_created_at, created_at,
      currency_code, exchange_rate
    ) values (
      v_order_id, v_receipt, v_shop, v_cashier, v_customer, v_shift,
      coalesce((p_order->>'subtotal')::numeric, v_total), 0, 0, v_total,
      'refunded'::order_status,
      coalesce(nullif(p_order->>'service_type', '')::order_service_type, 'walk_in'::order_service_type),
      coalesce((p_order->>'synced_from_offline')::boolean, false),
      nullif(p_order->>'offline_created_at', '')::timestamptz,
      coalesce(nullif(p_order->>'created_at', '')::timestamptz, now()),
      coalesce(v_currency, 'KES'), 1.0000
    );
  exception when unique_violation then
    select o.id, o.shop_id, o.receipt_no into v_existing from public.orders o where o.id = v_order_id;
    if found and v_existing.shop_id = v_shop then
      return jsonb_build_object('success', true, 'order_id', v_existing.id, 'receipt_no', v_existing.receipt_no,
                                'message', 'Refund already processed (idempotent)');
    end if;
    raise exception 'Receipt number % is already in use', v_receipt;
  end;

  for v_item in select * from jsonb_array_elements(p_items) loop
    v_pid := (v_item->>'product_id')::uuid;
    v_qty := (v_item->>'quantity')::numeric;
    if v_qty is null or v_qty <= 0 then
      raise exception 'Invalid quantity for %', coalesce(v_item->>'product_name', 'an item');
    end if;

    select p.track_inventory into v_track from public.products p where p.id = v_pid and p.shop_id = v_shop;
    if not found then raise exception 'A product in this refund does not belong to this store'; end if;

    -- the trigger on order_items adds the quantity back to products.stock_quantity
    insert into public.order_items (id, order_id, product_id, product_name, unit_price, cost_price, quantity,
                                    tax_rate, discount_amount, total, shop_id)
    values (coalesce(nullif(v_item->>'id', '')::uuid, gen_random_uuid()), v_order_id, v_pid, v_item->>'product_name',
            coalesce((v_item->>'unit_price')::numeric, 0), 0, v_qty,
            0, 0, coalesce((v_item->>'total')::numeric, 0), v_shop);

    if coalesce(v_track, true) then
      perform pg_advisory_xact_lock(hashtextextended(v_shop::text || v_pid::text, 0));
      perform public.qs_restock(v_shop, v_pid, v_qty, v_order_id, 'Refund Receipt: ' || v_receipt, 0);
    end if;
  end loop;

  for v_pay in select * from jsonb_array_elements(p_payments) loop
    if coalesce((v_pay->>'amount')::numeric, 0) < 0 then raise exception 'Invalid payment amount'; end if;
    insert into public.payments (id, order_id, amount, payment_method, reference_no, reference_code, created_at, shop_id)
    values (coalesce(nullif(v_pay->>'id', '')::uuid, gen_random_uuid()), v_order_id,
            (v_pay->>'amount')::numeric, (v_pay->>'payment_method')::payment_method,
            v_pay->>'reference_no', v_pay->>'reference_code',
            coalesce(nullif(v_pay->>'created_at', '')::timestamptz, now()), v_shop);
  end loop;

  return jsonb_build_object('success', true, 'order_id', v_order_id, 'receipt_no', v_receipt);
end $$;

-- ---------------------------------------------------------------------------
-- PART B
-- ---------------------------------------------------------------------------
create or replace function public.open_shift_as(p_by uuid, p_shop_id uuid, p_opening_cash numeric default 0,
                                                p_notes text default null, p_device text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  if p_by is distinct from auth.uid() then
    if not public.qs_can_act_as(p_by, p_shop_id) then
      raise exception 'This person is not allowed to start a shift in this store' using errcode = '42501';
    end if;
    -- act as that person for this one call, exactly like process_pos_sale_as does
    perform set_config('request.jwt.claim.sub', p_by::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', p_by, 'role', 'authenticated')::text, true);
  end if;
  return public.open_shift(p_shop_id, p_opening_cash, p_notes, p_device);
end $$;

create or replace function public.close_shift_as(p_by uuid, p_shift_id uuid, p_actual_cash numeric, p_notes text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare v_shop uuid;
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  if p_by is distinct from auth.uid() then
    select s.shop_id into v_shop from public.shifts s where s.id = p_shift_id;
    if v_shop is null or not public.qs_can_act_as(p_by, v_shop) then
      raise exception 'This person is not allowed to close a shift in this store' using errcode = '42501';
    end if;
    perform set_config('request.jwt.claim.sub', p_by::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', p_by, 'role', 'authenticated')::text, true);
  end if;
  return public.close_shift(p_shift_id, p_actual_cash, p_notes);
end $$;

-- only signed-in users may call the new functions
revoke all on function public.qs_can_act_as(uuid, uuid) from public, anon;
revoke all on function public.qs_restock(uuid, uuid, numeric, uuid, text, numeric) from public, anon;
revoke all on function public.process_pos_refund_as(uuid, jsonb, jsonb, jsonb) from public, anon;
revoke all on function public.open_shift_as(uuid, uuid, numeric, text, text) from public, anon;
revoke all on function public.close_shift_as(uuid, uuid, numeric, text) from public, anon;
grant execute on function public.qs_can_act_as(uuid, uuid) to authenticated;
grant execute on function public.process_pos_refund_as(uuid, jsonb, jsonb, jsonb) to authenticated;
grant execute on function public.open_shift_as(uuid, uuid, numeric, text, text) to authenticated;
grant execute on function public.close_shift_as(uuid, uuid, numeric, text) to authenticated;

notify pgrst, 'reload schema';
