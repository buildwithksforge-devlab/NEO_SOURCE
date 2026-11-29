-- NEØ Phase 01D prepared-output sale consumption.
--
-- Production has already:
--   1. deducted the actual raw materials;
--   2. received only saleable prepared output;
--   3. frozen the batch's actual unit cost.
--
-- Therefore a batch sale:
--   1. allocates prepared output FEFO;
--   2. deducts the finished output item only;
--   3. values each allocation at its originating batch cost;
--   4. never expands and deducts raw recipe ingredients again.

BEGIN;

-- Verify the installed engine before installing its exact-lot variant.


DO $verify_exact_source$
DECLARE
  v_installed text;
  v_reviewed text := $reviewed_movement$
CREATE OR REPLACE FUNCTION public.neo_production_inventory_movement(_item uuid, _location uuid, _quantity numeric, _unit text, _movement_type text, _unit_cost numeric DEFAULT NULL::numeric, _reference_type text DEFAULT NULL::text, _reference_id uuid DEFAULT NULL::uuid, _reason text DEFAULT NULL::text, _idempotency_key text DEFAULT NULL::text, _batch_number text DEFAULT NULL::text, _expiry date DEFAULT NULL::date)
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

  -- neo_private_measured_production_movement_v1
  IF _reference_type IS DISTINCT FROM 'production_batch'
     OR _reference_id IS NULL
     OR _unit_cost IS NULL
     OR _movement_type IS NULL
     OR _movement_type NOT IN ('consumption','receipt')
  THEN
    RAISE EXCEPTION
      'Private production movement requires measured production evidence'
      USING ERRCODE='23514';
  END IF;

  SELECT *
  INTO v_production
  FROM public.production_batches
  WHERE id=_reference_id
    AND organization_id=v_org
  FOR UPDATE;

  IF NOT FOUND
     OR v_production.posted_at IS NOT NULL
     OR public.neo_branch_in_scope(v_production.branch_id) IS NOT TRUE
     OR _location IS DISTINCT FROM
        public.neo_station_consumption_location(
          v_org,
          v_production.station_id,
          v_production.branch_id
        )
  THEN
    RAISE EXCEPTION
      'Private production movement is outside its unposted departmental batch'
      USING ERRCODE='42501';
  END IF;

  IF _movement_type='consumption' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.production_batch_input_measurements m
      WHERE m.batch_id=v_production.id
        AND m.organization_id=v_org
        AND m.stock_item_id=_item
        AND m.recipe_id=v_production.recipe_id
        AND m.recipe_version=v_production.recipe_version_snapshot
        AND m.posted_at IS NULL
        AND _quantity=-m.issued_quantity
        AND lower(btrim(_unit))=lower(btrim(m.unit))
        AND _idempotency_key=
          'production-input:'||v_production.id::text||':'||_item::text
    ) THEN
      RAISE EXCEPTION
        'Production input movement disagrees with its measurement'
        USING ERRCODE='23514';
    END IF;

  ELSE
    SELECT *
    INTO v_output
    FROM public.recipes
    WHERE id=v_production.recipe_id
      AND organization_id=v_org
      AND (
        branch_id IS NULL
        OR branch_id=v_production.branch_id
      );

    IF NOT FOUND
       OR _item IS DISTINCT FROM v_output.output_stock_item_id
       OR _quantity IS DISTINCT FROM (
         v_production.actual_quantity
         - coalesce(v_production.waste_quantity,0)
       )
       OR lower(btrim(_unit)) IS DISTINCT FROM
          lower(btrim(coalesce(
            nullif(btrim(v_production.unit),''),
            v_output.yield_unit
          )))
       OR _idempotency_key IS DISTINCT FROM
          'production-output:'||v_production.id::text
    THEN
      RAISE EXCEPTION
        'Production output movement disagrees with its batch'
        USING ERRCODE='23514';
    END IF;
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
$reviewed_movement$;
BEGIN
  v_installed := pg_get_functiondef(
    'public.neo_production_inventory_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)'
    ::regprocedure
  );

  v_installed := regexp_replace(v_installed,'[[:space:]]+','','g');
  v_reviewed := regexp_replace(v_reviewed,'[[:space:]]+','','g');

  -- Ignore one optional outer SQL statement terminator.
  IF right(v_installed,1) = ';' THEN
    v_installed := left(v_installed,length(v_installed)-1);
  END IF;
  IF right(v_reviewed,1) = ';' THEN
    v_reviewed := left(v_reviewed,length(v_reviewed)-1);
  END IF;

  IF v_installed IS DISTINCT FROM v_reviewed THEN
    RAISE EXCEPTION 'Inventory movement engine differs from reviewed exact-lot source';
  END IF;
