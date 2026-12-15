BEGIN;

-- Revalidate opening-stock rows against the live property before preview is
-- declared ready and again immediately before each post/retry. This function
-- is read-only; posting continues through neo_run_inventory_onboarding.
CREATE OR REPLACE FUNCTION public.neo_inventory_import_preflight(_batch uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  b public.data_migration_batches;
  r public.data_migration_rows;
  f jsonb;
  item public.stock_items;
  store public.stock_locations;
  qty numeric;
  cost numeric;
  lot text;
  expiry date;
  blockers jsonb := '[]'::jsonb;
  checked integer := 0;
  resolved_item uuid;
  resolved_store uuid;
  current_qty numeric;
  opening_qty numeric;
  converted numeric;
  problem text;
BEGIN
  SELECT * INTO b FROM public.data_migration_batches
  WHERE id = _batch AND organization_id = public.current_org_id();
  IF NOT FOUND OR auth.uid() IS NULL OR b.branch_id IS NULL
     OR b.reversed_at IS NOT NULL
     OR public.neo_branch_in_scope(b.branch_id) IS NOT TRUE
     OR public.has_permission('migration','edit') IS NOT TRUE
     OR public.has_permission('inventory','stock.manage') IS NOT TRUE
     OR b.data_type <> 'opening_stock'
     OR b.stage NOT IN ('ready','importing','failed','completed_with_exceptions','completed','prepared') THEN
    RAISE EXCEPTION 'Opening stock preflight is unavailable or permission was denied' USING ERRCODE='42501';
  END IF;
  IF b.row_count IS DISTINCT FROM (
    SELECT count(*) FROM public.data_migration_rows
    WHERE batch_id=b.id AND organization_id=b.organization_id
  ) THEN
    RAISE EXCEPTION 'Opening stock staging is incomplete';
  END IF;

  FOR r IN
    SELECT * FROM public.data_migration_rows
    WHERE batch_id=b.id AND organization_id=b.organization_id
      AND imported_at IS NULL AND action='create'
    ORDER BY row_number
  LOOP
    checked := checked + 1;
    f := r.normalized_values;
    problem := NULL;
    BEGIN
      resolved_item := nullif(f->'_resolved'->>'stock_item','')::uuid;
      resolved_store := nullif(f->'_resolved'->>'store','')::uuid;
      IF resolved_item IS NULL OR resolved_store IS NULL THEN
        problem := 'Resolve the stock item and destination store before posting';
      ELSE
        SELECT * INTO item FROM public.stock_items
        WHERE id=resolved_item AND organization_id=b.organization_id
          AND (branch_id IS NULL OR branch_id=b.branch_id) AND active IS TRUE;
        IF NOT FOUND THEN problem := 'The resolved stock item is no longer active in this property'; END IF;
        SELECT * INTO store FROM public.stock_locations
        WHERE id=resolved_store AND organization_id=b.organization_id
          AND branch_id=b.branch_id AND active IS TRUE;
        IF NOT FOUND AND problem IS NULL THEN problem := 'The resolved store is no longer active in this property'; END IF;
      END IF;

      IF problem IS NULL THEN
        qty := nullif(f->>'quantity','')::numeric;
        cost := nullif(f->>'unit_cost','')::numeric;
        lot := nullif(btrim(f->>'batch_number'),'');
        expiry := nullif(f->>'expiry_date','')::date;
        IF qty IS NULL OR qty <= 0 OR qty::text IN ('NaN','Infinity','-Infinity') THEN
          problem := 'Opening quantity must be a finite value greater than zero';
        ELSIF cost IS NULL OR cost < 0 OR cost::text IN ('NaN','Infinity','-Infinity') THEN
          problem := 'Unit cost must be finite and zero or greater';
        ELSIF nullif(btrim(f->>'unit'),'') IS NULL THEN
          problem := 'A stock unit is required';
        ELSIF item.track_batches IS TRUE AND lot IS NULL THEN
          problem := 'This item requires a physical lot number';
        ELSIF item.track_expiry IS TRUE AND expiry IS NULL THEN
          problem := 'This item requires a verified expiry date';
        ELSE
          converted := public.inventory_convert_strict(qty,f->>'unit',item.base_unit);
          IF converted IS NULL OR converted <= 0 OR converted::text IN ('NaN','Infinity','-Infinity') THEN
            problem := 'The selected unit cannot be converted to the item base unit';
          END IF;
        END IF;
      END IF;

      IF problem IS NULL AND (
        EXISTS (SELECT 1 FROM public.stock_movements m
          WHERE m.organization_id=b.organization_id AND m.stock_item_id=item.id AND m.location_id=store.id
            AND (m.movement_type IS DISTINCT FROM 'opening'
              OR m.reference_type IS DISTINCT FROM 'onboarding-opening-stock'
              OR m.reference_id IS DISTINCT FROM b.id))
        OR EXISTS (SELECT 1 FROM public.stock_movements m
          LEFT JOIN public.stock_batches sb ON sb.id=m.batch_id AND sb.organization_id=b.organization_id
          WHERE m.organization_id=b.organization_id AND m.stock_item_id=item.id AND m.location_id=store.id
            AND m.reference_id=b.id AND m.reference_type='onboarding-opening-stock'
            AND sb.batch_number IS NOT DISTINCT FROM lot AND sb.expiry_date IS NOT DISTINCT FROM expiry)
      ) THEN
        problem := 'This item/store already has stock activity or the same opening lot; reconcile before importing';
      END IF;

      IF problem IS NULL THEN
        SELECT coalesce(sl.quantity_on_hand,0),coalesce(sl.opening_balance,0)
          INTO current_qty,opening_qty FROM public.stock_levels sl
          WHERE sl.organization_id=b.organization_id AND sl.stock_item_id=item.id AND sl.location_id=store.id;
        current_qty := coalesce(current_qty,0);
        opening_qty := coalesce(opening_qty,0);
        IF current_qty IS DISTINCT FROM opening_qty THEN
          problem := 'Live balance differs from opening baseline; resolve later movements before importing';
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      problem := left(SQLERRM,500);
    END;
    IF problem IS NOT NULL THEN
      blockers := blockers || jsonb_build_array(jsonb_build_object(
        'row_number',r.row_number,'row_id',r.id,'message',problem));
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok',jsonb_array_length(blockers)=0,'batch_id',b.id,
    'checked',checked,'blocker_count',jsonb_array_length(blockers),'blockers',blockers,
    'checked_at',clock_timestamp(),'read_only',true);
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_inventory_import_preflight(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_inventory_import_preflight(uuid) TO authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.owner_stock_correction_attempts (
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  attempt_id uuid NOT NULL,
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE RESTRICT,
  stock_item_id uuid NOT NULL REFERENCES public.stock_items(id) ON DELETE RESTRICT,
  location_id uuid NOT NULL REFERENCES public.stock_locations(id) ON DELETE RESTRICT,
  reason text NOT NULL,
  result jsonb NOT NULL,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,attempt_id)
);
ALTER TABLE public.owner_stock_correction_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.owner_stock_correction_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.owner_stock_correction_attempts TO service_role;

