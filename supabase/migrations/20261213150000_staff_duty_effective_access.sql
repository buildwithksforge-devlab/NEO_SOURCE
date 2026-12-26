BEGIN;

-- NULL means this device is using the main assignment. A revoked selection
-- returns its own state and cannot fall back to the main assignment.
CREATE FUNCTION public.neo_staff_selected_duty_context()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  actor uuid := auth.uid();
  session uuid := public.neo_staff_duty_auth_session_id();
BEGIN
  IF actor IS NULL OR session IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.neo_staff_duty_sessions s
    WHERE s.user_id = actor AND s.session_id = session AND s.organization_id = public.current_org_id()
  ) THEN RETURN NULL; END IF;
  RETURN public.neo_staff_duty_context();
END;
$function$;

CREATE FUNCTION public.neo_staff_duty_permission_rows(_role uuid)
RETURNS TABLE(module text, feature text, action text, effect text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  SELECT p.module, p.feature, p.action, 'grant'
  FROM public.role_permission_ids(_role) rp
  JOIN public.permissions permission ON permission.id = rp.permission_id
  CROSS JOIN LATERAL public.canonical_permission(permission.module, permission.feature, permission.action) p
  UNION
  SELECT p.module, p.feature, p.action, 'deny'
  FROM public.user_permissions override
  JOIN public.permissions permission ON permission.id = override.permission_id
  CROSS JOIN LATERAL public.canonical_permission(permission.module, permission.feature, permission.action) p
  WHERE override.user_id = auth.uid() AND override.organization_id = public.current_org_id()
    AND override.effect = 'deny'
    AND (override.valid_from IS NULL OR override.valid_from <= now())
    AND (override.valid_until IS NULL OR override.valid_until >= now());
$function$;

CREATE FUNCTION public.neo_staff_duty_allows(
  _context jsonb, _module text, _feature text, _action text, _explicit boolean, _exact_action boolean DEFAULT false
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  WITH matches AS (
    SELECT held.effect
    FROM public.neo_staff_duty_permission_rows((_context->>'role_id')::uuid) held
    JOIN public.canonical_permission(_module, _feature, _action) wanted
      ON held.module = wanted.module
      AND CASE WHEN _exact_action THEN held.feature IN (wanted.feature, '*')
        WHEN _explicit THEN held.feature = wanted.feature
        ELSE wanted.feature = '*' OR held.feature IN (wanted.feature, '*') END
      AND (held.action = wanted.action
        OR ((NOT _exact_action OR held.effect = 'deny')
          AND public.permission_action_class(held.action) = public.permission_action_class(wanted.action)))
  )
  SELECT coalesce(_context->>'mode' = 'duty'
    AND EXISTS (SELECT 1 FROM matches WHERE effect = 'grant')
    AND NOT EXISTS (SELECT 1 FROM matches WHERE effect = 'deny'), false);
$function$;

CREATE FUNCTION public.neo_staff_duty_record_scope(_context jsonb)
RETURNS text
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog
AS $function$
  SELECT CASE WHEN _context->>'mode' = 'duty' THEN CASE _context->>'access_scope'
    WHEN 'organisation' THEN 'department'
    WHEN 'branch' THEN 'department'
    WHEN 'department' THEN 'department'
    WHEN 'team' THEN 'team'
    ELSE 'self'
  END ELSE 'self' END;
$function$;

CREATE FUNCTION public.neo_staff_duty_can_access_record(
  _context jsonb, _org uuid, _branch uuid, _department uuid,
  _station uuid, _assigned_user uuid, _created_by uuid
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  SELECT coalesce(
    _context->>'mode' = 'duty'
    AND _org = public.current_org_id() AND _branch = (_context->>'branch_id')::uuid
    AND (_department IS NULL OR _department = (_context->>'department_id')::uuid)
    AND (_station IS NULL OR EXISTS (
      SELECT 1 FROM public.operational_stations s
      WHERE s.id = _station AND s.organization_id = _org AND s.branch_id = _branch
        AND s.department_id = (_context->>'department_id')::uuid AND s.active AND s.status = 'active'
        AND (jsonb_array_length(_context->'station_ids') = 0 OR (_context->'station_ids') ? s.id::text)
    ))
    AND (
      _assigned_user = auth.uid() OR _created_by = auth.uid()
      OR (_station IS NOT NULL AND (_context->'station_ids') ? _station::text)
      OR (public.neo_staff_duty_record_scope(_context) = 'department'
          AND (_department IS NOT NULL OR _station IS NOT NULL))
    ),
    false);
$function$;

CREATE FUNCTION public.neo_staff_duty_visible_stations(_context jsonb)
RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  SELECT ARRAY(
    SELECT s.id FROM public.operational_stations s
    WHERE _context->>'mode' = 'duty' AND s.organization_id = public.current_org_id()
      AND s.branch_id = (_context->>'branch_id')::uuid AND s.department_id = (_context->>'department_id')::uuid
      AND s.active AND s.status = 'active'
      AND ((_context->'station_ids') ? s.id::text OR (
        jsonb_array_length(_context->'station_ids') = 0 AND public.neo_staff_duty_record_scope(_context) = 'department'
      ))
    ORDER BY s.id
  );
$function$;

CREATE FUNCTION public.neo_staff_duty_access_snapshot(_context jsonb)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
  WITH role AS (
    SELECT r.id, r.name, r.normalized_role_key
    FROM public.roles r WHERE r.id = (_context->>'role_id')::uuid
      AND _context->>'mode' = 'duty'
  ), held AS (
    SELECT p.module, p.feature, p.action, p.effect
    FROM role r CROSS JOIN LATERAL public.neo_staff_duty_permission_rows(r.id) p
  ), permissions AS (
    SELECT h.module, h.feature, h.action FROM held h
    WHERE h.effect = 'grant' AND NOT EXISTS (
      SELECT 1 FROM held denied WHERE denied.effect = 'deny' AND denied.module = h.module
        AND denied.feature IN (h.feature, '*')
        AND (denied.action = h.action
          OR public.permission_action_class(denied.action) = public.permission_action_class(h.action))
    )
  ), snapshot AS (
    SELECT jsonb_build_object(
      'user_id', p.id, 'profile_id', p.id, 'staff_id', p.staff_id, 'full_name', p.full_name,
      'account_type', p.account_type, 'account_status', p.account_status, 'organization_id', public.current_org_id(),
      'branch_ids', CASE WHEN role.id IS NOT NULL THEN jsonb_build_array(_context->'branch_id') ELSE '[]'::jsonb END,
      'active_branch_id', _context->'branch_id',
      'department_ids', CASE WHEN role.id IS NOT NULL THEN jsonb_build_array(_context->'department_id') ELSE '[]'::jsonb END,
      'station_ids', coalesce(_context->'station_ids', '[]'::jsonb),
      'access_scope', public.neo_staff_duty_record_scope(_context),
      'is_org_admin', false,
      'role_ids', CASE WHEN role.id IS NOT NULL THEN jsonb_build_array(role.id) ELSE '[]'::jsonb END,
      'role_names', CASE WHEN role.id IS NOT NULL THEN jsonb_build_array(role.name) ELSE '[]'::jsonb END,
      'primary_role_id', role.id, 'primary_role_key', role.normalized_role_key, 'primary_role_name', role.name,
      'permissions', coalesce((SELECT jsonb_agg(to_jsonb(perms) ORDER BY perms.module, perms.feature, perms.action)
                               FROM permissions perms), '[]'::jsonb),
      'individual_grants', '[]'::jsonb,
      'individual_denials', coalesce((SELECT jsonb_agg(to_jsonb(denials) - 'effect'
        ORDER BY denials.module, denials.feature, denials.action) FROM held denials WHERE effect = 'deny'), '[]'::jsonb),
      'entitlements', coalesce((SELECT jsonb_object_agg(e.feature_key, e.enabled)
        FROM public.organization_entitlements e WHERE e.organization_id = public.current_org_id()
          AND (e.expires_at IS NULL OR e.expires_at >= current_date)), '{}'::jsonb),
      'dashboard_key', CASE WHEN role.id IS NOT NULL THEN public.neo_dashboard_key(role.normalized_role_key, role.name) END,
      'setup_complete', role.id IS NOT NULL, 'recoverable', false,
      'state', CASE WHEN role.id IS NOT NULL THEN 'ready' ELSE 'setup_incomplete' END,
      'state_reason', CASE WHEN role.id IS NOT NULL THEN 'ok' ELSE 'staff_duty_unavailable' END,
      'duty_id', _context->'duty_id'
    ) AS payload
    FROM public.profiles p LEFT JOIN role ON true
    WHERE p.id = auth.uid()
  )
  SELECT payload || jsonb_build_object('access_version',
    'duty:' || md5(payload::text || public.neo_staff_duty_auth_session_id()::text), 'resolved_at', now())
  FROM snapshot;
$function$;

REVOKE ALL ON FUNCTION public.neo_staff_selected_duty_context(),
  public.neo_staff_duty_permission_rows(uuid), public.neo_staff_duty_allows(jsonb,text,text,text,boolean,boolean),
  public.neo_staff_duty_record_scope(jsonb), public.neo_staff_duty_access_snapshot(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.neo_staff_duty_can_access_record(jsonb,uuid,uuid,uuid,uuid,uuid,uuid),
  public.neo_staff_duty_visible_stations(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Add the selected-duty path before the legacy cache reads, leaving existing
-- main-assignment definitions, identities, ACLs and caches in place.
DO $integrate$
DECLARE
  target record;
  definition text;
  body text;
  next_body text;
  language_name text;
  opening text := '(^|\n)[[:blank:]]*begin[[:blank:]]*(\r?\n|$)';
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('current_user_role_ids()', 'CASE WHEN duty->>''mode'' = ''duty'' THEN ARRAY[(duty->>''role_id'')::uuid] ELSE ''{}''::uuid[] END'),
    ('current_branch_ids()', 'CASE WHEN duty->>''mode'' = ''duty'' THEN ARRAY[(duty->>''branch_id'')::uuid] ELSE ''{}''::uuid[] END'),
    ('current_department_ids()', 'CASE WHEN duty->>''mode'' = ''duty'' THEN ARRAY[(duty->>''department_id'')::uuid] ELSE ''{}''::uuid[] END'),
    ('current_station_ids()', 'ARRAY(SELECT station::uuid FROM jsonb_array_elements_text(duty->''station_ids'') station)'),
    ('current_access_scope()', 'public.neo_staff_duty_record_scope(duty)'),
    ('is_org_admin()', 'false'),
    ('has_permission(text,text,text)', 'public.neo_staff_duty_allows(duty,_module,_feature,_action,false)'),
    ('has_explicit_permission(text,text,text)', 'public.neo_staff_duty_allows(duty,_module,_feature,_action,true)'),
    ('has_exact_permission(text,text,text)', 'public.neo_staff_duty_allows(duty,_module,_feature,_action,false,true)'),
    ('can_read_journals()', 'public.neo_staff_duty_allows(duty,''finance'',''journals'',''view'',true,true)
      OR public.neo_staff_duty_allows(duty,''finance'',''ledger'',''view'',true,true)
      OR public.neo_staff_duty_allows(duty,''finance'',''gl'',''view'',true,true)'),
    ('neo_device_admin_allowed()', 'false'),
    ('can_approve_restricted()', 'EXISTS (
      SELECT 1 FROM public.roles r LEFT JOIN public.role_catalogue c ON c.role_key = r.normalized_role_key
      WHERE r.id = (duty->>''role_id'')::uuid AND duty->>''mode'' = ''duty''
        AND (r.approval_class = ''restricted_approver'' OR coalesce(c.restricted_authority, false)))'),
    ('my_effective_access()', 'public.neo_staff_duty_access_snapshot(duty)'),
    ('my_permission_version()', 'public.neo_staff_duty_access_snapshot(duty)->>''access_version'''),
    ('hr_my_department_id()', '(duty->>''department_id'')::uuid'),
    ('in_my_scope(uuid,uuid,uuid,uuid,uuid,uuid)',
      'public.neo_staff_duty_can_access_record(duty,_org,_branch,_department,_station,_assigned_user,_created_by)'),
    ('neo_kitchen_visible_station_ids()', 'public.neo_staff_duty_visible_stations(duty)'),
    ('neo_user_has_permission_in_org(uuid,uuid,text,text,text)',
      'coalesce(_org = public.current_org_id() AND public.neo_staff_duty_allows(duty,_module,_feature,_action,false), false)')
  ) bindings(signature, expression)
  LOOP
    SELECT p.prosrc, pg_get_functiondef(p.oid), l.lanname INTO STRICT body, definition, language_name
    FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE p.oid = to_regprocedure('public.' || target.signature)
      AND p.prosecdef;

    IF position(body IN definition) = 0 THEN
      RAISE EXCEPTION 'Unable to attach a duty context to %', target.signature;
    END IF;

    IF language_name = 'plpgsql' AND body ~* opening THEN
      next_body := regexp_replace(body, opening, E'\nbegin\n'
        || '  DECLARE duty jsonb := public.neo_staff_selected_duty_context();' || E'\n'
        || '  BEGIN IF duty IS NOT NULL THEN RETURN ' || target.expression || '; END IF; END;' || E'\n', 'i');
    ELSIF language_name = 'sql' AND body ~* '^\s*\m(select|with)\M'
       AND target.signature IN ('my_permission_version()', 'hr_my_department_id()',
         'neo_user_has_permission_in_org(uuid,uuid,text,text,text)', 'in_my_scope(uuid,uuid,uuid,uuid,uuid,uuid)',
         'neo_kitchen_visible_station_ids()', 'has_exact_permission(text,text,text)', 'can_read_journals()',
         'neo_device_admin_allowed()', 'can_approve_restricted()') THEN
      next_body := 'SELECT CASE WHEN duty IS NOT NULL THEN ' || target.expression || ' ELSE ('
        || regexp_replace(body, ';\s*$', '') || ') END '
        || CASE WHEN target.signature = 'neo_user_has_permission_in_org(uuid,uuid,text,text,text)'
          THEN 'FROM (SELECT CASE WHEN _user = auth.uid() THEN public.neo_staff_selected_duty_context() END) selected(duty)'
          ELSE 'FROM (SELECT public.neo_staff_selected_duty_context()) selected(duty)' END;
    ELSE
      RAISE EXCEPTION 'Unexpected definition for %', target.signature;
    END IF;

    EXECUTE replace(definition, body, next_body);
  END LOOP;
END;
$integrate$;

-- Only internal callers can select a duty until legacy entry points enforce the
-- selected scope consistently.
COMMIT;
