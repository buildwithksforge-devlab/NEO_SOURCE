BEGIN;
CREATE FUNCTION public.neo_correct_onboarding_row(_row uuid,_values jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,public AS $function$
DECLARE b public.data_migration_batches; r public.data_migration_rows;
BEGIN
  -- Lock the parent first, matching the posting commands' lock order.
  SELECT mb.* INTO b FROM public.data_migration_batches mb
  JOIN public.data_migration_rows mr ON mr.batch_id=mb.id AND mr.organization_id=mb.organization_id
  WHERE mr.id=_row AND mb.organization_id=public.current_org_id() FOR UPDATE OF mb;
  IF NOT FOUND OR auth.uid() IS NULL OR public.is_active_staff() IS NOT TRUE
    OR public.current_access_scope() IS NULL OR public.current_access_scope()='technical'
    OR b.branch_id IS NULL OR public.neo_branch_in_scope(b.branch_id) IS NOT TRUE
    OR b.reversed_at IS NOT NULL OR b.stage NOT IN ('failed','completed_with_exceptions')
    OR public.has_permission('migration','edit') IS NOT TRUE
    OR b.data_type NOT IN ('opening_stock','stock_thresholds','reservations','opening_balances')
    OR (b.data_type='opening_stock' AND public.has_permission('inventory','stock.manage') IS NOT TRUE)
    OR (b.data_type='stock_thresholds' AND public.has_permission('inventory','items.manage') IS NOT TRUE)
    OR (b.data_type='reservations' AND public.has_permission('pms','reservations.create') IS NOT TRUE)
    OR (b.data_type='opening_balances' AND (public.has_permission('finance','journals.create') IS NOT TRUE
      OR public.has_permission('finance','approve') IS NOT TRUE))
  THEN RAISE EXCEPTION 'Correction is unavailable or permission was denied' USING ERRCODE='42501'; END IF;
  SELECT * INTO STRICT r FROM public.data_migration_rows
  WHERE id=_row AND batch_id=b.id AND organization_id=b.organization_id FOR UPDATE;
  IF r.imported_at IS NOT NULL OR r.imported_record_id IS NOT NULL OR r.status<>'failed' OR r.action<>'create'
    OR jsonb_typeof(_values) IS DISTINCT FROM 'object'
    OR jsonb_typeof(_values->'_resolved') IS DISTINCT FROM 'object'
  THEN RAISE EXCEPTION 'Only a failed, unimported source row can be corrected'; END IF;
  IF _values IS NOT DISTINCT FROM r.normalized_values THEN
    RETURN jsonb_build_object('row_id',r.id,'corrected',true,'imported',false);
  END IF;
  UPDATE public.data_migration_rows SET normalized_values=_values,
    error_message='Corrected; retry pending rows to validate and import.',severity='blocker'
  WHERE id=r.id;
  INSERT INTO public.audit_logs(organization_id,branch_id,user_id,action,module,record_id,old_value,new_value)
  VALUES(b.organization_id,b.branch_id,auth.uid(),'onboarding.row_corrected','administration',r.id::text,
    r.normalized_values,_values);
  RETURN jsonb_build_object('row_id',r.id,'corrected',true,'imported',false);
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_correct_onboarding_row(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.neo_correct_onboarding_row(uuid,jsonb) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
