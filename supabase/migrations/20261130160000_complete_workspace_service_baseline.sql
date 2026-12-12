BEGIN;

-- New workspaces must receive the same operational baseline as workspaces that
-- existed while the individual service migrations were introduced.
--
-- The creator-bound finaliser deliberately replaced the legacy bootstrap, but
-- its hardened version only retained identity, Owner access and document
-- sequences. Keep the security boundary and restore the idempotent data seeds
-- behind one private convergence function.

-- Reuse the installed finance defaults for provisioning workspaces whose
-- historical owner no longer has a live staff session. The staff-facing
-- routine keeps its original organization and permission checks.
DO $finance_seed$
DECLARE
  _source text;
  _organization text := 'org uuid := current_org_id();';
  _permission_check text := '  IF NOT (has_permission(''finance'',''create'') OR is_org_admin()) THEN RAISE EXCEPTION ''Not permitted''; END IF;';
BEGIN
  SELECT p.prosrc INTO _source FROM pg_proc p
   WHERE p.oid = to_regprocedure('public.fin_seed_finance_defaults()');
  IF _source IS NULL OR position(_organization IN _source) = 0
     OR position(_permission_check IN _source) = 0 THEN
    RAISE EXCEPTION 'Installed finance defaults differ from the reviewed provisioning contract';
  END IF;
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION public.neo_seed_workspace_finance_defaults(_workspace uuid)
     RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS %L',
    replace(replace(_source, _organization, 'org uuid := _workspace;'), _permission_check, '')
  );
END;
$finance_seed$;

