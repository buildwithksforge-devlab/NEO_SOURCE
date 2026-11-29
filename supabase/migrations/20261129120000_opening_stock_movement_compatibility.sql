
-- Purpose-bound opening stock.
-- Preserve both existing public receiving routines.
BEGIN;

CREATE OR REPLACE FUNCTION public.neo_opening_stock_movement(_item uuid, _location uuid, _quantity numeric, _unit text, _movement_type text, _unit_cost numeric DEFAULT NULL::numeric, _reference_type text DEFAULT NULL::text, _reference_id uuid DEFAULT NULL::uuid, _reason text DEFAULT NULL::text, _idempotency_key text DEFAULT NULL::text, _batch_number text DEFAULT NULL::text, _expiry date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_org uuid := current_org_id();
  v_item record;
  v_qty_base numeric;
  v_cost numeric;
  v_level record;
  v_batch uuid;
  v_movement uuid;
  v_existing uuid;
  v_available numeric;
  v_store text;
  v_location record;
  v_prior record;
  v_batch_row record;
  v_remaining numeric;
  v_take numeric;
  v_global_onhand numeric;
  v_allocations jsonb := '[]'::jsonb;
  v_production record;
  v_output record;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL THEN RAISE EXCEPTION 'No active organization'; END IF;


  -- neo_opening_stock_purpose_bound_v1
  IF _movement_type IS DISTINCT FROM 'opening'
     OR _reference_type IS DISTINCT FROM 'onboarding-opening-stock'
     OR _reference_id IS NULL
     OR _quantity IS NULL OR _quantity<=0
     OR _unit_cost IS NULL
     OR _reason IS DISTINCT FROM 'Approved opening stock import'
     OR public.current_access_scope() IS NULL
     OR public.current_access_scope()='technical'
     OR public.has_permission('migration','edit') IS NOT TRUE
     OR public.has_permission('inventory','stock.manage') IS NOT TRUE
  THEN
    RAISE EXCEPTION
      'Opening movements require authorised inventory onboarding'
      USING ERRCODE='42501';
  END IF;

  SELECT b.* INTO v_production
  FROM public.data_migration_batches b
  JOIN public.data_migration_rows r
    ON r.batch_id=b.id
   AND r.organization_id=b.organization_id
  WHERE b.id=_reference_id
    AND b.organization_id=v_org
    AND b.data_type='opening_stock'
    AND b.branch_id IS NOT NULL
    AND public.neo_branch_in_scope(b.branch_id) IS TRUE
    AND b.reversed_at IS NULL
    AND b.stage IN (
      'ready','importing','failed',
      'completed_with_exceptions','completed'
    )
    AND r.imported_at IS NULL
    AND r.action='create'
    AND _idempotency_key='opening-import:'||r.id::text
    AND _item=(r.normalized_values->'_resolved'->>'stock_item')::uuid
    AND _location=(r.normalized_values->'_resolved'->>'store')::uuid
    AND _quantity=(r.normalized_values->>'quantity')::numeric
    AND lower(btrim(_unit))=
        lower(btrim(r.normalized_values->>'unit'))
    AND _unit_cost=
        (r.normalized_values->>'unit_cost')::numeric
        / public.inventory_convert_strict(
            1,
            r.normalized_values->>'unit',
            (
              SELECT si.base_unit
              FROM public.stock_items si
              WHERE si.id=_item AND si.organization_id=v_org
            )
          )
    AND _batch_number IS NOT DISTINCT FROM
        nullif(btrim(r.normalized_values->>'batch_number'),'')
    AND _expiry IS NOT DISTINCT FROM
        nullif(r.normalized_values->>'expiry_date','')::date
    AND EXISTS(
      SELECT 1 FROM public.stock_locations sl
      WHERE sl.id=_location
        AND sl.organization_id=v_org
        AND sl.branch_id=b.branch_id
        AND sl.active IS TRUE
    )
  FOR UPDATE OF b,r;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Opening movement disagrees with its staged property and source row'
      USING ERRCODE='23514';
  END IF;
  IF NOT coalesce(public.neo_system_posting() OR has_permission('inventory','stock.manage') OR has_permission('procurement','receiving.manage') OR public.has_permission('kitchen','production','edit') OR public.has_permission('kitchen','production.manage') OR public.has_permission('stores','issues','create'),false) THEN
    RAISE EXCEPTION 'Not permitted to move stock';
  END IF;

  IF _quantity IS NULL OR _quantity=0 OR _quantity::text IN ('NaN','Infinity','-Infinity')
     OR _unit_cost<0 OR _unit_cost::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Stock movement requires finite nonzero quantity and nonnegative cost';
  END IF;
  SELECT * INTO v_location FROM public.stock_locations WHERE id=_location AND organization_id=v_org;
  IF v_location.id IS NULL OR v_location.active IS NOT TRUE OR v_location.branch_id IS NULL
     OR NOT coalesce(public.neo_branch_in_scope(v_location.branch_id),false) THEN
    RAISE EXCEPTION 'Stock location is not active in your authorized property' USING ERRCODE='42501';
  END IF;
  -- Serialize an item's movements across stores before calculating its shared average cost.
  SELECT * INTO v_item FROM public.stock_items WHERE id=_item AND organization_id=v_org FOR UPDATE;
  IF v_item.id IS NULL OR (v_item.branch_id IS NOT NULL AND v_item.branch_id<>v_location.branch_id) THEN
    RAISE EXCEPTION 'Stock item does not belong to this property' USING ERRCODE='42501';
  END IF;
  v_qty_base := public.inventory_convert_strict(_quantity,coalesce(nullif(btrim(_unit),''),v_item.base_unit),v_item.base_unit);
  IF v_qty_base IS NULL OR v_qty_base=0 OR v_qty_base::text IN ('NaN','Infinity','-Infinity') OR (v_qty_base>0)<>(_quantity>0) THEN
    RAISE EXCEPTION 'Stock unit conversion must produce a finite nonzero quantity';
  END IF;
  IF nullif(btrim(_movement_type),'') IS NULL THEN RAISE EXCEPTION 'Stock movement type is required'; END IF;
  IF _idempotency_key IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text||':movement:'||_idempotency_key,0));
    SELECT * INTO v_prior FROM public.stock_movements WHERE organization_id=v_org AND idempotency_key=_idempotency_key;
    IF v_prior.id IS NOT NULL THEN
      IF v_prior.stock_item_id IS DISTINCT FROM _item OR v_prior.location_id IS DISTINCT FROM _location
        OR v_prior.quantity IS DISTINCT FROM v_qty_base OR v_prior.movement_type IS DISTINCT FROM _movement_type
        OR (_unit_cost IS NOT NULL AND v_prior.unit_cost IS DISTINCT FROM _unit_cost)
        OR v_prior.reference_type IS DISTINCT FROM _reference_type OR v_prior.reference_id IS DISTINCT FROM _reference_id
        OR v_prior.reason IS DISTINCT FROM _reason
        OR (v_qty_base>0 AND v_prior.batch_id IS NULL AND (_batch_number IS NOT NULL OR _expiry IS NOT NULL))
        OR (v_qty_base>0 AND EXISTS(SELECT 1 FROM public.stock_batches saved WHERE saved.id=v_prior.batch_id
          AND (saved.batch_number IS DISTINCT FROM _batch_number OR saved.expiry_date IS DISTINCT FROM _expiry))) THEN
        RAISE EXCEPTION 'Stock movement identity belongs to different work';
      END IF;
      RETURN v_prior.id;
    END IF;
  END IF;
  v_cost := coalesce(_unit_cost,v_item.average_cost);
  IF v_cost<0 OR v_cost::text IN ('NaN','Infinity','-Infinity') THEN RAISE EXCEPTION 'Stock cost needs reconciliation'; END IF;
  SELECT coalesce(sum(greatest(quantity_on_hand,0)),0) INTO v_global_onhand FROM public.stock_levels
    WHERE stock_item_id=_item AND organization_id=v_org;
  IF v_global_onhand::text IN ('NaN','Infinity','-Infinity') THEN RAISE EXCEPTION 'Stock balances need reconciliation'; END IF;
  IF v_qty_base>0 AND _unit_cost IS NOT NULL AND v_global_onhand>0 AND v_item.average_cost IS NULL THEN
    RAISE EXCEPTION 'Existing stock cost needs reconciliation before receiving more stock';
  END IF;

  INSERT INTO stock_levels (organization_id, stock_item_id, location_id, quantity_on_hand, last_movement_at)
  VALUES (v_org, _item, _location, 0, now())
  ON CONFLICT (stock_item_id, location_id) DO NOTHING;

  SELECT * INTO v_level FROM stock_levels WHERE stock_item_id = _item AND location_id = _location FOR UPDATE;
  IF v_level.organization_id IS DISTINCT FROM v_org OR v_level.quantity_on_hand IS NULL
    OR v_level.quantity_on_hand::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Store stock balance ownership or quantity needs reconciliation';
  END IF;

  -- Taking out more than is there creates impossible inventory. A count,
  -- adjustment or opening balance must still be able to state reality.
  IF v_qty_base < 0
     AND COALESCE(v_level.quantity_on_hand, 0) + v_qty_base < 0
     AND lower(COALESCE(_movement_type,'')) NOT IN
         ('count','stock_take','stock-take','adjustment','opening','opening_balance','variance','recount','correction')
     AND NOT public.neo_inventory_allows_negative(v_org, v_location.branch_id) THEN
    SELECT sl.name INTO v_store FROM stock_locations sl WHERE sl.id = _location;
    v_available := round(COALESCE(v_level.quantity_on_hand, 0), 4);
    RAISE EXCEPTION 'Not enough %: % % available in %, % % requested',
      v_item.name,
      trim(to_char(GREATEST(v_available,0), 'FM999999990.###')), v_item.base_unit,
      COALESCE(v_store, 'this store'),
      trim(to_char(abs(v_qty_base), 'FM999999990.###')), v_item.base_unit
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_qty_base > 0 AND (v_item.track_batches OR _batch_number IS NOT NULL OR _expiry IS NOT NULL) THEN
    INSERT INTO stock_batches(organization_id,stock_item_id,location_id,batch_number,expiry_date,quantity,unit_cost)
    VALUES(v_org,_item,_location,_batch_number,_expiry,v_qty_base,v_cost) RETURNING id INTO v_batch;
    v_allocations:=jsonb_build_array(jsonb_build_object('batch_id',v_batch,'quantity',v_qty_base,'batch_number',_batch_number,'expiry_date',_expiry));
  ELSIF v_qty_base < 0 THEN
    IF EXISTS(SELECT 1 FROM public.stock_batches WHERE organization_id=v_org AND stock_item_id=_item AND location_id=_location
      AND status='active' AND (quantity IS NULL OR quantity<0 OR quantity::text IN ('NaN','Infinity','-Infinity'))) THEN
      RAISE EXCEPTION 'Batch quantities need reconciliation';
    END IF;
    v_remaining:=abs(v_qty_base);
    FOR v_batch_row IN SELECT * FROM public.stock_batches
      WHERE organization_id=v_org AND stock_item_id=_item AND location_id=_location AND quantity>0 AND status='active'
      ORDER BY expiry_date NULLS LAST,received_at,id FOR UPDATE LOOP
      v_take:=least(v_remaining,v_batch_row.quantity);
      UPDATE public.stock_batches SET quantity=quantity-v_take WHERE id=v_batch_row.id;
      v_allocations:=v_allocations||jsonb_build_array(jsonb_build_object('batch_id',v_batch_row.id,'quantity',-v_take,'batch_number',v_batch_row.batch_number,'expiry_date',v_batch_row.expiry_date));
      v_remaining:=v_remaining-v_take;
      EXIT WHEN v_remaining=0;
    END LOOP;
    IF v_remaining>0 AND v_item.track_batches THEN
      RAISE EXCEPTION 'Batch balances do not cover this stock movement; reconcile batches before issuing';
    END IF;
    IF v_remaining>0 THEN
      v_allocations:=v_allocations||jsonb_build_array(jsonb_build_object('batch_id',null,'quantity',-v_remaining));
    END IF;
    IF jsonb_array_length(v_allocations)=1 THEN v_batch:=nullif(v_allocations->0->>'batch_id','')::uuid; END IF;
  END IF;

  UPDATE stock_levels
     SET quantity_on_hand = quantity_on_hand + v_qty_base,
         -- Reconciliation treats opening movements as the opening baseline.
         -- Keep that baseline in sync with the ledger in the same transaction.
         opening_balance = opening_balance + CASE
           WHEN lower(COALESCE(_movement_type, '')) = 'opening' THEN v_qty_base
           ELSE 0 END,
         quantity_damaged = quantity_damaged + CASE WHEN _movement_type = 'damage' THEN abs(v_qty_base) ELSE 0 END,
         quantity_expired = quantity_expired + CASE WHEN _movement_type = 'expiry' THEN abs(v_qty_base) ELSE 0 END,
         last_movement_at = now()
   WHERE id = v_level.id;

  IF v_qty_base > 0 AND _unit_cost IS NOT NULL THEN
    UPDATE stock_items
       SET last_cost = v_cost,
           average_cost = CASE
             WHEN v_global_onhand + v_qty_base <= 0 THEN v_cost
             ELSE ((v_global_onhand * coalesce(average_cost,0)) + (v_qty_base * v_cost)) / (v_global_onhand + v_qty_base)
           END
     WHERE id = _item;
  END IF;

  INSERT INTO stock_movements (
    organization_id, branch_id, stock_item_id, location_id, batch_id, movement_type,
    quantity, unit, unit_cost, value, balance_after, reference_type, reference_id,
    reason, idempotency_key, performed_by, batch_allocations
  ) VALUES (
    v_org, v_location.branch_id, _item, _location, v_batch, _movement_type,
    v_qty_base, v_item.base_unit, v_cost, v_qty_base * v_cost,
    (SELECT quantity_on_hand FROM stock_levels WHERE id = v_level.id),
    _reference_type, _reference_id, _reason, _idempotency_key, auth.uid(), v_allocations
  ) RETURNING id INTO v_movement;

  RETURN v_movement;
END;
$function$
;

REVOKE ALL
ON FUNCTION public.neo_opening_stock_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)
FROM PUBLIC,anon,authenticated,service_role;

DO $opening_command$
DECLARE
  d text;
  anchor text:='record_id := public.inventory_apply_movement(';
BEGIN
  d:=pg_get_functiondef(
    'public.neo_run_inventory_onboarding(uuid,integer)'::regprocedure
  );

  IF strpos(
    d,'record_id := public.neo_opening_stock_movement('
  )>0 THEN
    RETURN;
  END IF;

  IF length(d)-length(replace(d,anchor,''))<>length(anchor) THEN
    RAISE EXCEPTION 'Inventory onboarding movement boundary changed';
  END IF;

  EXECUTE replace(
    d,anchor,'record_id := public.neo_opening_stock_movement('
  );
END $opening_command$;

COMMIT;
