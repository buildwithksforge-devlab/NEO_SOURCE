BEGIN;

CREATE OR REPLACE FUNCTION public.neo_reporting_candidates(
  _user uuid, _branch uuid, _department uuid, _station uuid, _role_ids uuid[]
)
RETURNS TABLE (
  profile_id uuid, full_name text, staff_id text, job_title text, role_key text,
  role_name text, branch_id uuid, department_id uuid, management_level integer, property_match text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $function$
DECLARE
  caller_org uuid := public.current_org_id();
  worker_level integer;
BEGIN
  IF auth.uid() IS NULL OR caller_org IS NULL OR NOT (
    public.has_permission('administration','users','create')
    OR public.has_permission('administration','users','edit')
    OR public.is_org_admin()
  ) THEN
    RAISE EXCEPTION 'Not permitted to review reporting candidates' USING ERRCODE = '42501';
  END IF;

  IF (_branch IS NOT NULL AND public.neo_branch_in_scope(_branch) IS NOT TRUE)
     OR (_user IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.profiles p WHERE p.id = _user AND p.organization_id = caller_org
     ))
     OR (_department IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.departments d WHERE d.id = _department AND d.organization_id = caller_org
         AND (d.branch_id IS NULL OR d.branch_id = _branch)
     ))
     OR EXISTS (
       SELECT 1 FROM unnest(_role_ids) AS requested(id)
       WHERE NOT EXISTS (SELECT 1 FROM public.roles r WHERE r.id = requested.id AND r.organization_id = caller_org)
     ) THEN
    RAISE EXCEPTION 'Reporting assignment is outside your scope' USING ERRCODE = '42501';
  END IF;

  SELECT m.worker_level INTO worker_level FROM public.neo_role_reporting_meta(_role_ids) m;

  RETURN QUERY
  WITH preferred AS (
    SELECT candidate.* FROM public.neo_reporting_candidate_rows(caller_org, _user, _branch, _role_ids) candidate
  ), all_candidates AS (
    SELECT preferred.*, 0 AS priority FROM preferred
    UNION ALL
    SELECT fallback.*, 1 AS priority
    FROM public.neo_reporting_candidate_rows_for(
      caller_org, _user, _branch, ARRAY['operations-manager'], coalesce(worker_level, 0) + 1
    ) fallback
    WHERE _branch IS NOT NULL
      AND (fallback.branch_id = _branch OR fallback.property_match = 'organisation')
      AND NOT EXISTS (SELECT 1 FROM preferred p WHERE p.profile_id = fallback.profile_id)
  )
  SELECT c.profile_id, c.full_name, c.staff_id, c.job_title, c.role_key, c.role_name,
         c.branch_id, c.department_id, c.management_level, c.property_match
  FROM all_candidates c
  ORDER BY c.priority, c.full_name, c.profile_id;
END;
$function$;

COMMIT;