REVOKE ALL ON FUNCTION public.neo_seed_workspace_finance_defaults(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Legacy alignment also runs before station creation. Reassign only to a
-- department that the existing station guard will accept at that property.
DO $station_alignment$
DECLARE
  _definition text := pg_get_functiondef(to_regprocedure('public.neo_align_departments(uuid)'));
  _key text;
  _old text;
  _new text;
  _statement text;
BEGIN
  IF _definition IS NULL THEN
    RAISE EXCEPTION 'The existing department alignment function is missing';
  END IF;
  IF position('eligible_station_department' IN _definition) > 0 THEN RETURN; END IF;
  FOREACH _key IN ARRAY ARRAY['food-and-beverage', 'pastry-and-bakery'] LOOP
    _old := format('(SELECT id FROM departments WHERE organization_id = _org AND catalogue_key = %L LIMIT 1)', _key);
    _new := format('coalesce((SELECT id FROM public.departments eligible_station_department
      WHERE organization_id = _org AND catalogue_key = %L
        AND coalesce(active, true) AND department_status = ''active''
        AND (branch_id IS NULL OR branch_id = s.branch_id)
      ORDER BY (branch_id IS NOT NULL) DESC, created_at, id LIMIT 1), s.department_id)', _key);
    _statement := substring(_definition FROM 'UPDATE operational_stations s[^;]+catalogue_key = ''' || _key || '''[^;]+;');
    IF _statement IS NULL OR position(_old IN _statement) = 0 THEN
      RAISE EXCEPTION 'Station reassignment marker is missing for %', _key;
    END IF;
    -- The same department lookup appears elsewhere in alignment, where a
    -- station alias is unavailable. Limit replacement to station statements.
    _definition := replace(_definition, _statement, replace(_statement, _old, _new));
  END LOOP;
  EXECUTE _definition;
END;
$station_alignment$;

CREATE OR REPLACE FUNCTION public.neo_ensure_workspace_service_baseline(
  _org uuid,
  _branch uuid,
  _creator uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  _previous_internal text := coalesce(current_setting('neo.internal', true), '');
  _department_count integer;
  _role_count integer;
  _station_count integer;
  _approval_count integer;
  _workflow_count integer;
  _adoption jsonb := '{}'::jsonb;
  _feature_grant_count integer;
  _finance jsonb := '{}'::jsonb;
  _collision record;
  _keeper uuid;
  _defaults jsonb := jsonb_build_object(
    'operatingHours', jsonb_build_object('open','06:00','close','23:00'),
    'financialYearStart', '01-01',
    'defaultPaymentMethods', jsonb_build_array('Cash','Card','Mobile Money','Bank Transfer'),
    'defaultRoomStatus', 'vacant-clean',
    'sessionTimeoutMinutes', 30,
    'passwordPolicy', jsonb_build_object(
      'minLength',8,'requireUpper',true,'requireNumber',true,
      'requireSymbol',false,'expiryDays',90
    ),
    'failedLoginLimit', 5,
    'lockoutMinutes', 15,
    'backupFrequency', 'daily',
    'notificationDefaults', jsonb_build_object(
      'inApp',true,'email',true,'whatsapp',false,'sms',false,'push',false
    )
  );
BEGIN
  IF _org IS NULL OR _branch IS NULL THEN
    RAISE EXCEPTION 'Workspace and main property are required' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.branches b
     WHERE b.id = _branch AND b.organization_id = _org AND b.active
  ) THEN
    RAISE EXCEPTION 'Main property does not belong to this workspace' USING ERRCODE = '23514';
  END IF;
  IF NOT public.neo_internal_ctx()
     AND (auth.uid() IS NULL OR auth.uid() IS DISTINCT FROM _creator
          OR public.current_org_id() IS DISTINCT FROM _org
          OR NOT public.is_org_admin_for(_org)) THEN
    RAISE EXCEPTION 'Not permitted to provision this workspace' USING ERRCODE = '42501';
  END IF;
  IF _creator IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = _creator AND p.organization_id = _org
  ) THEN
    RAISE EXCEPTION 'Workspace creator does not belong to this workspace' USING ERRCODE = '23514';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('neo-service-baseline:' || _org::text, 0));
  PERFORM set_config('neo.internal', 'on', true);

  -- The template compiler and finance seeder authorize against the actor's
  -- selected workspace. Establish membership and scope before calling them.
  INSERT INTO public.organization_memberships
    (user_id, organization_id, membership_type, status, note)
  SELECT _creator, _org, 'staff', 'active', 'Workspace owner created during provisioning'
   WHERE _creator IS NOT NULL
  ON CONFLICT (user_id, organization_id) DO UPDATE
    SET status = 'active', membership_type = 'staff', updated_at = now();

  UPDATE public.profiles
     SET active_organization_id = _org, updated_at = now()
   WHERE id = _creator AND organization_id = _org
     AND active_organization_id IS DISTINCT FROM _org;

  PERFORM public.neo_access_cache_bump();

  -- The global catalogue is the source of truth. This automatically includes
  -- services introduced after the original bootstrap without another hard-coded
  -- tenant list.
  WITH wanted AS (
    SELECT DISTINCT CASE
      WHEN btrim(c.department) = 'Food & Beverage' THEN 'Food and Beverage'
      WHEN btrim(c.department) = 'Inventory & Stores' THEN 'Inventory and Stores'
      WHEN btrim(c.department) = 'Sales, Events & Banqueting' THEN 'Sales, Events and Banqueting'
      WHEN btrim(c.department) = 'Maintenance & Landscaping' THEN 'Maintenance and Landscaping'
      WHEN btrim(c.department) = 'Pastry & Bakery' THEN 'Pastry and Bakery'
      ELSE btrim(c.department)
    END AS name
      FROM public.role_catalogue c
     WHERE nullif(btrim(c.department), '') IS NOT NULL
       AND NOT coalesce(c.retired, false)
    UNION SELECT 'Administration'
  ), inserted AS (
    INSERT INTO public.departments
      (organization_id, branch_id, name, code, catalogue_key, department_status)
    SELECT _org, _branch, w.name,
           CASE w.name
             WHEN 'Executive Management' THEN 'EXEC'
             WHEN 'Operations' THEN 'OPER'
             WHEN 'Finance' THEN 'FINA'
             WHEN 'Food and Beverage' THEN 'FNBE'
             WHEN 'Bar' THEN 'BAR'
             WHEN 'Delivery' THEN 'DELI'
             WHEN 'Front Office' THEN 'FRON'
             WHEN 'Housekeeping' THEN 'HOUS'
             WHEN 'Inventory and Stores' THEN 'INVE'
             WHEN 'Laundry' THEN 'LAUN'
             WHEN 'Human Resources' THEN 'HUMA'
             WHEN 'Procurement' THEN 'PROC'
             WHEN 'Marketing' THEN 'MARK'
             WHEN 'Sales, Events and Banqueting' THEN 'EVNT'
             WHEN 'Maintenance and Landscaping' THEN 'MAIT'
             WHEN 'Main Kitchen' THEN 'KITC'
             WHEN 'Pastry and Bakery' THEN 'PAST'
             WHEN 'Security' THEN 'SECU'
             WHEN 'IT and Systems' THEN 'ITSY'
             WHEN 'Administration' THEN 'ADMI'
             ELSE upper(left(regexp_replace(w.name, '[^a-zA-Z]', '', 'g'), 4))
           END,
           lower(regexp_replace(replace(w.name, '&', 'and'), '[^a-zA-Z0-9]+', '-', 'g')),
           'active'
      FROM wanted w
     WHERE NOT EXISTS (
       SELECT 1 FROM public.departments d
        WHERE d.organization_id = _org
          AND d.department_status = 'active'
          AND lower(regexp_replace(replace(btrim(d.name), '&', 'and'), '[^a-zA-Z0-9]+', '', 'g'))
              = lower(regexp_replace(replace(btrim(w.name), '&', 'and'), '[^a-zA-Z0-9]+', '', 'g'))
     )
    RETURNING 1
  )
  SELECT count(*) INTO _department_count FROM inserted;

  -- Older workspaces can contain two active roles that now resolve to one
  -- catalogue key (for example Bar Manager and Bar Supervisor). The historical
  -- classifier updates normalized_role_key before its later consolidation
  -- phase, which collides with roles_org_key_active_uniq. Stage those duplicates
  -- as legacy first so the existing adoption engine can merge them safely.
  CREATE TEMP TABLE _baseline_role_target ON COMMIT DROP AS
  SELECT r.id,
         coalesce(
           (SELECT a.role_key
              FROM public.role_catalogue_aliases a
             WHERE a.alias_key = public.neo_norm_key(r.name)
               AND NOT a.ambiguous
             LIMIT 1),
           (SELECT c.role_key
              FROM public.role_catalogue c
             WHERE public.neo_norm_key(c.role_name) = public.neo_norm_key(r.name)
               AND NOT coalesce(c.retired, false)
             LIMIT 1),
           nullif(r.normalized_role_key, ''),
           public.neo_norm_key(r.name)
         ) AS target_key
    FROM public.roles r
   WHERE r.organization_id = _org;

  UPDATE public.roles r
     SET role_status = 'legacy'
    FROM _baseline_role_target t
   WHERE r.id = t.id
     AND coalesce(r.role_status, 'active') = 'active'
     AND r.normalized_role_key IS NOT NULL
     AND r.normalized_role_key IS DISTINCT FROM t.target_key;

  FOR _collision IN
    SELECT t.target_key, c.role_name
      FROM _baseline_role_target t
      JOIN public.role_catalogue c ON c.role_key = t.target_key
       AND NOT coalesce(c.retired, false)
     WHERE t.target_key IS NOT NULL
     GROUP BY t.target_key, c.role_name
    HAVING count(*) > 1
  LOOP
    SELECT r.id INTO _keeper
      FROM public.roles r
      JOIN _baseline_role_target t ON t.id = r.id
      LEFT JOIN public.role_catalogue c ON c.role_key = _collision.target_key
     WHERE t.target_key = _collision.target_key
     ORDER BY
       (public.neo_norm_key(r.name) = public.neo_norm_key(c.role_name)) DESC,
       (r.normalized_role_key = _collision.target_key) DESC,
       (SELECT count(*) FROM public.user_roles ur WHERE ur.role_id = r.id) DESC,
       r.created_at,
       r.id
     LIMIT 1;

    -- Remove every duplicate from the active-key index before promoting the
    -- keeper. This also covers roles already marked legacy/custom/archived that
    -- neo_classify_roles would otherwise reactivate later in its loop.
    UPDATE public.roles r
       SET role_status = 'legacy',
           migration_status = 'planned',
           successor_role_id = _keeper,
           migration_review_reason =
             'Duplicate catalogue role staged for safe consolidation during workspace baseline repair'
      FROM _baseline_role_target t
     WHERE r.id = t.id
       AND t.target_key = _collision.target_key
       AND r.id <> _keeper;

    UPDATE public.roles
       SET previous_name = CASE
             WHEN name <> _collision.role_name
               THEN coalesce(nullif(previous_name, ''), name)
             ELSE previous_name
           END,
           name = _collision.role_name,
           normalized_role_key = _collision.target_key,
           role_status = 'active',
           active = true,
           migration_status = 'migrated',
           migration_review_reason = NULL,
           successor_role_id = NULL
     WHERE id = _keeper;
  END LOOP;

  DROP TABLE _baseline_role_target;

  -- Create and classify every current catalogue role, attach its permission
  -- templates and dashboards, and preserve any custom roles already present.
  _adoption := public.neo_adopt_modern_model(_org, 'workspace-service-baseline');

  UPDATE public.roles r
     SET department_id = coalesce((
       SELECT d.id
         FROM public.role_catalogue c
         JOIN public.departments d ON d.organization_id = _org
          AND d.department_status = 'active'
          AND coalesce(d.active, true)
          AND (d.branch_id IS NULL OR d.branch_id = _branch)
          AND lower(regexp_replace(replace(btrim(d.name), '&', 'and'), '[^a-zA-Z0-9]+', '', 'g'))
              = lower(regexp_replace(replace(btrim(c.department), '&', 'and'), '[^a-zA-Z0-9]+', '', 'g'))
        WHERE c.role_key = r.normalized_role_key
          AND NOT coalesce(c.retired, false)
        ORDER BY (d.branch_id = _branch) DESC, d.created_at
        LIMIT 1
     ), r.department_id)
   WHERE r.organization_id = _org
     AND r.role_status = 'active'
     AND EXISTS (
       SELECT 1 FROM public.role_catalogue c
        WHERE c.role_key = r.normalized_role_key
          AND NOT coalesce(c.retired, false)
          AND nullif(btrim(c.department), '') IS NOT NULL
     );

  -- Provision the catalogue grants in the workspace already validated above.
  -- The interactive template action also revokes grants and requires an
  -- active admin session, which a repair may be in the process of restoring.
  INSERT INTO public.role_permissions (organization_id, role_id, permission_id, source)
  SELECT DISTINCT _org, r.id, p.id, 'template'
    FROM public.roles r
    JOIN public.role_feature_templates ft
      ON ft.role_key = public.neo_resolve_role_template_key(r.normalized_role_key, r.name)
    JOIN public.permissions p
      ON (p.module, p.feature, p.action) = (ft.module, ft.feature, ft.action)
   WHERE r.organization_id = _org AND r.active AND r.role_status = 'active'
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS _feature_grant_count = ROW_COUNT;
  PERFORM public.neo_access_cache_bump();

  -- Every operational service gets a usable station in the first property.
  -- The named production stations are also routing anchors used by POS/KDS.
  WITH station_spec(department, code, name, station_type, color, sort_order) AS (
    VALUES
      ('Food & Beverage','RESTAURANT-FLOOR','Restaurant Floor','service','#0f766e',10),
      ('Food & Beverage','COFFEE-STATION','Coffee Station','beverage','#b45309',20),
      ('Bar','MAIN-BAR','Main Bar','beverage','#7c3aed',30),
      ('Main Kitchen','HOT-KITCHEN','Hot Kitchen','production','#dc2626',40),
      ('Pastry & Bakery','PASTRY','Pastry','production','#db2777',50),
      ('Front Office','FRONT-DESK','Reception / Front Desk','service','#0369a1',60),
      ('Housekeeping','HSKP','Housekeeping','service','#0d9488',70),
      ('Laundry','LAUNDRY','Laundry','service','#0891b2',80),
      ('Finance','ACCOUNTS','Accounts','service','#2563eb',90),
      ('Procurement','PROC','Procurement','service','#4f46e5',100),
      ('Inventory & Stores','MAIN-STORE','Main Store','service','#475569',110),
      ('Marketing','MKTG','Marketing','service','#db2777',120),
      ('Sales, Events & Banqueting','EVENTS','Events & Banqueting','service','#9333ea',130),
      ('Maintenance & Landscaping','MAINT','Maintenance & Landscaping','service','#65a30d',140),
      ('Delivery','DELIV','Delivery','service','#ea580c',150),
      ('Human Resources','HR','Human Resources','service','#0284c7',160),
      ('Security','SECURITY','Security','service','#334155',170),
      ('Administration','ADMIN','Administration','service','#64748b',180)
  ), resolved AS (
    SELECT s.*, d.id AS department_id
      FROM station_spec s
      JOIN LATERAL (
        SELECT d.id
          FROM public.departments d
          CROSS JOIN LATERAL (VALUES (
            lower(regexp_replace(replace(btrim(d.name), '&', 'and'), '[^a-zA-Z0-9]+', '', 'g'))
          )) department(name_key)
         WHERE d.organization_id = _org
           AND d.department_status = 'active'
           AND coalesce(d.active, true)
           AND (d.branch_id IS NULL OR d.branch_id = _branch)
           AND (department.name_key = lower(regexp_replace(replace(btrim(s.department), '&', 'and'), '[^a-zA-Z0-9]+', '', 'g'))
                OR (s.code = 'MAIN-BAR' AND department.name_key = 'foodandbeverage'))
         ORDER BY (s.code = 'MAIN-BAR' AND department.name_key = 'bar') DESC,
                  (d.branch_id IS NOT NULL) DESC, d.created_at
         LIMIT 1
      ) d ON true
  ), inserted AS (
    INSERT INTO public.operational_stations
      (organization_id, branch_id, department_id, code, name, description,
       station_type, color, sort_order, active, created_by)
    SELECT _org, _branch, s.department_id, s.code, s.name,
           s.name || ' work area', s.station_type, s.color, s.sort_order, true, _creator
      FROM resolved s
     WHERE NOT EXISTS (
       SELECT 1 FROM public.operational_stations os
        WHERE os.branch_id = _branch AND os.active
          AND (lower(btrim(os.name)) = lower(btrim(s.name))
               OR lower(btrim(os.code)) = lower(btrim(s.code)))
     )
    RETURNING 1
  )
  SELECT count(*) INTO _station_count FROM inserted;

  INSERT INTO public.tenant_lifecycle_states (organization_id, state, reason)
  VALUES (_org, 'active', 'Provisioned')
  ON CONFLICT (organization_id) DO NOTHING;

  INSERT INTO public.system_settings (organization_id, settings)
  VALUES (_org, _defaults)
  ON CONFLICT (organization_id) DO UPDATE
    SET settings = _defaults || public.system_settings.settings,
        updated_at = now();

  SELECT public.neo_approval_ensure_types() INTO _approval_count;
  SELECT public.neo_install_default_workflows(_org) INTO _workflow_count;
  _finance := public.neo_seed_workspace_finance_defaults(_org);

  SELECT count(*) INTO _role_count
    FROM public.roles r
   WHERE r.organization_id = _org AND r.role_status = 'active';

  PERFORM set_config('neo.internal', _previous_internal, true);
  RETURN jsonb_build_object(
    'organization_id', _org,
    'branch_id', _branch,
    'departments_created', _department_count,
    'active_roles', _role_count,
    'stations_created', _station_count,
    'approval_types_created', coalesce(_approval_count, 0),
    'workflows_created', coalesce(_workflow_count, 0),
    'role_model', _adoption,
    'feature_grants', jsonb_build_object('granted', _feature_grant_count),
    'finance', _finance
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('neo.internal', _previous_internal, true);
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION public.neo_ensure_workspace_service_baseline(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.neo_ensure_workspace_service_baseline(uuid, uuid, uuid)
  TO service_role;

-- The active signup and explicit recovery paths both pass through this private
-- finaliser. Install the convergence call without weakening its creator checks.
DO $patch$
DECLARE
  _source text;
  _marker text := E'  UPDATE public.workspace_provisioning_attempts\n';
  _hook text := E'  PERFORM public.neo_ensure_workspace_service_baseline(org, branch, _uid);\n\n';
BEGIN
  SELECT p.prosrc INTO _source
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname = 'neo_finalize_creator_workspace'
     AND pg_get_function_identity_arguments(p.oid) = '_uid uuid';

  IF _source IS NULL THEN
    RAISE EXCEPTION 'neo_finalize_creator_workspace(uuid) is missing';
  END IF;
  IF position('neo_ensure_workspace_service_baseline' IN _source) = 0 THEN
    IF position(_marker IN _source) = 0 THEN
      RAISE EXCEPTION 'workspace finaliser baseline marker is missing';
    END IF;
    EXECUTE format(
      'CREATE OR REPLACE FUNCTION public.neo_finalize_creator_workspace(_uid uuid)
       RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
       SET search_path TO public, pg_temp AS %L',
      replace(_source, _marker, _hook || _marker)
    );
  END IF;
END;
$patch$;

REVOKE ALL ON FUNCTION public.neo_finalize_creator_workspace(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Keep older administrative and simulation entry points convergent too. They
-- are retained for controlled tooling even though creator-bound finalisation is
-- the browser signup path.
DO $legacy_patch$
DECLARE
  _source text;
  _marker text;
  _hook text := E'  PERFORM set_config(''neo.internal'', ''on'', true);\n  PERFORM public.neo_ensure_workspace_service_baseline(_org, _branch, _uid);\n  PERFORM set_config(''neo.internal'', '''', true);\n\n';
BEGIN
  SELECT p.prosrc INTO _source
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'neo_create_workspace'
     AND pg_get_function_identity_arguments(p.oid) = '_payload jsonb';
  IF _source IS NOT NULL AND position('neo_ensure_workspace_service_baseline' IN _source) = 0 THEN
    _marker := E'  INSERT INTO public.audit_logs (organization_id, branch_id, user_id, user_name, action, module, record_id, new_value)\n';
    IF position(_marker IN _source) = 0 THEN
      RAISE EXCEPTION 'neo_create_workspace baseline marker is missing';
    END IF;
    EXECUTE format(
      'CREATE OR REPLACE FUNCTION public.neo_create_workspace(_payload jsonb)
       RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public AS %L',
      replace(_source, _marker, _hook || _marker)
    );
  END IF;

  SELECT p.prosrc INTO _source
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'neo_provision_workspace_for'
     AND pg_get_function_identity_arguments(p.oid) = '_uid uuid';
  IF _source IS NOT NULL AND position('neo_ensure_workspace_service_baseline' IN _source) = 0 THEN
    _marker := E'  INSERT INTO public.audit_logs (organization_id, branch_id, user_id, user_name, action, module, record_id, new_value)\n';
    IF position(_marker IN _source) = 0 THEN
      RAISE EXCEPTION 'neo_provision_workspace_for baseline marker is missing';
    END IF;
    EXECUTE format(
      'CREATE OR REPLACE FUNCTION public.neo_provision_workspace_for(_uid uuid)
       RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public AS %L',
      replace(_source, _marker, _hook || _marker)
    );
  END IF;

  SELECT p.prosrc INTO _source
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'bootstrap_tenant_for'
     AND pg_get_function_identity_arguments(p.oid) = '_uid uuid, _org_name text, _full_name text';
  IF _source IS NOT NULL AND position('neo_ensure_workspace_service_baseline' IN _source) = 0 THEN
    _marker := E'  RETURN _org;\nEND;';
    IF position(_marker IN _source) = 0 THEN
      RAISE EXCEPTION 'bootstrap_tenant_for baseline marker is missing';
    END IF;
    EXECUTE format(
      'CREATE OR REPLACE FUNCTION public.bootstrap_tenant_for(_uid uuid, _org_name text, _full_name text)
       RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public AS %L',
      replace(_source, _marker, _hook || _marker)
    );
  END IF;
END;
$legacy_patch$;

-- Repair already-created workspaces that went through the reduced finaliser.
-- The baseline is additive and idempotent, so established custom data remains.
DO $backfill$
DECLARE
  _workspace record;
  _previous_sub text := coalesce(current_setting('request.jwt.claim.sub', true), '');
BEGIN
  FOR _workspace IN
    SELECT o.id AS organization_id,
           b.id AS branch_id,
           owner_profile.id AS creator_id,
           owner_profile.active_organization_id AS previous_active_org
      FROM public.organizations o
      JOIN LATERAL (
        SELECT b.id
          FROM public.branches b
         WHERE b.organization_id = o.id AND b.active
         ORDER BY b.is_main DESC, b.created_at
         LIMIT 1
      ) b ON true
      JOIN LATERAL (
        SELECT p.id, p.active_organization_id
          FROM public.profiles p
          JOIN public.user_roles ur ON ur.user_id = p.id AND ur.organization_id = o.id
          JOIN public.roles r ON r.id = ur.role_id AND r.organization_id = o.id
         WHERE p.organization_id = o.id
           AND (r.normalized_role_key = 'owner' OR lower(btrim(r.name)) IN ('owner','owner / director'))
         ORDER BY ur.is_primary DESC, p.created_at
         LIMIT 1
      ) owner_profile ON true
  LOOP
    PERFORM set_config('request.jwt.claim.sub', _workspace.creator_id::text, true);
    PERFORM set_config('neo.internal', 'on', true);
    PERFORM public.neo_ensure_workspace_service_baseline(
      _workspace.organization_id,
      _workspace.branch_id,
      _workspace.creator_id
    );
    UPDATE public.profiles
       SET active_organization_id = _workspace.previous_active_org
     WHERE id = _workspace.creator_id
       AND active_organization_id IS DISTINCT FROM _workspace.previous_active_org;
    PERFORM public.neo_access_cache_bump();
  END LOOP;
  PERFORM set_config('neo.internal', '', true);
  PERFORM set_config('request.jwt.claim.sub', _previous_sub, true);
END;
$backfill$;

COMMIT;
