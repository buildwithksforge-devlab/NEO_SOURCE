BEGIN;
-- One calculation serves the existing automatic recommendation engine and
-- the dashboard. Shared catalogue items do not combine different properties.
CREATE FUNCTION public.neo_stock_replenishment_position(_org uuid,_branch uuid,_item uuid)
RETURNS TABLE(on_hand numeric,threshold numeric,target numeric,requested numeric)
LANGUAGE sql STABLE SET search_path TO pg_catalog,public AS $function$
  WITH position AS (
    SELECT coalesce((SELECT sum(l.quantity_on_hand) FROM public.stock_levels l
      JOIN public.stock_locations s ON s.id=l.location_id AND s.organization_id=_org
        AND s.branch_id=_branch AND s.active IS TRUE
      WHERE l.organization_id=_org AND l.stock_item_id=i.id),0) AS qty,
      coalesce(r.reorder_point,r.min_level,nullif(i.reorder_point,0),i.min_level,0) AS threshold,
      coalesce(r.par_level,r.max_level,nullif(i.par_level,0),nullif(i.max_level,0),
        coalesce(r.reorder_point,r.min_level,nullif(i.reorder_point,0),i.min_level,0)*2) AS target,
      coalesce(r.max_level,nullif(i.max_level,0)) AS maximum,coalesce(r.reorder_quantity,i.reorder_quantity,0) AS reorder_quantity
    FROM public.stock_items i LEFT JOIN public.stock_branch_thresholds r
      ON r.organization_id=_org AND r.branch_id=_branch AND r.stock_item_id=i.id
    WHERE i.id=_item AND i.organization_id=_org AND (i.branch_id IS NULL OR i.branch_id=_branch)
      AND _org=public.current_org_id() AND public.neo_branch_in_scope(_branch) IS TRUE
  ), wanted AS (
    SELECT *,CASE WHEN maximum IS NOT NULL THEN least(target,maximum) ELSE target END AS capped_target FROM position
  )
  SELECT qty,threshold,capped_target,
    CASE WHEN maximum IS NOT NULL THEN least(
      CASE WHEN reorder_quantity>0 THEN reorder_quantity ELSE greatest(capped_target-qty,0) END,
      greatest(maximum-qty,0))
    ELSE CASE WHEN reorder_quantity>0 THEN reorder_quantity ELSE greatest(capped_target-qty,0) END END
  FROM wanted;
