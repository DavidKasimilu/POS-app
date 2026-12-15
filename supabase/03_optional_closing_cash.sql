-- 03_optional_closing_cash.sql
-- Lets a shift be closed WITHOUT entering the counted cash (the app then sends p_actual_cash = NULL).
-- SAFE: it only relaxes NOT NULL rules. It never drops, renames or rewrites your close_shift function,
-- and it can be run more than once.
--
-- STEP 1 (optional, read-only) - see how close_shift is defined right now:
--   select pg_get_functiondef(p.oid)
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname = 'close_shift';
--
-- STEP 2 - run the block below.

do $$
declare
  col text;
begin
  foreach col in array array['actual_cash', 'cash_variance'] loop
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'shifts'
        and column_name = col and is_nullable = 'NO'
    ) then
      begin
        execute format('alter table public.shifts alter column %I drop not null', col);
        raise notice 'shifts.% now allows NULL (cash not counted)', col;
      exception when others then
        raise notice 'Could not relax shifts.% (%). Send me the output of STEP 1.', col, sqlerrm;
      end;
    end if;
  end loop;
end $$;

-- STEP 3 - test (replace the id with an OPEN shift you do not mind closing, or skip):
--   select close_shift('<shift-uuid>'::uuid, null, 'test without count');
--
-- If the app still says "The server still requires a cash count", close_shift itself checks the value
-- (for example `if p_actual_cash is null then raise exception ...`). Paste the STEP 1 output to me and
-- I will give you the exact replacement function; nothing else needs to change in the app.
