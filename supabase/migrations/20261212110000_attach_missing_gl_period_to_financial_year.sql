BEGIN;

CREATE OR REPLACE FUNCTION public.neo_gl_period(_org uuid, _date date)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  period_id uuid;
  financial_year public.financial_years;
  period_start date;
  period_end date;
BEGIN
  IF _org IS NULL OR _date IS NULL OR NOT isfinite(_date) THEN
    RAISE EXCEPTION 'A valid workspace and accounting date are required' USING ERRCODE = '22023';
  END IF;
  IF auth.uid() IS NOT NULL AND _org IS DISTINCT FROM public.current_org_id() THEN
    RAISE EXCEPTION 'Accounting period is outside your workspace' USING ERRCODE = '42501';
  END IF;

  SELECT id INTO period_id FROM public.fin_period_for(_org, _date);
  IF period_id IS NOT NULL THEN RETURN period_id; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('neo-gl-period:' || _org::text, 0));
  SELECT id INTO period_id FROM public.fin_period_for(_org, _date);
  IF period_id IS NOT NULL THEN RETURN period_id; END IF;

  BEGIN
    SELECT * INTO STRICT financial_year FROM public.financial_years
    WHERE organization_id = _org AND _date BETWEEN starts_on AND ends_on
    FOR SHARE;
  EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RAISE EXCEPTION 'Configure exactly one financial year for accounting date %', _date USING ERRCODE = '23514';
  END;
  IF financial_year.status IS DISTINCT FROM 'open' OR _date > CURRENT_DATE THEN
    RAISE EXCEPTION 'Accounting date % requires an open financial year and a current or past date', _date USING ERRCODE = '23514';
  END IF;

  period_start := greatest(date_trunc('month', _date)::date, financial_year.starts_on);
  period_end := least((date_trunc('month', _date) + interval '1 month - 1 day')::date, financial_year.ends_on);
  IF EXISTS (
    SELECT 1 FROM public.accounting_periods
    WHERE organization_id = _org AND starts_on <= period_end AND ends_on >= period_start
  ) THEN
    RAISE EXCEPTION 'Resolve overlapping accounting periods before posting for %', _date USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.accounting_periods (organization_id, financial_year_id, name, starts_on, ends_on, status)
  VALUES (_org, financial_year.id, to_char(_date, 'Mon YYYY'), period_start, period_end, 'open')
  RETURNING id INTO period_id;
  RETURN period_id;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.neo_gl_period(uuid,date) FROM PUBLIC, anon;

COMMIT;