END;
$verify_exact_source$;

CREATE OR REPLACE FUNCTION public.neo_inventory_apply_exact_batch_movement(_source_batch uuid, _item uuid, _location uuid, _quantity numeric, _unit text, _movement_type text, _unit_cost numeric DEFAULT NULL::numeric, _reference_type text DEFAULT NULL::text, _reference_id uuid DEFAULT NULL::uuid, _reason text DEFAULT NULL::text, _idempotency_key text DEFAULT NULL::text, _batch_number text DEFAULT NULL::text, _expiry date DEFAULT NULL::date)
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
  v_exact_batch record;
  v_remaining_value numeric;
BEGIN
  -- neo_prepared_exact_lot_engine_v1
  IF _source_batch IS NULL
     OR _quantity IS NULL
     OR _quantity >= 0
     OR _quantity::text IN ('NaN','Infinity','-Infinity')
     OR _unit_cost IS NULL
     OR _movement_type IS DISTINCT FROM 'consumption'
     OR _reference_type IS DISTINCT FROM 'pos_order_item'
     OR _reference_id IS NULL
     OR nullif(btrim(_idempotency_key),'') IS NULL
  THEN
    RAISE EXCEPTION 'Exact-lot consumption requires a source lot and complete sale identity'
      USING ERRCODE='22023';
  END IF;
  IF auth.uid() IS NULL OR v_org IS NULL THEN RAISE EXCEPTION 'No active organization'; END IF;
  IF NOT coalesce(public.neo_system_posting() OR has_permission('inventory','stock.manage') OR has_permission('procurement','receiving.manage'),false) THEN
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
      IF v_prior.batch_id IS DISTINCT FROM _source_batch
        OR v_prior.stock_item_id IS DISTINCT FROM _item OR v_prior.location_id IS DISTINCT FROM _location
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
  SELECT * INTO v_exact_batch
  FROM public.stock_batches
  WHERE id=_source_batch
    AND organization_id=v_org
    AND stock_item_id=_item
    AND location_id=_location
  FOR UPDATE;

  IF NOT FOUND
     OR v_exact_batch.status IS DISTINCT FROM 'active'
     OR v_exact_batch.quantity IS NULL
     OR v_exact_batch.quantity::text IN ('NaN','Infinity','-Infinity')
     OR v_exact_batch.quantity < abs(v_qty_base)
     OR v_exact_batch.unit_cost IS NULL
     OR v_exact_batch.unit_cost < 0
     OR v_exact_batch.unit_cost::text IN ('NaN','Infinity','-Infinity')
     OR v_exact_batch.unit_cost IS DISTINCT FROM v_cost
     OR v_exact_batch.batch_number IS DISTINCT FROM _batch_number
     OR v_exact_batch.expiry_date IS DISTINCT FROM _expiry
  THEN
    RAISE EXCEPTION 'Selected production lot is unavailable or its valuation differs'
      USING ERRCODE='23514';
  END IF;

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
        AND id=_source_batch
      ORDER BY expiry_date NULLS LAST,received_at,id FOR UPDATE LOOP
      v_take:=least(v_remaining,v_batch_row.quantity);
      UPDATE public.stock_batches SET quantity=quantity-v_take WHERE id=v_batch_row.id;
      v_allocations:=v_allocations||jsonb_build_array(jsonb_build_object('batch_id',v_batch_row.id,'quantity',-v_take,'batch_number',v_batch_row.batch_number,'expiry_date',v_batch_row.expiry_date));
      v_remaining:=v_remaining-v_take;
      EXIT WHEN v_remaining=0;
    END LOOP;
    IF v_remaining>0 THEN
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

  -- The issue uses its actual lot cost. Carry that same value out of the
  -- shared inventory average so a subsequent return restores the same basis.
  IF v_global_onhand + v_qty_base > 0 THEN
    v_remaining_value := v_global_onhand * v_item.average_cost + v_qty_base * v_cost;
    IF v_remaining_value IS NULL OR v_remaining_value < 0
       OR v_remaining_value::text IN ('NaN','Infinity','-Infinity')
    THEN
      RAISE EXCEPTION 'Prepared output stock valuation needs reconciliation';
    END IF;
    UPDATE public.stock_items
    SET average_cost = v_remaining_value / (v_global_onhand + v_qty_base)
    WHERE id = _item;
  END IF;

  RETURN v_movement;
