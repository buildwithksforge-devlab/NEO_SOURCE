BEGIN;

ALTER TABLE public.neo_staff_duties
  ADD COLUMN revision uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN job_title text CHECK (length(job_title) <= 120),
  ADD COLUMN employment_status text NOT NULL DEFAULT 'full-time'
    CHECK (employment_status IN ('full-time', 'part-time', 'casual', 'contract')),
  ADD COLUMN duty_status text NOT NULL DEFAULT 'available'
    CHECK (duty_status IN ('available', 'paused')),
  ADD COLUMN reporting_manager_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.neo_staff_duties_list(_user uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  org uuid := public.neo_staff_duty_editor_org(_user);
BEGIN
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', d.id, 'role_id', d.role_id, 'role', r.name,
      'job_title', d.job_title, 'employment_status', d.employment_status, 'duty_status', d.duty_status,
      'reporting_manager_id', d.reporting_manager_id, 'reporting_manager', manager.full_name,
      'station_ids', ARRAY(SELECT ds.station_id FROM public.neo_staff_duty_stations ds
        WHERE ds.duty_id = d.id ORDER BY ds.station_id),
      'branch_id', d.branch_id, 'property', b.name,
      'department_id', d.department_id, 'department', dept.name,
      'station_names', ARRAY(
        SELECT s.name FROM public.neo_staff_duty_stations ds
        JOIN public.operational_stations s ON s.id = ds.station_id
        WHERE ds.duty_id = d.id ORDER BY s.name, s.id
      )
    ) ORDER BY b.name, dept.name, r.name, d.id)
    FROM public.neo_staff_duties d
    JOIN public.roles r ON r.id = d.role_id
    JOIN public.branches b ON b.id = d.branch_id
    JOIN public.departments dept ON dept.id = d.department_id
    LEFT JOIN public.profiles manager ON manager.id = d.reporting_manager_id AND manager.organization_id = org
      AND public.neo_branch_in_scope(manager.branch_id)
    WHERE d.organization_id = org AND d.user_id = _user
      AND public.neo_branch_in_scope(d.branch_id)
  ), '[]'::jsonb);
END;
$function$;

