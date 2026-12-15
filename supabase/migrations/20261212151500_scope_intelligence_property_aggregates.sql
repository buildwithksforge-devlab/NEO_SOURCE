BEGIN;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.neo_intelligence(uuid,date,date)'::regprocedure);
  anchor constant text := '  tz := public.neo_fact_timezone(org, _branch);';
BEGIN
  IF strpos(definition, 'property_intelligence_scope_v1') > 0 THEN RETURN; END IF;
  IF strpos(definition, anchor) = 0 OR strpos(definition, 'facts := public.neo_facts(_branch, f, t);') = 0 THEN
    RAISE EXCEPTION 'Intelligence definition differs; inspect it before installing the property scope repair';
  END IF;

  -- The full briefing aggregates across departments. Narrower duties use My Work.
  EXECUTE replace(definition, anchor, $scope$
  -- property_intelligence_scope_v1
  IF coalesce(public.current_access_scope(), '') NOT IN ('organisation', 'organization', 'technical')
     AND (public.current_access_scope() IS DISTINCT FROM 'branch' OR _branch IS NULL) THEN
    RETURN jsonb_build_object('authorised', false, 'reason', 'property_scope_required');
  END IF;
  IF _branch IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = _branch AND b.organization_id = org
      AND public.neo_branch_in_scope(b.id) IS TRUE
  ) THEN
    RETURN jsonb_build_object('authorised', false, 'reason', 'property_outside_scope');
  END IF;
$scope$ || anchor);
END;
$migration$;

COMMIT;