END;
$function$
;

REVOKE ALL ON FUNCTION
public.neo_inventory_apply_exact_batch_movement(
  uuid,uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date
)
FROM PUBLIC,anon,authenticated,service_role;


CREATE OR REPLACE FUNCTION public.neo_consume_prepared_batch(
  _recipe uuid,
  _branch uuid,
  _quantity numeric,
  _unit text,
  _order_item uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public,pg_temp
AS $function$
DECLARE
  v_org uuid;
  v_recipe public.recipes;
  v_output_stock public.stock_items;
  v_order_item record;
  v_batch public.production_batches;

  v_location uuid;
  v_batch_unit text;
  v_available_requested numeric;
  v_needed numeric := _quantity;
  v_take_requested numeric;
  v_take_batch numeric;
  v_unit_cost numeric;

  v_movement uuid;
  v_stock_batch_id uuid;
  v_allocation_cost numeric;
  v_cost numeric := 0;
  v_lines integer := 0;
  v_used jsonb := '[]'::jsonb;
  v_event record;
BEGIN
  v_org := public.current_org_id();

  IF v_org IS NULL THEN
    RAISE EXCEPTION 'No active organization'
      USING ERRCODE='42501';
  END IF;

  IF _quantity IS NULL
     OR _quantity <= 0
     OR _quantity::text IN (
       'NaN','Infinity','-Infinity'
     )
  THEN
    RAISE EXCEPTION
      'Prepared batch quantity must be finite and positive'
      USING ERRCODE='22023';
  END IF;

  IF nullif(btrim(coalesce(_unit,'')),'') IS NULL THEN
    RAISE EXCEPTION
      'Prepared batch consumption unit is required'
      USING ERRCODE='22023';
  END IF;

  IF public.neo_branch_in_scope(_branch) IS NOT TRUE THEN
    RAISE EXCEPTION
      'Prepared batch property is outside the current scope'
      USING ERRCODE='42501';
  END IF;

  SELECT
    oi.id,
    oi.organization_id,
    oi.order_id,
    oi.menu_item_id,
    oi.station_id,
    oi.quantity AS sold_quantity,
    oi.selection_modifiers,
    oi.status AS item_status,
    o.branch_id,
    o.status AS order_status,
    o.order_number,
    mi.name AS menu_name,
    mi.station_id AS menu_station_id
  INTO v_order_item
  FROM public.pos_order_items oi
  JOIN public.pos_orders o
    ON o.id = oi.order_id
  JOIN public.menu_items mi
    ON mi.id = oi.menu_item_id
  WHERE oi.id = _order_item
    AND oi.organization_id = v_org
    AND o.organization_id = v_org
    AND o.branch_id = _branch
    AND mi.organization_id = v_org
  FOR UPDATE OF oi;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Prepared batch order item is unavailable'
      USING ERRCODE='42501';
  END IF;

  IF v_order_item.order_status IN (
       'cancelled','voided','void-pending'
     )
     OR v_order_item.item_status IN (
       'draft','cancelled','voided','cancel-pending'
     )
  THEN
    RAISE EXCEPTION
      'Cancelled or draft items cannot consume prepared stock'
      USING ERRCODE='23514';
  END IF;

  -- Finished production cannot have its already-issued ingredients changed
  -- at sale. Price-only selections are still allowed.
  IF jsonb_typeof(coalesce(v_order_item.selection_modifiers,'[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'Invalid prepared sale modifier selections' USING ERRCODE='23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(coalesce(v_order_item.selection_modifiers,'[]'::jsonb)) selected
    JOIN public.neo_modifier_stock_effects effect
      ON effect.modifier_option_id::text = lower(selected->>'option_id')
     AND effect.organization_id = v_org
     AND effect.active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Ingredient-changing modifiers cannot be applied to finished production'
      USING ERRCODE='23514';
  END IF;

  SELECT *
  INTO v_recipe
  FROM public.recipes
  WHERE id = _recipe
    AND organization_id = v_org
    AND (
      branch_id IS NULL
      OR branch_id = _branch
    )
    AND status = 'active';

  IF NOT FOUND
     OR v_recipe.output_stock_item_id IS NULL
     OR v_recipe.yield_quantity IS NULL
     OR v_recipe.yield_quantity <= 0
  THEN
    RAISE EXCEPTION
      'Active prepared-output recipe is unavailable'
      USING ERRCODE='23514';
  END IF;

  IF v_recipe.menu_item_id IS DISTINCT FROM
       v_order_item.menu_item_id
  THEN
    RAISE EXCEPTION
      'Prepared batch recipe does not belong to the sold item'
      USING ERRCODE='23514';
  END IF;

  SELECT *
  INTO v_output_stock
  FROM public.stock_items
  WHERE id = v_recipe.output_stock_item_id
    AND organization_id = v_org
    AND (
      branch_id IS NULL
      OR branch_id = _branch
    );

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Prepared output stock item is unavailable'
      USING ERRCODE='23514';
  END IF;

  v_location :=
    public.neo_station_consumption_location(
      v_org,
      coalesce(
        v_order_item.station_id,
        v_order_item.menu_station_id,
        v_recipe.station_id
      ),
      _branch
    );

  IF v_location IS NULL THEN
    RAISE EXCEPTION
      'No departmental store is mapped to the production station'
      USING ERRCODE='23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.stock_locations sl
    WHERE sl.id = v_location
      AND (
        sl.organization_id IS DISTINCT FROM v_org
        OR sl.branch_id IS DISTINCT FROM _branch
        OR sl.active IS NOT TRUE
        OR sl.is_main IS TRUE
      )
  ) THEN
    RAISE EXCEPTION
      'Prepared output must leave the station departmental store'
      USING ERRCODE='23514';
  END IF;

  /*
   * Serialize every sale/retry path for this order line before checking
   * either the accounting receipt or the batch allocation audit.
   */
  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      'prepared-batch-sale:' || _order_item::text,
      0
    )
  );

  SELECT *
  INTO v_event
  FROM public.inventory_posting_events e
  WHERE e.organization_id = v_org
    AND e.order_item_id = _order_item
    AND e.posting_type = 'consumption'
    AND e.idempotency_key = 'consume:' || _order_item::text
    AND e.status = 'posted'
  ORDER BY e.created_at DESC
  LIMIT 1;

  IF FOUND THEN
    IF v_event.order_id IS DISTINCT FROM v_order_item.order_id
       OR v_event.branch_id IS DISTINCT FROM _branch
       OR v_event.payload->>'inventory_policy' IS DISTINCT FROM 'prepared_finished_inventory_consumption'
       OR v_event.payload->>'unit' IS DISTINCT FROM _unit
       OR (v_event.payload->>'quantity')::numeric IS DISTINCT FROM _quantity
    THEN
      RAISE EXCEPTION 'Prepared sale retry conflicts with its original inventory receipt'
        USING ERRCODE='23514';
    END IF;
    RETURN jsonb_build_object(
      'ok',true,
      'status','already-posted',
      'reason','already_consumed',
      'consumed',_quantity,
      'unit',_unit,
      'cost',v_event.cost_snapshot,
      'event_id',v_event.id
    );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.audit_logs a
    WHERE a.organization_id = v_org
      AND a.action = 'batch.operational.consumed'
      AND a.record_id = _order_item::text
  ) THEN
    RAISE EXCEPTION
      'Prepared batch allocation exists without its inventory receipt'
      USING ERRCODE='23514';
  END IF;

  -- neo_prepared_output_fefo_allocation_v1
  FOR v_batch IN
    SELECT pb.*
    FROM public.production_batches pb
    WHERE pb.organization_id = v_org
      AND pb.branch_id IS NOT DISTINCT FROM _branch
      AND pb.recipe_version_snapshot IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.recipes source_recipe
        WHERE source_recipe.id = pb.recipe_id
          AND source_recipe.organization_id = v_org
          AND (source_recipe.branch_id IS NULL OR source_recipe.branch_id = _branch)
          AND source_recipe.menu_item_id = v_recipe.menu_item_id
          AND source_recipe.output_stock_item_id = v_recipe.output_stock_item_id
          AND source_recipe.recipe_type = v_recipe.recipe_type
      )
      AND pb.posted_at IS NOT NULL
      AND pb.reversed_at IS NULL
      AND pb.output_location_id = v_location
      AND coalesce(pb.remaining_quantity,0) > 0
      AND pb.status IN (
        'completed','partially-used'
      )
      AND (
        pb.use_by IS NULL
        OR pb.use_by >= now()
      )
      AND pb.actual_unit_cost IS NOT NULL
      AND pb.actual_unit_cost >= 0
    ORDER BY
      pb.use_by NULLS LAST,
      pb.prepared_at NULLS LAST,
      pb.created_at,
      pb.id
    FOR UPDATE
  LOOP
    EXIT WHEN v_needed <= 0;

    v_batch_unit := coalesce(
      nullif(btrim(v_batch.unit),''),
      nullif(btrim(v_batch.expected_yield_unit),''),
      nullif(btrim(v_recipe.yield_unit),'')
    );

    IF v_batch_unit IS NULL THEN
      RAISE EXCEPTION
        'Prepared batch % has no measurement unit',
        v_batch.id
        USING ERRCODE='23514';
    END IF;

    v_available_requested :=
      public.inventory_convert_strict(
        v_batch.remaining_quantity,
        v_batch_unit,
        _unit
      );

    v_take_requested :=
      least(
        v_needed,
        v_available_requested
      );

    v_take_batch :=
      public.inventory_convert_strict(
        v_take_requested,
        _unit,
        v_batch_unit
      );

    IF v_take_batch <= 0
       OR v_take_batch > v_batch.remaining_quantity
    THEN
      RAISE EXCEPTION
        'Prepared batch allocation quantity is invalid'
        USING ERRCODE='23514';
    END IF;

    v_unit_cost := v_batch.actual_unit_cost;

    /*
     * neo_prepared_output_inventory_consumption_v1
     *
     * This is the only physical stock movement made for a prepared batch
     * sale. Raw recipe ingredients were already deducted at production.
     */

    -- Follow the immutable production receipt to its physical stock lot.
    SELECT movement.batch_id
    INTO v_stock_batch_id
    FROM public.production_batch_cost_snapshots snapshot
    JOIN public.stock_movements movement
      ON movement.id = nullif(
        snapshot.source_snapshot->>'output_stock_movement_id',''
      )::uuid
    WHERE snapshot.batch_id = v_batch.id
      AND snapshot.organization_id = v_org
      AND snapshot.branch_id IS NOT DISTINCT FROM _branch
      AND movement.organization_id = v_org
      AND movement.branch_id IS NOT DISTINCT FROM _branch
      AND movement.stock_item_id = v_recipe.output_stock_item_id
      AND movement.location_id = v_location
      AND movement.reference_type = 'production_batch'
      AND movement.reference_id = v_batch.id
      AND movement.movement_type = 'receipt'
      AND movement.quantity > 0
      AND movement.batch_id IS NOT NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Verified production output lot is unavailable'
        USING ERRCODE='23514';
    END IF;

    v_movement :=
      public.neo_inventory_apply_exact_batch_movement(
        v_stock_batch_id,
        v_recipe.output_stock_item_id,
        v_location,
        -v_take_batch,
        v_batch_unit,
        'consumption',
        v_unit_cost
          / public.inventory_convert_strict(
              1,
              v_batch_unit,
              v_output_stock.base_unit
            ),
        'pos_order_item',
        _order_item,
        'Prepared batch sale · order '
          || coalesce(
               v_order_item.order_number,
               v_order_item.order_id::text
             )
          || ' · '
          || coalesce(
               v_order_item.menu_name,
               v_output_stock.name,
               'Prepared item'
             )
          || ' · batch '
          || coalesce(
               v_batch.batch_number,
               v_batch.id::text
             ),
        'prepared-sale:'
          || _order_item::text
          || ':'
          || v_batch.id::text,
        coalesce(v_batch.batch_number,v_batch.id::text),
        v_batch.use_by::date
      );

    SELECT -value INTO STRICT v_allocation_cost
    FROM public.stock_movements
    WHERE id = v_movement AND organization_id = v_org
      AND batch_id = v_stock_batch_id AND value <= 0;

    UPDATE public.production_batches
    SET consumed_quantity =
          coalesce(consumed_quantity,0)
          + v_take_batch,
        remaining_quantity =
          remaining_quantity
          - v_take_batch,
        status =
          CASE
            WHEN remaining_quantity - v_take_batch <= 0
              THEN 'fully-used'
            ELSE 'partially-used'
          END,
        updated_at = now()
    WHERE id = v_batch.id;

    v_cost :=
      v_cost
      + v_allocation_cost;

    v_lines := v_lines + 1;

    v_used :=
      v_used
      || jsonb_build_array(
           jsonb_build_object(
             'batch_id',v_batch.id,
             'batch_number',v_batch.batch_number,
             'source_recipe_id',v_batch.recipe_id,
             'source_recipe_version',v_batch.recipe_version_snapshot,

             'quantity',v_take_requested,
             'unit',_unit,

             'batch_quantity',v_take_batch,
             'batch_unit',v_batch_unit,

             'actual_unit_cost',v_unit_cost,
             'allocated_cost',v_allocation_cost,

             'stock_item_id',
               v_recipe.output_stock_item_id,
             'stock_batch_id',v_stock_batch_id,
             'stock_movement_id',v_movement,
             'location_id',v_location
           )
         );

    v_needed := v_needed - v_take_requested;
  END LOOP;

  IF v_needed > 0 THEN
    RAISE EXCEPTION
      'Insufficient prepared batch quantity for recipe %. Missing % %',
      v_recipe.id,
      v_needed,
      _unit
      USING ERRCODE='check_violation';
  END IF;

  /*
   * Preserve the legacy allocation action name because the existing void
   * workflow uses this immutable evidence to restore exact source batches
   * when an item is cancelled before preparation.
   */
  INSERT INTO public.audit_logs (
    organization_id,
    branch_id,
    user_id,
    action,
    module,
    record_id,
    new_value
  )
  VALUES (
    v_org,
    _branch,
    auth.uid(),
    'batch.operational.consumed',
    'kitchen',
    _order_item::text,
    jsonb_build_object(
      'recipe_id',v_recipe.id,
      'recipe_version',v_recipe.version,
      'output_stock_item_id',
        v_recipe.output_stock_item_id,
      'quantity',_quantity,
      'unit',_unit,
      'cost',v_cost,
      'batches',v_used,
      'policy',
        'prepared_finished_inventory_consumption'
    )
  );

  /*
   * This event is the canonical inventory/COGS receipt for the sale.
   * The existing finance bridge reads its exact cost_snapshot.
   */
  INSERT INTO public.inventory_posting_events (
    organization_id,
    branch_id,
    order_id,
    order_item_id,
    recipe_id,
    recipe_version,
    posting_type,
    idempotency_key,
    status,
    cost_snapshot,
    payload
  )
  VALUES (
    v_org,
    _branch,
    v_order_item.order_id,
    _order_item,
    v_recipe.id,
    v_recipe.version,
    'consumption',
    'consume:' || _order_item::text,
    'posted',
    v_cost,
    jsonb_build_object(
      'lines',v_lines,
      'costing','measured-batch-actual',
      'consumption_mode','batch',
      'inventory_policy',
        'prepared_finished_inventory_consumption',
      'raw_recipe_consumption',false,
      'output_stock_item_id',
        v_recipe.output_stock_item_id,
      'location_id',v_location,
      'quantity',_quantity,
      'unit',_unit,
      'batches',v_used,
      'order_number',v_order_item.order_number,
      'menu_item',v_order_item.menu_name
    )
  )
  ON CONFLICT DO NOTHING;

  SELECT *
  INTO v_event
  FROM public.inventory_posting_events e
  WHERE e.organization_id = v_org
    AND e.order_item_id = _order_item
    AND e.posting_type = 'consumption'
    AND e.idempotency_key = 'consume:' || _order_item::text
    AND e.status = 'posted'
  ORDER BY e.created_at DESC
  LIMIT 1;

  IF NOT FOUND
     OR v_event.cost_snapshot IS DISTINCT FROM v_cost
  THEN
    RAISE EXCEPTION
      'Prepared batch inventory receipt was not confirmed'
      USING ERRCODE='23514';
  END IF;

  PERFORM public.neo_evaluate_low_stock(
    v_org,
    _branch,
    v_recipe.output_stock_item_id,
    'consumption',
    _order_item
  );

  RETURN jsonb_build_object(
    'ok',true,
    'status','posted',
    'consumed',_quantity,
    'unit',_unit,
    'lines',v_lines,
    'cost',v_cost,
    'event_id',v_event.id,
    'output_stock_item_id',
      v_recipe.output_stock_item_id,
    'location_id',v_location,
    'batches',v_used,
    'inventory_policy',
      'prepared_finished_inventory_consumption'
  );