CREATE FUNCTION public.neo_staff_duty_save_details(
  _user uuid, _role uuid, _branch uuid, _department uuid, _stations uuid[], _details jsonb
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  org uuid := public.neo_staff_duty_editor_org(_user);
  duty uuid;
  existing public.neo_staff_duties;
  saved public.neo_staff_duties;
  edit_id uuid := (_details->>'id')::uuid;
  duty_title text := nullif(btrim(_details->>'job_title'), '');
  employment text := coalesce(_details->>'employment_status', 'full-time');
  duty_state text := coalesce(_details->>'duty_status', 'available');
  manager uuid := (_details->>'reporting_manager_id')::uuid;
  stations uuid[] := coalesce(_stations, '{}'::uuid[]);
BEGIN
  IF auth.uid() = _user THEN
    RAISE EXCEPTION 'Ask another authorised administrator to assign your duties' USING ERRCODE = '42501';
  END IF;
  IF public.neo_branch_in_scope(_branch) IS NOT TRUE OR NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = _branch AND b.organization_id = org AND b.active
  ) THEN
    RAISE EXCEPTION 'Select an active duty property within your access' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.departments d
    WHERE d.id = _department AND d.organization_id = org AND d.active
      AND (d.branch_id = _branch OR d.branch_id IS NULL)
  ) THEN
    RAISE EXCEPTION 'Select an active department at the duty property' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.roles r
    WHERE r.id = _role AND r.organization_id = org AND r.active
      AND coalesce(r.role_status, 'active') IN ('active', 'custom')
  ) THEN
    RAISE EXCEPTION 'Select an active role from this workspace' USING ERRCODE = '42501';
  END IF;

  PERFORM public.neo_validate_role_assignment(_branch, _department, ARRAY[_role]);

  IF cardinality(stations) = 0 AND EXISTS (
    SELECT 1 FROM public.roles r WHERE r.id = _role AND r.normalized_role_key IN (
      'waiter', 'barista', 'bar-attendant', 'hot-kitchen-chef', 'pastry-chef',
      'kitchen-steward', 'coffee-station-supervisor', 'hot-kitchen-supervisor'
    )
  ) THEN
    RAISE EXCEPTION 'Choose a station for this role' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM unnest(stations) AS requested(id)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.operational_stations s WHERE s.id = requested.id
        AND s.organization_id = org AND s.branch_id = _branch AND s.department_id = _department
        AND s.active AND s.status = 'active'
    )
  ) THEN
    RAISE EXCEPTION 'Each station must belong to the selected property and department' USING ERRCODE = '42501';
  END IF;

  IF length(duty_title) > 120 OR employment NOT IN ('full-time', 'part-time', 'casual', 'contract')
    OR duty_state NOT IN ('available', 'paused') THEN
    RAISE EXCEPTION 'Choose a valid employment type and duty status and use a title of 120 characters or fewer'
      USING ERRCODE = '22023';
  END IF;
  IF _details IS NOT NULL AND manager IS NOT NULL AND (
    manager = _user OR EXISTS (
      SELECT 1
      FROM unnest(CASE WHEN cardinality(stations) = 0 THEN ARRAY[NULL::uuid] ELSE stations END) requested(station)
      WHERE NOT EXISTS (
        SELECT 1 FROM public.neo_reporting_candidates(_user, _branch, _department, requested.station, ARRAY[_role]) c
        WHERE c.profile_id = manager
      )
    )
  ) THEN
    RAISE EXCEPTION 'Choose a reporting manager eligible for this role, property and all selected stations'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('staff-duty-edit:' || _user::text, 0));
  IF edit_id IS NOT NULL THEN
    SELECT * INTO existing FROM public.neo_staff_duties d
    WHERE d.id = edit_id AND d.organization_id = org AND d.user_id = _user
      AND public.neo_branch_in_scope(d.branch_id)
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'This duty is unavailable in your scope' USING ERRCODE = '42501';
    END IF;

    UPDATE public.neo_staff_duties d SET role_id = _role, branch_id = _branch, department_id = _department,
      job_title = duty_title, employment_status = employment,
      duty_status = duty_state, reporting_manager_id = manager
    WHERE d.id = existing.id RETURNING * INTO saved;
  ELSE
    INSERT INTO public.neo_staff_duties AS d (
      organization_id, user_id, role_id, branch_id, department_id, created_by,
      job_title, employment_status, duty_status, reporting_manager_id
    )
    VALUES (org, _user, _role, _branch, _department, auth.uid(), duty_title, employment, duty_state, manager)
    ON CONFLICT (organization_id, user_id, role_id, branch_id, department_id)
    DO UPDATE SET job_title = CASE WHEN _details IS NULL THEN d.job_title ELSE excluded.job_title END,
      employment_status = CASE WHEN _details IS NULL THEN d.employment_status ELSE excluded.employment_status END,
      duty_status = CASE WHEN _details IS NULL THEN d.duty_status ELSE excluded.duty_status END,
      reporting_manager_id = CASE WHEN _details IS NULL THEN d.reporting_manager_id ELSE excluded.reporting_manager_id END
    RETURNING * INTO saved;
  END IF;

  duty := saved.id;
  DELETE FROM public.neo_staff_duty_stations WHERE duty_id = duty;
  INSERT INTO public.neo_staff_duty_stations (duty_id, station_id)
    SELECT DISTINCT duty, unnest(stations);
  UPDATE public.neo_staff_duties SET revision = gen_random_uuid() WHERE id = duty RETURNING * INTO saved;

  INSERT INTO public.audit_logs (organization_id, user_id, action, module, record_id, new_value)
  VALUES (org, auth.uid(), 'user.additional_duty_saved', 'administration', duty,
    to_jsonb(saved) || jsonb_build_object('station_ids', stations));
  RETURN duty;
END;
$function$;

CREATE OR REPLACE FUNCTION public.neo_staff_duty_save(
  _user uuid, _role uuid, _branch uuid, _department uuid, _stations uuid[] DEFAULT '{}'
)
RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  SELECT public.neo_staff_duty_save_details(_user, _role, _branch, _department, _stations, NULL);
$function$;

REVOKE ALL ON FUNCTION public.neo_staff_duty_save_details(uuid,uuid,uuid,uuid,uuid[],jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.neo_staff_duty_save_details(uuid,uuid,uuid,uuid,uuid[],jsonb) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
