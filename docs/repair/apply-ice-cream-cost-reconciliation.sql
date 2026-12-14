-- Guarded one-time repair for the inspected 4 L vanilla ice cream opening stock.
-- Assumption from the source receipt: KES 970 is the price of one 4 L tub.
-- Therefore 4,000 ml costs KES 970 total, or KES 0.2425 per ml.
-- This preserves quantity, posts the KES 3,879,030 asset/equity adjustment,
-- updates current/batch/base-unit valuation, and audits the before/after values.
-- It aborts if there has been any later movement or the inspected rows differ.

BEGIN;

DO $repair$
DECLARE
  v_org constant uuid := 'c10e5d20-dc04-4959-9db4-4c2afb9d2f8c';
  v_branch constant uuid := 'c6169bc5-2123-4f2e-a660-c2aa81b83df2';
  v_item_id constant uuid := 'dc5b9b41-4ffe-4552-a714-234bbc198305';
  v_movement_id constant uuid := '01e477b5-cf4c-4854-b3ce-1bf36fb55498';
  v_batch_id constant uuid := '82b2b8ab-620d-4927-bc1a-96702c6d14a9';
  v_quantity constant numeric := 4000;
  v_old_cost constant numeric := 970;
  v_new_cost constant numeric := 0.2425;
  v_old_value constant numeric := 3880000;
  v_new_value constant numeric := 970;
  v_adjustment constant numeric := 3879030;
  v_item public.stock_items%ROWTYPE;
  v_movement public.stock_movements%ROWTYPE;
  v_batch public.stock_batches%ROWTYPE;
  v_original public.journal_entries%ROWTYPE;
  v_existing public.journal_entries%ROWTYPE;
  v_inventory_code text;
  v_equity_code text;
  v_result jsonb;
  v_new_journal uuid;
  v_key text := 'inventory_valuation_correction:'
    || '01e477b5-cf4c-4854-b3ce-1bf36fb55498'
    || ':4l_tub_unit_cost';
  v_movements integer;
  v_batches integer;
  v_level_quantity numeric;
  v_lines integer;
