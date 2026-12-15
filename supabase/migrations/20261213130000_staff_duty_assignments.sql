BEGIN;

-- Store additional duties separately from the tables that grant effective access.
CREATE TABLE public.neo_staff_duties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  role_id uuid NOT NULL REFERENCES public.roles(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  department_id uuid NOT NULL REFERENCES public.departments(id) ON DELETE CASCADE,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id, role_id, branch_id, department_id)
);

CREATE TABLE public.neo_staff_duty_stations (
  duty_id uuid NOT NULL REFERENCES public.neo_staff_duties(id) ON DELETE CASCADE,
  station_id uuid NOT NULL REFERENCES public.operational_stations(id) ON DELETE CASCADE,
  PRIMARY KEY (duty_id, station_id)
);

ALTER TABLE public.neo_staff_duties ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.neo_staff_duty_stations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.neo_staff_duties, public.neo_staff_duty_stations FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.neo_staff_duty_editor_org(_user uuid)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  org uuid := public.current_org_id();
BEGIN
  IF org IS NULL OR public.is_active_staff() IS NOT TRUE OR (
    public.is_org_admin() IS NOT TRUE
    AND public.has_permission('administration', 'users', 'edit') IS NOT TRUE
  ) OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = _user AND p.organization_id = org AND p.account_type = 'staff'
      AND CASE WHEN p.branch_id IS NULL THEN public.is_org_admin()
               ELSE public.neo_branch_in_scope(p.branch_id) END
  ) THEN
    RAISE EXCEPTION 'Staff assignment access to this account is required' USING ERRCODE = '42501';
  END IF;
  RETURN org;
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_staff_duty_editor_org(uuid) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.neo_staff_duties_list(_user uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  org uuid := public.neo_staff_duty_editor_org(_user);
BEGIN
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', d.id, 'role_id', d.role_id, 'role', r.name,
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
    WHERE d.organization_id = org AND d.user_id = _user
      AND public.neo_branch_in_scope(d.branch_id)
  ), '[]'::jsonb);
END;
$function$;

CREATE FUNCTION public.neo_staff_duty_save(
  _user uuid, _role uuid, _branch uuid, _department uuid, _stations uuid[] DEFAULT '{}'
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  org uuid := public.neo_staff_duty_editor_org(_user);
  duty uuid;
  stations uuid[] := coalesce(_stations, '{}'::uuid[]);
BEGIN
  IF auth.uid() = _user THEN
    RAISE EXCEPTION 'Ask another authorised administrator to assign your duties' USING ERRCODE = '42501';
  END IF;
  IF public.neo_branch_in_scope(_branch) IS NOT TRUE OR NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = _branch AND b.organization_id = org AND b.active
  ) OR NOT EXISTS (
    SELECT 1 FROM public.departments d
    WHERE d.id = _department AND d.organization_id = org AND d.active
      AND (d.branch_id = _branch OR d.branch_id IS NULL)
  ) OR NOT EXISTS (
    SELECT 1 FROM public.roles r
    WHERE r.id = _role AND r.organization_id = org AND r.active AND r.role_status = 'active'
  ) THEN
    RAISE EXCEPTION 'Choose an active role, property and department in your scope' USING ERRCODE = '42501';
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

  INSERT INTO public.neo_staff_duties (organization_id, user_id, role_id, branch_id, department_id, created_by)
  VALUES (org, _user, _role, _branch, _department, auth.uid())
  ON CONFLICT (organization_id, user_id, role_id, branch_id, department_id)
    DO UPDATE SET role_id = excluded.role_id
  RETURNING id INTO duty;
  DELETE FROM public.neo_staff_duty_stations WHERE duty_id = duty;
  INSERT INTO public.neo_staff_duty_stations (duty_id, station_id)
    SELECT DISTINCT duty, unnest(stations);

  INSERT INTO public.audit_logs (organization_id, user_id, action, module, record_id, new_value)
  VALUES (org, auth.uid(), 'user.additional_duty_saved', 'administration', duty,
    jsonb_build_object('staff_id', _user, 'role_id', _role, 'branch_id', _branch,
                       'department_id', _department, 'station_ids', stations));
  RETURN duty;
END;
$function$;

CREATE FUNCTION public.neo_staff_duty_remove(_user uuid, _duty uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  org uuid := public.neo_staff_duty_editor_org(_user);
  removed public.neo_staff_duties;
BEGIN
  DELETE FROM public.neo_staff_duties d
  WHERE d.id = _duty AND d.organization_id = org AND d.user_id = _user
    AND public.neo_branch_in_scope(d.branch_id)
  RETURNING * INTO removed;
  IF NOT FOUND THEN RETURN false; END IF;

  INSERT INTO public.audit_logs (organization_id, user_id, action, module, record_id, previous_value)
  VALUES (org, auth.uid(), 'user.additional_duty_removed', 'administration', _duty, to_jsonb(removed));
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.neo_staff_duties_list(uuid), public.neo_staff_duty_save(uuid,uuid,uuid,uuid,uuid[]),
  public.neo_staff_duty_remove(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.neo_staff_duties_list(uuid), public.neo_staff_duty_save(uuid,uuid,uuid,uuid,uuid[]),
  public.neo_staff_duty_remove(uuid,uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
