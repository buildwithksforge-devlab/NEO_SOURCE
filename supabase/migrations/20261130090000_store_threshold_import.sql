BEGIN;

CREATE TABLE public.stock_location_thresholds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  location_id uuid NOT NULL REFERENCES public.stock_locations(id),
  stock_item_id uuid NOT NULL REFERENCES public.stock_items(id),
  min_level numeric, max_level numeric, par_level numeric, reorder_point numeric,
  reorder_quantity numeric, lead_time_days integer, minimum_order_quantity numeric, pack_size numeric,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  UNIQUE (location_id,stock_item_id),
  CHECK (min_level IS NULL OR (min_level >= 0 AND min_level::text NOT IN ('NaN','Infinity','-Infinity'))),
  CHECK (max_level IS NULL OR (max_level >= 0 AND max_level::text NOT IN ('NaN','Infinity','-Infinity'))),
  CHECK (par_level IS NULL OR (par_level >= 0 AND par_level::text NOT IN ('NaN','Infinity','-Infinity'))),
  CHECK (reorder_point IS NULL OR (reorder_point >= 0 AND reorder_point::text NOT IN ('NaN','Infinity','-Infinity'))),
  CHECK (reorder_quantity IS NULL OR (reorder_quantity >= 0 AND reorder_quantity::text NOT IN ('NaN','Infinity','-Infinity'))),
  CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
  CHECK (minimum_order_quantity IS NULL OR (minimum_order_quantity >= 0 AND minimum_order_quantity::text NOT IN ('NaN','Infinity','-Infinity'))),
  CHECK (pack_size IS NULL OR (pack_size > 0 AND pack_size::text NOT IN ('NaN','Infinity','-Infinity')))
);
ALTER TABLE public.stock_location_thresholds ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.stock_location_thresholds TO authenticated;
CREATE POLICY stock_location_thresholds_read ON public.stock_location_thresholds FOR SELECT TO authenticated
USING (organization_id=public.current_org_id() AND public.neo_branch_in_scope(branch_id) IS TRUE
       AND public.can_read_stock() IS TRUE);