END;
$function$;

REVOKE ALL
ON FUNCTION public.neo_consume_prepared_batch(
  uuid,uuid,numeric,text,uuid
)
FROM PUBLIC,anon,authenticated;

GRANT EXECUTE
ON FUNCTION public.neo_consume_prepared_batch(
  uuid,uuid,numeric,text,uuid
)
TO service_role;


/*
 * Replace only the already-verified result boundary in the installed
 * inventory core. The batch branch returns after finished-output
 * consumption, before canonical raw-recipe expansion.
 */
-- neo_release_allocation_prerequisite_v1
DO $allocation_result$
DECLARE
    d text;
    anchor text;
BEGIN

    d := pg_get_functiondef(
        'public.inventory_consume_order_item_core(uuid)'
        ::regprocedure
    );

    IF strpos(d,'neo_batch_allocation_result_required_v1')>0 THEN
        RETURN;
    END IF;

    anchor := '  v_batch_use numeric;';

    IF strpos(d,anchor)=0 THEN
        RAISE EXCEPTION 'Batch consumption declaration differs';
    END IF;

    d := replace(
        d,
        anchor,
        anchor || chr(10) ||
        '  v_batch_result jsonb;'
    );

    anchor := $old$
    PERFORM public.neo_consume_prepared_batch(
      v_recipe.id,
      v_branch,
      v_batch_use_recipe,
      v_recipe.yield_unit,
      _order_item
    );
