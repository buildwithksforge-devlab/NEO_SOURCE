BEGIN;
-- Earlier procurement and customer-deposit commands already depend on this
-- predicate. Preserve an existing installed implementation and its grants.
DO $install$
BEGIN
  IF to_regprocedure('public.neo_record_operationally_enabled(jsonb)') IS NULL THEN
    EXECUTE $ddl$
      CREATE FUNCTION public.neo_record_operationally_enabled(_record jsonb)
      RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE
      SET search_path TO pg_catalog AS $body$
        SELECT coalesce(
          jsonb_typeof(_record)='object'
          AND nullif(_record->>'id','') IS NOT NULL
          AND nullif(_record->>'organization_id','') IS NOT NULL
          AND (NOT (_record ? 'active') OR _record->'active'='true'::jsonb)
          AND (NOT (_record ? 'account_status') OR _record->>'account_status'='active')
          AND nullif(btrim(_record->>'archived_at'),'') IS NULL
          AND nullif(btrim(_record->>'merged_into_id'),'') IS NULL,
          false
        )
      $body$
    $ddl$;
    REVOKE ALL ON FUNCTION public.neo_record_operationally_enabled(jsonb)
      FROM PUBLIC,anon,authenticated,service_role;
  END IF;
END;
$install$;
COMMIT;