BEGIN
  SELECT * INTO v_item FROM public.stock_items
   WHERE id = v_item_id AND organization_id = v_org AND branch_id = v_branch
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Target ice-cream item is missing or moved to another property'; END IF;

  SELECT * INTO v_existing FROM public.journal_entries
   WHERE organization_id = v_org AND idempotency_key = v_key
   FOR UPDATE;
  IF FOUND THEN
    IF v_existing.status <> 'posted'
       OR v_existing.total_debit <> v_adjustment OR v_existing.total_credit <> v_adjustment
       OR v_item.average_cost <> v_new_cost OR v_item.last_cost <> v_new_cost
       OR v_item.purchase_to_base <> v_quantity THEN
      RAISE EXCEPTION 'A prior correction exists but its journal or stock values do not reconcile';
    END IF;
    RAISE NOTICE 'Ice-cream cost correction is already posted and reconciled';
  ELSE
    IF lower(coalesce(v_item.base_unit,'')) <> 'ml'
       OR lower(coalesce(v_item.purchase_unit,'')) NOT LIKE '%tub%'
       OR v_item.purchase_to_base <> 1
       OR v_item.average_cost <> v_old_cost
       OR v_item.last_cost <> v_old_cost THEN
      RAISE EXCEPTION 'Item setup/cost differs from inspected 4 L tub; no changes applied';
    END IF;

    SELECT count(*) INTO v_movements FROM public.stock_movements
     WHERE organization_id = v_org AND stock_item_id = v_item_id;
    IF v_movements <> 1 THEN
      RAISE EXCEPTION 'Item has % stock movements; reconcile later consumption/receipts before revaluation', v_movements;
    END IF;
    SELECT * INTO v_movement FROM public.stock_movements
     WHERE id = v_movement_id AND organization_id = v_org AND stock_item_id = v_item_id
     FOR UPDATE;
    IF NOT FOUND OR v_movement.movement_type <> 'opening'
       OR v_movement.branch_id IS DISTINCT FROM v_branch
       OR v_movement.quantity <> v_quantity OR lower(coalesce(v_movement.unit,'')) <> 'ml'
       OR v_movement.unit_cost <> v_old_cost OR v_movement.value <> v_old_value THEN
      RAISE EXCEPTION 'Opening movement differs from inspected 4,000 ml / KES 3,880,000 record';
    END IF;

    SELECT count(*) INTO v_batches FROM public.stock_batches
     WHERE organization_id = v_org AND stock_item_id = v_item_id;
    IF v_batches <> 1 THEN RAISE EXCEPTION 'Item has % batches; reconcile them before revaluation', v_batches; END IF;
    SELECT * INTO v_batch FROM public.stock_batches
     WHERE id = v_batch_id AND organization_id = v_org AND stock_item_id = v_item_id
     FOR UPDATE;
    IF NOT FOUND OR v_batch.quantity <> v_quantity OR v_batch.unit_cost <> v_old_cost THEN
      RAISE EXCEPTION 'Opening batch differs from the inspected 4,000 ml / KES 970 per ml record';
    END IF;

    SELECT coalesce(sum(quantity_on_hand),0) INTO v_level_quantity FROM public.stock_levels
     WHERE organization_id = v_org AND stock_item_id = v_item_id;
    IF v_level_quantity <> v_quantity THEN
      RAISE EXCEPTION 'On-hand quantity is %, not 4,000 ml; reconcile consumed stock before revaluation', v_level_quantity;
    END IF;

    SELECT * INTO v_original FROM public.journal_entries
     WHERE organization_id = v_org
       AND branch_id = v_branch
       AND source_document_id = v_movement_id
       AND source_document_type = 'stock_movement:accrual'
       AND status = 'posted'
     FOR UPDATE;
    IF NOT FOUND OR v_original.total_debit <> v_old_value OR v_original.total_credit <> v_old_value THEN
      RAISE EXCEPTION 'The posted opening-stock journal is missing or differs; no stock values changed';
    END IF;
    SELECT count(*) INTO v_lines FROM public.journal_entry_lines WHERE journal_id = v_original.id;
    IF v_lines <> 2
       OR (SELECT coalesce(sum(debit),0) FROM public.journal_entry_lines WHERE journal_id=v_original.id) <> v_old_value
       OR (SELECT coalesce(sum(credit),0) FROM public.journal_entry_lines WHERE journal_id=v_original.id) <> v_old_value THEN
      RAISE EXCEPTION 'Original journal is not the expected balanced two-line accrual';
    END IF;
    SELECT a.code INTO v_inventory_code
      FROM public.journal_entry_lines l JOIN public.chart_of_accounts a ON a.id=l.account_id
     WHERE l.journal_id=v_original.id AND l.debit=v_old_value AND l.credit=0;
    SELECT a.code INTO v_equity_code
      FROM public.journal_entry_lines l JOIN public.chart_of_accounts a ON a.id=l.account_id
     WHERE l.journal_id=v_original.id AND l.debit=0 AND l.credit=v_old_value;
    IF v_inventory_code IS NULL OR v_equity_code IS NULL THEN
      RAISE EXCEPTION 'Could not resolve the exact inventory and opening-equity accounts';
    END IF;

    v_result := public.neo_gl_post(
      v_org, v_branch, 'inventory', 'inventory_valuation_correction', v_movement_id,
      '4l_tub_unit_cost', current_date, v_original.currency,
      'Correct 4 L vanilla ice cream tub cost from KES 970/ml to KES 970/tub',
      jsonb_build_array(
        jsonb_build_object('code',v_equity_code,'debit',v_adjustment,'credit',0,
          'description','Correct opening equity for the 4 L ice-cream unit-cost error'),
        jsonb_build_object('code',v_inventory_code,'debit',0,'credit',v_adjustment,
          'description','Reduce inventory asset to KES 970 for 4,000 ml')
      )
    );
    v_new_journal := nullif(v_result->>'journal_id','')::uuid;
    IF v_new_journal IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.journal_entries j
       WHERE j.id=v_new_journal AND j.organization_id=v_org AND j.branch_id=v_branch
         AND j.status='posted' AND j.total_debit=v_adjustment AND j.total_credit=v_adjustment
    ) THEN RAISE EXCEPTION 'Correcting Finance journal failed validation'; END IF;

    UPDATE public.stock_items
       SET average_cost=v_new_cost, last_cost=v_new_cost, purchase_to_base=v_quantity
     WHERE id=v_item_id AND organization_id=v_org;
    UPDATE public.stock_batches SET unit_cost=v_new_cost
     WHERE id=v_batch_id AND organization_id=v_org;
    UPDATE public.stock_movements
       SET unit_cost=v_new_cost, value=v_new_value,
           notes=concat_ws(E'\n',nullif(notes,''),'Unit-cost correction: KES 970 per 4 L tub; 4,000 ml at KES 0.2425/ml. See audit log and correcting journal.')
     WHERE id=v_movement_id AND organization_id=v_org;

    INSERT INTO public.audit_logs
      (organization_id,branch_id,user_id,action,module,record_id,previous_value,new_value,reason)
    VALUES
      (v_org,v_branch,auth.uid(),'stock-unit-cost-reconciled','inventory',v_item_id::text,
       jsonb_build_object('purchase_to_base',1,'average_cost',v_old_cost,'last_cost',v_old_cost,
         'movement_value',v_old_value,'batch_unit_cost',v_old_cost,'quantity_ml',v_quantity),
       jsonb_build_object('purchase_to_base',v_quantity,'average_cost',v_new_cost,'last_cost',v_new_cost,
         'movement_value',v_new_value,'batch_unit_cost',v_new_cost,'quantity_ml',v_quantity,
         'finance_adjustment',v_adjustment,'journal_id',v_new_journal),
       'Reconcile recorded KES 970 purchase price for one 4 L tub to the ml stock base unit');
  END IF;
END;
$repair$;

COMMIT;

SELECT i.name, i.base_unit, i.purchase_unit, i.purchase_to_base,
       i.average_cost AS cost_per_base_unit, i.last_cost,
       sum(sl.quantity_on_hand) AS on_hand_base_units,
       sum(sl.quantity_on_hand) * i.average_cost AS on_hand_stock_value,
       (SELECT j.journal_number FROM public.journal_entries j
         WHERE j.organization_id=i.organization_id
           AND j.idempotency_key='icecream-unit-cost:01e477b5-cf4c-4854-b3ce-1bf36fb55498'
           AND j.status='posted' ORDER BY j.created_at DESC LIMIT 1) AS correction_journal
  FROM public.stock_items i
  LEFT JOIN public.stock_levels sl ON sl.stock_item_id=i.id AND sl.organization_id=i.organization_id
 WHERE i.id='dc5b9b41-4ffe-4552-a714-234bbc198305'
 GROUP BY i.id, i.organization_id;
