BEGIN;

-- Keep the verified session independent of the account's canonical assignments.
-- A deleted duty leaves an unavailable selection until the worker chooses again.
CREATE TABLE public.neo_staff_duty_sessions (
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  duty_id uuid NOT NULL,
  duty_revision uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, organization_id, session_id)
);
ALTER TABLE public.neo_staff_duty_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.neo_staff_duty_sessions FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.neo_staff_duty_auth_session_id()
RETURNS uuid
LANGUAGE sql STABLE SET search_path TO pg_catalog
AS $function$
  SELECT CASE WHEN auth.jwt()->>'session_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    THEN (auth.jwt()->>'session_id')::uuid END;
$function$;

-- Scope is resolved from the saved assignment and current catalogue on every
-- request. Station membership and role grants are never copied into the session.
CREATE FUNCTION public.neo_staff_duty_scope(_user uuid, _org uuid, _duty uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  SELECT jsonb_build_object(
    'duty_id', d.id, 'revision', d.revision, 'role_id', r.id,
    'access_scope', coalesce(r.access_scope, public.role_scope_level(r.name)),
    'branch_id', b.id, 'department_id', dept.id,
    'job_title', coalesce(d.job_title, r.name), 'employment_status', d.employment_status,
    'reporting_manager_id', d.reporting_manager_id,
    'station_ids', ARRAY(SELECT ds.station_id
      FROM public.neo_staff_duty_stations ds WHERE ds.duty_id = d.id ORDER BY ds.station_id)
  )
  FROM public.neo_staff_duties d
  JOIN public.profiles p ON p.id = d.user_id AND p.organization_id = d.organization_id
    AND p.account_type = 'staff' AND p.account_status = 'active'
  JOIN public.roles r ON r.id = d.role_id AND r.organization_id = d.organization_id
    AND r.active AND coalesce(r.role_status, 'active') IN ('active', 'custom')
  JOIN public.branches b ON b.id = d.branch_id AND b.organization_id = d.organization_id AND b.active
  JOIN public.departments dept ON dept.id = d.department_id AND dept.organization_id = d.organization_id
    AND dept.active AND (dept.branch_id = b.id OR dept.branch_id IS NULL)
  LEFT JOIN public.departments role_dept ON role_dept.id = r.department_id
    AND role_dept.organization_id = d.organization_id
  LEFT JOIN public.role_catalogue rc ON rc.role_key = r.normalized_role_key
  CROSS JOIN LATERAL (
    SELECT coalesce(public.neo_department_identity(role_dept.catalogue_key, role_dept.name),
      public.neo_department_identity(NULL, rc.department)) AS department_key
  ) role_scope
  WHERE d.id = _duty AND d.user_id = _user AND d.organization_id = _org AND d.duty_status = 'available'
    AND coalesce(rc.retired, false) IS FALSE
    AND (
      coalesce(r.access_scope, rc.access_scope) IN ('organisation', 'technical')
      OR role_scope.department_key IS NULL
      OR role_scope.department_key = public.neo_department_identity(dept.catalogue_key, dept.name)
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.neo_staff_duty_stations ds
      JOIN public.operational_stations s ON s.id = ds.station_id
      WHERE ds.duty_id = d.id AND (
        s.organization_id IS DISTINCT FROM d.organization_id OR s.branch_id IS DISTINCT FROM d.branch_id
        OR s.department_id IS DISTINCT FROM d.department_id OR NOT s.active OR s.status IS DISTINCT FROM 'active'
      )
    )
    AND (
      coalesce(r.normalized_role_key, '') NOT IN ('waiter', 'barista', 'bar-attendant', 'hot-kitchen-chef',
        'pastry-chef', 'kitchen-steward', 'coffee-station-supervisor', 'hot-kitchen-supervisor')
      OR EXISTS (SELECT 1 FROM public.neo_staff_duty_stations ds WHERE ds.duty_id = d.id)
    );
$function$;

CREATE FUNCTION public.neo_staff_duty_context()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  actor uuid := auth.uid();
  org uuid := public.current_org_id();
  auth_session uuid := public.neo_staff_duty_auth_session_id();
  duty uuid;
  revision uuid;
  scope jsonb;
BEGIN
  IF actor IS NULL OR org IS NULL OR public.is_active_staff() IS NOT TRUE THEN
    RETURN jsonb_build_object('mode', 'unavailable');
  END IF;
  SELECT d.duty_id, d.duty_revision INTO duty, revision FROM public.neo_staff_duty_sessions d
    WHERE d.user_id = actor AND d.organization_id = org AND d.session_id = auth_session;
  IF NOT FOUND THEN RETURN jsonb_build_object('mode', 'main'); END IF;

  scope := public.neo_staff_duty_scope(actor, org, duty);
  IF scope IS NULL OR (scope->>'revision')::uuid IS DISTINCT FROM revision THEN
    RETURN jsonb_build_object('mode', 'unavailable');
  END IF;
  RETURN (scope - 'revision') || jsonb_build_object('mode', 'duty');
END;
$function$;

CREATE FUNCTION public.neo_staff_duty_select(_duty uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  actor uuid := auth.uid();
  org uuid := public.current_org_id();
  auth_session uuid := public.neo_staff_duty_auth_session_id();
  revision uuid;
BEGIN
  IF actor IS NULL OR org IS NULL OR auth_session IS NULL OR public.is_active_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'An active staff sign-in is required to switch duty' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('staff-duty:' || actor::text || ':' || auth_session::text, 0));

  IF _duty IS NULL THEN
    DELETE FROM public.neo_staff_duty_sessions s
      WHERE s.user_id = actor AND s.organization_id = org AND s.session_id = auth_session;
  ELSE
    revision := (public.neo_staff_duty_scope(actor, org, _duty)->>'revision')::uuid;
    IF revision IS NULL THEN
      RAISE EXCEPTION 'This duty is not available for your account in this workspace' USING ERRCODE = '42501';
    END IF;
    INSERT INTO public.neo_staff_duty_sessions AS s (user_id, organization_id, session_id, duty_id, duty_revision)
    VALUES (actor, org, auth_session, _duty, revision)
    ON CONFLICT (user_id, organization_id, session_id)
    DO UPDATE SET duty_id = excluded.duty_id, duty_revision = excluded.duty_revision, changed_at = now()
    WHERE (s.duty_id, s.duty_revision) IS DISTINCT FROM (excluded.duty_id, excluded.duty_revision);
  END IF;
  RETURN public.neo_staff_duty_context();
END;
$function$;

-- These helpers stay internal until operational authorisation consumes the
-- selected duty consistently, including paths which read assignments directly.
REVOKE ALL ON FUNCTION public.neo_staff_duty_auth_session_id(), public.neo_staff_duty_scope(uuid,uuid,uuid),
  public.neo_staff_duty_context(), public.neo_staff_duty_select(uuid) FROM PUBLIC, anon, authenticated;

COMMIT;
