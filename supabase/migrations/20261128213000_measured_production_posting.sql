-- NEØ Phase 01D atomic measured-production posting.
--
-- Production truth:
-- 1. Deduct the actual issued raw inputs at production.
-- 2. Preserve input and output waste separately.
-- 3. Receive only saleable finished output.
-- 4. Freeze the actual historical cost of this batch.
-- 5. Never post the same batch twice.
--
-- Sale consumption is corrected in the next migration gate.

BEGIN;

CREATE OR REPLACE FUNCTION public.neo_production_batch_post(
  _batch uuid,
  _location uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public,pg_temp
AS $function$
DECLARE
  v_batch public.production_batches;
  v_recipe public.recipes;
  v_output_stock public.stock_items;

  v_input record;
  v_input_stock public.stock_items;
  v_input_movement uuid;
  v_output_movement uuid;

  v_location uuid;
  v_output_unit text;

  v_expected_inputs integer;
  v_measured_inputs integer;
  v_input_lines integer := 0;

  v_issued_base numeric;
  v_waste_base numeric;
  v_input_unit_cost numeric;
  v_input_on_hand numeric;
  v_input_remaining_value numeric;
  v_input_issue_cost numeric;
  v_input_remaining numeric;
  v_input_take numeric;
  v_input_batch record;

  v_input_cost numeric := 0;
  v_input_waste_cost numeric := 0;
  v_convertible_cost numeric := 0;
  v_gross_unit_cost numeric := 0;
  v_output_waste_cost numeric := 0;
  v_finished_inventory_cost numeric := 0;
  v_actual_unit_cost numeric := 0;

  v_saleable numeric;
  v_yield_variance numeric;
  v_yield_percentage numeric;
  v_wastage_percentage numeric;

  v_saleable_in_serving_unit numeric;
  v_available_servings numeric;
  v_cost_per_serving numeric;

  v_snapshot jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE='42501';
  END IF;

  SELECT *
    INTO v_batch
    FROM public.production_batches
   WHERE id = _batch
     AND organization_id = public.current_org_id()
   FOR UPDATE;

  IF NOT FOUND
     OR public.neo_branch_in_scope(v_batch.branch_id) IS NOT TRUE
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','not_found'
    );
  END IF;

  IF NOT (
    public.has_permission('kitchen','production','edit')
    OR public.has_permission('kitchen','production.manage')
    OR public.has_permission('stores','issues','create')
  ) THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','not_permitted'
    );
  END IF;

  -- neo_measured_production_exactly_once_v1
  IF v_batch.posted_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok',true,
      'reason','already_posted',
      'posted_at',v_batch.posted_at,
      'saleable_quantity',v_batch.saleable_quantity,
      'remaining_quantity',v_batch.remaining_quantity,
      'actual_unit_cost',v_batch.actual_unit_cost
    );
  END IF;

  IF v_batch.status IN ('discarded','closed','fully-used') THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','invalid_batch_status'
    );
  END IF;

  IF v_batch.planned_quantity IS NULL
     OR v_batch.planned_quantity <= 0
     OR v_batch.planned_quantity::text IN (
       'NaN','Infinity','-Infinity'
     )
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','invalid_planned_quantity'
    );
  END IF;

  IF v_batch.actual_quantity IS NULL
     OR v_batch.actual_quantity <= 0
     OR v_batch.actual_quantity::text IN (
       'NaN','Infinity','-Infinity'
     )
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','no_actual_quantity'
    );
  END IF;

  IF coalesce(v_batch.waste_quantity,0) < 0 THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','negative_waste'
    );
  END IF;

  IF coalesce(v_batch.waste_quantity,0)
       > v_batch.actual_quantity
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','waste_exceeds_production'
    );
  END IF;

  v_saleable :=
    v_batch.actual_quantity
    - coalesce(v_batch.waste_quantity,0);

  IF v_saleable <= 0 THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','no_usable_output'
    );
  END IF;

  IF v_batch.prepared_at IS NOT NULL
     AND v_batch.use_by IS NOT NULL
     AND v_batch.use_by <= v_batch.prepared_at
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','invalid_production_dates'
    );
  END IF;

  IF v_batch.use_by IS NOT NULL
     AND v_batch.use_by < now()
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','expired_batch'
    );
  END IF;

  SELECT *
    INTO v_recipe
    FROM public.recipes
   WHERE id = v_batch.recipe_id
     AND organization_id = v_batch.organization_id
     AND (
       branch_id IS NULL
       OR branch_id = v_batch.branch_id
     );

  IF NOT FOUND
     OR v_recipe.status IS DISTINCT FROM 'active'
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','no_recipe'
    );
  END IF;

  IF v_recipe.yield_quantity IS NULL
     OR v_recipe.yield_quantity <= 0
     OR nullif(btrim(coalesce(v_recipe.yield_unit,'')),'')
        IS NULL
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','bad_yield'
    );
  END IF;

  IF v_recipe.output_stock_item_id IS NULL THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','no_output_stock_item'
    );
  END IF;

  IF v_batch.recipe_version_snapshot IS DISTINCT FROM
       v_recipe.version
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','recipe_changed_since_measurement'
    );
  END IF;

  SELECT *
    INTO v_output_stock
    FROM public.stock_items
   WHERE id = v_recipe.output_stock_item_id
     AND organization_id = v_batch.organization_id
     AND (
       branch_id IS NULL
       OR branch_id = v_batch.branch_id
     );

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','output_stock_item_unavailable'
    );
  END IF;

  v_location :=
    public.neo_station_consumption_location(
      v_batch.organization_id,
      v_batch.station_id,
      v_batch.branch_id
    );

  IF v_location IS NULL THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','department_store_required'
    );
  END IF;

  IF _location IS NOT NULL
     AND _location IS DISTINCT FROM v_location
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','department_store_required'
    );
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.stock_locations sl
     WHERE sl.id = v_location
       AND (
         sl.organization_id IS DISTINCT FROM
           v_batch.organization_id
         OR sl.branch_id IS DISTINCT FROM
           v_batch.branch_id
         OR sl.active IS NOT TRUE
         OR sl.is_main IS TRUE
       )
  ) THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','department_store_required'
    );
  END IF;

  SELECT count(DISTINCT expanded.stock_item_id)
    INTO v_expected_inputs
    FROM public.recipe_expand_to_stock(
      v_recipe.id,
      v_batch.planned_quantity
        / v_recipe.yield_quantity,
      v_batch.branch_id
    ) expanded;

  SELECT count(*)
    INTO v_measured_inputs
    FROM public.production_batch_input_measurements measured
   WHERE measured.organization_id =
           v_batch.organization_id
     AND measured.batch_id = v_batch.id
     AND measured.recipe_id = v_recipe.id
     AND measured.recipe_version =
           v_recipe.version;

  IF v_expected_inputs <= 0
     OR v_measured_inputs <> v_expected_inputs
  THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','input_measurements_required',
      'expected_lines',v_expected_inputs,
      'measured_lines',v_measured_inputs
    );
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.recipe_expand_to_stock(
        v_recipe.id,
        v_batch.planned_quantity
          / v_recipe.yield_quantity,
        v_batch.branch_id
      ) expanded
     WHERE NOT EXISTS (
       SELECT 1
         FROM public.production_batch_input_measurements measured
        WHERE measured.organization_id =
                v_batch.organization_id
          AND measured.batch_id = v_batch.id
          AND measured.stock_item_id =
                expanded.stock_item_id
          AND measured.recipe_id = v_recipe.id
          AND measured.recipe_version =
                v_recipe.version
     )
  ) THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','input_measurements_required'
    );
  END IF;

  v_output_unit := coalesce(
    nullif(btrim(v_batch.unit),''),
    nullif(btrim(v_recipe.yield_unit),'')
  );

  IF v_output_unit IS NULL THEN
    RETURN jsonb_build_object(
      'ok',false,
      'reason','bad_yield'
    );
  END IF;

  -- Validate output-unit compatibility before moving any stock.
  PERFORM public.inventory_convert_strict(
    1,
    v_output_unit,
    v_output_stock.base_unit
  );

  /*
   * neo_measured_production_input_posting_v1
   *
   * Deduct actual issued input quantities exactly once.
   * Input waste is a cost classification within the issued quantity;
   * it is not deducted a second time.
   */
  FOR v_input IN
    SELECT measured.*
      FROM public.production_batch_input_measurements measured
     WHERE measured.organization_id =
             v_batch.organization_id
       AND measured.batch_id = v_batch.id
       AND measured.recipe_id = v_recipe.id
       AND measured.recipe_version =
             v_recipe.version
     ORDER BY measured.stock_item_id
     FOR UPDATE
  LOOP
    SELECT *
      INTO v_input_stock
      FROM public.stock_items
     WHERE id = v_input.stock_item_id
       AND organization_id =
             v_batch.organization_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'Measured production input % is unavailable',
        v_input.stock_item_id
        USING ERRCODE='23514';
    END IF;

    v_issued_base :=
      public.inventory_convert_strict(
        v_input.issued_quantity,
        v_input.unit,
        v_input_stock.base_unit
      );

    v_waste_base :=
      public.inventory_convert_strict(
        v_input.input_waste_quantity,
        v_input.unit,
        v_input_stock.base_unit
      );


    /*
     * neo_measured_input_fefo_cost_v1
     *
     * Hold the same item lock used by inventory_apply_movement.
     * Lock and value its exact FEFO issue sequence before posting,
     * then pass that weighted issue cost to the movement engine.
     */
    IF v_issued_base IS NULL
       OR v_issued_base <= 0
       OR v_issued_base::text IN ('NaN','Infinity','-Infinity')
       OR v_waste_base IS NULL
       OR v_waste_base < 0
       OR v_waste_base > v_issued_base
       OR v_waste_base::text IN ('NaN','Infinity','-Infinity')
    THEN
      RAISE EXCEPTION 'Invalid converted production input quantities'
        USING ERRCODE='23514';
    END IF;

    v_input_remaining := v_issued_base;
    v_input_issue_cost := 0;

    FOR v_input_batch IN
      SELECT sb.*
      FROM public.stock_batches sb
      WHERE sb.organization_id = v_batch.organization_id
        AND sb.stock_item_id = v_input.stock_item_id
        AND sb.location_id = v_location
        AND sb.quantity > 0
        AND sb.status = 'active'
      ORDER BY sb.expiry_date NULLS LAST,sb.received_at,sb.id
      FOR UPDATE
    LOOP
      EXIT WHEN v_input_remaining <= 0;

      IF v_input_batch.quantity::text IN ('NaN','Infinity','-Infinity')
         OR v_input_batch.unit_cost IS NULL
         OR v_input_batch.unit_cost < 0
         OR v_input_batch.unit_cost::text IN ('NaN','Infinity','-Infinity')
      THEN
        RAISE EXCEPTION 'Input batch cost or quantity needs reconciliation'
          USING ERRCODE='23514';
      END IF;

      v_input_take := least(v_input_remaining,v_input_batch.quantity);
      v_input_issue_cost :=
        v_input_issue_cost + v_input_take * v_input_batch.unit_cost;
      v_input_remaining := v_input_remaining - v_input_take;
    END LOOP;

    IF v_input_remaining > 0 THEN
      IF v_input_stock.track_batches IS TRUE THEN
        RAISE EXCEPTION 'Batch balances do not cover measured production input'
          USING ERRCODE='23514';
      END IF;

      -- Only an untracked remainder uses the item's recorded average.
      IF v_input_stock.average_cost IS NULL
         OR v_input_stock.average_cost < 0
         OR v_input_stock.average_cost::text IN ('NaN','Infinity','-Infinity')
      THEN
        RAISE EXCEPTION 'Untracked input cost needs reconciliation'
          USING ERRCODE='23514';
      END IF;

      v_input_issue_cost :=
        v_input_issue_cost
        + v_input_remaining * v_input_stock.average_cost;
    END IF;

    v_input_unit_cost := v_input_issue_cost / v_issued_base;

    SELECT coalesce(sum(greatest(l.quantity_on_hand,0)),0)
    INTO v_input_on_hand
    FROM public.stock_levels l
    WHERE l.organization_id = v_batch.organization_id AND l.stock_item_id = v_input.stock_item_id;

    v_input_movement :=
      public.neo_production_inventory_movement(
        v_input.stock_item_id,
        v_location,
        -v_input.issued_quantity,
        v_input.unit,
        'consumption',
        v_input_unit_cost,
        'production_batch',
        v_batch.id,
        'Measured production input · batch '
          || coalesce(
               v_batch.batch_number,
               v_batch.id::text
             )
          || ' · '
          || coalesce(
               v_input_stock.name,
               'Raw material'
             ),
        'production-input:'
          || v_batch.id::text
          || ':'
          || v_input.stock_item_id::text,
        v_batch.batch_number,
        NULL
      );

    IF v_input_on_hand > v_issued_base THEN
      v_input_remaining_value := v_input_on_hand * v_input_stock.average_cost - v_input_issue_cost;
      IF v_input_remaining_value IS NULL OR v_input_remaining_value < 0
         OR v_input_remaining_value::text IN ('NaN','Infinity','-Infinity')
      THEN
        RAISE EXCEPTION 'Raw inventory valuation needs reconciliation after measured issue'
          USING ERRCODE='23514';
      END IF;
      UPDATE public.stock_items
      SET average_cost = v_input_remaining_value / (v_input_on_hand - v_issued_base)
      WHERE id = v_input.stock_item_id AND organization_id = v_batch.organization_id;
    END IF;

    UPDATE public.production_batch_input_measurements
       SET unit_cost_snapshot =
             v_input_unit_cost,
           total_cost =
             v_issued_base
             * v_input_unit_cost,
           waste_cost =
             v_waste_base
             * v_input_unit_cost,
           stock_movement_id = v_input_movement,
           posted_at = now()
     WHERE id = v_input.id;

    v_input_cost :=
      v_input_cost
      + (
          v_issued_base
          * v_input_unit_cost
        );

    v_input_waste_cost :=
      v_input_waste_cost
      + (
          v_waste_base
          * v_input_unit_cost
        );

    v_input_lines := v_input_lines + 1;

    PERFORM public.neo_evaluate_low_stock(
      v_batch.organization_id,
      v_batch.branch_id,
      v_input.stock_item_id,
      'production',
      v_batch.id
    );
  END LOOP;

  v_convertible_cost :=
    greatest(
      v_input_cost - v_input_waste_cost,
      0
    );

  v_gross_unit_cost :=
    v_convertible_cost
    / v_batch.actual_quantity;

  v_output_waste_cost :=
    coalesce(v_batch.waste_quantity,0)
    * v_gross_unit_cost;

  v_finished_inventory_cost :=
    greatest(
      v_convertible_cost - v_output_waste_cost,
      0
    );

  v_actual_unit_cost :=
    v_finished_inventory_cost
    / v_saleable;

  v_yield_variance :=
    v_saleable - v_batch.planned_quantity;

  v_yield_percentage :=
    (v_saleable / v_batch.planned_quantity)
    * 100;

  v_wastage_percentage :=
    (
      coalesce(v_batch.waste_quantity,0)
      / v_batch.actual_quantity
    ) * 100;

  IF v_batch.serving_quantity IS NOT NULL THEN
    v_saleable_in_serving_unit :=
      public.inventory_convert_strict(
        v_saleable,
        v_output_unit,
        v_batch.serving_unit
      );

    v_available_servings :=
      floor(
        (
          v_saleable_in_serving_unit
          / v_batch.serving_quantity
        ) + 0.000000001
      );

    v_cost_per_serving :=
      v_actual_unit_cost
      * public.inventory_convert_strict(
          v_batch.serving_quantity,
          v_batch.serving_unit,
          v_output_unit
        );
  END IF;

  /*
   * neo_measured_production_output_receipt_v1
   *
   * Receive only the saleable prepared output. Output waste is never
   * received and therefore must not be deducted again.
   */
  v_output_movement :=
    public.neo_production_inventory_movement(
      v_recipe.output_stock_item_id,
      v_location,
      v_saleable,
      v_output_unit,
      'receipt',
      -- Inventory movements require cost per stock base unit.
      v_actual_unit_cost
        / public.inventory_convert_strict(
            1,
            v_output_unit,
            v_output_stock.base_unit
          ),
      'production_batch',
      v_batch.id,
      'Measured finished production · batch '
        || coalesce(
             v_batch.batch_number,
             v_batch.id::text
           )
        || ' · '
        || coalesce(
             v_recipe.name,
             v_output_stock.name,
             'Prepared output'
           ),
      'production-output:'
        || v_batch.id::text,
      coalesce(v_batch.batch_number,v_batch.id::text),
      v_batch.use_by::date
    );

  SELECT coalesce(
           jsonb_agg(
             jsonb_build_object(
               'measurement_id',measured.id,
               'stock_item_id',measured.stock_item_id,
               'expected_quantity',
                 measured.expected_quantity,
               'issued_quantity',
                 measured.issued_quantity,
               'input_waste_quantity',
                 measured.input_waste_quantity,
               'usable_quantity',
                 measured.usable_quantity,
               'unit',measured.unit,
               'unit_cost',
                 measured.unit_cost_snapshot,
               'total_cost',
                 measured.total_cost,
               'waste_cost',
                 measured.waste_cost,
               'stock_movement_id',
                 measured.stock_movement_id
             )
             ORDER BY measured.stock_item_id
           ),
           '[]'::jsonb
         )
    INTO v_snapshot
    FROM public.production_batch_input_measurements measured
   WHERE measured.organization_id =
           v_batch.organization_id
     AND measured.batch_id = v_batch.id;

  INSERT INTO public.production_batch_cost_snapshots (
    organization_id,
    branch_id,
    batch_id,
    recipe_id,
    recipe_version,

    expected_output,
    gross_output,
    output_waste,
    saleable_output,
    output_unit,

    input_cost,
    input_waste_cost,
    output_waste_cost,
    finished_inventory_cost,
    actual_cost_per_output_unit,

    serving_quantity,
    serving_unit,
    available_servings,
    actual_cost_per_serving,

    yield_variance,
    yield_percentage,
    wastage_percentage,

    source_snapshot,
    created_by
  )
  VALUES (
    v_batch.organization_id,
    v_batch.branch_id,
    v_batch.id,
    v_recipe.id,
    v_recipe.version,

    v_batch.planned_quantity,
    v_batch.actual_quantity,
    coalesce(v_batch.waste_quantity,0),
    v_saleable,
    v_output_unit,

    v_input_cost,
    v_input_waste_cost,
    v_output_waste_cost,
    v_finished_inventory_cost,
    v_actual_unit_cost,

    v_batch.serving_quantity,
    v_batch.serving_unit,
    v_available_servings,
    v_cost_per_serving,

    v_yield_variance,
    v_yield_percentage,
    v_wastage_percentage,

    jsonb_build_object(
      'policy','measured_production_cost_v1',
      'recipe_id',v_recipe.id,
      'recipe_version',v_recipe.version,
      'output_stock_item_id',
        v_recipe.output_stock_item_id,
      'output_stock_movement_id',
        v_output_movement,
      'department_store_id',v_location,
      'inputs',v_snapshot
    ),
    auth.uid()
  );

  UPDATE public.production_batches
     SET recipe_version_snapshot =
           v_recipe.version,
         expected_yield_quantity =
           v_recipe.yield_quantity,
         expected_yield_unit =
           v_recipe.yield_unit,

         saleable_quantity = v_saleable,
         consumed_quantity = 0,
         remaining_quantity = v_saleable,

         actual_input_cost = v_input_cost,
         input_waste_cost = v_input_waste_cost,
         output_waste_cost = v_output_waste_cost,
         finished_inventory_cost =
           v_finished_inventory_cost,
         actual_unit_cost = v_actual_unit_cost,

         available_servings = v_available_servings,

         posted_cost = v_finished_inventory_cost,

         measurement_snapshot =
           jsonb_build_object(
             'policy',
               'measured_production_cost_v1',
             'expected_output',
               v_batch.planned_quantity,
             'gross_output',
               v_batch.actual_quantity,
             'output_waste',
               coalesce(v_batch.waste_quantity,0),
             'saleable_output',
               v_saleable,
             'output_unit',
               v_output_unit,
             'input_cost',
               v_input_cost,
             'input_waste_cost',
               v_input_waste_cost,
             'output_waste_cost',
               v_output_waste_cost,
             'finished_inventory_cost',
               v_finished_inventory_cost,
             'actual_unit_cost',
               v_actual_unit_cost,
             'inputs',
               v_snapshot
           ),

         output_location_id = v_location,
         posted_at = now(),
         posted_by = auth.uid(),
         prepared_at =
           coalesce(v_batch.prepared_at,now()),

         production_finance_status = 'pending',
         production_finance_error = NULL,

         status = 'completed',
         updated_at = now()
   WHERE id = v_batch.id;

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
    v_batch.organization_id,
    v_batch.branch_id,
    auth.uid(),
    'kitchen.production.measured.posted',
    'kitchen',
    v_batch.id::text,
    jsonb_build_object(
      'batch_number',v_batch.batch_number,
      'recipe_id',v_recipe.id,
      'recipe_version',v_recipe.version,
      'input_lines',v_input_lines,
      'input_cost',v_input_cost,
      'input_waste_cost',v_input_waste_cost,
      'gross_output',v_batch.actual_quantity,
      'output_waste',
        coalesce(v_batch.waste_quantity,0),
      'output_waste_cost',v_output_waste_cost,
      'saleable_output',v_saleable,
      'output_unit',v_output_unit,
      'finished_inventory_cost',
        v_finished_inventory_cost,
      'actual_unit_cost',v_actual_unit_cost,
      'available_servings',v_available_servings,
      'department_store_id',v_location,
      'output_stock_item_id',
        v_recipe.output_stock_item_id,
      'output_stock_movement_id',
        v_output_movement,
      'inventory_policy',
        'raw_inputs_at_production_finished_output_at_sale'
    )
  );

  RETURN jsonb_build_object(
    'ok',true,
    'batch_id',v_batch.id,
    'input_lines',v_input_lines,
    'input_cost',v_input_cost,
    'input_waste_cost',v_input_waste_cost,
    'gross_output',v_batch.actual_quantity,
    'output_waste',
      coalesce(v_batch.waste_quantity,0),
    'output_waste_cost',v_output_waste_cost,
    'saleable_output',v_saleable,
    'remaining_quantity',v_saleable,
    'output_unit',v_output_unit,
    'finished_inventory_cost',
      v_finished_inventory_cost,
    'actual_unit_cost',v_actual_unit_cost,
    'available_servings',v_available_servings,
    'location_id',v_location,
    'output_stock_item_id',
      v_recipe.output_stock_item_id,
    'finance_status','pending'
  );
END;
$function$;

REVOKE ALL
  ON FUNCTION public.neo_production_batch_post(uuid,uuid)
  FROM PUBLIC,anon;

GRANT EXECUTE
  ON FUNCTION public.neo_production_batch_post(uuid,uuid)
  TO authenticated;

COMMENT ON FUNCTION
public.neo_production_batch_post(uuid,uuid) IS
'Atomically deducts measured raw inputs, records production waste and receives only saleable prepared output with an immutable actual-cost snapshot.';

COMMIT;
