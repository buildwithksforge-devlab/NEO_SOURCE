BEGIN;

-- Workspace access repair also seeds missing finance defaults. A workspace
-- with a finance calendar already in use must keep that calendar and periods.
DO $calendar_alignment$
DECLARE
  _definition text := pg_get_functiondef(to_regprocedure('public.neo_seed_workspace_finance_defaults(uuid)'));
  _marker text := 'IF fy IS NULL THEN';
  _guard text := $sql$IF fy IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.accounting_periods existing_finance_calendar
     WHERE existing_finance_calendar.organization_id = org
       AND existing_finance_calendar.starts_on <= make_date(y,12,31)
       AND existing_finance_calendar.ends_on >= make_date(y,1,1)
  ) THEN$sql$;
BEGIN
  IF _definition IS NULL THEN
    RAISE EXCEPTION 'Install the workspace baseline finance seeder first';
  END IF;
  IF position('existing_finance_calendar' IN _definition) > 0 THEN RETURN; END IF;
  IF position(_marker IN _definition) = 0 THEN
    RAISE EXCEPTION 'Finance seeder differs from the reviewed workspace baseline';
  END IF;
  EXECUTE replace(_definition,_marker,_guard);
END;
$calendar_alignment$;

COMMIT;
