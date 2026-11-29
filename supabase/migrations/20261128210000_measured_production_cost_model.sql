-- NEØ Phase 01D measured-production and actual-cost foundation.
-- Forward-only schema. No historical batches, movements or journals changed.

BEGIN;

ALTER TABLE public.production_batches
  ADD COLUMN IF NOT EXISTS recipe_version_snapshot integer,
  ADD COLUMN IF NOT EXISTS expected_yield_quantity numeric,
  ADD COLUMN IF NOT EXISTS expected_yield_unit text,
  ADD COLUMN IF NOT EXISTS saleable_quantity numeric,
  ADD COLUMN IF NOT EXISTS actual_input_cost numeric,
  ADD COLUMN IF NOT EXISTS input_waste_cost numeric,
  ADD COLUMN IF NOT EXISTS output_waste_cost numeric,
  ADD COLUMN IF NOT EXISTS finished_inventory_cost numeric,
  ADD COLUMN IF NOT EXISTS actual_unit_cost numeric,
  ADD COLUMN IF NOT EXISTS serving_quantity numeric,
  ADD COLUMN IF NOT EXISTS serving_unit text,
  ADD COLUMN IF NOT EXISTS available_servings numeric,
  ADD COLUMN IF NOT EXISTS measurement_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS production_finance_status text,
  ADD COLUMN IF NOT EXISTS production_finance_error text,
  ADD COLUMN IF NOT EXISTS reversed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reversed_by uuid
    REFERENCES public.profiles(id) ON DELETE SET NULL;