$old$;

    IF strpos(d,anchor)=0 THEN
        RAISE EXCEPTION 'Canonical batch allocation call differs';
    END IF;

    d := replace(
        d,
        anchor,
        $new$

    -- neo_batch_allocation_result_required_v1

    v_batch_result := public.neo_consume_prepared_batch(
      v_recipe.id,
      v_branch,
      v_batch_use_recipe,
      v_recipe.yield_unit,
      _order_item
    );

    IF v_batch_result IS NULL
       OR (v_batch_result->>'ok') IS DISTINCT FROM 'true'
       OR (v_batch_result->>'consumed')::numeric
          IS DISTINCT FROM v_batch_use_recipe
    THEN
        RAISE EXCEPTION
          'Prepared batch allocation was not completed'
          USING ERRCODE = '23514';
    END IF;

$new$
    );

    EXECUTE d;

END;
$allocation_result$;


DO $prepared_snapshot_mode$
DECLARE
  d text;
  old_section text := $neo_mode_old$    -- neo_batch6c_frozen_recipe_identity
    --
    -- Preserve the recipe associated with the
    -- accepted ingredient snapshot.

    IF EXISTS (
        SELECT 1

        FROM public.neo_pos_ingredient_snapshots s

        WHERE s.order_item_id = _order_item
          AND s.organization_id = v_org
          AND s.snapshot_version = 2
    )
    THEN

        SELECT r.*
        INTO v_recipe

        FROM public.recipes r

        WHERE r.id = (
            SELECT (
                s.ingredient_requirements
                -> 0
                ->> 'recipe_id'
            )::uuid

            FROM public.neo_pos_ingredient_snapshots s

            WHERE s.order_item_id = _order_item
              AND s.organization_id = v_org
        )

        AND r.organization_id = v_org;

        IF v_recipe.id IS NULL THEN
            RAISE EXCEPTION
                'Captured recipe identity no longer exists'
                USING ERRCODE = '23514';
        END IF;

        v_mode := 'recipe';

    END IF;

