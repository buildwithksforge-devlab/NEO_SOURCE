BEGIN;

-- Use the same property and department membership in the picker and when
-- saving an assignment. This resolves the target worker, never the caller's grants.
CREATE OR REPLACE FUNCTION public.neo_worker_available_duties(_org uuid, _worker uuid)
RETURNS TABLE(user_id uuid, branch_id uuid, department_id uuid, department_key text, job_title text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  SELECT duty.user_id, duty.branch_id, duty.department_id,
         coalesce(nullif(btrim(dep.catalogue_key), ''),
                  public.neo_department_catalogue_key(dep.name), lower(btrim(dep.name))),
         coalesce(nullif(btrim(duty.job_title), ''), role.name)
  FROM public.neo_staff_duties duty
  JOIN public.departments dep ON dep.id = duty.department_id AND dep.organization_id = _org
  JOIN public.roles role ON role.id = duty.role_id AND role.organization_id = _org
  JOIN public.profiles p ON p.id = duty.user_id AND p.organization_id = _org
  WHERE duty.organization_id = _org AND (_worker IS NULL OR duty.user_id = _worker)
    AND coalesce(p.is_active, true)
    AND coalesce(p.employment_status, 'active') NOT IN ('terminated','exited','resigned','suspended','inactive')
    AND coalesce(dep.department_status, 'active') <> 'archived'
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.profile_id = p.id AND e.organization_id = _org
        AND coalesce(e.employment_status, 'active') NOT IN ('terminated','exited','resigned','suspended','inactive')
        AND coalesce(e.system_access_status, 'active') NOT IN ('disabled','revoked','suspended')
    )
    AND public.neo_staff_duty_scope(duty.user_id, _org, duty.id) IS NOT NULL;
$function$;
REVOKE ALL ON FUNCTION public.neo_worker_available_duties(uuid,uuid) FROM PUBLIC, anon, authenticated;

DO $install$
DECLARE
  picker text := pg_get_functiondef('public.neo_scoped_workers(uuid,uuid,text)'::regprocedure);
  validator text := pg_get_functiondef('public.neo_assert_worker_scope(uuid,uuid,text)'::regprocedure);
  picker_anchor text := '  SELECT a.id,';
  picker_end text := '    FROM active_staff a';
  validator_anchor text := '  v_worker_branch := coalesce(p.branch_id, e.branch_id);';
  picker_patch text := $body$
  , staff_with_duties AS (
    SELECT a.*, 0 AS preference FROM active_staff a
    UNION ALL
    SELECT p.id, p.full_name, p.staff_id, duty.job_title, duty.department_id, duty.branch_id, 1
    FROM wanted w
    CROSS JOIN public.neo_worker_available_duties(public.current_org_id(), NULL) duty
    JOIN public.profiles p ON p.id = duty.user_id AND p.organization_id = public.current_org_id()
    WHERE (w.branch_id IS NULL OR duty.branch_id = w.branch_id)
      AND public.neo_branch_in_scope(duty.branch_id) IS TRUE
      AND (w.ident IS NULL OR duty.department_key = w.ident)
      AND (_department IS NULL OR duty.department_id = _department)
  ), deduped_staff AS (
    SELECT DISTINCT ON (id) id, full_name, staff_id, job_title, staff_department_id, staff_branch_id
    FROM staff_with_duties
    ORDER BY id, (staff_department_id IS NOT DISTINCT FROM _department) DESC, preference,
      staff_branch_id NULLS LAST, staff_department_id NULLS LAST, job_title NULLS LAST
  )
  SELECT a.id,$body$;
  validator_patch text := $body$
  IF EXISTS (
    SELECT 1 FROM public.neo_worker_available_duties(v_org, _worker) duty
    WHERE (_branch IS NULL OR duty.branch_id = _branch)
      AND (v_key IS NULL OR duty.department_key = v_key)
      AND public.neo_branch_in_scope(duty.branch_id) IS TRUE
  ) THEN
    RETURN _worker;
  END IF;
  $body$;
BEGIN
  IF strpos(picker, 'deduped_staff AS') = 0 THEN
    IF strpos(picker, 'active_staff AS') = 0 OR strpos(picker, 'CROSS JOIN wanted') = 0
       OR cardinality(string_to_array(picker, picker_anchor)) <> 2
       OR cardinality(string_to_array(picker, picker_end)) <> 2 THEN
      RAISE EXCEPTION 'The shared worker picker differs from the reviewed property-scoped version';
    END IF;
    EXECUTE replace(replace(picker, picker_anchor, picker_patch), picker_end, '    FROM deduped_staff a');
  END IF;
  IF strpos(validator, 'neo_worker_available_duties(v_org, _worker)') = 0 THEN
    IF strpos(validator, 'That worker is not an active employee') = 0
       OR cardinality(string_to_array(validator, validator_anchor)) <> 2 THEN
      RAISE EXCEPTION 'The shared worker validation differs from the reviewed property-scoped version';
    END IF;
    EXECUTE replace(validator, validator_anchor, validator_patch || validator_anchor);
  END IF;
END;
$install$;

NOTIFY pgrst, 'reload schema';
COMMIT;