DO $constraints$
BEGIN
  ALTER TABLE public.production_batches
    ADD CONSTRAINT production_batches_saleable_quantity_chk
    CHECK (
      saleable_quantity IS NULL
      OR (
        saleable_quantity >= 0
        AND saleable_quantity::text NOT IN ('NaN','Infinity','-Infinity')
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$constraints$;

DO $constraints$
BEGIN
  ALTER TABLE public.production_batches
    ADD CONSTRAINT production_batches_actual_cost_chk
    CHECK (
      (actual_input_cost IS NULL OR actual_input_cost >= 0)
      AND (input_waste_cost IS NULL OR input_waste_cost >= 0)
      AND (output_waste_cost IS NULL OR output_waste_cost >= 0)
      AND (finished_inventory_cost IS NULL OR finished_inventory_cost >= 0)
      AND (actual_unit_cost IS NULL OR actual_unit_cost >= 0)
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$constraints$;

DO $constraints$
BEGIN
  ALTER TABLE public.production_batches
    ADD CONSTRAINT production_batches_serving_chk
    CHECK (
      serving_quantity IS NULL
      OR (
        serving_quantity > 0
        AND serving_quantity::text NOT IN ('NaN','Infinity','-Infinity')
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$constraints$;

CREATE TABLE public.production_batch_input_measurements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  organization_id uuid NOT NULL
    REFERENCES public.organizations(id) ON DELETE CASCADE,

  branch_id uuid
    REFERENCES public.branches(id) ON DELETE CASCADE,

  batch_id uuid NOT NULL
    REFERENCES public.production_batches(id) ON DELETE RESTRICT,

  recipe_id uuid NOT NULL
    REFERENCES public.recipes(id) ON DELETE RESTRICT,

  recipe_version integer NOT NULL,

  stock_item_id uuid NOT NULL
    REFERENCES public.stock_items(id) ON DELETE RESTRICT,

  expected_quantity numeric NOT NULL DEFAULT 0,
  issued_quantity numeric NOT NULL,
  unit text NOT NULL,
  input_waste_quantity numeric NOT NULL DEFAULT 0,
  usable_quantity numeric NOT NULL,

  unit_cost_snapshot numeric,
  total_cost numeric,
  waste_cost numeric,
  stock_movement_id uuid,

  recorded_by uuid
    REFERENCES public.profiles(id) ON DELETE SET NULL,

  recorded_at timestamptz NOT NULL DEFAULT now(),
  posted_at timestamptz,

  CONSTRAINT production_batch_input_quantity_chk CHECK (
    expected_quantity >= 0
    AND issued_quantity > 0
    AND input_waste_quantity >= 0
    AND input_waste_quantity <= issued_quantity
    AND usable_quantity = issued_quantity - input_waste_quantity
    AND issued_quantity::text NOT IN ('NaN','Infinity','-Infinity')
    AND input_waste_quantity::text NOT IN ('NaN','Infinity','-Infinity')
    AND usable_quantity::text NOT IN ('NaN','Infinity','-Infinity')
  ),

  CONSTRAINT production_batch_input_cost_chk CHECK (
    (unit_cost_snapshot IS NULL OR unit_cost_snapshot >= 0)
    AND (total_cost IS NULL OR total_cost >= 0)
    AND (waste_cost IS NULL OR waste_cost >= 0)
  ),

  CONSTRAINT production_batch_input_unit_chk CHECK (
    nullif(btrim(unit),'') IS NOT NULL
  ),

  UNIQUE (organization_id, batch_id, stock_item_id)
);

CREATE INDEX production_batch_input_batch_idx
  ON public.production_batch_input_measurements (
    organization_id,
    branch_id,
    batch_id
  );

CREATE TABLE public.production_batch_cost_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  organization_id uuid NOT NULL
    REFERENCES public.organizations(id) ON DELETE CASCADE,

  branch_id uuid
    REFERENCES public.branches(id) ON DELETE CASCADE,

  batch_id uuid NOT NULL UNIQUE
    REFERENCES public.production_batches(id) ON DELETE RESTRICT,

  recipe_id uuid NOT NULL
    REFERENCES public.recipes(id) ON DELETE RESTRICT,

  recipe_version integer NOT NULL,

  expected_output numeric NOT NULL,
  gross_output numeric NOT NULL,
  output_waste numeric NOT NULL,
  saleable_output numeric NOT NULL,
  output_unit text NOT NULL,

  input_cost numeric NOT NULL,
  input_waste_cost numeric NOT NULL,
  output_waste_cost numeric NOT NULL,
  finished_inventory_cost numeric NOT NULL,
  actual_cost_per_output_unit numeric NOT NULL,

  serving_quantity numeric,
  serving_unit text,
  available_servings numeric,
  actual_cost_per_serving numeric,

  yield_variance numeric NOT NULL,
  yield_percentage numeric NOT NULL,
  wastage_percentage numeric NOT NULL,

  source_snapshot jsonb NOT NULL,
  created_by uuid
    REFERENCES public.profiles(id) ON DELETE SET NULL,

  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT production_batch_snapshot_output_chk CHECK (
    expected_output > 0
    AND gross_output > 0
    AND output_waste >= 0
    AND output_waste <= gross_output
    AND saleable_output = gross_output - output_waste
    AND saleable_output > 0
  ),

  CONSTRAINT production_batch_snapshot_cost_chk CHECK (
    input_cost >= 0
    AND input_waste_cost >= 0
    AND output_waste_cost >= 0
    AND finished_inventory_cost >= 0
    AND actual_cost_per_output_unit >= 0
    AND (
      actual_cost_per_serving IS NULL
      OR actual_cost_per_serving >= 0
    )
  )
);

ALTER TABLE public.production_batch_input_measurements
  ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.production_batch_cost_snapshots
  ENABLE ROW LEVEL SECURITY;

GRANT SELECT
  ON public.production_batch_input_measurements,
     public.production_batch_cost_snapshots
  TO authenticated;

GRANT ALL
  ON public.production_batch_input_measurements,
     public.production_batch_cost_snapshots
  TO service_role;

CREATE POLICY production_batch_input_measurements_read
ON public.production_batch_input_measurements
FOR SELECT TO authenticated
USING (
  organization_id = public.current_org_id()
  AND (
    branch_id IS NULL
    OR public.neo_branch_in_scope(branch_id)
  )
);

CREATE POLICY production_batch_cost_snapshots_read
ON public.production_batch_cost_snapshots
FOR SELECT TO authenticated
USING (
  organization_id = public.current_org_id()
  AND (
    branch_id IS NULL
    OR public.neo_branch_in_scope(branch_id)
  )
);

CREATE OR REPLACE FUNCTION
public.neo_production_measurements_save(
  _batch uuid,
  _inputs jsonb,
  _serving_quantity numeric DEFAULT NULL,
  _serving_unit text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public,pg_temp
AS $function$
DECLARE
  v_batch public.production_batches;
  v_recipe public.recipes;
  v_line jsonb;
  v_stock uuid;
  v_quantity numeric;
  v_waste numeric;
  v_unit text;
  v_expected numeric;
  v_count integer := 0;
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
    RAISE EXCEPTION 'Production batch unavailable'
      USING ERRCODE='42501';
  END IF;

  IF NOT (
    public.has_permission('kitchen','production','edit')
    OR public.has_permission('kitchen','production.manage')
  ) THEN
    RAISE EXCEPTION 'Production measurement permission required'
      USING ERRCODE='42501';
  END IF;

  IF v_batch.posted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Posted production measurements are immutable'
      USING ERRCODE='23514';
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
     OR v_recipe.yield_quantity IS NULL
     OR v_recipe.yield_quantity <= 0
  THEN
    RAISE EXCEPTION 'An active recipe with a valid yield is required'
      USING ERRCODE='23514';
  END IF;

  IF jsonb_typeof(_inputs) IS DISTINCT FROM 'array'
     OR jsonb_array_length(_inputs) = 0
  THEN
    RAISE EXCEPTION 'Actual production inputs are required'
      USING ERRCODE='22023';
  END IF;

  IF _serving_quantity IS NOT NULL
     AND (
       _serving_quantity <= 0
       OR _serving_quantity::text IN (
         'NaN','Infinity','-Infinity'
       )
       OR nullif(btrim(coalesce(_serving_unit,'')),'') IS NULL
     )
  THEN
    RAISE EXCEPTION 'Serving quantity and unit are invalid'
      USING ERRCODE='22023';
  END IF;

  DELETE FROM public.production_batch_input_measurements
   WHERE organization_id = v_batch.organization_id
     AND batch_id = v_batch.id;

  FOR v_line IN
    SELECT value
      FROM jsonb_array_elements(_inputs)
  LOOP
    v_stock := nullif(v_line->>'stock_item_id','')::uuid;
    v_quantity := nullif(v_line->>'issued_quantity','')::numeric;
    v_waste := coalesce(
      nullif(v_line->>'input_waste_quantity','')::numeric,
      0
    );
    v_unit := btrim(coalesce(v_line->>'unit',''));

    IF v_stock IS NULL
       OR v_quantity IS NULL
       OR v_quantity <= 0
       OR v_waste < 0
       OR v_waste > v_quantity
       OR v_quantity::text IN ('NaN','Infinity','-Infinity')
       OR v_waste::text IN ('NaN','Infinity','-Infinity')
       OR v_unit = ''
    THEN
      RAISE EXCEPTION 'Each input requires an item, unit and valid quantities'
        USING ERRCODE='22023';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.stock_items s
       WHERE s.id = v_stock
         AND s.organization_id = v_batch.organization_id
         AND (
           s.branch_id IS NULL
           OR s.branch_id = v_batch.branch_id
         )
    ) THEN
      RAISE EXCEPTION 'Production input is outside this property'
        USING ERRCODE='23514';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.recipe_expand_to_stock(
          v_recipe.id,
          1,
          v_batch.branch_id
        ) expanded
       WHERE expanded.stock_item_id = v_stock
    ) THEN
      RAISE EXCEPTION 'Production input is not part of the approved recipe'
        USING ERRCODE='23514';
    END IF;

    SELECT coalesce(
             sum(
               public.inventory_convert_strict(
                 expanded.quantity,
                 expanded.unit,
                 v_unit
               )
             ),
             0
           )
      INTO v_expected
      FROM public.recipe_expand_to_stock(
        v_recipe.id,
        v_batch.planned_quantity / v_recipe.yield_quantity,
        v_batch.branch_id
      ) expanded
     WHERE expanded.stock_item_id = v_stock;

    INSERT INTO public.production_batch_input_measurements (
      organization_id,
      branch_id,
      batch_id,
      recipe_id,
      recipe_version,
      stock_item_id,
      expected_quantity,
      issued_quantity,
      unit,
      input_waste_quantity,
      usable_quantity,
      recorded_by
    )
    VALUES (
      v_batch.organization_id,
      v_batch.branch_id,
      v_batch.id,
      v_recipe.id,
      v_recipe.version,
      v_stock,
      coalesce(v_expected,0),
      v_quantity,
      v_unit,
      v_waste,
      v_quantity - v_waste,
      auth.uid()
    );

    v_count := v_count + 1;
  END LOOP;

  UPDATE public.production_batches
     SET serving_quantity = _serving_quantity,
         serving_unit = nullif(btrim(coalesce(_serving_unit,'')),''),
         recipe_version_snapshot = v_recipe.version,
         expected_yield_quantity = v_recipe.yield_quantity,
         expected_yield_unit = v_recipe.yield_unit,
         updated_at = now()
   WHERE id = v_batch.id;

  RETURN jsonb_build_object(
    'ok',true,
    'batch_id',v_batch.id,
    'recipe_id',v_recipe.id,
    'recipe_version',v_recipe.version,
    'input_lines',v_count,
    'serving_quantity',_serving_quantity,
    'serving_unit',_serving_unit
  );
END;
$function$;

REVOKE ALL ON FUNCTION
public.neo_production_measurements_save(uuid,jsonb,numeric,text)
FROM PUBLIC,anon;

GRANT EXECUTE ON FUNCTION
public.neo_production_measurements_save(uuid,jsonb,numeric,text)
TO authenticated;

COMMENT ON TABLE public.production_batch_input_measurements IS
'Immutable-at-post actual raw-material issue, usable quantity, input wastage and historical cost evidence for measured production.';

COMMENT ON TABLE public.production_batch_cost_snapshots IS
'Historical expected-versus-actual yield, wastage and unit/serving cost snapshot for a posted production batch.';


-- neo_measured_production_immutable_v1
-- Physical quantities and valuation evidence freeze at posting.
-- Consumption balances, finance outcomes and reversal references remain mutable.

CREATE OR REPLACE FUNCTION public.neo_production_batch_evidence_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public,pg_temp
AS $guard$
DECLARE
  mutable_fields text[] := ARRAY[
    'consumed_quantity','remaining_quantity','status','updated_at','notes',
    'production_finance_status','production_finance_error',
    'production_journal_id','production_finance_posted_at',
    'production_finance_attempt_count','reversed_at','reversed_by'
  ];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.posted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Posted production evidence is immutable' USING ERRCODE='23514';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.posted_at IS NOT NULL
     AND (to_jsonb(NEW)-mutable_fields)
         IS DISTINCT FROM (to_jsonb(OLD)-mutable_fields)
  THEN
    RAISE EXCEPTION 'Posted production evidence is immutable'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$guard$;

CREATE TRIGGER production_batches_evidence_immutable
BEFORE UPDATE OR DELETE ON public.production_batches
FOR EACH ROW
EXECUTE FUNCTION public.neo_production_batch_evidence_immutable();

CREATE OR REPLACE FUNCTION public.neo_production_input_evidence_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public,pg_temp
AS $guard$
DECLARE
  batch_reference uuid;
  parent_posted timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.batch_id IS DISTINCT FROM OLD.batch_id THEN
    RAISE EXCEPTION 'Production input evidence cannot move between batches'
      USING ERRCODE='23514';
  END IF;
  IF TG_OP <> 'INSERT' THEN
    IF OLD.posted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Posted production input evidence is immutable'
        USING ERRCODE='23514';
    END IF;
  END IF;

  IF TG_OP='DELETE' THEN
    batch_reference:=OLD.batch_id;
  ELSE
    batch_reference:=NEW.batch_id;
  END IF;

  SELECT posted_at INTO parent_posted
  FROM public.production_batches
  WHERE id=batch_reference
  FOR UPDATE;

  IF parent_posted IS NOT NULL THEN
    RAISE EXCEPTION 'Posted production input evidence is immutable'
      USING ERRCODE='23514';
  END IF;

  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$guard$;

CREATE TRIGGER production_inputs_evidence_immutable
BEFORE INSERT OR UPDATE OR DELETE
ON public.production_batch_input_measurements
FOR EACH ROW
EXECUTE FUNCTION public.neo_production_input_evidence_immutable();

CREATE OR REPLACE FUNCTION public.neo_production_snapshot_evidence_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public,pg_temp
AS $guard$
DECLARE
  parent_posted timestamptz;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Production cost snapshot is immutable'
      USING ERRCODE='23514';
  END IF;

  SELECT posted_at INTO parent_posted
  FROM public.production_batches
  WHERE id=NEW.batch_id
  FOR UPDATE;

  IF parent_posted IS NOT NULL THEN
    RAISE EXCEPTION 'Posted production cost snapshot is immutable'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$guard$;

CREATE TRIGGER production_snapshots_evidence_immutable
BEFORE INSERT OR UPDATE OR DELETE
ON public.production_batch_cost_snapshots
FOR EACH ROW
EXECUTE FUNCTION public.neo_production_snapshot_evidence_immutable();

COMMIT;