$neo_mode_old$;
  new_section text := $neo_mode_new$    -- neo_batch6c_frozen_recipe_identity
    --
    -- Preserve the recipe associated with the
    -- accepted ingredient snapshot.

    -- neo_prepared_snapshot_mode_guard_v1
    IF v_mode IN ('none','recipe') AND EXISTS (
        SELECT 1

        FROM public.neo_pos_ingredient_snapshots s

        WHERE s.order_item_id = _order_item
          AND s.organization_id = v_org
          AND s.snapshot_version = 2
    )
    THEN

        SELECT r.*
        INTO v_recipe

        FROM public.recipes r

        WHERE r.id = (
            SELECT (
                s.ingredient_requirements
                -> 0
                ->> 'recipe_id'
            )::uuid

            FROM public.neo_pos_ingredient_snapshots s

            WHERE s.order_item_id = _order_item
              AND s.organization_id = v_org
        )

        AND r.organization_id = v_org;

        IF v_recipe.id IS NULL THEN
            RAISE EXCEPTION
                'Captured recipe identity no longer exists'
                USING ERRCODE = '23514';
        END IF;

        v_mode := 'recipe';

    END IF;

$neo_mode_new$;
BEGIN
  d := pg_get_functiondef(
    'public.inventory_consume_order_item_core(uuid)'::regprocedure
  );
  IF strpos(d,'neo_prepared_snapshot_mode_guard_v1')>0 THEN
    RETURN;
  END IF;
  IF length(d)-length(replace(d,old_section,''))
       <> length(old_section) THEN
    RAISE EXCEPTION 'Frozen-recipe mode boundary differs from reviewed live source';
  END IF;
  EXECUTE replace(d,old_section,new_section);
