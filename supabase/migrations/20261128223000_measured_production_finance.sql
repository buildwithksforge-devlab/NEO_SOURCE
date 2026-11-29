-- NEØ Phase 01D measured-production Finance integration.
--
-- Production journal:
--   Dr Finished Inventory
--   Dr Production Waste Expense
--      Cr Raw Material Inventory
--
-- Sale journal remains:
--   Dr Cost of Sales
--      Cr Finished Inventory
--
-- No historical production batches or journals are backfilled.

BEGIN;

ALTER TABLE public.procurement_matching_policies
  ADD COLUMN IF NOT EXISTS
    production_waste_account_code text NOT NULL DEFAULT '5090';

ALTER TABLE public.production_batches
  ADD COLUMN IF NOT EXISTS production_journal_id uuid
    REFERENCES public.journal_entries(id),
  ADD COLUMN IF NOT EXISTS production_finance_posted_at timestamptz,
  ADD COLUMN IF NOT EXISTS production_finance_attempt_count integer
    NOT NULL DEFAULT 0;

DO $constraints$
BEGIN
  ALTER TABLE public.production_batches
    ADD CONSTRAINT production_batches_finance_status_chk
    CHECK (
      production_finance_status IS NULL
      OR production_finance_status IN (
        'pending',
        'posted',
        'zero-value',
        'failed',
        'reversed'
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$constraints$;

DO $constraints$
BEGIN
  ALTER TABLE public.production_batches
    ADD CONSTRAINT production_batches_finance_attempt_chk
    CHECK (production_finance_attempt_count >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$constraints$;

DO $constraints$
BEGIN
  ALTER TABLE public.production_batches
    ADD CONSTRAINT production_batches_finance_journal_chk
    CHECK (
      production_finance_status IS DISTINCT FROM 'posted'
      OR (
        production_journal_id IS NOT NULL
        AND production_finance_posted_at IS NOT NULL
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$constraints$;

CREATE INDEX IF NOT EXISTS
production_batches_finance_pending_idx
ON public.production_batches (
  organization_id,
  branch_id,
  production_finance_status
)
WHERE production_finance_status IN (
  'pending','failed'
);

CREATE FUNCTION public.neo_production_journal_matches(
  _batch public.production_batches, _journal uuid
)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path TO pg_catalog, public
AS $function$
  WITH lines AS (
    SELECT l.*, a.organization_id AS account_org
    FROM public.journal_entry_lines l
    JOIN public.chart_of_accounts a ON a.id = l.account_id
    WHERE l.journal_id = _journal
  ), expected AS (
    SELECT round(_batch.actual_input_cost,2) AS input,
           round(_batch.finished_inventory_cost,2) AS finished
  )
  SELECT EXISTS (
    SELECT 1 FROM public.journal_entries j CROSS JOIN expected e
    WHERE j.id = _journal AND j.organization_id = _batch.organization_id
      AND j.branch_id IS NOT DISTINCT FROM _batch.branch_id
      AND j.source_module = 'kitchen' AND j.source_document_id = _batch.id
      AND j.source_document_type = 'production_batch:measured_production'
      AND j.status = 'posted' AND j.reverses_journal_id IS NULL
      AND j.reversed_by_journal_id IS NULL
      AND e.input > 0 AND j.total_debit = e.input AND j.total_credit = e.input
      AND j.accounting_date IS NOT NULL AND nullif(btrim(j.currency),'') IS NOT NULL
      AND (SELECT count(*) FROM public.journal_entry_lines WHERE journal_id = _journal)
          = 1 + (e.finished > 0)::int + (e.input > e.finished)::int
      AND NOT EXISTS (
        SELECT 1 FROM lines l WHERE l.organization_id IS DISTINCT FROM j.organization_id
          OR l.account_org IS DISTINCT FROM j.organization_id
          OR l.branch_id IS DISTINCT FROM j.branch_id
      )
      AND EXISTS (
        SELECT 1 FROM lines raw
        WHERE raw.description = 'Raw materials issued to production'
          AND raw.debit = 0 AND raw.credit = e.input
          AND (e.finished = 0 OR EXISTS (
            SELECT 1 FROM lines finished WHERE finished.description = 'Saleable finished production'
              AND finished.debit = e.finished AND finished.credit = 0
              AND finished.account_id = raw.account_id
          ))
          AND (e.finished = e.input OR EXISTS (
            SELECT 1 FROM lines waste WHERE waste.description = 'Measured input and output production waste'
              AND waste.debit = e.input - e.finished AND waste.credit = 0
              AND waste.account_id <> raw.account_id
          ))
      )
  );
$function$;

REVOKE ALL ON FUNCTION public.neo_production_journal_matches(public.production_batches,uuid)
FROM PUBLIC,anon,authenticated,service_role;

/*
 * Post the measured-production reclassification.
 *
 * The same configured inventory account may represent both raw materials
 * and finished goods. In that case the net inventory credit equals the
 * measured production loss, while the journal still preserves gross
 * finished-output and raw-input evidence on separate lines.
 */
CREATE OR REPLACE FUNCTION public.neo_production_post_finance(
  _batch uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public,pg_temp
AS $function$
DECLARE
  v_batch public.production_batches;
  v_policy public.procurement_matching_policies;

  v_result jsonb;
  v_journal uuid;

  v_input numeric;
  v_finished numeric;
  v_waste numeric;
  v_recorded_waste numeric;
  v_date date;

  v_error text;
  v_sqlstate text;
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

  IF v_batch.production_finance_status IN (
       'posted','zero-value','reversed'
     )
  THEN
    IF (v_batch.production_finance_status = 'posted' AND
        public.neo_production_journal_matches(v_batch,v_batch.production_journal_id) IS NOT TRUE)
       OR (v_batch.production_finance_status = 'zero-value' AND
           (v_batch.production_journal_id IS NOT NULL OR round(v_batch.actual_input_cost,2) IS DISTINCT FROM 0))
    THEN
      UPDATE public.production_batches
      SET production_finance_error = 'Recorded production journal no longer reconciles'
      WHERE id = v_batch.id;
      RETURN jsonb_build_object('status','unverified','batch_id',v_batch.id,
                                'reason','journal_evidence_invalid');
    END IF;
    IF v_batch.production_finance_status = 'posted' AND v_batch.production_finance_error IS NOT NULL THEN
      UPDATE public.production_batches SET production_finance_error = NULL WHERE id = v_batch.id;
    END IF;
    RETURN jsonb_build_object(
      'status',v_batch.production_finance_status,
      'batch_id',v_batch.id,
      'journal_id',v_batch.production_journal_id,
      'duplicate_prevented',true
    );
  END IF;

  UPDATE public.production_batches
  SET production_finance_attempt_count =
        production_finance_attempt_count + 1
  WHERE id = v_batch.id;

  IF v_batch.posted_at IS NULL
     OR v_batch.measurement_snapshot IS NULL
     OR v_batch.actual_input_cost IS NULL
     OR v_batch.finished_inventory_cost IS NULL
     OR v_batch.input_waste_cost IS NULL
     OR v_batch.output_waste_cost IS NULL
  THEN
    UPDATE public.production_batches
    SET production_finance_status = 'failed',
        production_finance_error =
          'Measured production valuation is incomplete'
    WHERE id = v_batch.id;

    RETURN jsonb_build_object(
      'status','failed',
      'batch_id',v_batch.id,
      'reason','incomplete_valuation'
    );
  END IF;

  IF v_batch.actual_input_cost < 0
     OR v_batch.finished_inventory_cost < 0
     OR v_batch.input_waste_cost < 0
     OR v_batch.output_waste_cost < 0
     OR EXISTS (
       SELECT 1 FROM unnest(ARRAY[v_batch.actual_input_cost,v_batch.finished_inventory_cost,
         v_batch.input_waste_cost,v_batch.output_waste_cost]) v
       WHERE v::text IN ('NaN','Infinity','-Infinity')
     )
  THEN
    UPDATE public.production_batches
    SET production_finance_status = 'failed',
        production_finance_error =
          'Measured production contains a negative cost'
    WHERE id = v_batch.id;

    RETURN jsonb_build_object(
      'status','failed',
      'batch_id',v_batch.id,
      'reason','invalid_cost'
    );
  END IF;

  v_input := round(v_batch.actual_input_cost,2);
  v_finished := round(v_batch.finished_inventory_cost,2);

  /*
   * Derive the balancing waste debit from the two inventory values.
   * This prevents a rounding-cent imbalance.
   */
  v_waste := v_input - v_finished;

  v_recorded_waste :=
    round(
      v_batch.input_waste_cost
      + v_batch.output_waste_cost,
      2
    );

  IF v_waste < 0
     OR abs(v_waste - v_recorded_waste) > 0.02
  THEN
    UPDATE public.production_batches
    SET production_finance_status = 'failed',
        production_finance_error =
          'Production cost and waste values do not reconcile'
    WHERE id = v_batch.id;

    RETURN jsonb_build_object(
      'status','failed',
      'batch_id',v_batch.id,
      'reason','cost_reconciliation_failed',
      'input_cost',v_input,
      'finished_cost',v_finished,
      'balancing_waste',v_waste,
      'recorded_waste',v_recorded_waste
    );
  END IF;

  IF v_input = 0 THEN
    UPDATE public.production_batches
    SET production_finance_status = 'zero-value',
        production_finance_error = NULL,
        production_finance_posted_at = now()
    WHERE id = v_batch.id;

    RETURN jsonb_build_object(
      'status','zero-value',
      'batch_id',v_batch.id
    );
  END IF;

  v_date :=
    (
      coalesce(
        v_batch.prepared_at,
        v_batch.posted_at,
        v_batch.created_at
      )
      AT TIME ZONE public.neo_fact_timezone(
        v_batch.organization_id,
        v_batch.branch_id
      )
    )::date;

  BEGIN
    v_policy :=
      public.neo_matching_policy(
        v_batch.organization_id,
        v_batch.branch_id
      );

    IF nullif(
         btrim(v_policy.inventory_account_code),
         ''
       ) IS NULL
       OR nullif(
         btrim(v_policy.production_waste_account_code),
         ''
       ) IS NULL
       OR v_policy.inventory_account_code =
          v_policy.production_waste_account_code
    THEN
      RAISE EXCEPTION
        'Invalid production accounting configuration';
    END IF;

    PERFORM public.neo_finance_ensure_account(
      v_batch.organization_id,
      v_policy.production_waste_account_code,
      'Production Waste',
      'expense',
      'Cost of Sales'
    );

    -- neo_measured_production_balanced_journal_v1
    v_result :=
      public.neo_gl_post(
        v_batch.organization_id,
        v_batch.branch_id,
        'kitchen',
        'production_batch',
        v_batch.id,
        'measured_production',
        v_date,
        public.neo_fact_currency(
          v_batch.organization_id,
          v_batch.branch_id
        ),
        'Measured production '
          || coalesce(
               v_batch.batch_number,
               v_batch.id::text
             ),
        jsonb_build_array(
          jsonb_build_object(
            'code',
              v_policy.inventory_account_code,
            'debit',
              v_finished,
            'credit',
              0,
            'description',
              'Saleable finished production'
          ),
          jsonb_build_object(
            'code',
              v_policy.production_waste_account_code,
            'debit',
              v_waste,
            'credit',
              0,
            'description',
              'Measured input and output production waste'
          ),
          jsonb_build_object(
            'code',
              v_policy.inventory_account_code,
            'debit',
              0,
            'credit',
              v_input,
            'description',
              'Raw materials issued to production'
          )
        ),
        NULL,
        NULL
      );

    v_journal :=
      (v_result->>'journal_id')::uuid;

    IF v_journal IS NULL
       OR public.neo_production_journal_matches(v_batch,v_journal) IS NOT TRUE
    THEN
      RAISE EXCEPTION
        'Measured production journal evidence invalid';
    END IF;

    UPDATE public.production_batches
    SET production_finance_status = 'posted',
        production_journal_id = v_journal,
        production_finance_posted_at = now(),
        production_finance_error = NULL
    WHERE id = v_batch.id;

    RETURN jsonb_build_object(
      'status','posted',
      'batch_id',v_batch.id,
      'journal_id',v_journal,
      'raw_inventory_credit',v_input,
      'finished_inventory_debit',v_finished,
      'waste_expense_debit',v_waste
    );

  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS
      v_error = MESSAGE_TEXT,
      v_sqlstate = RETURNED_SQLSTATE;

    UPDATE public.production_batches
    SET production_finance_status = 'failed',
        production_finance_error =
          left(
            v_sqlstate || ': ' || v_error,
            1000
          )
    WHERE id = v_batch.id;

    RETURN jsonb_build_object(
      'status','failed',
      'batch_id',v_batch.id,
      'sqlstate',v_sqlstate
    );
  END;
END;
$function$;

REVOKE ALL
ON FUNCTION public.neo_production_post_finance(uuid)
FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.neo_retry_production_finance(_batch uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, public
AS $function$
BEGIN
  IF auth.uid() IS NULL OR public.is_active_staff() IS NOT TRUE
     OR public.current_access_scope() IS NULL OR public.current_access_scope() = 'technical'
     OR NOT coalesce(public.has_permission('finance','approve'),false)
  THEN
    RAISE EXCEPTION 'Production accounting retry requires Finance approval' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.production_batches pb
    WHERE id = _batch AND organization_id = public.current_org_id()
      AND public.neo_branch_in_scope(branch_id) IS TRUE AND posted_at IS NOT NULL
      AND production_finance_status IN ('pending','failed','posted','zero-value')
  ) THEN
    RAISE EXCEPTION 'Measured production accounting is unavailable' USING ERRCODE='42501';
  END IF;
  RETURN public.neo_production_post_finance(_batch);
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_retry_production_finance(uuid)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.neo_retry_production_finance(uuid) TO authenticated;


/*
 * Connect atomic production posting to the production journal.
 * Physical production remains recorded if Finance requires reconciliation,
 * matching the existing inventory-consumption accounting policy.
 */
DO $patch_production$
DECLARE
  v_definition text;
  v_anchor text;
BEGIN
  v_definition :=
    pg_get_functiondef(
      'public.neo_production_batch_post(uuid,uuid)'
      ::regprocedure
    );

  IF strpos(
       v_definition,
       'neo_measured_production_finance_bridge_v1'
     ) > 0
  THEN
    RETURN;
  END IF;

  v_anchor := '  v_snapshot jsonb;';

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Measured production declaration anchor differs';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      v_anchor || chr(10)
        || '  v_finance_result jsonb;'
    );

  v_anchor := $anchor$
   WHERE id = v_batch.id;

  INSERT INTO public.audit_logs (
$anchor$;

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Measured production posting boundary differs';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      $replacement$
   WHERE id = v_batch.id;

  -- neo_measured_production_finance_bridge_v1
  v_finance_result :=
    public.neo_production_post_finance(
      v_batch.id
    );

  INSERT INTO public.audit_logs (
$replacement$
    );

  v_anchor := $anchor$
    'finance_status','pending'
$anchor$;

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Measured production return boundary differs';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      $replacement$
    'finance_posting',v_finance_result
$replacement$
    );

  EXECUTE v_definition;
END;
$patch_production$;


/*
 * Connect the prepared-output sale event to the existing verified COGS
 * engine. The event must declare verified valuation and pending Finance.
 */
DO $patch_sale$
DECLARE
  v_definition text;
  v_anchor text;
BEGIN
  v_definition :=
    pg_get_functiondef(
      'public.neo_consume_prepared_batch(uuid,uuid,numeric,text,uuid)'
      ::regprocedure
    );

  IF strpos(
       v_definition,
       'neo_prepared_batch_finance_bridge_v1'
     ) > 0
  THEN
    RETURN;
  END IF;

  v_anchor := '  v_event record;';

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Prepared sale declaration anchor differs';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      v_anchor || chr(10)
        || '  v_finance_result jsonb;'
        || chr(10)
        || '  v_finance_error text;'
        || chr(10)
        || '  v_finance_sqlstate text;'
    );

  v_anchor := $anchor$
    cost_snapshot,
    payload
  )
$anchor$;

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Prepared sale event-column anchor differs';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      $replacement$
    cost_snapshot,
    payload,
    finance_posting_status
  )
$replacement$
    );

  v_anchor := $anchor$
      'costing','measured-batch-actual',
$anchor$;

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Prepared sale valuation anchor differs';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      $replacement$
      'costing','measured-batch-actual',
      'valuation_status','verified',
$replacement$
    );

  v_anchor := $anchor$
      'menu_item',v_order_item.menu_name
    )
  )
  ON CONFLICT DO NOTHING;
