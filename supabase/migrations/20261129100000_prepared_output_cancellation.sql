BEGIN;

-- This path restores only measured finished output, after the canonical
-- void trigger has decided there is no preparation or pour evidence.
CREATE FUNCTION public.neo_restore_prepared_output(_event_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $function$
DECLARE
  e public.inventory_posting_events;
  original public.stock_movements;
  receipt public.stock_movements;
  batch public.production_batches;
  lot public.stock_batches;
  item public.stock_items;
  balance public.stock_levels;
  allocation jsonb;
  quantity_in_batch_unit numeric;
  total_quantity numeric := 0;
  total_value numeric := 0;
  global_quantity numeric;
  reversal_id uuid;
  reversal_key text;
  error_message text;
  error_code text;
BEGIN
  SELECT * INTO STRICT e
  FROM public.inventory_posting_events
  WHERE id = _event_id AND organization_id = public.current_org_id()
  FOR UPDATE;

  IF auth.uid() IS NULL OR public.neo_branch_in_scope(e.branch_id) IS NOT TRUE
     OR e.idempotency_key IS DISTINCT FROM 'consume:' || e.order_item_id::text
     OR e.posting_type IS DISTINCT FROM 'consumption'
     OR e.status IS DISTINCT FROM 'posted'
     OR e.payload->>'inventory_policy' IS DISTINCT FROM 'prepared_finished_inventory_consumption'
     OR NOT EXISTS (
       SELECT 1 FROM public.pos_orders o
       WHERE o.id = e.order_id AND o.organization_id = e.organization_id
         AND o.branch_id IS NOT DISTINCT FROM e.branch_id
     )
  THEN
    RAISE EXCEPTION 'Prepared-output restoration is outside its original sale scope'
      USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(e.payload->'batches') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Prepared sale has no allocation evidence';
  END IF;

  IF jsonb_array_length(e.payload->'batches') = 0
     OR jsonb_array_length(e.payload->'batches') IS DISTINCT FROM (e.payload->>'lines')::integer
     OR (SELECT count(DISTINCT a->>'batch_id') FROM jsonb_array_elements(e.payload->'batches') a)
          <> jsonb_array_length(e.payload->'batches')
     OR (SELECT count(*) FROM public.stock_movements m
         WHERE m.organization_id = e.organization_id
           AND m.idempotency_key LIKE 'prepared-sale:' || e.order_item_id::text || ':%')
          <> jsonb_array_length(e.payload->'batches')
  THEN
    RAISE EXCEPTION 'Prepared sale allocations are missing or duplicated';
  END IF;

  -- Match the sale's FEFO lock order. Any invalid allocation aborts the
  -- entire trigger transaction, including earlier restorations on this line.
  FOR allocation IN
    SELECT a FROM jsonb_array_elements(e.payload->'batches') a
    JOIN public.production_batches pb ON pb.id = (a->>'batch_id')::uuid
      AND pb.organization_id = e.organization_id
    ORDER BY pb.use_by NULLS LAST, pb.prepared_at NULLS LAST, pb.created_at, pb.id
  LOOP
    SELECT * INTO STRICT batch
    FROM public.production_batches
    WHERE id = (allocation->>'batch_id')::uuid
      AND organization_id = e.organization_id
      AND branch_id IS NOT DISTINCT FROM e.branch_id
    FOR UPDATE;

    SELECT * INTO STRICT original
    FROM public.stock_movements
    WHERE id = (allocation->>'stock_movement_id')::uuid
      AND organization_id = e.organization_id
      AND branch_id IS NOT DISTINCT FROM e.branch_id
      AND reference_type = 'pos_order_item' AND reference_id = e.order_item_id
      AND movement_type = 'consumption'
      AND idempotency_key = 'prepared-sale:' || e.order_item_id::text || ':' || batch.id::text
    FOR UPDATE;

    SELECT m.* INTO STRICT receipt
    FROM public.production_batch_cost_snapshots s
    JOIN public.stock_movements m ON m.id = (s.source_snapshot->>'output_stock_movement_id')::uuid
    WHERE s.batch_id = batch.id AND s.organization_id = e.organization_id
      AND s.branch_id IS NOT DISTINCT FROM e.branch_id
      AND m.organization_id = e.organization_id
      AND m.branch_id IS NOT DISTINCT FROM e.branch_id
      AND m.reference_type = 'production_batch' AND m.reference_id = batch.id
      AND m.movement_type = 'receipt'
      AND m.idempotency_key = 'production-output:' || batch.id::text;

    SELECT * INTO STRICT item FROM public.stock_items
    WHERE id = original.stock_item_id AND organization_id = e.organization_id
      AND (branch_id IS NULL OR branch_id = e.branch_id)
    FOR UPDATE;

    SELECT * INTO STRICT lot FROM public.stock_batches
    WHERE id = original.batch_id AND organization_id = e.organization_id
      AND stock_item_id = item.id AND location_id = original.location_id
    FOR UPDATE;

    SELECT * INTO STRICT balance FROM public.stock_levels
    WHERE organization_id = e.organization_id AND stock_item_id = item.id
      AND location_id = original.location_id
    FOR UPDATE;

    quantity_in_batch_unit := (allocation->>'batch_quantity')::numeric;
    reversal_key := 'reverse:' || e.order_item_id::text || ':' || original.id::text;

    IF batch.posted_at IS NULL OR batch.reversed_at IS NOT NULL
       OR batch.recipe_id IS DISTINCT FROM coalesce((allocation->>'source_recipe_id')::uuid,e.recipe_id)
       OR batch.recipe_version_snapshot IS DISTINCT FROM
          coalesce((allocation->>'source_recipe_version')::integer,e.recipe_version)
       OR batch.output_location_id IS DISTINCT FROM original.location_id
       OR original.location_id IS DISTINCT FROM (e.payload->>'location_id')::uuid
       OR original.location_id IS DISTINCT FROM (allocation->>'location_id')::uuid
       OR original.location_id IS DISTINCT FROM receipt.location_id
       OR NOT EXISTS (
         SELECT 1 FROM public.stock_locations sl
         WHERE sl.id = original.location_id AND sl.organization_id = e.organization_id
           AND sl.branch_id = e.branch_id AND sl.is_main IS NOT TRUE
       )
       OR item.id IS DISTINCT FROM (e.payload->>'output_stock_item_id')::uuid
       OR item.id IS DISTINCT FROM (allocation->>'stock_item_id')::uuid
       OR item.id IS DISTINCT FROM receipt.stock_item_id
       OR lot.id IS DISTINCT FROM receipt.batch_id
       OR lot.id IS DISTINCT FROM (allocation->>'stock_batch_id')::uuid
       OR lot.batch_number IS DISTINCT FROM batch.batch_number
       OR lot.batch_number IS DISTINCT FROM allocation->>'batch_number'
       OR lot.expiry_date IS DISTINCT FROM batch.use_by::date
       OR original.unit IS DISTINCT FROM item.base_unit
       OR original.unit IS DISTINCT FROM receipt.unit
       OR batch.unit IS DISTINCT FROM allocation->>'batch_unit'
       OR e.payload->>'unit' IS DISTINCT FROM allocation->>'unit'
       OR receipt.quantity IS DISTINCT FROM public.inventory_convert_strict(
         batch.actual_quantity - coalesce(batch.waste_quantity,0), batch.unit, item.base_unit
       )
       OR original.quantity IS NULL OR original.quantity >= 0
       OR original.quantity::text IN ('NaN','Infinity','-Infinity')
       OR original.unit_cost IS NULL OR original.unit_cost < 0
       OR original.unit_cost::text IN ('NaN','Infinity','-Infinity')
       OR original.unit_cost IS DISTINCT FROM receipt.unit_cost
       OR original.unit_cost IS DISTINCT FROM lot.unit_cost
       OR original.value IS DISTINCT FROM original.quantity * original.unit_cost
       OR -original.value IS DISTINCT FROM (allocation->>'allocated_cost')::numeric
       OR batch.actual_unit_cost IS DISTINCT FROM (allocation->>'actual_unit_cost')::numeric
       OR quantity_in_batch_unit IS NULL OR quantity_in_batch_unit <= 0
       OR quantity_in_batch_unit::text IN ('NaN','Infinity','-Infinity')
       OR -original.quantity IS DISTINCT FROM public.inventory_convert_strict(
         quantity_in_batch_unit, batch.unit, original.unit
       )
       OR quantity_in_batch_unit IS DISTINCT FROM public.inventory_convert_strict(
         (allocation->>'quantity')::numeric, allocation->>'unit', batch.unit
       )
       OR original.batch_allocations IS DISTINCT FROM jsonb_build_array(jsonb_build_object(
         'batch_id',lot.id,'quantity',original.quantity,
         'batch_number',lot.batch_number,'expiry_date',lot.expiry_date
       ))
       OR lot.quantity IS NULL OR lot.quantity < 0
       OR lot.quantity::text IN ('NaN','Infinity','-Infinity')
       OR lot.quantity - original.quantity > receipt.quantity
       OR balance.quantity_on_hand IS NULL
       OR balance.quantity_on_hand::text IN ('NaN','Infinity','-Infinity')
       OR batch.consumed_quantity IS NULL OR batch.consumed_quantity < quantity_in_batch_unit
       OR batch.remaining_quantity IS NULL OR batch.remaining_quantity < 0
       OR batch.remaining_quantity + batch.consumed_quantity
          IS DISTINCT FROM batch.actual_quantity - coalesce(batch.waste_quantity,0)
       OR EXISTS (
         SELECT 1 FROM public.stock_container_events ce
         WHERE ce.organization_id = e.organization_id
           AND ce.stock_movement_id = original.id AND ce.event_type = 'open'
       )
       OR EXISTS (
         SELECT 1 FROM public.stock_movements m
         WHERE m.organization_id = e.organization_id
           AND (m.idempotency_key = reversal_key OR (
             m.reference_type = 'pos_order_item' AND m.reference_id = e.order_item_id
             AND m.movement_type = 'reversal'
             AND m.stock_item_id = item.id AND m.location_id = original.location_id
             AND (m.batch_id IS NULL OR m.batch_id = lot.id OR
                  m.idempotency_key = 'reverse:' || e.order_item_id::text || ':' || item.id::text)
           ))
       )
    THEN
      RAISE EXCEPTION 'Prepared sale movement, allocation or prior restoration evidence conflicts';
    END IF;

    SELECT coalesce(sum(greatest(quantity_on_hand,0)),0) INTO global_quantity
    FROM public.stock_levels
    WHERE organization_id = e.organization_id AND stock_item_id = item.id;
    IF global_quantity::text IN ('NaN','Infinity','-Infinity')
       OR (global_quantity > 0 AND (item.average_cost IS NULL OR item.average_cost < 0
           OR item.average_cost::text IN ('NaN','Infinity','-Infinity')))
    THEN
      RAISE EXCEPTION 'Finished inventory valuation needs reconciliation before restoration';
    END IF;

    UPDATE public.stock_batches SET quantity = quantity - original.quantity WHERE id = lot.id;
    UPDATE public.stock_levels
    SET quantity_on_hand = quantity_on_hand - original.quantity, last_movement_at = now()
    WHERE id = balance.id;
    UPDATE public.stock_items
    SET average_cost = (global_quantity * coalesce(item.average_cost,0) - original.value)
                       / (global_quantity - original.quantity)
    WHERE id = item.id;
    UPDATE public.production_batches
    SET consumed_quantity = consumed_quantity - quantity_in_batch_unit,
        remaining_quantity = remaining_quantity + quantity_in_batch_unit,
        status = CASE WHEN status IN ('fully-used','partially-used')
                 THEN CASE WHEN consumed_quantity = quantity_in_batch_unit
                           THEN 'completed' ELSE 'partially-used' END
                 ELSE status END,
        updated_at = now()
    WHERE id = batch.id;

    INSERT INTO public.stock_movements (
      organization_id,branch_id,stock_item_id,location_id,batch_id,movement_type,
      quantity,unit,unit_cost,value,balance_after,reference_type,reference_id,
      reason,idempotency_key,performed_by,batch_allocations
    ) VALUES (
      e.organization_id,e.branch_id,item.id,original.location_id,lot.id,'reversal',
      -original.quantity,original.unit,original.unit_cost,-original.value,
      balance.quantity_on_hand - original.quantity,'pos_order_item',e.order_item_id,
      'Unprepared sale returned to its original production lot',reversal_key,auth.uid(),
      jsonb_build_array(jsonb_build_object('batch_id',lot.id,'quantity',-original.quantity,
        'batch_number',lot.batch_number,'expiry_date',lot.expiry_date))
    ) RETURNING id INTO reversal_id;

    BEGIN
      PERFORM public.neo_inventory_post_restoration_finance(e.id,original.id,reversal_id);
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS error_message = MESSAGE_TEXT, error_code = RETURNED_SQLSTATE;
      INSERT INTO public.neo_inventory_restoration_exceptions (
        organization_id,branch_id,consumption_event_id,original_stock_movement_id,
        restoration_stock_movement_id,error_message,sqlstate
      ) VALUES (
        e.organization_id,e.branch_id,e.id,original.id,reversal_id,left(error_message,1000),error_code
      );
    END;

    total_quantity := total_quantity + (allocation->>'quantity')::numeric;
    total_value := total_value - original.value;
  END LOOP;

  IF total_quantity <= 0 OR total_quantity IS DISTINCT FROM (e.payload->>'quantity')::numeric
     OR total_value IS DISTINCT FROM e.cost_snapshot
  THEN
    RAISE EXCEPTION 'Prepared sale totals differ from original inventory consumption';
  END IF;

  UPDATE public.inventory_posting_events SET status = 'reversed', updated_at = now() WHERE id = e.id;
  INSERT INTO public.audit_logs (organization_id,branch_id,user_id,action,module,record_id,new_value)
  VALUES (e.organization_id,e.branch_id,auth.uid(),'batch.operational.restored','kitchen',
          e.order_item_id::text,jsonb_build_object('event_id',e.id,'restored_value',total_value,
            'policy','prepared_finished_inventory_restoration'));
END;
$function$;

REVOKE ALL ON FUNCTION public.neo_restore_prepared_output(uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
  source text := pg_get_functiondef('public.neo_pos_item_void_effect()'::regprocedure);
  event_anchor text := 'IF v_event IS NULL THEN';
  preparation_anchor text := 'IF v_prepared THEN';
BEGIN
  IF length(source) - length(replace(source,preparation_anchor,'')) <> length(preparation_anchor)
     OR length(source) - length(replace(source,event_anchor,'')) <> length(event_anchor)
     OR position('public.inventory_posting_events' IN source) = 0
        AND position('FROM inventory_posting_events' IN source) = 0
  THEN
    RAISE EXCEPTION 'Canonical POS void prerequisites changed';
  END IF;

  source := replace(source,event_anchor,$body$
  -- Identify measured sales independently of the legacy menu mode and
  -- exclude remake receipts before deciding whether anything can be restored.
  IF v_event.payload->>'inventory_policy' = 'prepared_finished_inventory_consumption'
     OR EXISTS (
       SELECT 1 FROM public.stock_movements m
       WHERE m.organization_id = NEW.organization_id
         AND m.idempotency_key LIKE 'prepared-sale:' || NEW.id::text || ':%'
     )
  THEN
    SELECT * INTO v_event
    FROM public.inventory_posting_events
    WHERE organization_id = NEW.organization_id AND order_id = NEW.order_id
      AND order_item_id = NEW.id AND posting_type = 'consumption'
      AND idempotency_key = 'consume:' || NEW.id::text
    FOR UPDATE;
    IF NOT FOUND
       OR v_event.payload->>'inventory_policy' IS DISTINCT FROM 'prepared_finished_inventory_consumption'
       OR v_event.status IS NULL OR v_event.status NOT IN ('posted','reversed')
    THEN
      RAISE EXCEPTION 'Original prepared sale receipt is missing or conflicts';
    END IF;
    IF v_event.status = 'reversed' THEN RETURN NEW; END IF;
  END IF;

  IF v_event IS NULL THEN$body$);

  source := replace(source,preparation_anchor,$body$
  IF v_event.payload->>'inventory_policy' = 'prepared_finished_inventory_consumption' THEN
    v_prepared := OLD.ready_at IS NOT NULL OR NEW.ready_at IS NOT NULL
      OR OLD.served_at IS NOT NULL OR NEW.served_at IS NOT NULL
      OR coalesce(OLD.status IN ('preparing','ready','collected','served','completed'),false)
      OR public.neo_pos_item_preparation_started(NEW.organization_id,NEW.order_id,NEW.id)
      OR EXISTS (
        SELECT 1 FROM public.pos_void_requests r
        WHERE r.organization_id = NEW.organization_id AND r.order_id = NEW.order_id
          AND r.order_item_id = NEW.id AND r.request_kind = 'item'
          AND r.branch_id IS NOT DISTINCT FROM v_event.branch_id
          AND r.status IN ('pending','approved','applied')
          AND r.preparation_status IN ('preparing','ready','collected','served','completed','remaking')
      )
      OR EXISTS (
        SELECT 1 FROM public.station_ticket_items ti
        JOIN public.station_tickets t ON t.id = ti.ticket_id
         AND t.organization_id = NEW.organization_id AND t.order_id = NEW.order_id
        WHERE ti.organization_id = NEW.organization_id AND ti.order_item_id = NEW.id
          AND (to_jsonb(t)->>'status' IN ('preparing','ready','collected','served','completed','remaking')
               OR ti.status = 'remaking'
               OR nullif(to_jsonb(ti)->>'collected_at','') IS NOT NULL
               OR nullif(to_jsonb(ti)->>'completed_at','') IS NOT NULL)
      )
      OR ((OLD.sent_at IS NOT NULL OR NEW.sent_at IS NOT NULL OR OLD.status = 'sent')
          AND NOT EXISTS (
            SELECT 1 FROM public.station_ticket_items ti
            JOIN public.station_tickets t ON t.id = ti.ticket_id
             AND t.organization_id = NEW.organization_id AND t.order_id = NEW.order_id
            WHERE ti.organization_id = NEW.organization_id AND ti.order_item_id = NEW.id
          ));
    IF v_prepared IS NOT TRUE THEN
      PERFORM public.neo_restore_prepared_output(v_event.id);
      RETURN NEW;
    END IF;
  END IF;

  IF v_prepared THEN$body$);
  EXECUTE source;
END;
$patch$;

COMMIT;