END;
$prepared_snapshot_mode$;

DO $patch_core$
DECLARE
  v_definition text;
  v_anchor text;
BEGIN
  v_definition :=
    pg_get_functiondef(
      'public.inventory_consume_order_item_core(uuid)'
      ::regprocedure
    );

  IF strpos(
       v_definition,
       'neo_batch_finished_inventory_short_circuit_v1'
     ) > 0
  THEN
    RETURN;
  END IF;

  IF strpos(
       v_definition,
       'neo_batch_allocation_result_required_v1'
     ) = 0
  THEN
    RAISE EXCEPTION
      'Verified prepared-batch allocation boundary is unavailable';
  END IF;

  v_anchor := $anchor$
    IF v_batch_result IS NULL
       OR (v_batch_result->>'ok') IS DISTINCT FROM 'true'
       OR (v_batch_result->>'consumed')::numeric
          IS DISTINCT FROM v_batch_use_recipe
    THEN
        RAISE EXCEPTION
          'Prepared batch allocation was not completed'
          USING ERRCODE = '23514';
    END IF;
$anchor$;

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Prepared-batch result validation differs from the inspected source';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      v_anchor || $replacement$

    -- neo_batch_finished_inventory_short_circuit_v1
    --
    -- The helper has already:
    --   * deducted the prepared output stock,
    --   * valued it at originating batch cost,
    --   * written the canonical inventory posting event.
    --
    -- Returning here prevents recipe_expand_to_stock_kinds from deducting
    -- mango, milk, flour or any other production input a second time.
    RETURN v_batch_result;
