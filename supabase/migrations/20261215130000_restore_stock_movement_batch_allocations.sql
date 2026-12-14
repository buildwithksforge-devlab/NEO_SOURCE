-- Repair partially migrated databases where opening-stock routines reference
-- stock_movements.batch_allocations but the column is absent.
BEGIN;

ALTER TABLE public.stock_movements
  ADD COLUMN IF NOT EXISTS batch_allocations jsonb NOT NULL DEFAULT '[]'::jsonb;

DO $migration$
DECLARE
  v_type text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod)
    INTO v_type
    FROM pg_attribute a
   WHERE a.attrelid = 'public.stock_movements'::regclass
     AND a.attname = 'batch_allocations'
     AND a.attnum > 0
     AND NOT a.attisdropped;

  IF v_type IS DISTINCT FROM 'jsonb' THEN
    RAISE EXCEPTION 'stock_movements.batch_allocations must be jsonb; found %', coalesce(v_type, 'missing');
  END IF;

  UPDATE public.stock_movements
     SET batch_allocations = '[]'::jsonb
   WHERE batch_allocations IS NULL;

  ALTER TABLE public.stock_movements
    ALTER COLUMN batch_allocations SET DEFAULT '[]'::jsonb,
    ALTER COLUMN batch_allocations SET NOT NULL;
END;
$migration$;

NOTIFY pgrst, 'reload schema';
COMMIT;
