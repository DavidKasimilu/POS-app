-- OPTIONAL but recommended: makes the shift / receipt screens answer faster as the data grows.
-- Safe to run more than once (IF NOT EXISTS) and it never changes or deletes data. Run it in the Supabase SQL editor.
-- Each line speeds up one thing the app asks for all the time:
--   orders by shift      -> Cash management totals, shift report
--   payments by order    -> payment breakdown of a shift
--   orders by shop+date  -> Past receipts / Refunds lists
--   shifts by shop+date  -> Shift history
--   cash entries         -> Paid in / Paid out list of a shift

create index if not exists orders_shift_id_idx            on public.orders (shift_id);
create index if not exists orders_shop_created_idx        on public.orders (shop_id, created_at desc);
create index if not exists payments_order_id_idx          on public.payments (order_id);
create index if not exists order_items_order_id_idx       on public.order_items (order_id);
create index if not exists shifts_shop_opened_idx         on public.shifts (shop_id, opened_at desc);
create index if not exists cash_transactions_shop_created_idx on public.cash_transactions (shop_id, created_at desc);