CREATE OR REPLACE FUNCTION public.neo_run_inventory_onboarding(_batch uuid, _after integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
DECLARE
  b public.data_migration_batches;
  r public.data_migration_rows;
  item public.stock_items;
  store public.stock_locations;
  fields jsonb;
  amount numeric;
  cost numeric;
  base_amount numeric;
  previous_balance numeric;
  previous_opening numeric;
  lot text;
  expiry date;
  min_value numeric;
  max_value numeric;
  par_value numeric;
  reorder_value numeric;
  reorder_quantity numeric;
  record_id uuid;
  next_row integer := greatest(coalesce(_after,0),0);
  imported_count integer;
  failed_count integer;
  remaining_count integer;
  more boolean;
BEGIN
  SELECT * INTO b FROM public.data_migration_batches
  WHERE id = _batch AND organization_id = public.current_org_id() FOR UPDATE;
  IF NOT FOUND OR auth.uid() IS NULL OR b.branch_id IS NULL OR b.reversed_at IS NOT NULL
     OR public.current_access_scope() IS NULL OR public.current_access_scope() = 'technical'
     OR public.neo_branch_in_scope(b.branch_id) IS NOT TRUE
     OR public.has_permission('migration','edit') IS NOT TRUE
     OR (b.data_type = 'opening_stock' AND public.has_permission('inventory','stock.manage') IS NOT TRUE)
     OR (b.data_type = 'stock_thresholds' AND public.has_permission('inventory','items.manage') IS NOT TRUE)
     OR b.data_type NOT IN ('opening_stock','stock_thresholds')
     OR b.stage NOT IN ('ready','importing','failed','completed_with_exceptions','completed')
  THEN
    RAISE EXCEPTION 'Inventory import is unavailable or permission was denied' USING ERRCODE='42501';
  END IF;
  IF b.row_count IS DISTINCT FROM (
    SELECT count(*) FROM public.data_migration_rows
    WHERE batch_id = b.id AND organization_id = b.organization_id
  ) THEN
    RAISE EXCEPTION 'Inventory import staging is incomplete';
  END IF;

  FOR r IN
    SELECT * FROM public.data_migration_rows
    WHERE batch_id = b.id AND organization_id = b.organization_id
      AND row_number > next_row AND imported_at IS NULL AND action = 'create'
    ORDER BY row_number LIMIT 100 FOR UPDATE
  LOOP
    next_row := r.row_number;
    BEGIN
      fields := r.normalized_values;
      SELECT * INTO STRICT item FROM public.stock_items
      WHERE id = (fields->'_resolved'->>'stock_item')::uuid AND organization_id = b.organization_id
        AND (branch_id IS NULL OR branch_id = b.branch_id) AND active IS TRUE FOR UPDATE;

      IF b.data_type = 'opening_stock' THEN
        SELECT * INTO STRICT store FROM public.stock_locations
        WHERE id = (fields->'_resolved'->>'store')::uuid AND organization_id = b.organization_id
          AND branch_id = b.branch_id AND active IS TRUE;
        amount := (fields->>'quantity')::numeric;
        cost := (fields->>'unit_cost')::numeric;
        lot := nullif(btrim(fields->>'batch_number'),'');
        expiry := nullif(fields->>'expiry_date','')::date;
        IF amount IS NULL OR amount <= 0 OR amount::text IN ('NaN','Infinity','-Infinity')
           OR cost IS NULL OR cost < 0 OR cost::text IN ('NaN','Infinity','-Infinity')
           OR nullif(btrim(fields->>'unit'),'') IS NULL
           OR (item.track_batches IS TRUE AND lot IS NULL)
           OR (item.track_expiry IS TRUE AND expiry IS NULL)
        THEN
          RAISE EXCEPTION 'Opening stock needs a positive quantity, unit, finite cost and required lot or expiry evidence';
        END IF;
        IF EXISTS (
          SELECT 1 FROM public.stock_movements m
          WHERE m.organization_id = b.organization_id AND m.stock_item_id = item.id AND m.location_id = store.id
            AND (m.movement_type IS DISTINCT FROM 'opening'
                 OR m.reference_type IS DISTINCT FROM 'onboarding-opening-stock'
                 OR m.reference_id IS DISTINCT FROM b.id)
        ) OR EXISTS (
          SELECT 1 FROM public.stock_movements m
          LEFT JOIN public.stock_batches l ON l.id = m.batch_id AND l.organization_id = b.organization_id
          WHERE m.organization_id = b.organization_id AND m.stock_item_id = item.id AND m.location_id = store.id
            AND m.reference_id = b.id AND m.reference_type = 'onboarding-opening-stock'
            AND l.batch_number IS NOT DISTINCT FROM lot AND l.expiry_date IS NOT DISTINCT FROM expiry
        ) THEN
          RAISE EXCEPTION 'Opening stock already exists or the item has movements in this store';
        END IF;

        SELECT coalesce(l.quantity_on_hand,0),coalesce(l.opening_balance,0)
        INTO previous_balance,previous_opening
        FROM public.stock_levels l
        WHERE l.organization_id = b.organization_id AND l.stock_item_id = item.id
          AND l.location_id = store.id
        FOR UPDATE;
        previous_balance := coalesce(previous_balance,0);
        previous_opening := coalesce(previous_opening,0);
        IF previous_balance IS DISTINCT FROM previous_opening
           OR previous_balance IS DISTINCT FROM (
             SELECT coalesce(sum(m.quantity),0) FROM public.stock_movements m
             WHERE m.organization_id=b.organization_id AND m.stock_item_id=item.id
               AND m.location_id=store.id AND m.reference_id=b.id
               AND m.reference_type='onboarding-opening-stock' AND m.movement_type='opening'
           )
        THEN
          RAISE EXCEPTION 'Existing stock balances require reconciliation before import';
        END IF;
        base_amount := public.inventory_convert_strict(amount,fields->>'unit',item.base_unit);
        record_id := public.neo_opening_stock_movement(
          item.id,store.id,amount,fields->>'unit','opening',
          cost / public.inventory_convert_strict(1,fields->>'unit',item.base_unit),
          'onboarding-opening-stock',b.id,'Approved opening stock import',
          'opening-import:' || r.id::text,lot,expiry
        );
        IF NOT EXISTS (
          SELECT 1 FROM public.stock_movements m
          WHERE m.id = record_id AND m.organization_id = b.organization_id AND m.branch_id = b.branch_id
            AND m.stock_item_id = item.id AND m.location_id = store.id AND m.movement_type = 'opening'
            AND m.reference_type = 'onboarding-opening-stock' AND m.reference_id = b.id
            AND m.quantity = base_amount AND m.unit = item.base_unit
            AND abs(m.value - amount * cost) < 0.00000001
            AND EXISTS (
              SELECT 1 FROM public.stock_levels l
              WHERE l.organization_id = b.organization_id AND l.stock_item_id = item.id
                AND l.location_id = store.id
                AND l.quantity_on_hand = previous_balance + base_amount
                AND l.opening_balance = previous_opening + base_amount
            )
            AND (round(m.value,2) = 0 OR EXISTS (
              SELECT 1 FROM public.journal_entries j
              WHERE j.organization_id = b.organization_id AND j.branch_id = b.branch_id
                AND j.source_document_id = m.id AND j.source_document_type = 'stock_movement:accrual'
                AND j.status = 'posted' AND j.total_debit = round(m.value,2)
                AND j.total_credit = round(m.value,2)
            ))
        ) THEN
          RAISE EXCEPTION 'Opening stock movement and accounting did not reconcile';
        END IF;
      ELSE
        IF EXISTS (
          SELECT 1 FROM public.data_migration_rows imported
          WHERE imported.batch_id = b.id AND imported.organization_id = b.organization_id
            AND imported.imported_at IS NOT NULL
            AND imported.normalized_values->'_resolved'->>'stock_item' = item.id::text
            AND imported.normalized_values->'_resolved'->>'store'
                IS NOT DISTINCT FROM fields->'_resolved'->>'store'
        ) THEN
          RAISE EXCEPTION 'This stock item already has a threshold row in the import';
        END IF;
        min_value := (fields->>'min_level')::numeric;
        max_value := (fields->>'max_level')::numeric;
        par_value := (fields->>'par_level')::numeric;
        reorder_value := (fields->>'reorder_point')::numeric;
        reorder_quantity := nullif(fields->>'reorder_quantity','')::numeric;
        IF EXISTS (
          SELECT 1 FROM unnest(ARRAY[min_value,max_value,par_value,reorder_value]) value
          WHERE value IS NULL OR value < 0 OR value::text IN ('NaN','Infinity','-Infinity')
        ) OR reorder_quantity < 0 OR reorder_quantity::text IN ('NaN','Infinity','-Infinity')
          OR NOT (min_value <= reorder_value AND reorder_value <= par_value AND par_value <= max_value)
        THEN
          RAISE EXCEPTION 'Thresholds must satisfy 0 ≤ minimum ≤ reorder point ≤ PAR ≤ maximum';
        END IF;
        IF nullif(fields->'_resolved'->>'store','') IS NOT NULL THEN
          SELECT * INTO STRICT store FROM public.stock_locations
          WHERE id=(fields->'_resolved'->>'store')::uuid AND organization_id=b.organization_id
            AND branch_id=b.branch_id AND active IS TRUE;
          IF nullif(fields->>'base_unit','') IS NOT NULL AND fields->>'base_unit' IS DISTINCT FROM item.base_unit THEN
            RAISE EXCEPTION 'Threshold base unit differs from the stock item';
          END IF;
          INSERT INTO public.stock_location_thresholds (
            organization_id,branch_id,location_id,stock_item_id,min_level,max_level,par_level,
            reorder_point,reorder_quantity,lead_time_days,minimum_order_quantity,pack_size,updated_by
          ) VALUES (
            b.organization_id,b.branch_id,store.id,item.id,min_value,max_value,par_value,reorder_value,
            reorder_quantity,nullif(fields->>'lead_time_days','')::integer,
            nullif(fields->>'minimum_order_quantity','')::numeric,nullif(fields->>'pack_size','')::numeric,auth.uid()
          ) ON CONFLICT (location_id,stock_item_id) DO UPDATE SET
            min_level=EXCLUDED.min_level,max_level=EXCLUDED.max_level,par_level=EXCLUDED.par_level,
            reorder_point=EXCLUDED.reorder_point,reorder_quantity=EXCLUDED.reorder_quantity,
            lead_time_days=EXCLUDED.lead_time_days,minimum_order_quantity=EXCLUDED.minimum_order_quantity,
            pack_size=EXCLUDED.pack_size,updated_at=now(),updated_by=EXCLUDED.updated_by
          WHERE stock_location_thresholds.organization_id=EXCLUDED.organization_id
            AND stock_location_thresholds.branch_id=EXCLUDED.branch_id
          RETURNING id INTO STRICT record_id;
        ELSE
        INSERT INTO public.stock_branch_thresholds (
          organization_id,branch_id,stock_item_id,min_level,max_level,par_level,reorder_point,reorder_quantity,updated_by
        ) VALUES (
          b.organization_id,b.branch_id,item.id,min_value,max_value,par_value,reorder_value,reorder_quantity,auth.uid()
        )
        ON CONFLICT (branch_id,stock_item_id) DO UPDATE SET min_level = EXCLUDED.min_level,
          max_level = EXCLUDED.max_level,par_level = EXCLUDED.par_level,reorder_point = EXCLUDED.reorder_point,
          reorder_quantity = coalesce(EXCLUDED.reorder_quantity,stock_branch_thresholds.reorder_quantity),
          updated_by = EXCLUDED.updated_by
        WHERE stock_branch_thresholds.organization_id = EXCLUDED.organization_id
        RETURNING id INTO STRICT record_id;
        END IF;
        PERFORM public.neo_evaluate_low_stock(b.organization_id,b.branch_id,item.id,'threshold-import',r.id);
      END IF;

      UPDATE public.data_migration_rows SET imported_record_id = record_id, imported_at = now(),
        status = 'imported', severity = NULL, error_message = NULL WHERE id = r.id;
    EXCEPTION WHEN OTHERS THEN
      UPDATE public.data_migration_rows SET status = 'failed',severity = 'blocker',
        error_message = left(SQLERRM,1000) WHERE id = r.id;
    END;
  END LOOP;

  SELECT count(*) FILTER (WHERE imported_at IS NOT NULL),
         count(*) FILTER (WHERE status = 'failed' AND imported_at IS NULL),
         count(*) FILTER (WHERE imported_at IS NULL AND action = 'create'),
         coalesce(bool_or(imported_at IS NULL AND action = 'create' AND row_number > next_row),false)
  INTO imported_count,failed_count,remaining_count,more
  FROM public.data_migration_rows WHERE batch_id = b.id AND organization_id = b.organization_id;
  UPDATE public.data_migration_batches SET
    stage = CASE WHEN more THEN 'importing' WHEN remaining_count = 0 THEN 'completed'
                 WHEN imported_count > 0 THEN 'completed_with_exceptions' ELSE 'failed' END,
    status = CASE WHEN more THEN 'importing' WHEN remaining_count = 0 OR imported_count > 0
                  THEN 'imported' ELSE 'failed' END,
    imported_rows = imported_count, failed_rows = failed_count, processed_rows = imported_count + failed_count,
    import_summary = jsonb_build_object('imported',imported_count,'failed',failed_count,'remaining',remaining_count)
  WHERE id = b.id;

  RETURN jsonb_build_object('imported',imported_count,'failed',failed_count,'remaining',remaining_count,
                            'next_row',next_row,'more',more);
END;
$function$;

COMMIT;
