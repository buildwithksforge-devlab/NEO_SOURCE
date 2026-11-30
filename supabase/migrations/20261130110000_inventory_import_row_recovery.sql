BEGIN;

ALTER TABLE public.data_migration_rows
  ADD COLUMN correction_history jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE FUNCTION public.neo_correct_inventory_import_row(
  _row uuid, _expected jsonb, _values jsonb, _reason text
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,public
AS $function$
DECLARE
  b public.data_migration_batches;
  r public.data_migration_rows;
BEGIN
  -- Use the same parent-first lock order as the chunk executor.
  SELECT b0.* INTO b FROM public.data_migration_batches b0
  JOIN public.data_migration_rows r0 ON r0.batch_id=b0.id AND r0.organization_id=b0.organization_id
  WHERE r0.id=_row AND b0.organization_id=public.current_org_id() FOR UPDATE OF b0;
  IF NOT FOUND OR auth.uid() IS NULL OR public.current_access_scope() IS NULL
     OR public.current_access_scope()='technical'
     OR public.neo_branch_in_scope(b.branch_id) IS NOT TRUE
     OR public.has_permission('migration','edit') IS NOT TRUE
     OR b.reversed_at IS NOT NULL OR b.data_type NOT IN ('opening_stock','stock_thresholds')
     OR b.stage NOT IN ('failed','completed_with_exceptions')
     OR (b.data_type='opening_stock' AND public.has_permission('inventory','stock.manage') IS NOT TRUE)
     OR (b.data_type='stock_thresholds' AND public.has_permission('inventory','items.manage') IS NOT TRUE)
  THEN
    RAISE EXCEPTION 'Inventory import correction is unavailable or unauthorized' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT r FROM public.data_migration_rows
  WHERE id=_row AND batch_id=b.id AND organization_id=b.organization_id FOR UPDATE;
  IF r.imported_at IS NOT NULL OR r.imported_record_id IS NOT NULL OR r.status <> 'failed'
     OR r.normalized_values IS DISTINCT FROM _expected
  THEN
    RAISE EXCEPTION 'Import row changed or has already posted. Refresh before correcting it' USING ERRCODE='23514';
  END IF;
  IF jsonb_typeof(_values) IS DISTINCT FROM 'object'
     OR length(btrim(coalesce(_reason,''))) < 3
     OR jsonb_typeof(_values->'_resolved') IS DISTINCT FROM 'object'
  THEN
    RAISE EXCEPTION 'Corrected values, resolved records and a correction reason are required' USING ERRCODE='23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(_values) key
    WHERE key <> ALL(CASE WHEN b.data_type='opening_stock'
      THEN ARRAY['_resolved','stock_item','store','quantity','unit','unit_cost','batch_number','expiry_date']
      ELSE ARRAY['_resolved','stock_item','store','base_unit','min_level','max_level','par_level',
        'reorder_point','reorder_quantity','lead_time_days','minimum_order_quantity','pack_size'] END)
  ) THEN
    RAISE EXCEPTION 'Corrected row contains unsupported fields' USING ERRCODE='23514';
  END IF;
  UPDATE public.data_migration_rows
  SET normalized_values=_values,
      correction_history=correction_history||jsonb_build_array(jsonb_build_object(
        'at',now(),'actor',auth.uid(),'reason',btrim(_reason),
        'before',r.normalized_values,'after',_values,'previous_error',r.error_message)),
      error_message='Correction saved. Retry will validate and reconcile this row before posting.'
  WHERE id=r.id;
  RETURN r.id;
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_correct_inventory_import_row(uuid,jsonb,jsonb,text)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.neo_correct_inventory_import_row(uuid,jsonb,jsonb,text) TO authenticated;

CREATE FUNCTION public.neo_inventory_import_row_evidence_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog,public
AS $function$
DECLARE
  operational boolean;
BEGIN
  SELECT data_type IN ('opening_stock','stock_thresholds') INTO operational
  FROM public.data_migration_batches WHERE id=OLD.batch_id;
  IF operational IS NOT TRUE THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF OLD.imported_at IS NOT NULL THEN
    IF TG_OP='DELETE' THEN
      RAISE EXCEPTION 'Posted inventory import evidence cannot be deleted' USING ERRCODE='23514';
    END IF;
    IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
      RAISE EXCEPTION 'Posted inventory import evidence is immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  IF TG_OP='UPDATE' AND (
    NEW.batch_id IS DISTINCT FROM OLD.batch_id OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
    OR NEW.row_number IS DISTINCT FROM OLD.row_number OR NEW.raw_values IS DISTINCT FROM OLD.raw_values
  ) THEN
    RAISE EXCEPTION 'Original inventory import source evidence is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER neo_inventory_import_row_evidence_guard
BEFORE UPDATE OR DELETE ON public.data_migration_rows
FOR EACH ROW EXECUTE FUNCTION public.neo_inventory_import_row_evidence_guard();

COMMIT;
