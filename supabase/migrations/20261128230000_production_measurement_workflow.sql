-- NEØ Phase 01D production-measurement operational workflow.
-- Supplies the exact expanded raw-input template and records actual
-- input/output measurements atomically before production posting.

BEGIN;

CREATE OR REPLACE FUNCTION
public.neo_production_measurement_template(
  _batch uuid
)
RETURNS TABLE (
  stock_item_id uuid,
  stock_item_name text,
  sku text,
  expected_quantity numeric,
  unit text,
  issued_quantity numeric,
  input_waste_quantity numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public,pg_temp
AS $function$
DECLARE
  v_batch public.production_batches;
  v_recipe public.recipes;
BEGIN
  SELECT *
  INTO v_batch
  FROM public.production_batches
  WHERE id = _batch
    AND organization_id = public.current_org_id();

  IF NOT FOUND
     OR public.neo_branch_in_scope(v_batch.branch_id) IS NOT TRUE
  THEN
    RAISE EXCEPTION 'Production batch unavailable'
      USING ERRCODE='42501';
  END IF;

  SELECT *
  INTO v_recipe
  FROM public.recipes
  WHERE id = v_batch.recipe_id
    AND organization_id = v_batch.organization_id
    AND (
      branch_id IS NULL
      OR branch_id = v_batch.branch_id
    )
    AND status = 'active';

  IF NOT FOUND
     OR v_recipe.yield_quantity IS NULL
     OR v_recipe.yield_quantity <= 0
  THEN
    RAISE EXCEPTION
      'Active production recipe unavailable'
      USING ERRCODE='23514';
  END IF;

  RETURN QUERY
  SELECT
    expanded.stock_item_id,
    stock.name,
    stock.sku,
    sum(
      public.inventory_convert_strict(
        expanded.quantity,
        expanded.unit,
        stock.base_unit
      )
    ) AS expected_quantity,
    stock.base_unit AS unit,
    CASE WHEN measured.unit IS NOT NULL THEN
      public.inventory_convert_strict(measured.issued_quantity, measured.unit, stock.base_unit)
    END,
    CASE WHEN measured.unit IS NOT NULL THEN
      public.inventory_convert_strict(measured.input_waste_quantity, measured.unit, stock.base_unit)
    END
  FROM public.recipe_expand_to_stock(
    v_recipe.id,
    v_batch.planned_quantity
      / v_recipe.yield_quantity,
    v_batch.branch_id
  ) expanded
  JOIN public.stock_items stock
    ON stock.id = expanded.stock_item_id
   AND stock.organization_id =
         v_batch.organization_id
  LEFT JOIN public.production_batch_input_measurements measured
    ON measured.batch_id = v_batch.id
   AND measured.organization_id = v_batch.organization_id
   AND measured.stock_item_id = stock.id
  GROUP BY
    expanded.stock_item_id,
    stock.name,
    stock.sku,
    stock.base_unit,
    measured.issued_quantity,
    measured.input_waste_quantity,
    measured.unit
  ORDER BY stock.name,stock.sku;
END;
$function$;

REVOKE ALL
ON FUNCTION public.neo_production_measurement_template(uuid)
FROM PUBLIC,anon;

GRANT EXECUTE
ON FUNCTION public.neo_production_measurement_template(uuid)
TO authenticated;


/*
 * One atomic form submission:
 * - actual inputs and input waste;
 * - gross output and output waste;
 * - preparation/use-by times;
 * - serving measurement.
 *
 * No stock or Finance entry is created here. Those remain owned by
 * neo_production_batch_post after the user confirms the measurements.
 */
CREATE OR REPLACE FUNCTION
public.neo_production_measurements_record(
  _batch uuid,
  _gross_output numeric,
  _output_waste numeric,
  _prepared_at timestamptz,
  _use_by timestamptz,
  _serving_quantity numeric,
  _serving_unit text,
  _inputs jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public,pg_temp
AS $function$
DECLARE
  v_batch public.production_batches;
  v_prepared_at timestamptz;
  v_result jsonb;
BEGIN
  SELECT *
  INTO v_batch
  FROM public.production_batches
  WHERE id = _batch
    AND organization_id = public.current_org_id()
  FOR UPDATE;

  IF NOT FOUND
     OR public.neo_branch_in_scope(v_batch.branch_id) IS NOT TRUE
  THEN
    RAISE EXCEPTION 'Production batch unavailable'
      USING ERRCODE='42501';
  END IF;

  IF v_batch.posted_at IS NOT NULL THEN
    RAISE EXCEPTION
      'Posted production measurements are immutable'
      USING ERRCODE='23514';
  END IF;

  IF _gross_output IS NULL
     OR _gross_output <= 0
     OR _gross_output::text IN (
       'NaN','Infinity','-Infinity'
     )
  THEN
    RAISE EXCEPTION
      'Gross production must be finite and above zero'
      USING ERRCODE='22023';
  END IF;

  IF coalesce(_output_waste,0) < 0
     OR coalesce(_output_waste,0) > _gross_output
     OR coalesce(_output_waste,0)::text IN (
       'NaN','Infinity','-Infinity'
     )
  THEN
    RAISE EXCEPTION
      'Output waste must be between zero and gross production'
      USING ERRCODE='22023';
  END IF;

  IF _gross_output - coalesce(_output_waste,0) <= 0 THEN
    RAISE EXCEPTION
      'Production must leave saleable output'
      USING ERRCODE='22023';
  END IF;

  v_prepared_at :=
    coalesce(
      _prepared_at,
      v_batch.prepared_at,
      now()
    );

  IF _use_by IS NOT NULL
     AND _use_by <= v_prepared_at
  THEN
    RAISE EXCEPTION
      'Use-by time must follow preparation time'
      USING ERRCODE='22023';
  END IF;

  UPDATE public.production_batches
  SET actual_quantity = _gross_output,
      waste_quantity = coalesce(_output_waste,0),
      prepared_at = v_prepared_at,
      use_by = _use_by,
      status = 'in-preparation',
      updated_at = now()
  WHERE id = v_batch.id;

  v_result :=
    public.neo_production_measurements_save(
      v_batch.id,
      _inputs,
      _serving_quantity,
      _serving_unit
    );

  RETURN v_result
    || jsonb_build_object(
         'gross_output',_gross_output,
         'output_waste',
           coalesce(_output_waste,0),
         'saleable_output',
           _gross_output
             - coalesce(_output_waste,0),
         'prepared_at',v_prepared_at,
         'use_by',_use_by
       );
END;
$function$;

REVOKE ALL
ON FUNCTION public.neo_production_measurements_record(
  uuid,numeric,numeric,timestamptz,timestamptz,
  numeric,text,jsonb
)
FROM PUBLIC,anon;

GRANT EXECUTE
ON FUNCTION public.neo_production_measurements_record(
  uuid,numeric,numeric,timestamptz,timestamptz,
  numeric,text,jsonb
)
TO authenticated;

COMMENT ON FUNCTION
public.neo_production_measurements_record(
  uuid,numeric,numeric,timestamptz,timestamptz,
  numeric,text,jsonb
) IS
'Atomically records actual production inputs, input waste, gross output, output waste, serving measurement and production dates before stock posting.';

COMMIT;