-- Direct physical count entry for the exact Owner role only. This writes an
-- idempotent stock-take movement, never stock_levels directly. Batch/expiry
-- tracked goods must continue through lot-aware count/receiving workflows.
CREATE OR REPLACE FUNCTION public.neo_owner_stock_correct(
  _location uuid, _item uuid, _counted numeric, _unit text, _reason text, _attempt uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_org uuid := public.current_org_id();
  loc public.stock_locations;
  item public.stock_items;
  level_row public.stock_levels;
  before_qty numeric;
  counted_base numeric;
  delta numeric;
  unit_cost numeric;
  correction_value numeric;
  policy public.procurement_matching_policies;
  journal_id uuid;
  movement uuid;
  attempt_result jsonb;
  prior_result jsonb;
  prior public.stock_movements;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR _attempt IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.user_roles ur
       JOIN public.roles ro ON ro.id=ur.role_id AND ro.organization_id=v_org AND ro.active IS TRUE
       WHERE ur.user_id=auth.uid() AND ur.organization_id=v_org
         AND lower(btrim(ro.name))='owner'
     ) THEN
    RAISE EXCEPTION 'This physical stock correction is restricted to the Owner role' USING ERRCODE='42501';
  END IF;
  IF _counted IS NULL OR _counted < 0 OR _counted::text IN ('NaN','Infinity','-Infinity')
     OR nullif(btrim(_unit),'') IS NULL OR length(btrim(coalesce(_reason,''))) < 10 THEN
    RAISE EXCEPTION 'Enter a finite nonnegative count, unit, and a reason of at least 10 characters' USING ERRCODE='22023';
  END IF;
  SELECT * INTO loc FROM public.stock_locations
    WHERE id=_location AND organization_id=v_org AND active IS TRUE FOR UPDATE;
  IF NOT FOUND OR loc.branch_id IS NULL OR public.neo_branch_in_scope(loc.branch_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Store is outside the Owner current property scope' USING ERRCODE='42501';
  END IF;
  SELECT * INTO item FROM public.stock_items
    WHERE id=_item AND organization_id=v_org AND active IS TRUE
      AND (branch_id IS NULL OR branch_id=loc.branch_id) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stock item is inactive or outside this property' USING ERRCODE='42501'; END IF;
  IF item.track_batches IS TRUE OR item.track_expiry IS TRUE THEN
    RAISE EXCEPTION 'Lot or expiry tracked items require a batch-aware correction with verified lot evidence';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text||':owner-stock-correction:'||_attempt::text,0));
  SELECT a.result INTO prior_result FROM public.owner_stock_correction_attempts a
   WHERE a.organization_id=v_org AND a.attempt_id=_attempt;
  IF FOUND THEN
    IF NOT EXISTS (SELECT 1 FROM public.owner_stock_correction_attempts a
      WHERE a.organization_id=v_org AND a.attempt_id=_attempt AND a.stock_item_id=_item
        AND a.location_id=_location AND a.reason=btrim(_reason)) THEN
      RAISE EXCEPTION 'Correction attempt key is already bound to different stock work';
    END IF;
    RETURN prior_result||jsonb_build_object('replayed',true);
  END IF;
  SELECT * INTO prior FROM public.stock_movements
   WHERE organization_id=v_org AND idempotency_key='owner-stock-correction:'||_attempt::text;
  IF FOUND THEN
    IF prior.stock_item_id IS DISTINCT FROM _item OR prior.location_id IS DISTINCT FROM _location
       OR prior.reason IS DISTINCT FROM btrim(_reason) THEN
      RAISE EXCEPTION 'Correction attempt key is already bound to different stock work';
    END IF;
    attempt_result := jsonb_build_object('ok',true,'movement_id',prior.id,
      'before_quantity',prior.balance_after-prior.quantity,'counted_quantity',prior.balance_after,
      'delta',prior.quantity,'unit',prior.unit,'value',abs(prior.value));
    INSERT INTO public.owner_stock_correction_attempts(organization_id,attempt_id,branch_id,stock_item_id,location_id,reason,result,created_by)
      VALUES(v_org,_attempt,loc.branch_id,_item,_location,btrim(_reason),attempt_result,auth.uid());
    RETURN attempt_result||jsonb_build_object('replayed',true);
  END IF;

  INSERT INTO public.stock_levels(organization_id,stock_item_id,location_id,quantity_on_hand)
  VALUES(v_org,_item,_location,0) ON CONFLICT(stock_item_id,location_id) DO NOTHING;
  SELECT * INTO level_row FROM public.stock_levels
   WHERE organization_id=v_org AND stock_item_id=_item AND location_id=_location FOR UPDATE;
  IF NOT FOUND OR level_row.quantity_on_hand IS NULL
     OR level_row.quantity_on_hand::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Current stock balance requires reconciliation before correction';
  END IF;
  before_qty := level_row.quantity_on_hand;
  counted_base := public.inventory_convert_strict(_counted,_unit,item.base_unit);
  IF counted_base IS NULL OR counted_base < 0 OR counted_base::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Counted quantity cannot be safely converted to the item base unit';
  END IF;
  unit_cost := coalesce(item.average_cost,item.last_cost);
  IF unit_cost IS NULL OR unit_cost < 0 OR unit_cost::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Item cost is missing or invalid; reconcile its cost before correcting valued stock';
  END IF;
  delta := counted_base-before_qty;
  IF delta=0 THEN
    attempt_result := jsonb_build_object('ok',true,'no_change',true,'before_quantity',before_qty,
      'counted_quantity',counted_base,'unit',item.base_unit,'movement_id',NULL,'value',0,'journal_id',NULL);
    INSERT INTO public.owner_stock_correction_attempts(organization_id,attempt_id,branch_id,stock_item_id,location_id,reason,result,created_by)
      VALUES(v_org,_attempt,loc.branch_id,_item,_location,btrim(_reason),attempt_result,auth.uid());
    INSERT INTO public.audit_logs(organization_id,branch_id,user_id,user_name,action,module,record_id,
      previous_value,new_value,reason,permission_used)
    VALUES(v_org,loc.branch_id,auth.uid(),'Owner','inventory.owner_count_confirmed','inventory',_attempt::text,
      jsonb_build_object('quantity',before_qty,'unit',item.base_unit),
      jsonb_build_object('quantity',counted_base,'unit',item.base_unit,'movement_id',NULL),
      btrim(_reason),'owner.physical_count');
    RETURN attempt_result;
  END IF;

  movement := public.inventory_apply_movement(_item,_location,delta,item.base_unit,'stock-take',unit_cost,
    'owner_physical_count',_attempt,btrim(_reason),'owner-stock-correction:'||_attempt::text,NULL,NULL);
  SELECT * INTO level_row FROM public.stock_levels
   WHERE organization_id=v_org AND stock_item_id=_item AND location_id=_location;
  IF level_row.quantity_on_hand IS DISTINCT FROM counted_base THEN
    RAISE EXCEPTION 'Corrected balance did not reconcile to the physical count';
  END IF;
  correction_value := round(abs(delta)*unit_cost,2);
  IF correction_value > 0 THEN
    policy := public.neo_matching_policy(v_org,loc.branch_id);
    PERFORM public.neo_finance_ensure_account(v_org,policy.inventory_account_code,'Inventory','asset','Inventory');
    PERFORM public.neo_finance_ensure_account(v_org,policy.cost_of_sales_account_code,'Cost of Sales — Stock Count Corrections','cost_of_sales','Cost of Sales');
    journal_id := (public.neo_gl_post(v_org,loc.branch_id,'inventory','owner_stock_correction',movement,
      'physical_count',public.neo_local_today(loc.branch_id),
      public.neo_fact_currency(v_org,loc.branch_id),'Owner physical stock count correction',
      CASE WHEN delta > 0 THEN jsonb_build_array(
        jsonb_build_object('code',policy.inventory_account_code,'debit',correction_value,'description','Physical count increase'),
        jsonb_build_object('code',policy.cost_of_sales_account_code,'credit',correction_value,'description','Physical count increase'))
      ELSE jsonb_build_array(
        jsonb_build_object('code',policy.cost_of_sales_account_code,'debit',correction_value,'description','Physical count decrease'),
        jsonb_build_object('code',policy.inventory_account_code,'credit',correction_value,'description','Physical count decrease'))
      END)->>'journal_id')::uuid;
    IF journal_id IS NULL THEN RAISE EXCEPTION 'Finance did not confirm the stock correction journal'; END IF;
  END IF;
  INSERT INTO public.audit_logs(organization_id,branch_id,user_id,user_name,action,module,record_id,
    previous_value,new_value,reason,permission_used)
  VALUES(v_org,loc.branch_id,auth.uid(),'Owner','inventory.owner_stock_corrected','inventory',movement::text,
    jsonb_build_object('quantity',before_qty,'unit',item.base_unit),
    jsonb_build_object('quantity',counted_base,'unit',item.base_unit,'delta',delta,'movement_id',movement,'journal_id',journal_id),
    btrim(_reason),'owner.physical_count');
  attempt_result := jsonb_build_object('ok',true,'movement_id',movement,'before_quantity',before_qty,
    'counted_quantity',counted_base,'delta',delta,'unit',item.base_unit,'value',correction_value,'journal_id',journal_id);
  INSERT INTO public.owner_stock_correction_attempts(organization_id,attempt_id,branch_id,stock_item_id,location_id,reason,result,created_by)
    VALUES(v_org,_attempt,loc.branch_id,_item,_location,btrim(_reason),attempt_result,auth.uid());
  RETURN attempt_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_owner_stock_correct(uuid,uuid,numeric,text,text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_owner_stock_correct(uuid,uuid,numeric,text,text,uuid) TO authenticated, service_role;

COMMIT;
