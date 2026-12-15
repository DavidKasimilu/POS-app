-- 01_customers_and_remarks.sql
-- Run this FIRST in Supabase > SQL Editor, then install the new app build.
-- Safe to run more than once.

-- 1) Customer profile: birthday, note ("Regular customer") and photo
alter table public.customers add column if not exists birthday  date;
alter table public.customers add column if not exists note      text;
alter table public.customers add column if not exists photo_url text;   -- small (192px) JPEG stored as a data: URL

-- 2) Item remarks on every sold line (e.g. "Extra hot")
alter table public.order_items add column if not exists remark text;

-- 3) Makes sure remarks are stored even if process_pos_sale / process_pos_sale_as ignore fields they do not know.
--    SECURITY INVOKER: it runs with the cashier's own permissions, so row level security (shop isolation) still applies.
create or replace function public.qs_set_item_remarks(p_items jsonb)
returns integer
language sql
security invoker
set search_path = public
as $$
  with u as (
    update public.order_items oi
       set remark = nullif(btrim(x.remark), '')
      from jsonb_to_recordset(p_items) as x(id uuid, remark text)
     where oi.id = x.id
    returning 1
  )
  select count(*)::int from u;
$$;
grant execute on function public.qs_set_item_remarks(jsonb) to authenticated;

-- CHECK (after making one sale with a remark): the remark must show here.
--   select product_name, remark from public.order_items order by created_at desc limit 5;
-- If remark is empty although you typed one, a policy on order_items blocks cashier updates:
-- send me that table's policies (select * from pg_policies where tablename = 'order_items';).