$function$;
REVOKE ALL ON FUNCTION public.neo_stock_replenishment_position(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.neo_evaluate_low_stock(
  _org uuid,_branch uuid,_item uuid,_source text,_source_record uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,public AS $function$
DECLARE item public.stock_items; v_on_hand numeric; threshold numeric; requested numeric; recommendation uuid;
BEGIN
  IF _org IS DISTINCT FROM public.current_org_id()
    OR (_branch IS NOT NULL AND public.neo_branch_in_scope(_branch) IS NOT TRUE) THEN RETURN NULL; END IF;
  SELECT * INTO item FROM public.stock_items WHERE id=_item AND organization_id=_org
    AND (branch_id IS NULL OR branch_id=_branch);
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT p.on_hand,p.threshold,p.requested INTO v_on_hand,threshold,requested
  FROM public.neo_stock_replenishment_position(_org,_branch,_item) p;
  IF item.active IS NOT TRUE OR threshold IS NULL OR threshold<=0 OR v_on_hand>threshold OR requested<=0
    OR threshold::text IN ('NaN','Infinity','-Infinity') OR v_on_hand::text IN ('NaN','Infinity','-Infinity')
    OR requested::text IN ('NaN','Infinity','-Infinity') THEN
    UPDATE public.stock_replenishment_recommendations
      SET status='dismissed',on_hand=CASE WHEN v_on_hand IS NULL OR v_on_hand::text IN ('NaN','Infinity','-Infinity')
        THEN 0 ELSE v_on_hand END,updated_at=now()
    WHERE organization_id=_org AND stock_item_id=_item AND branch_id IS NOT DISTINCT FROM _branch AND status='recommended';
    RETURN NULL;
  END IF;
  INSERT INTO public.stock_replenishment_recommendations
    (organization_id,branch_id,stock_item_id,on_hand,threshold,recommended_quantity,source,source_record_id)
  VALUES(_org,_branch,_item,v_on_hand,threshold,requested,coalesce(_source,'consumption'),_source_record)
  ON CONFLICT(organization_id,stock_item_id,(coalesce(branch_id,'00000000-0000-0000-0000-000000000000'::uuid)))
    WHERE status='recommended'
  DO UPDATE SET on_hand=EXCLUDED.on_hand,threshold=EXCLUDED.threshold,recommended_quantity=EXCLUDED.recommended_quantity,
    source=EXCLUDED.source,source_record_id=EXCLUDED.source_record_id,updated_at=now()
  RETURNING id INTO recommendation;
  RETURN recommendation;
END;
$function$;

CREATE FUNCTION public.inventory_reorder_suggestions(_branch uuid)
RETURNS TABLE(id uuid,name text,base_unit text,on_hand numeric,min_level numeric,suggested_quantity numeric,
  average_cost numeric,preferred_supplier_id uuid,supplier_name text,reorder_point numeric,par_level numeric,max_level numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public AS $function$
BEGIN
  IF auth.uid() IS NULL OR public.is_active_staff() IS NOT TRUE OR public.current_org_id() IS NULL
    OR public.current_access_scope() IS NULL OR public.current_access_scope()='technical'
    OR _branch IS NULL OR public.neo_branch_in_scope(_branch) IS NOT TRUE
    OR NOT (coalesce(public.has_permission('inventory','dashboard.view'),false)
      OR coalesce(public.has_permission('inventory','reports.view'),false)
      OR coalesce(public.has_permission('inventory','stock.manage'),false))
  THEN RAISE EXCEPTION 'Select an authorized property to view replenishment' USING ERRCODE='42501'; END IF;
  RETURN QUERY SELECT i.id,i.name,i.base_unit,p.on_hand,coalesce(r.min_level,i.min_level,0),p.requested,i.average_cost,i.preferred_supplier_id,s.name,
    p.threshold,p.target,coalesce(r.max_level,nullif(i.max_level,0))
  FROM public.stock_items i
  CROSS JOIN LATERAL public.neo_stock_replenishment_position(public.current_org_id(),_branch,i.id) p
  LEFT JOIN public.stock_branch_thresholds r ON r.organization_id=i.organization_id AND r.branch_id=_branch AND r.stock_item_id=i.id
  LEFT JOIN public.suppliers s ON s.id=i.preferred_supplier_id AND s.organization_id=i.organization_id
  WHERE i.organization_id=public.current_org_id() AND i.active IS TRUE
    AND p.threshold>0 AND p.on_hand<=p.threshold AND p.requested>0
    AND p.threshold::text NOT IN ('NaN','Infinity','-Infinity')
    AND p.on_hand::text NOT IN ('NaN','Infinity','-Infinity')
    AND p.requested::text NOT IN ('NaN','Infinity','-Infinity')
  ORDER BY p.on_hand/nullif(p.threshold,0),i.id;
END;
$function$;
REVOKE ALL ON FUNCTION public.inventory_reorder_suggestions(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.inventory_reorder_suggestions(uuid) TO authenticated;

-- Preserve the old callable signature for single-property integrations.
CREATE OR REPLACE FUNCTION public.inventory_reorder_suggestions()
RETURNS TABLE(id uuid,name text,base_unit text,on_hand numeric,min_level numeric,suggested_quantity numeric,
  average_cost numeric,preferred_supplier_id uuid,supplier_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public AS $function$
DECLARE properties uuid[] := public.current_branch_ids();
BEGIN
  IF cardinality(properties) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Select a single property to view replenishment' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT r.id,r.name,r.base_unit,r.on_hand,r.min_level,r.suggested_quantity,r.average_cost,r.preferred_supplier_id,r.supplier_name
    FROM public.inventory_reorder_suggestions(properties[1]) r;
END;
$function$;
REVOKE ALL ON FUNCTION public.inventory_reorder_suggestions() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.inventory_reorder_suggestions() TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