$anchor$;

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Prepared sale event-value anchor differs';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      $replacement$
      'menu_item',v_order_item.menu_name
    ),
    'pending'
  )
  ON CONFLICT DO NOTHING;
$replacement$
    );

  v_anchor := $anchor$
  PERFORM public.neo_evaluate_low_stock(
$anchor$;

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Prepared sale Finance boundary differs';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      $replacement$
  -- neo_prepared_batch_finance_bridge_v1
  BEGIN
    v_finance_result :=
      public.neo_inventory_post_consumption_finance(
        v_event.id
      );
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS
      v_finance_error = MESSAGE_TEXT,
      v_finance_sqlstate = RETURNED_SQLSTATE;

    UPDATE public.inventory_posting_events
    SET finance_posting_status = 'failed',
        finance_posting_error =
          left(
            v_finance_sqlstate
              || ': '
              || v_finance_error,
            1000
          ),
        finance_attempt_count =
          finance_attempt_count + 1
    WHERE id = v_event.id
      AND organization_id = v_org
      AND finance_posting_status = 'pending';

    v_finance_result :=
      jsonb_build_object(
        'status','failed',
        'event_id',v_event.id,
        'sqlstate',v_finance_sqlstate
      );
  END;

  PERFORM public.neo_evaluate_low_stock(
$replacement$
    );

  v_anchor := $anchor$
    'inventory_policy',
      'prepared_finished_inventory_consumption'
$anchor$;

  IF strpos(v_definition,v_anchor) = 0 THEN
    RAISE EXCEPTION
      'Prepared sale result anchor differs';
  END IF;

  v_definition :=
    replace(
      v_definition,
      v_anchor,
      $replacement$
    'finance_posting',v_finance_result,
    'inventory_policy',
      'prepared_finished_inventory_consumption'
$replacement$
    );

  EXECUTE v_definition;
END;
$patch_sale$;

COMMENT ON FUNCTION public.neo_production_post_finance(uuid) IS
'Posts the balanced raw-input, finished-inventory and production-waste journal for a measured production batch without historical backfill.';

COMMIT;
