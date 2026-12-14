BEGIN;

CREATE OR REPLACE FUNCTION public.neo_delivery_rider_staff_scopes(_org uuid, _profile uuid)
RETURNS TABLE(user_id uuid, branch_id uuid, job_title text, role_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  WITH assignments AS (
    SELECT p.id AS user_id, coalesce(e.branch_id, p.branch_id) AS branch_id,
           coalesce(e.job_title, p.job_title) AS job_title, ur.role_id
    FROM public.profiles p
    JOIN public.user_roles ur ON ur.user_id = p.id AND ur.organization_id = _org
    LEFT JOIN LATERAL (
      SELECT emp.branch_id, emp.job_title FROM public.employees emp
      WHERE emp.profile_id = p.id AND emp.organization_id = _org
      ORDER BY emp.id LIMIT 1
    ) e ON true
    WHERE p.organization_id = _org AND (_profile IS NULL OR p.id = _profile)
    UNION ALL
    SELECT d.user_id, d.branch_id, coalesce(d.job_title, r.name), d.role_id
    FROM public.neo_staff_duties d
    JOIN public.roles r ON r.id = d.role_id AND r.organization_id = d.organization_id
    WHERE d.organization_id = _org AND (_profile IS NULL OR d.user_id = _profile)
      AND public.neo_staff_duty_scope(d.user_id, d.organization_id, d.id) IS NOT NULL
  )
  SELECT DISTINCT a.user_id, a.branch_id, a.job_title, r.name
  FROM assignments a
  JOIN public.profiles p ON p.id = a.user_id AND p.organization_id = _org
  JOIN public.roles r ON r.id = a.role_id AND r.organization_id = _org
  WHERE coalesce(p.account_type, 'staff') = 'staff'
    AND coalesce(p.account_status, 'active') = 'active'
    AND coalesce(p.employment_status, 'active') NOT IN ('terminated','resigned','suspended','inactive')
    AND coalesce(r.active, true) AND coalesce(r.role_status, 'active') IN ('active','custom')
    AND (r.normalized_role_key IN ('rider','driver') OR EXISTS (
      SELECT 1 FROM public.role_permissions rp
      JOIN public.permissions pm ON pm.id = rp.permission_id
      WHERE rp.role_id = r.id AND pm.module = 'delivery' AND pm.action LIKE 'rider.%'
    ));
$function$;
REVOKE ALL ON FUNCTION public.neo_delivery_rider_staff_scopes(uuid,uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.neo_delivery_rider_capability_at(_profile uuid, _org uuid, _branch uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  SELECT _profile IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.neo_delivery_rider_staff_scopes(_org, _profile) s
    WHERE s.branch_id IS NULL OR s.branch_id = _branch
  );
$function$;
REVOKE ALL ON FUNCTION public.neo_delivery_rider_capability_at(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.neo_delivery_rider_candidates(_branch uuid DEFAULT NULL)
RETURNS TABLE(profile_id uuid, full_name text, staff_id text, job_title text, branch_id uuid,
  role_names text[], rider_profile_id uuid, rider_code text, rider_active boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE org uuid := public.current_org_id();
BEGIN
  IF org IS NULL THEN RETURN; END IF;
  IF (public.has_permission('delivery','riders.manage') OR public.is_org_admin()) IS NOT TRUE THEN
    RAISE EXCEPTION 'insufficient_privilege' USING ERRCODE = '42501';
  END IF;
  IF _branch IS NOT NULL AND public.neo_branch_in_scope(_branch) IS NOT TRUE THEN
    RAISE EXCEPTION 'Property is outside your access scope' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH scoped AS (
    SELECT s.user_id, coalesce(s.branch_id, _branch) AS property_id,
           min(s.job_title) AS title, array_agg(DISTINCT s.role_name ORDER BY s.role_name) AS names
    FROM public.neo_delivery_rider_staff_scopes(org, NULL) s
    WHERE (_branch IS NULL OR s.branch_id IS NULL OR s.branch_id = _branch)
      AND public.neo_branch_in_scope(coalesce(s.branch_id, _branch))
    GROUP BY s.user_id, coalesce(s.branch_id, _branch)
  ), candidates AS (
    SELECT DISTINCT ON (s.user_id) s.*, rp.id AS roster_id, rp.rider_code AS code, rp.active
    FROM scoped s
    LEFT JOIN public.rider_profiles rp ON rp.profile_id = s.user_id AND rp.organization_id = org
   WHERE rp.id IS NULL OR public.neo_branch_in_scope(rp.branch_id)
    ORDER BY s.user_id, (rp.branch_id IS NOT DISTINCT FROM s.property_id) DESC,
      rp.active DESC NULLS LAST, s.property_id NULLS LAST, rp.id
  )
  SELECT p.id, p.full_name, p.staff_id, c.title, c.property_id, c.names, c.roster_id, c.code, c.active
  FROM candidates c JOIN public.profiles p ON p.id = c.user_id
  ORDER BY p.full_name, p.id;
END;
$function$;

-- Preserve the installed enrolment, notifications, audit and signature.
DO $install$
DECLARE
  routine regprocedure := 'public.neo_delivery_rider_enrol(uuid,uuid,text,text,text,integer,boolean)'::regprocedure;
  definition text := pg_get_functiondef(routine);
  old_section text;
  begin_at integer;
  end_at integer;
  new_section text := $body$
  -- Serialize rider code allocation and repeat requests within the roster.
  PERFORM pg_advisory_xact_lock(hashtextextended('rider-roster:' || _org::text, 0));
  IF _branch IS NULL THEN
    SELECT c.branch_id INTO _branch FROM public.neo_delivery_rider_candidates(NULL) c
    WHERE c.profile_id = _profile;
  END IF;
  IF public.neo_branch_in_scope(_branch) IS NOT TRUE
     OR NOT public.neo_delivery_rider_capability_at(_profile, _org, _branch) THEN
    RAISE EXCEPTION 'This staff member needs an active Rider assignment at the selected property' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.rider_profiles rp
    WHERE rp.organization_id = _org AND rp.profile_id = _profile
      AND public.neo_branch_in_scope(rp.branch_id) IS NOT TRUE
  ) THEN
    RAISE EXCEPTION 'The existing rider roster entry is outside your property scope' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.rider_profiles rp JOIN public.delivery_orders o ON o.rider_id = rp.id
    WHERE rp.organization_id = _org AND rp.profile_id = _profile AND rp.branch_id IS DISTINCT FROM _branch
      AND o.organization_id = _org AND o.order_status NOT IN ('delivered','cancelled','failed','rejected')
  ) THEN
    RAISE EXCEPTION 'Finish or reassign the rider’s open deliveries before changing property';
  END IF;
  $body$;
BEGIN
  IF strpos(definition, new_section) > 0 THEN RETURN; END IF;
  begin_at := strpos(definition, 'SELECT EXISTS (');
  end_at := strpos(definition, 'SELECT id INTO _emp');
  IF begin_at = 0 OR end_at <= begin_at THEN
    RAISE EXCEPTION 'Rider enrolment differs from the reviewed capability check';
  END IF;
  old_section := substr(definition, begin_at, end_at - begin_at);
  IF strpos(old_section, 'FROM public.user_roles ur') = 0
     OR strpos(old_section, ') INTO _cap;') = 0
     OR strpos(old_section, 'IF NOT _cap THEN') = 0 THEN
    RAISE EXCEPTION 'Rider enrolment differs from the reviewed capability check';
  END IF;
  EXECUTE overlay(definition placing new_section FROM begin_at FOR end_at - begin_at);
END;
$install$;

-- Each read checks eligibility against the record's own property.
DO $install$
DECLARE
  entry record;
  definition text;
  updated text;
BEGIN
  FOR entry IN SELECT * FROM (VALUES
    ('public.neo_delivery_dispatch_candidates(uuid)', 'neo_rider_holds_capability(r.profile_id, _org)', 'neo_delivery_rider_capability_at(r.profile_id, _org, r.branch_id)'),
    ('public.neo_delivery_dispatch_board(uuid)', 'neo_rider_holds_capability(r.profile_id, r.organization_id)', 'neo_delivery_rider_capability_at(r.profile_id, r.organization_id, r.branch_id)'),
    ('public.neo_delivery_rider_roster(uuid)', 'neo_rider_holds_capability(rp.profile_id, rp.organization_id)', 'neo_delivery_rider_capability_at(rp.profile_id, rp.organization_id, rp.branch_id)'),
    ('public.neo_delivery_rider_reconcile(boolean)', 'neo_rider_holds_capability(rp.profile_id, _org)', 'neo_delivery_rider_capability_at(rp.profile_id, _org, rp.branch_id)')
  ) AS checks(signature, before_patch, after_patch)
  LOOP
    definition := pg_get_functiondef(entry.signature::regprocedure);
    updated := definition;
    IF strpos(definition, entry.before_patch) > 0 THEN
      updated := replace(definition, entry.before_patch, entry.after_patch);
    ELSIF strpos(definition, entry.after_patch) = 0 THEN
      RAISE EXCEPTION 'Rider capability check differs in %', entry.signature;
    END IF;
    IF entry.signature = 'public.neo_delivery_dispatch_candidates(uuid)' THEN
      -- Some installed dispatch definitions still reference a retired column.
      -- Preserve an explicit inactive flag where older schemas have one.
      updated := regexp_replace(updated, 'coalesce\s*\(\s*p\.is_active\s*,\s*true\s*\)',
        $replacement$coalesce((to_jsonb(p)->>'is_active')::boolean, true)$replacement$, 'gi');
    END IF;
    IF updated IS DISTINCT FROM definition THEN EXECUTE updated; END IF;
  END LOOP;
END;
$install$;

NOTIFY pgrst, 'reload schema';
COMMIT;
