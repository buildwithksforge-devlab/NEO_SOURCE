-- Convert supplier purchase units into stock base units once, and value the
-- accepted receipt in the supplier's quoted unit. Example: 1 tub at KES 840,
-- purchase_to_base=4000, base_unit=ml => 4000 ml at KES 0.21/ml, total KES 840.
-- No historical movements, GRNs, or Finance journals are rewritten.

CREATE OR REPLACE FUNCTION public.neo_receipt_line_valuation(
  _stock_item uuid,
  _quantity numeric,
  _unit text,
  _unit_price numeric
)
RETURNS TABLE(base_quantity numeric, base_unit text, base_unit_cost numeric, extended_cost numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_item record;
  v_factor numeric;
BEGIN
  IF _quantity IS NULL OR _quantity <= 0 OR _quantity::text IN ('NaN','Infinity','-Infinity')
     OR _unit_price IS NULL OR _unit_price < 0 OR _unit_price::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Receipt quantity and unit price must be finite and nonnegative';
  END IF;

  SELECT si.base_unit, si.purchase_unit, si.purchase_to_base
    INTO v_item
    FROM public.stock_items si
   WHERE si.id = _stock_item
     AND si.organization_id = public.current_org_id();
  IF v_item.base_unit IS NULL OR nullif(btrim(_unit),'') IS NULL THEN
    RAISE EXCEPTION 'Receipt stock item and unit need reconciliation';
  END IF;

  -- Prefer a real UOM conversion (e.g. L -> ml). Use the item's configured
  -- purchase pack factor only for its explicitly selected, non-standard unit
  -- (e.g. tub -> ml). Never apply purchase_to_base to a line already entered
  -- in its stock unit, which would multiply the quantity a second time.
  BEGIN
    v_factor := public.inventory_convert_strict(1, _unit, v_item.base_unit);
  EXCEPTION WHEN data_exception THEN
    IF lower(btrim(_unit)) <> lower(btrim(coalesce(v_item.purchase_unit,'')))
       OR v_item.purchase_unit IS NULL
       OR v_item.purchase_to_base IS NULL OR v_item.purchase_to_base <= 0
       OR v_item.purchase_to_base::text IN ('NaN','Infinity','-Infinity') THEN
      RAISE;
    END IF;
    v_factor := v_item.purchase_to_base;
  END;

  IF v_factor IS NULL OR v_factor <= 0 OR v_factor::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Receipt unit conversion must produce a positive finite stock quantity';
  END IF;

  base_quantity := _quantity * v_factor;
  base_unit := v_item.base_unit;
  base_unit_cost := CASE WHEN _unit_price = 0 THEN 0 ELSE _unit_price / v_factor END;
  extended_cost := _quantity * _unit_price;
  IF base_quantity::text IN ('NaN','Infinity','-Infinity')
     OR base_unit_cost::text IN ('NaN','Infinity','-Infinity')
     OR extended_cost::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Receipt valuation is outside supported numeric range';
  END IF;
  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.neo_receipt_line_valuation(uuid,numeric,text,numeric) FROM PUBLIC, anon, authenticated;

-- Direct receipts and opening balances arrive through inventory_apply_movement,
-- not inventory_post_receipt. Normalize their selected purchase unit here so
-- the canonical movement engine receives base quantity and base-unit cost.
-- Example: 4 L at KES 210/L => 4,000 ml at KES 0.21/ml, total KES 840.
CREATE OR REPLACE FUNCTION public.inventory_apply_movement(
  _item uuid, _location uuid, _quantity numeric, _unit text, _movement_type text,
  _unit_cost numeric DEFAULT NULL, _reference_type text DEFAULT NULL, _reference_id uuid DEFAULT NULL,
  _reason text DEFAULT NULL, _idempotency_key text DEFAULT NULL, _batch_number text DEFAULT NULL,
  _expiry date DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_valuation record;
  v_base_quantity numeric;
  v_is_direct_receipt boolean := lower(btrim(coalesce(_movement_type,''))) = 'receipt'
    AND lower(btrim(coalesce(_reference_type,''))) = 'direct-receipt';
  v_is_opening boolean := lower(btrim(coalesce(_movement_type,''))) IN ('opening','opening_balance')
    AND lower(btrim(coalesce(_reference_type,''))) = 'opening-balance';
BEGIN
  IF (lower(btrim(coalesce(_movement_type,''))) = 'receipt'
          AND NOT (lower(btrim(coalesce(_reference_type,''))) = 'direct-receipt'
              AND public.has_permission('inventory', 'stock', 'manage') IS TRUE))
     OR lower(btrim(coalesce(_reference_type,''))) = 'goods_receipt'
     OR lower(coalesce(_idempotency_key,'')) LIKE 'grn:%' THEN
    RAISE EXCEPTION 'Receipt stock movements must use receipt posting' USING ERRCODE = '42501';
  END IF;

  IF v_is_direct_receipt OR v_is_opening THEN
    IF v_is_direct_receipt AND (_quantity IS NULL OR _quantity <= 0) THEN
      RAISE EXCEPTION 'Direct receipt quantity must be positive';
    END IF;
    SELECT * INTO STRICT v_valuation
      FROM public.neo_receipt_line_valuation(
        _item,
        abs(_quantity),
        _unit,
        coalesce(_unit_cost, 0)
      );
    v_base_quantity := CASE WHEN _quantity < 0 THEN -v_valuation.base_quantity ELSE v_valuation.base_quantity END;
    RETURN public.neo_receiving_movement_internal(
      _item,
      _location,
      v_base_quantity,
      v_valuation.base_unit,
      _movement_type,
      CASE WHEN _unit_cost IS NULL THEN NULL ELSE v_valuation.base_unit_cost END,
      _reference_type,
      _reference_id,
      _reason,
      _idempotency_key,
      _batch_number,
      _expiry
    );
  END IF;

  RETURN public.neo_receiving_movement_internal(
    _item, _location, _quantity, _unit, _movement_type, _unit_cost, _reference_type,
    _reference_id, _reason, _idempotency_key, _batch_number, _expiry
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.inventory_post_receipt(_receipt uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_org_id();
  r record;
  l record;
  v_valuation record;
  v_total numeric := 0;
  v_lines integer := 0;
  v_accepted numeric;
  v_err text;
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(public.has_permission('procurement','receiving.manage'), false) THEN
    RAISE EXCEPTION 'Not permitted to receive stock' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM public.goods_receipts WHERE id = _receipt AND organization_id = v_org FOR UPDATE;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Receipt not found'; END IF;
  IF NOT coalesce(public.neo_branch_in_scope(r.branch_id), false) THEN
    RAISE EXCEPTION 'Receipt outside authorized property' USING ERRCODE = '42501';
  END IF;
  IF r.status = 'posted' AND r.accrual_journal_id IS NOT NULL THEN
    RETURN jsonb_build_object('status','already-posted','journal_id',r.accrual_journal_id);
  END IF;
  IF r.status NOT IN ('received','approved','posted') THEN RAISE EXCEPTION 'Receipt is not approved for stock posting'; END IF;

  IF r.status <> 'posted' THEN
    FOR l IN SELECT * FROM public.goods_receipt_lines WHERE receipt_id = _receipt FOR UPDATE LOOP
      v_accepted := coalesce(l.quantity_accepted,
        greatest(coalesce(l.quantity_received,0) - coalesce(l.quantity_rejected,0)
          - coalesce(l.quantity_damaged,0) - coalesce(l.quantity_returned,0), 0));
      IF l.organization_id IS DISTINCT FROM v_org OR v_accepted IS NULL OR v_accepted < 0
         OR v_accepted::text IN ('NaN','Infinity','-Infinity')
         OR coalesce(l.quantity_received,0) < 0 OR coalesce(l.quantity_rejected,0) < 0
         OR coalesce(l.quantity_damaged,0) < 0 OR coalesce(l.quantity_returned,0) < 0 THEN
        RAISE EXCEPTION 'Receipt accepted quantities need reconciliation';
      END IF;
      IF l.order_line_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.purchase_order_lines pl
         WHERE pl.id = l.order_line_id AND pl.order_id = r.order_id
           AND pl.stock_item_id = l.stock_item_id
           AND lower(btrim(pl.unit)) = lower(btrim(l.unit))
      ) THEN
        RAISE EXCEPTION 'Receipt line item or unit differs from its original purchase line';
      END IF;

      IF v_accepted > 0 THEN
        SELECT * INTO STRICT v_valuation
          FROM public.neo_receipt_line_valuation(l.stock_item_id, v_accepted, l.unit, l.unit_price);
        PERFORM public.neo_receiving_movement_internal(
          l.stock_item_id,
          coalesce(l.location_id, r.location_id),
          v_valuation.base_quantity,
          v_valuation.base_unit,
          'receipt',
          v_valuation.base_unit_cost,
          'goods_receipt',
          _receipt,
          'Goods accepted',
          'grn:' || _receipt::text || ':' || l.id::text,
          l.batch_number,
          l.expiry_date
        );
        v_total := v_total + v_valuation.extended_cost;
        v_lines := v_lines + 1;
      END IF;

      IF l.order_line_id IS NOT NULL THEN
        UPDATE public.purchase_order_lines
           SET received_quantity = coalesce(received_quantity,0) + coalesce(l.quantity_received,0),
               accepted_quantity = coalesce(accepted_quantity,0) + v_accepted,
               rejected_quantity = coalesce(rejected_quantity,0) + coalesce(l.quantity_rejected,0),
               returned_quantity = coalesce(returned_quantity,0) + coalesce(l.quantity_returned,0)
         WHERE id = l.order_line_id;
      END IF;
    END LOOP;
    UPDATE public.goods_receipts SET status='posted', posted_at=now(), total_value=v_total WHERE id=_receipt;
  ELSE
    v_total := coalesce(r.total_value,0);
  END IF;

  BEGIN
    PERFORM public.neo_grn_post_accrual(_receipt);
    UPDATE public.goods_receipts SET accrual_error=NULL WHERE id=_receipt;
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLERRM;
    UPDATE public.goods_receipts SET accrual_error=v_err WHERE id=_receipt;
    PERFORM public.neo_record_posting_receipt(v_org,r.branch_id,'inventory',_receipt,
      coalesce(r.grn_number,_receipt::text),'failed',v_total,public.neo_fact_currency(v_org,r.branch_id),
      NULL,'Goods receipt accrual',v_err,public.neo_local_today(r.branch_id));
  END;
  RETURN jsonb_build_object('status',CASE WHEN v_err IS NULL THEN 'posted' ELSE 'pending-finance' END,
    'lines',v_lines,'value',v_total,'finance_error',v_err);
END;
$function$;

REVOKE ALL ON FUNCTION public.inventory_post_receipt(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inventory_post_receipt(uuid) TO authenticated, service_role;
