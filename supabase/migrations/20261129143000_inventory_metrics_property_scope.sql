BEGIN;
-- The existing argument was previously ignored by every subquery.
CREATE OR REPLACE FUNCTION public.inventory_metrics(_branch uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public AS $function$
DECLARE v_org uuid:=public.current_org_id(); v_branch uuid:=_branch; properties uuid[];
  local_day date; starts_at timestamptz; ends_at timestamptz; position jsonb;
BEGIN
  IF v_branch IS NULL THEN
    properties:=public.current_branch_ids();
    IF cardinality(properties)=1 THEN v_branch:=properties[1]; END IF;
  END IF;
  IF auth.uid() IS NULL OR public.is_active_staff() IS NOT TRUE OR v_org IS NULL
    OR v_branch IS NULL OR public.neo_branch_in_scope(v_branch) IS NOT TRUE
    OR public.current_access_scope() IS NULL OR public.current_access_scope()='technical'
    OR NOT (coalesce(public.has_permission('inventory','dashboard.view'),false)
      OR coalesce(public.has_permission('inventory','reports.view'),false)
      OR coalesce(public.has_permission('inventory','stock.manage'),false))
  THEN RAISE EXCEPTION 'Select an authorized property to view inventory metrics' USING ERRCODE='42501'; END IF;
  local_day:=public.neo_local_today(v_branch);
  starts_at:=local_day::timestamp AT TIME ZONE public.neo_fact_timezone(v_org,v_branch);
  ends_at:=(local_day+1)::timestamp AT TIME ZONE public.neo_fact_timezone(v_org,v_branch);
  SELECT jsonb_build_object(
    'stock_value',(SELECT coalesce(sum(l.quantity_on_hand*i.average_cost),0)
      FROM public.stock_levels l JOIN public.stock_items i ON i.id=l.stock_item_id AND i.organization_id=v_org
      JOIN public.stock_locations s ON s.id=l.location_id AND s.organization_id=v_org AND s.branch_id=v_branch
      WHERE l.organization_id=v_org),
    'item_count',(SELECT count(*) FROM public.stock_items i WHERE i.organization_id=v_org AND i.active IS TRUE
      AND (i.branch_id IS NULL OR i.branch_id=v_branch)),
    'low_stock',(SELECT count(*) FROM public.stock_items i
      CROSS JOIN LATERAL public.neo_stock_replenishment_position(v_org,v_branch,i.id) p
      WHERE i.organization_id=v_org AND i.active IS TRUE AND p.threshold>0 AND p.on_hand<=p.threshold),
    'out_of_stock',(SELECT count(*) FROM public.stock_items i
      CROSS JOIN LATERAL public.neo_stock_replenishment_position(v_org,v_branch,i.id) p
      WHERE i.organization_id=v_org AND i.active IS TRUE AND p.on_hand<=0),
    'expiring_soon',(SELECT count(*) FROM public.stock_batches b
      JOIN public.stock_locations s ON s.id=b.location_id AND s.organization_id=v_org AND s.branch_id=v_branch
      WHERE b.organization_id=v_org AND b.status='active' AND b.quantity>0
        AND b.expiry_date BETWEEN local_day AND local_day+7),
    'expired',(SELECT count(*) FROM public.stock_batches b
      JOIN public.stock_locations s ON s.id=b.location_id AND s.organization_id=v_org AND s.branch_id=v_branch
      WHERE b.organization_id=v_org AND b.quantity>0 AND b.expiry_date<local_day),
    'open_requests',(SELECT count(*) FROM public.purchase_requests r WHERE r.organization_id=v_org
      AND r.branch_id=v_branch AND r.status IN ('draft','submitted','pending-approval')),
    'pending_approvals',(SELECT count(*) FROM public.purchase_requests r WHERE r.organization_id=v_org
      AND r.branch_id=v_branch AND r.status='pending-approval')
      +(SELECT count(*) FROM public.stock_adjustments a WHERE a.organization_id=v_org AND a.branch_id=v_branch AND a.status='pending'),
    'open_orders',(SELECT count(*) FROM public.purchase_orders o WHERE o.organization_id=v_org AND o.branch_id=v_branch
      AND o.status IN ('draft','approved','sent','partially-received')),
    'supplier_count',(SELECT count(*) FROM public.suppliers s WHERE s.organization_id=v_org AND s.active IS TRUE
      AND (s.branch_id IS NULL OR s.branch_id=v_branch)),
    'consumption_today',(SELECT coalesce(sum(abs(m.value)),0) FROM public.stock_movements m WHERE m.organization_id=v_org
      AND m.branch_id=v_branch AND m.movement_type='consumption' AND m.created_at>=starts_at AND m.created_at<ends_at),
    'receipts_today',(SELECT coalesce(sum(m.value),0) FROM public.stock_movements m WHERE m.organization_id=v_org
      AND m.branch_id=v_branch AND m.movement_type='receipt' AND m.created_at>=starts_at AND m.created_at<ends_at),
    'variance_30d',(SELECT coalesce(sum(m.value),0) FROM public.stock_movements m WHERE m.organization_id=v_org
      AND m.branch_id=v_branch AND m.movement_type IN ('adjustment','stock-take','damage','expiry')
      AND m.created_at>=now()-interval '30 days')
  ) INTO position;
  RETURN position;
END;
$function$;
REVOKE ALL ON FUNCTION public.inventory_metrics(uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.inventory_metrics(uuid) TO authenticated;
COMMIT;
