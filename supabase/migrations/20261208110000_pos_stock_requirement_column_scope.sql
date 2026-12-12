BEGIN;

-- The output names of these PL/pgSQL routines are also variables. Qualify the
-- CTE projections so the stock gate can evaluate the real stock records.
DO $patch$
DECLARE
  requirements regprocedure := to_regprocedure('public.neo_pos_effective_item_requirements(uuid,uuid,uuid,uuid,numeric,jsonb)');
  shortfalls regprocedure := to_regprocedure('public.neo_pos_stock_shortfalls(uuid,uuid,uuid,uuid,numeric,uuid,jsonb)');
  definition text;
  updated text;
  standard_pattern text := 'SELECT\s+stock_item_id,\s+location_id,\s+quantity_base,\s+checkable\s+FROM standard_requirements';
  modifier_pattern text := 'SELECT\s+stock_item_id,\s+location_id,\s+quantity_base,\s+checkable\s+FROM modifier_requirements';
  committed_pattern text := 'SELECT\s+stock_item_id,\s+location_id,\s+GREATEST\(\s*SUM\(required_base\),\s*0\s*\) AS quantity_committed\s+FROM outstanding_requirements\s+WHERE checkable IS TRUE\s+GROUP BY\s+stock_item_id,\s+location_id';
  standard_columns text := 'SELECT sr.stock_item_id, sr.location_id, sr.quantity_base, sr.checkable FROM standard_requirements sr';
  modifier_columns text := 'SELECT mr.stock_item_id, mr.location_id, mr.quantity_base, mr.checkable FROM modifier_requirements mr';
  committed_columns text := 'SELECT outr.stock_item_id, outr.location_id, GREATEST(SUM(outr.required_base), 0) AS quantity_committed FROM outstanding_requirements outr WHERE outr.checkable IS TRUE GROUP BY outr.stock_item_id, outr.location_id';
BEGIN
  IF requirements IS NULL OR shortfalls IS NULL THEN
    RAISE EXCEPTION 'The current POS stock requirement functions must be installed first';
  END IF;

  definition := pg_get_functiondef(requirements);
  updated := definition;
  IF position(standard_columns IN definition) = 0 THEN
    IF (SELECT count(*) FROM regexp_matches(definition, standard_pattern, 'g')) <> 1 THEN
      RAISE EXCEPTION 'The standard stock projection differs from the reviewed definition';
    END IF;
    updated := regexp_replace(updated, standard_pattern, standard_columns);
  END IF;
  IF position(modifier_columns IN definition) = 0 THEN
    IF (SELECT count(*) FROM regexp_matches(definition, modifier_pattern, 'g')) <> 1 THEN
      RAISE EXCEPTION 'The modifier stock projection differs from the reviewed definition';
    END IF;
    updated := regexp_replace(updated, modifier_pattern, modifier_columns);
  END IF;
  IF updated <> definition THEN EXECUTE updated; END IF;

  definition := pg_get_functiondef(shortfalls);
  IF position(committed_columns IN definition) = 0 THEN
    IF (SELECT count(*) FROM regexp_matches(definition, committed_pattern, 'g')) <> 1 THEN
      RAISE EXCEPTION 'The committed stock projection differs from the reviewed definition';
    END IF;
    EXECUTE regexp_replace(definition, committed_pattern, committed_columns);
  END IF;
END;
$patch$;

COMMIT;
