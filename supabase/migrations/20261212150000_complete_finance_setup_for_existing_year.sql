BEGIN;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.fin_seed_finance_defaults()'::regprocedure);
  result_anchor constant text := '  RETURN jsonb_build_object(''ok'', true, ''accounts_created'', created, ''financial_year_id'', fy);';
  year_anchor constant text := '  SELECT id INTO fy FROM public.financial_years WHERE organization_id=org AND name=y::text;';
BEGIN
  IF strpos(definition, 'complete_existing_financial_year_v1') > 0 THEN
    RETURN;
  END IF;
  IF strpos(definition, result_anchor) = 0 OR strpos(definition, year_anchor) = 0 THEN
    RAISE EXCEPTION 'Finance setup definition differs; inspect it before installing the repair';
  END IF;

  -- Reuse a configured fiscal year even when its name differs from the calendar year.
  definition := replace(definition, year_anchor, $year$
  SELECT id INTO fy FROM public.financial_years
   WHERE organization_id=org AND CURRENT_DATE BETWEEN starts_on AND ends_on
   ORDER BY starts_on DESC, id LIMIT 1;
  IF fy IS NULL THEN
    SELECT id INTO fy FROM public.financial_years WHERE organization_id=org AND name=y::text;
  END IF;
$year$);
  EXECUTE replace(definition, result_anchor, $period$
  -- complete_existing_financial_year_v1
  IF EXISTS (
    SELECT 1 FROM public.financial_years
     WHERE id=fy AND organization_id=org AND status='open' AND CURRENT_DATE BETWEEN starts_on AND ends_on
  ) AND NOT EXISTS (
    SELECT 1 FROM public.accounting_periods
     WHERE organization_id=org AND CURRENT_DATE BETWEEN starts_on AND ends_on
  ) THEN
    PERFORM public.neo_gl_period(org, CURRENT_DATE);
  END IF;
$period$ || result_anchor);
END;
$migration$;

COMMIT;
