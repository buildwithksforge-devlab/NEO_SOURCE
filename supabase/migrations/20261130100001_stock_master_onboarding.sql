BEGIN;

-- Reuse the reviewed staging register and canonical item service. A source row
-- and its item now commit together, including updates and retry receipts.
CREATE FUNCTION public.neo_run_stock_master_onboarding(_batch uuid,_after integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,public AS $function$
DECLARE
  b public.data_migration_batches; r public.data_migration_rows; existing public.stock_items;
  fields jsonb; payload jsonb; key text; number_value numeric; unit_code text; target_id uuid;
  cursor_row integer:=greatest(coalesce(_after,0),0); imported integer; failed integer; remaining integer; more boolean;
BEGIN
  SELECT * INTO b FROM public.data_migration_batches
  WHERE id=_batch AND organization_id=public.current_org_id() FOR UPDATE;
  IF NOT FOUND OR auth.uid() IS NULL OR public.is_active_staff() IS NOT TRUE
     OR public.current_access_scope() IS NULL OR public.current_access_scope()='technical'
     OR b.branch_id IS NULL OR public.neo_branch_in_scope(b.branch_id) IS NOT TRUE
     OR b.reversed_at IS NOT NULL OR b.data_type<>'stock_items'
     OR b.stage NOT IN ('ready','importing','failed','completed_with_exceptions','completed')
     OR public.has_permission('migration','edit') IS NOT TRUE
     OR public.has_permission('inventory','items.manage') IS NOT TRUE
  THEN RAISE EXCEPTION 'Stock master import is unavailable or permission was denied' USING ERRCODE='42501'; END IF;
  IF b.row_count IS DISTINCT FROM (SELECT count(*) FROM public.data_migration_rows
    WHERE batch_id=b.id AND organization_id=b.organization_id)
  THEN RAISE EXCEPTION 'Stock master staging is incomplete'; END IF;

  -- Serialize master import duplicate checks, including uploads in different batches.
  PERFORM pg_advisory_xact_lock(hashtextextended('stock-master-import:'||b.organization_id::text,0));
  FOR r IN SELECT * FROM public.data_migration_rows
    WHERE batch_id=b.id AND organization_id=b.organization_id AND imported_at IS NULL
      AND action IN ('create','update') AND row_number>cursor_row
    ORDER BY row_number LIMIT 100 FOR UPDATE
  LOOP
    cursor_row:=r.row_number;
    BEGIN
      fields:=r.normalized_values; payload:='{}'::jsonb; target_id:=NULL; existing:=NULL;
      IF jsonb_typeof(fields) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Source values are missing'; END IF;
      IF r.action='update' THEN
        SELECT * INTO STRICT existing FROM public.stock_items
        WHERE id=r.duplicate_of AND organization_id=b.organization_id
          AND (branch_id IS NULL OR branch_id=b.branch_id) FOR UPDATE;
        target_id:=existing.id;
        -- Bulk maintenance cannot silently rename historic identifiers.
        IF nullif(btrim(fields->>'sku'),'') IS NOT NULL AND existing.sku IS NOT NULL
          AND btrim(fields->>'sku') IS DISTINCT FROM existing.sku
        THEN RAISE EXCEPTION 'Preserve the existing stock code when updating an item'; END IF;
      END IF;
      FOREACH key IN ARRAY ARRAY['name','sku','barcode','description','base_unit','purchase_unit','purchase_to_base',
        'min_level','max_level','par_level','reorder_point','reorder_quantity','container_volume_ml','container_type']
      LOOP
        IF nullif(btrim(fields->>key),'') IS NOT NULL THEN
          payload:=payload||jsonb_build_object(key,btrim(fields->>key));
        END IF;
      END LOOP;
      IF NOT (payload ? 'name') THEN payload:=payload||jsonb_build_object('name',existing.name); END IF;
      IF nullif(payload->>'name','') IS NULL THEN RAISE EXCEPTION 'An item name is required'; END IF;
      FOREACH key IN ARRAY ARRAY['purchase_to_base','min_level','max_level','par_level','reorder_point','reorder_quantity','container_volume_ml']
      LOOP
        IF payload ? key THEN
          number_value:=(payload->>key)::numeric;
          IF number_value::text IN ('NaN','Infinity','-Infinity') OR number_value<0
            OR (key IN ('purchase_to_base','container_volume_ml') AND number_value=0)
          THEN RAISE EXCEPTION 'Invalid finite positive conversion/volume or nonnegative setting: %',key; END IF;
        END IF;
      END LOOP;
      FOREACH key IN ARRAY ARRAY['base_unit','purchase_unit'] LOOP
        IF payload ? key THEN
          IF NOT EXISTS(SELECT 1 FROM public.uom_units u
            WHERE (u.organization_id IS NULL OR u.organization_id=b.organization_id) AND lower(u.code)=lower(payload->>key))
            AND (SELECT count(DISTINCT lower(u.code)) FROM public.uom_units u
              WHERE (u.organization_id IS NULL OR u.organization_id=b.organization_id) AND lower(u.label)=lower(payload->>key))>1
          THEN RAISE EXCEPTION 'Ambiguous unit label; select the exact unit code'; END IF;
          SELECT u.code INTO unit_code FROM public.uom_units u
          WHERE (u.organization_id IS NULL OR u.organization_id=b.organization_id)
            AND (lower(u.code)=lower(payload->>key) OR lower(u.label)=lower(payload->>key))
          ORDER BY (lower(u.code)=lower(payload->>key)) DESC, (u.organization_id IS NOT NULL) DESC,u.code LIMIT 1;
          IF NOT FOUND THEN RAISE EXCEPTION 'Unknown %: %; use an existing unit code or label',key,payload->>key; END IF;
          payload:=jsonb_set(payload,ARRAY[key],to_jsonb(unit_code));
        END IF;
      END LOOP;
      IF existing.id IS NULL AND NOT (payload ? 'base_unit') THEN RAISE EXCEPTION 'A base unit is required'; END IF;
      IF existing.id IS NOT NULL AND payload ? 'base_unit' AND payload->>'base_unit' IS DISTINCT FROM existing.base_unit
        AND EXISTS (SELECT 1 FROM public.stock_movements WHERE organization_id=b.organization_id AND stock_item_id=existing.id)
      THEN RAISE EXCEPTION 'A used base unit cannot be changed through bulk import'; END IF;
      IF coalesce(payload->>'purchase_unit',existing.purchase_unit,payload->>'base_unit')
          IS DISTINCT FROM coalesce(payload->>'base_unit',existing.base_unit)
        AND coalesce((payload->>'purchase_to_base')::numeric,existing.purchase_to_base) IS NULL
      THEN RAISE EXCEPTION 'A purchase-to-base conversion is required for different units'; END IF;
      IF coalesce(payload->>'purchase_unit',existing.purchase_unit,payload->>'base_unit')
          IS DISTINCT FROM coalesce(payload->>'base_unit',existing.base_unit)
        AND NOT (payload ? 'purchase_to_base')
        AND ((payload ? 'purchase_unit' AND payload->>'purchase_unit' IS DISTINCT FROM existing.purchase_unit)
          OR (payload ? 'base_unit' AND payload->>'base_unit' IS DISTINCT FROM existing.base_unit))
      THEN RAISE EXCEPTION 'Supply a new conversion when changing purchase or base units'; END IF;
      IF coalesce(payload->>'purchase_unit',existing.purchase_unit,payload->>'base_unit')
          IS NOT DISTINCT FROM coalesce(payload->>'base_unit',existing.base_unit)
        AND coalesce((payload->>'purchase_to_base')::numeric,existing.purchase_to_base,1)<>1
      THEN RAISE EXCEPTION 'Identical purchase and base units require conversion 1'; END IF;
      IF nullif(fields->'_resolved'->>'category','') IS NOT NULL THEN
        IF NOT EXISTS(SELECT 1 FROM public.stock_categories c WHERE c.id=(fields->'_resolved'->>'category')::uuid
          AND c.organization_id=b.organization_id AND c.active IS TRUE
          AND (nullif(fields->'_resolved'->>'item_group','') IS NULL
            OR c.group_id=(fields->'_resolved'->>'item_group')::uuid))
        THEN RAISE EXCEPTION 'The category and item group do not match this workspace'; END IF;
        payload:=payload||jsonb_build_object('category_id',fields->'_resolved'->>'category');
      ELSIF nullif(fields->>'category','') IS NOT NULL OR nullif(fields->>'item_group','') IS NOT NULL THEN
        RAISE EXCEPTION 'Resolve the stock category and its item group before importing';
      END IF;
      IF nullif(fields->'_resolved'->>'default_location','') IS NOT NULL THEN
        IF NOT EXISTS(SELECT 1 FROM public.stock_locations WHERE id=(fields->'_resolved'->>'default_location')::uuid
          AND organization_id=b.organization_id AND branch_id=b.branch_id AND active IS TRUE)
        THEN RAISE EXCEPTION 'The default store is outside the import property'; END IF;
        payload:=payload||jsonb_build_object('default_location_id',fields->'_resolved'->>'default_location');
      ELSIF nullif(fields->>'default_location','') IS NOT NULL THEN RAISE EXCEPTION 'Resolve the default store'; END IF;
      IF nullif(fields->'_resolved'->>'preferred_supplier','') IS NOT NULL THEN
        IF NOT EXISTS(SELECT 1 FROM public.suppliers WHERE id=(fields->'_resolved'->>'preferred_supplier')::uuid
          AND organization_id=b.organization_id AND active IS TRUE AND (branch_id IS NULL OR branch_id=b.branch_id))
        THEN RAISE EXCEPTION 'The supplier is outside the import property'; END IF;
        payload:=payload||jsonb_build_object('preferred_supplier_id',fields->'_resolved'->>'preferred_supplier');
      ELSIF nullif(fields->>'preferred_supplier','') IS NOT NULL THEN RAISE EXCEPTION 'Resolve the supplier'; END IF;

      target_id:=public.neo_stock_item_save(target_id,CASE WHEN r.action='update' THEN existing.branch_id ELSE b.branch_id END,payload);
      IF target_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.stock_items WHERE id=target_id AND organization_id=b.organization_id
        AND (branch_id IS NULL OR branch_id=b.branch_id)) THEN RAISE EXCEPTION 'Stock item save was not confirmed'; END IF;
      -- Older canonical versions omitted this setting on updates. Keep their
      -- authorization, duplicate and audit behavior, then persist the validated field.
      IF payload ? 'reorder_quantity' THEN UPDATE public.stock_items
        SET reorder_quantity=(payload->>'reorder_quantity')::numeric WHERE id=target_id; END IF;
      UPDATE public.data_migration_rows SET imported_record_id=target_id,imported_at=now(),status='imported',
        severity=NULL,error_message=NULL WHERE id=r.id;
    EXCEPTION WHEN OTHERS THEN
      UPDATE public.data_migration_rows SET status='failed',severity='blocker',error_message=left(SQLERRM,1000) WHERE id=r.id;
    END;
  END LOOP;
  SELECT count(*) FILTER(WHERE imported_at IS NOT NULL),count(*) FILTER(WHERE imported_at IS NULL AND status='failed'),
    count(*) FILTER(WHERE imported_at IS NULL AND action IN ('create','update')),
    coalesce(bool_or(imported_at IS NULL AND action IN ('create','update') AND row_number>cursor_row),false)
    INTO imported,failed,remaining,more FROM public.data_migration_rows WHERE batch_id=b.id AND organization_id=b.organization_id;
  UPDATE public.data_migration_batches SET imported_rows=imported,failed_rows=failed,processed_rows=imported+failed,
    stage=CASE WHEN more THEN 'importing' WHEN remaining=0 THEN 'completed' WHEN imported>0 THEN 'completed_with_exceptions' ELSE 'failed' END,
    status=CASE WHEN more THEN 'importing' WHEN remaining=0 OR imported>0 THEN 'imported' ELSE 'failed' END
    WHERE id=b.id;
  RETURN jsonb_build_object('imported',imported,'failed',failed,'remaining',remaining,'next_row',cursor_row,'more',more);
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_run_stock_master_onboarding(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.neo_run_stock_master_onboarding(uuid,integer) TO authenticated;

-- Extend the existing source-evidence and correction boundaries; do not add
-- another correction UI or bypass canonical master permissions.
DO $patch$
DECLARE d text; anchor text;
BEGIN
  d:=pg_get_functiondef('public.neo_correct_onboarding_row(uuid,jsonb)'::regprocedure);
  anchor:='b.data_type NOT IN (''opening_stock'',''stock_thresholds'',''reservations'',''opening_balances'')';
  IF strpos(d,anchor)=0 THEN RAISE EXCEPTION 'Correction domain prerequisite changed'; END IF;
  d:=replace(d,anchor,'b.data_type NOT IN (''opening_stock'',''stock_thresholds'',''reservations'',''opening_balances'',''stock_items'')');
  d:=replace(d,'b.data_type=''stock_thresholds''','b.data_type IN (''stock_thresholds'',''stock_items'')');
  d:=replace(d,'r.action<>''create''','r.action NOT IN (''create'',''update'')');
  EXECUTE d;
  d:=pg_get_functiondef('public.neo_commercial_import_evidence_guard()'::regprocedure);
  anchor:='(''reservations'',''opening_balances'',''opening_stock'',''stock_thresholds'')';
  IF strpos(d,anchor)=0 THEN RAISE EXCEPTION 'Import evidence prerequisite changed'; END IF;
  EXECUTE replace(d,anchor,'(''reservations'',''opening_balances'',''opening_stock'',''stock_thresholds'',''stock_items'')');
END $patch$;
CREATE POLICY stock_master_import_property ON public.data_migration_batches AS RESTRICTIVE FOR ALL TO authenticated
USING(data_type<>'stock_items' OR (branch_id IS NOT NULL AND public.neo_branch_in_scope(branch_id) IS TRUE))
WITH CHECK(data_type<>'stock_items' OR (branch_id IS NOT NULL AND public.neo_branch_in_scope(branch_id) IS TRUE));
NOTIFY pgrst,'reload schema';
COMMIT;