$replacement$
    );

  v_anchor := $anchor$WHEN selected->>'option_id' ~*
               '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'$anchor$;
  IF length(v_definition) - length(replace(v_definition,v_anchor,'')) <> length(v_anchor) THEN
    RAISE EXCEPTION 'Modifier identity validation differs from the inspected source';
  END IF;
  v_definition := replace(v_definition,v_anchor,$replacement$WHEN selected->>'option_id' ~*
               '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'$replacement$);

  v_anchor := $anchor$             OR c->>'stock_item_id' IS NULL$anchor$;
  IF length(v_definition) - length(replace(v_definition,v_anchor,'')) <> length(v_anchor) THEN
    RAISE EXCEPTION 'Frozen component validation differs from the inspected source';
  END IF;
  v_definition := replace(v_definition,v_anchor,v_anchor || $replacement$
             OR c->>'kind' IS NULL$replacement$);

  v_anchor := $anchor$    SELECT COALESCE(
             jsonb_agg(
               jsonb_build_object(
                 'item_id', x.stock_item_id,$anchor$;
  IF length(v_definition) - length(replace(v_definition,v_anchor,'')) <> length(v_anchor) THEN
    RAISE EXCEPTION 'Recipe expansion boundary differs from the inspected source';
  END IF;
  v_definition := replace(v_definition,v_anchor,$replacement$
    -- A captured recipe plan is validated and loaded below. Expanding the
    -- current recipe first would break accepted orders after recipe replacement.
    IF NOT (v_mode = 'recipe' AND EXISTS (
      SELECT 1 FROM public.neo_pos_ingredient_snapshots s
      WHERE s.order_item_id = _order_item AND s.organization_id = v_org
    )) THEN
$replacement$ || v_anchor);

  v_anchor := $anchor$        GROUP BY e.stock_item_id, e.kind
      ) x;
  END IF;$anchor$;
  IF length(v_definition) - length(replace(v_definition,v_anchor,'')) <> length(v_anchor) THEN
    RAISE EXCEPTION 'Recipe expansion closing boundary differs from the inspected source';
  END IF;
  v_definition := replace(v_definition,v_anchor,$replacement$        GROUP BY e.stock_item_id, e.kind
      ) x;
    END IF;
  END IF;$replacement$);

  IF strpos(
       v_definition,
       'neo_batch_finished_inventory_short_circuit_v1'
     ) = 0
  THEN
    RAISE EXCEPTION
      'Prepared-batch short circuit was not installed';
  END IF;

  EXECUTE v_definition;
END;
$patch_core$;

COMMENT ON FUNCTION public.neo_consume_prepared_batch(
  uuid,uuid,numeric,text,uuid
) IS
'Consumes prepared finished inventory FEFO at each source batch actual cost, writes the canonical sale inventory event and prevents raw recipe ingredients being deducted again.';

COMMIT;
