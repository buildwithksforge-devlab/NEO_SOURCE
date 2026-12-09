BEGIN;

CREATE OR REPLACE FUNCTION public.neo_reconcile_org_role_templates()
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $function$
DECLARE
  workspace_id uuid := public.current_org_id();
  role_row record;
  template_key text;
  effective_before uuid[];
  eligible uuid[];
  added integer;
  missing integer;
  withheld integer;
  unavailable integer;
  role_count integer := 0;
  reconciled_count integer := 0;
  incomplete_count integer := 0;
  no_template_count integer := 0;
  total_added integer := 0;
  total_withheld integer := 0;
  total_unavailable integer := 0;
  results jsonb := '[]'::jsonb;
BEGIN
  IF workspace_id IS NULL OR public.neo_can_manage_roles() IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Not authorised to manage role templates' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('neo_reconcile_org_role_templates:' || workspace_id::text, 0));

  FOR role_row IN
    SELECT r.id, r.name FROM public.roles r
    WHERE r.organization_id = workspace_id AND coalesce(r.active, true)
      AND r.role_status IN ('active', 'custom')
    ORDER BY r.id
  LOOP
    role_count := role_count + 1;
    PERFORM pg_advisory_xact_lock(hashtextextended(role_row.id::text, 0));
    template_key := public.canonical_role_template_key(role_row.id);
    IF template_key IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.role_feature_templates t WHERE t.role_key = template_key
    ) THEN
      no_template_count := no_template_count + 1;
      results := results || jsonb_build_object('role', role_row.name, 'status', 'no_template', 'added', 0, 'missing', 0);
      CONTINUE;
    END IF;

    -- The effective view includes inherited permissions and explicit overrides.
    SELECT ARRAY(SELECT DISTINCT p.permission_id FROM public.role_permissions p
      WHERE p.organization_id = workspace_id AND p.role_id = role_row.id)
    INTO effective_before;

    WITH wanted AS MATERIALIZED (
      SELECT DISTINCT g.permission_id, g.template_module, g.template_action
      FROM public.recommended_template_grants(role_row.id) g
    ), assessed AS (
      SELECT w.*,
        EXISTS (SELECT 1 FROM public.role_permission_overrides o
          WHERE o.organization_id = workspace_id AND o.role_id = role_row.id
            AND o.permission_id = w.permission_id AND o.effect = 'deny') AS denied
      FROM wanted w
    )
    SELECT coalesce(array_agg(DISTINCT permission_id) FILTER (WHERE permission_id IS NOT NULL AND NOT denied), ARRAY[]::uuid[]),
      count(DISTINCT permission_id) FILTER (WHERE denied),
      count(*) FILTER (WHERE permission_id IS NULL)
    INTO eligible, withheld, unavailable FROM assessed;

    -- Skip effective grants and saved denials before reaching the legacy insert trigger.
    INSERT INTO public.role_permissions_base(organization_id, role_id, permission_id, source)
    SELECT workspace_id, role_row.id, wanted.id, 'template'
    FROM unnest(eligible) AS wanted(id)
    WHERE NOT (wanted.id = ANY(effective_before))
    ON CONFLICT (role_id, permission_id) DO NOTHING;

    SELECT count(*) FILTER (WHERE effective.permission_id IS NOT NULL AND NOT (wanted.id = ANY(effective_before))),
      count(*) FILTER (WHERE effective.permission_id IS NULL)
    INTO added, missing
    FROM unnest(eligible) AS wanted(id)
    LEFT JOIN LATERAL (
      SELECT p.permission_id FROM public.role_permissions p
      WHERE p.organization_id = workspace_id AND p.role_id = role_row.id AND p.permission_id = wanted.id
      LIMIT 1
    ) effective ON true;

    total_added := total_added + added;
    total_withheld := total_withheld + withheld;
    total_unavailable := total_unavailable + unavailable;
    IF missing > 0 OR unavailable > 0 THEN
      incomplete_count := incomplete_count + 1;
    ELSE
      reconciled_count := reconciled_count + 1;
    END IF;
    results := results || jsonb_build_object(
      'role', role_row.name, 'role_key', template_key,
      'status', CASE WHEN missing > 0 OR unavailable > 0 THEN 'incomplete' ELSE 'reconciled' END,
      'added', added, 'expected', cardinality(eligible), 'missing', missing,
      'withheld', withheld, 'unavailable', unavailable);
    IF added > 0 THEN
      INSERT INTO public.audit_logs(organization_id, user_id, user_name, action, module, record_id, new_value)
      VALUES (workspace_id, auth.uid(), coalesce((SELECT full_name FROM public.profiles WHERE id = auth.uid()), ''),
        'role.permissions.apply_recommended', 'administration', role_row.id,
        jsonb_build_object('role', role_row.name, 'canonical_role_key', template_key, 'added', added,
          'expected', cardinality(eligible), 'missing_after', missing, 'withheld', withheld,
          'scope', 'organisation_reconciliation'));
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', incomplete_count = 0, 'roles', role_count, 'reconciled', reconciled_count,
    'incomplete', incomplete_count, 'no_template', no_template_count, 'added', total_added,
    'withheld', total_withheld, 'unavailable', total_unavailable, 'results', results);
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_reconcile_org_role_templates() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_reconcile_org_role_templates() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.apply_recommended_permissions(_role_id uuid, _reset boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $function$
DECLARE
  workspace_id uuid := public.current_org_id();
  role_row public.roles;
  template_key text;
  eligible uuid[];
  effective_before uuid[];
  withheld integer;
  added integer;
  removed integer := 0;
  missing integer;
  unavailable jsonb;
BEGIN
  IF workspace_id IS NULL OR public.neo_can_manage_roles() IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Not authorised to manage role templates' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(_role_id::text, 0));
  SELECT * INTO role_row FROM public.roles r
  WHERE r.id = _role_id AND r.organization_id = workspace_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Role not found in the active organization' USING ERRCODE = '42501'; END IF;
  template_key := public.canonical_role_template_key(_role_id);
  IF template_key IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.role_feature_templates t WHERE t.role_key = template_key
  ) THEN
    RAISE EXCEPTION 'No approved platform template for role %', role_row.name;
  END IF;

  SELECT ARRAY(SELECT DISTINCT p.permission_id FROM public.role_permissions p
    WHERE p.organization_id = workspace_id AND p.role_id = _role_id)
  INTO effective_before;
  WITH assessed AS (
    SELECT DISTINCT g.permission_id, g.template_module, g.template_action,
      EXISTS (SELECT 1 FROM public.role_permission_overrides o WHERE o.organization_id = workspace_id
        AND o.role_id = _role_id AND o.permission_id = g.permission_id AND o.effect = 'deny') AS denied
    FROM public.recommended_template_grants(_role_id) g
  )
  SELECT coalesce(array_agg(DISTINCT permission_id) FILTER (WHERE permission_id IS NOT NULL AND NOT denied), ARRAY[]::uuid[]),
    count(DISTINCT permission_id) FILTER (WHERE denied),
    coalesce(jsonb_agg(jsonb_build_object('module', template_module, 'action', template_action))
      FILTER (WHERE permission_id IS NULL), '[]'::jsonb)
  INTO eligible, withheld, unavailable FROM assessed;

  INSERT INTO public.role_permissions_base(organization_id, role_id, permission_id, source)
  SELECT workspace_id, _role_id, wanted.id, 'template'
  FROM unnest(eligible) AS wanted(id) WHERE NOT (wanted.id = ANY(effective_before))
  ON CONFLICT (role_id, permission_id) DO NOTHING;

  IF _reset THEN
    DELETE FROM public.role_permissions_base p
    WHERE p.organization_id = workspace_id AND p.role_id = _role_id AND p.source = 'template'
      AND NOT EXISTS (SELECT 1 FROM public.recommended_template_grants(_role_id) g WHERE g.permission_id = p.permission_id);
    GET DIAGNOSTICS removed = ROW_COUNT;
  END IF;
  SELECT count(*) FILTER (WHERE effective.permission_id IS NOT NULL AND NOT (wanted.id = ANY(effective_before))),
    count(*) FILTER (WHERE effective.permission_id IS NULL)
  INTO added, missing
  FROM unnest(eligible) AS wanted(id)
  LEFT JOIN LATERAL (
    SELECT p.permission_id FROM public.role_permissions p
    WHERE p.organization_id = workspace_id AND p.role_id = _role_id AND p.permission_id = wanted.id
    LIMIT 1
  ) effective ON true;
  IF missing > 0 THEN RAISE EXCEPTION 'Reconciliation incomplete: % grants did not take effect', missing; END IF;

  INSERT INTO public.audit_logs(organization_id, user_id, user_name, action, module, record_id, new_value)
  VALUES (workspace_id, auth.uid(), coalesce((SELECT full_name FROM public.profiles WHERE id = auth.uid()), ''),
    CASE WHEN _reset THEN 'role.permissions.reset_to_recommended' ELSE 'role.permissions.apply_recommended' END,
    'administration', _role_id, jsonb_build_object('role', role_row.name, 'canonical_role_key', template_key,
      'added', added, 'removed', removed, 'expected', cardinality(eligible), 'missing_after', missing,
      'withheld', withheld, 'unavailable', unavailable));
  RETURN jsonb_build_object('ok', true, 'verified', true, 'role', role_row.name, 'role_key', template_key,
    'added', added, 'removed', removed, 'expected', cardinality(eligible), 'missing_after', missing,
    'withheld', withheld, 'unavailable', unavailable);
END;
$function$;
REVOKE ALL ON FUNCTION public.apply_recommended_permissions(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_recommended_permissions(uuid, boolean) TO authenticated, service_role;

COMMIT;
