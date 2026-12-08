BEGIN;

-- Adapt the legacy tenant bootstrap to the current workspace provisioning
-- ledger, preserving its existing access checks and service baseline.
DO $patch$
DECLARE
  target regprocedure := to_regprocedure('public.bootstrap_tenant_for(uuid,text,text)');
  definition text;
  old_conflict text := 'ON CONFLICT (idempotency_key) DO UPDATE';
  new_conflict text := 'ON CONFLICT (kind, idempotency_key) DO UPDATE';
  old_lookup text := 'r.idempotency_key = _idem AND r.status = ''completed''';
  new_lookup text := 'r.kind = ''workspace'' AND r.idempotency_key = _idem AND r.status = ''ready''';
  old_kind text := 'VALUES (''tenant'', _uid, _idem, ''running''';
  new_kind text := 'VALUES (''workspace'', _uid, _idem, ''running''';
  old_completion text := 'SET status = ''completed'', current_step = ''done''';
  new_completion text := 'SET status = ''ready'', current_step = ''done''';
  old_role_conflict text := 'ON CONFLICT (organization_id, name) DO NOTHING';
  new_role_conflict text := 'ON CONFLICT DO NOTHING; -- Shared role catalogue collision';
  owner_role_insert text := 'INSERT INTO public.user_roles (organization_id, user_id, role_id) VALUES (_org, _uid, _owner_role)';
  last_return text := E'  RETURN _org;\nEND;';
  scoped_return text := $return$  IF auth.uid() IS NULL THEN
    PERFORM set_config('neo.system_org', coalesce(previous_system_org, ''), true);
  END IF;
  RETURN _org;
END;$return$;
  system_context text := $context$IF auth.uid() IS NULL THEN
    PERFORM set_config('neo.system_org', _org::text, true);
  END IF;$context$;
BEGIN
  IF target IS NULL THEN
    RAISE EXCEPTION 'The tenant bootstrap function is missing';
  END IF;
  definition := pg_get_functiondef(target);
  definition := replace(definition, E'\r\n', E'\n');
  IF position(new_conflict IN definition) > 0 AND position(new_lookup IN definition) > 0
    AND position(new_kind IN definition) > 0 AND position(new_completion IN definition) > 0
    AND position(new_role_conflict IN definition) > 0 AND position(scoped_return IN definition) > 0 THEN
    RETURN;
  END IF;
  IF length(definition) - length(replace(definition, old_conflict, '')) <> length(old_conflict)
    OR length(definition) - length(replace(definition, old_lookup, '')) <> length(old_lookup)
    OR length(definition) - length(replace(definition, old_kind, '')) <> length(old_kind)
    OR length(definition) - length(replace(definition, old_completion, '')) <> length(old_completion)
    OR length(definition) - length(replace(definition, old_role_conflict, '')) <> length(old_role_conflict)
    OR length(definition) - length(replace(definition, owner_role_insert, '')) <> length(owner_role_insert)
    OR length(definition) - length(replace(definition, last_return, '')) <> length(last_return)
    OR length(definition) - length(replace(definition, '_org uuid;', '')) <> length('_org uuid;') THEN
    RAISE EXCEPTION 'Installed bootstrap idempotency anchors differ from the reviewed definition';
  END IF;
  definition := replace(replace(definition, old_conflict, new_conflict), old_lookup, new_lookup);
  definition := replace(replace(definition, old_kind, new_kind), old_completion, new_completion);
  definition := replace(definition, old_role_conflict || ';', new_role_conflict);
  definition := replace(definition, '_org uuid;',
    '_org uuid; previous_system_org text := current_setting(''neo.system_org'', true);');
  definition := replace(definition, owner_role_insert, system_context || E'\n  ' || owner_role_insert);
  EXECUTE replace(definition, last_return, scoped_return);
END;
$patch$;

-- The managed RPC rebuilds the workspace baseline during bootstrap.
ALTER FUNCTION public.bootstrap_tenant_for(uuid,text,text) SET statement_timeout TO '20s';
NOTIFY pgrst, 'reload schema';

COMMIT;
