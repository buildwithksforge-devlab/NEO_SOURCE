BEGIN;

-- A stale run can be older than an integer column can hold in milliseconds.
-- Preserve its results and real timestamps, and cap only the duration field.
DO $patch$
DECLARE
  target regprocedure := to_regprocedure('public.neo_test_run_recover_stale(interval)');
  definition text;
  previous text := 'greatest(0, (extract(epoch FROM (now() - r.started_at)) * 1000)::integer)';
  replacement text := 'least(2147483647, greatest(0, extract(epoch FROM (now() - r.started_at)) * 1000))::integer';
BEGIN
  IF target IS NULL THEN
    RAISE EXCEPTION 'The scoped Simulation stale-run recovery function is required';
  END IF;
  definition := pg_get_functiondef(target);
  IF position(replacement IN definition) > 0 THEN RETURN; END IF;
  IF length(definition) - length(replace(definition, previous, '')) <> length(previous) THEN
    RAISE EXCEPTION 'The recovery duration differs from the reviewed definition';
  END IF;
  EXECUTE replace(definition, previous, replacement);
END;
$patch$;

COMMIT;
