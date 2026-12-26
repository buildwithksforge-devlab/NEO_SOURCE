BEGIN;

-- Restore only the missing entry points from the reviewed RFQ migration chain.
-- Preserve the installed LPO and receiving functions and any newer quote definitions.
-- Source: 20261123120000, 20261126011000, 20261126014000, 20261126015000, 20261129123000.
DO $restore$
DECLARE
  requirement text;
BEGIN
  FOREACH requirement IN ARRAY ARRAY[
    'public.current_org_id()',
    'public.has_permission(text,text)',
    'public.is_org_admin()',
    'public.neo_branch_in_scope(uuid)',
    'public.neo_local_today(uuid)',
    'public.neo_fact_currency(uuid,uuid)',
    'public.neo_procurement_order_from_request(uuid,uuid,date,uuid,uuid)',
    'public.neo_receiving_order_has_awarded_quote(uuid,uuid,uuid)'
  ] LOOP
    IF to_regprocedure(requirement) IS NULL THEN
      RAISE EXCEPTION 'Missing procurement prerequisite: %', requirement;
    END IF;
  END LOOP;

  IF to_regprocedure('public.neo_record_operationally_enabled(jsonb)') IS NULL THEN
    EXECUTE $eligibility$
CREATE FUNCTION public.neo_record_operationally_enabled(_record jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog'
AS $function$
        SELECT coalesce(
          jsonb_typeof(_record)='object'
          AND nullif(_record->>'id','') IS NOT NULL
          AND nullif(_record->>'organization_id','') IS NOT NULL
          AND (NOT (_record ? 'active') OR _record->'active'='true'::jsonb)
          AND (NOT (_record ? 'account_status') OR _record->>'account_status'='active')
          AND nullif(btrim(_record->>'archived_at'),'') IS NULL
          AND nullif(btrim(_record->>'merged_into_id'),'') IS NULL,
          false
        )
      $function$
$eligibility$;
    REVOKE ALL ON FUNCTION public.neo_record_operationally_enabled(jsonb)
      FROM PUBLIC, anon, authenticated, service_role;
  END IF;

  IF to_regprocedure('public.neo_procurement_record_supplier_quote(uuid,uuid,jsonb,text,date)') IS NULL THEN
    EXECUTE $capture$
CREATE FUNCTION public.neo_procurement_record_supplier_quote(_request uuid, _supplier uuid, _lines jsonb, _notes text DEFAULT NULL::text, _valid_until date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE _org uuid := public.current_org_id(); _r public.purchase_requests%ROWTYPE;
  _quote uuid; _number text; _total numeric; _line jsonb; _id uuid; _price numeric; _tax numeric;
  _expected integer; _currency text;
BEGIN
  IF _org IS NULL OR NOT (public.has_permission('procurement','quotations.manage')
    OR public.has_permission('procurement','orders.create') OR public.is_org_admin()) THEN
    RAISE EXCEPTION 'insufficient_privilege' USING ERRCODE='42501'; END IF;
  SELECT * INTO _r FROM public.purchase_requests WHERE id = _request AND organization_id = _org FOR UPDATE;
  IF _r.id IS NULL OR _r.status NOT IN ('approved','submitted')
    OR NOT public.neo_branch_in_scope(_r.branch_id) THEN
    RAISE EXCEPTION 'request_not_available' USING ERRCODE='42501'; END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_orders WHERE request_id = _request
    AND organization_id = _org AND status NOT IN ('cancelled','voided')) THEN
    RAISE EXCEPTION 'request_already_ordered' USING ERRCODE='22023'; END IF;
  SELECT currency INTO _currency FROM public.suppliers WHERE id = _supplier
    AND organization_id = _org AND active IS TRUE;
  IF _currency IS NULL THEN
    RAISE EXCEPTION 'supplier_not_available' USING ERRCODE='22023'; END IF;
  IF jsonb_typeof(_lines) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'quote_lines_required' USING ERRCODE='22023'; END IF;
  SELECT count(*) INTO _expected FROM public.purchase_request_lines WHERE request_id = _request;
  IF _expected = 0 OR jsonb_array_length(_lines) <> _expected OR
     (SELECT count(DISTINCT x->>'request_line_id') FROM jsonb_array_elements(_lines) x) <> _expected THEN
    RAISE EXCEPTION 'quote_every_requested_line_once' USING ERRCODE='22023'; END IF;
  FOR _line IN SELECT value FROM jsonb_array_elements(_lines) LOOP
    IF (_line->>'request_line_id') IS NULL OR (_line->>'unit_price') IS NULL THEN
      RAISE EXCEPTION 'invalid_quote_line' USING ERRCODE='22023'; END IF;
    _id := (_line->>'request_line_id')::uuid;
    _price := (_line->>'unit_price')::numeric;
    _tax := COALESCE((_line->>'tax_rate')::numeric, 0);

IF _price IS NULL
  OR _price::text IN ('NaN','Infinity','-Infinity')
  OR _tax::text IN ('NaN','Infinity','-Infinity')
  OR _price < 0 OR _price > 100000000
  OR _tax < 0 OR _tax > 100
 OR
      NOT EXISTS (SELECT 1 FROM public.purchase_request_lines
        WHERE id = _id AND request_id = _request AND organization_id = _org) THEN
      RAISE EXCEPTION 'invalid_quote_price_or_line' USING ERRCODE='22023'; END IF;
  END LOOP;
  _number := 'QT-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
  INSERT INTO public.supplier_quotations
    (organization_id, branch_id, request_id, supplier_id, quotation_number,
     status, notes, valid_until, total_amount, currency)
  VALUES (_org, _r.branch_id, _request, _supplier, _number,
    'received', NULLIF(trim(_notes),''), _valid_until, 0, _currency) RETURNING id INTO _quote;
  INSERT INTO public.supplier_quotation_lines
    (organization_id, quotation_id, request_line_id, stock_item_id, description,
      quantity, unit, unit_price, tax_rate)
  SELECT _org, _quote, l.id, l.stock_item_id, l.description, l.quantity, l.unit,
    (x.value->>'unit_price')::numeric, COALESCE((x.value->>'tax_rate')::numeric, 0)
  FROM jsonb_array_elements(_lines) x JOIN public.purchase_request_lines l
    ON l.id = (x.value->>'request_line_id')::uuid AND l.request_id = _request;
  SELECT COALESCE(sum(round(quantity * unit_price, 2) +
    round(quantity * unit_price * tax_rate / 100, 2)), 0) INTO _total
    FROM public.supplier_quotation_lines WHERE quotation_id = _quote;
  UPDATE public.supplier_quotations SET total_amount = _total WHERE id = _quote;
  RETURN jsonb_build_object('quotation_id', _quote, 'quotation_number', _number, 'total_amount', _total);
END $function$
$capture$;
    REVOKE ALL ON FUNCTION public.neo_procurement_record_supplier_quote(uuid,uuid,jsonb,text,date)
      FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.neo_procurement_record_supplier_quote(uuid,uuid,jsonb,text,date) TO authenticated;
  END IF;

  IF to_regprocedure('public.neo_procurement_recommend_supplier_quote(uuid,uuid,text,boolean)') IS NULL THEN
    EXECUTE $recommendation$
CREATE FUNCTION public.neo_procurement_recommend_supplier_quote(_request uuid, _quotation uuid, _reason text, _single_source boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE _org uuid := public.current_org_id(); _q public.supplier_quotations%ROWTYPE;
  _request_row public.purchase_requests%ROWTYPE; _count integer;
BEGIN
  IF _org IS NULL OR NOT (public.has_permission('procurement', 'quotations.manage')
    OR public.has_permission('procurement', 'orders.create') OR public.is_org_admin()) THEN
    RAISE EXCEPTION 'insufficient_privilege' USING ERRCODE = '42501'; END IF;
  IF length(trim(COALESCE(_reason, ''))) < 5 THEN
    RAISE EXCEPTION 'selection_reason_required' USING ERRCODE = '22023'; END IF;
  SELECT * INTO _request_row FROM public.purchase_requests
    WHERE id = _request AND organization_id = _org FOR UPDATE;
  IF _request_row.id IS NULL OR _request_row.status NOT IN ('approved', 'submitted')
    OR NOT public.neo_branch_in_scope(_request_row.branch_id) THEN
    RAISE EXCEPTION 'request_not_available' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_orders WHERE request_id = _request
    AND organization_id = _org AND status NOT IN ('cancelled','voided')) THEN
    RAISE EXCEPTION 'request_already_ordered' USING ERRCODE='22023'; END IF;
  SELECT * INTO _q FROM public.supplier_quotations WHERE id = _quotation
    AND request_id = _request AND organization_id = _org FOR UPDATE;

  IF _q.id IS NULL
    OR _q.branch_id IS DISTINCT FROM _request_row.branch_id
    OR _q.total_amount IS NULL
    OR _q.total_amount::text IN (
      'NaN','Infinity','-Infinity'
    )
    OR NOT EXISTS (
      SELECT 1
      FROM public.suppliers s
      WHERE s.id = _q.supplier_id
        AND s.organization_id = _org
        AND s.active IS TRUE
        AND public.neo_record_operationally_enabled(
          to_jsonb(s)
        ) IS TRUE
    )
    OR _q.status NOT IN ('received', 'selected')
    OR _q.total_amount < 0

    OR (_q.valid_until IS NOT NULL AND _q.valid_until < public.neo_local_today(_request_row.branch_id))
    OR _q.currency IS DISTINCT FROM public.neo_fact_currency(_org, _request_row.branch_id) THEN
    RAISE EXCEPTION 'quotation_not_eligible' USING ERRCODE = '22023'; END IF;


  -- The recommended quotation must still match
  -- the approved commercial request.

  IF NOT EXISTS (
      SELECT 1
      FROM public.purchase_request_lines l
      WHERE l.organization_id = _org
        AND l.request_id = _request
  ) THEN

      RAISE EXCEPTION 'purchase_request_has_no_lines'
        USING ERRCODE='22023';

  END IF;

  IF EXISTS (
      SELECT 1
      FROM public.purchase_request_lines l
      WHERE l.organization_id = _org
        AND l.request_id = _request
        AND (
          SELECT count(*)
          FROM public.supplier_quotation_lines ql
          WHERE ql.organization_id = _org
            AND ql.quotation_id = _quotation
            AND ql.request_line_id = l.id
            AND ql.quantity = l.quantity
            AND ql.unit IS NOT DISTINCT FROM l.unit
            AND ql.stock_item_id IS NOT DISTINCT FROM l.stock_item_id
        ) <> 1
  ) THEN

      RAISE EXCEPTION 'quotation_lines_do_not_match_purchase_request'
        USING ERRCODE='22023';

  END IF;

  IF EXISTS (
      SELECT 1
      FROM public.supplier_quotation_lines ql
      WHERE ql.quotation_id = _quotation
        AND (
          ql.organization_id IS DISTINCT FROM _org
          OR ql.quantity IS NULL
          OR ql.quantity <= 0
          OR ql.quantity::text IN (
            'NaN','Infinity','-Infinity'
          )
          OR ql.unit_price IS NULL
          OR ql.unit_price < 0
          OR ql.unit_price::text IN (
            'NaN','Infinity','-Infinity'
          )
          OR ql.tax_rate IS NULL
          OR ql.tax_rate < 0
          OR ql.tax_rate > 100
          OR ql.tax_rate::text IN (
            'NaN','Infinity','-Infinity'
          )
          OR NOT EXISTS (
            SELECT 1
            FROM public.purchase_request_lines l
            WHERE l.id = ql.request_line_id
              AND l.request_id = _request
              AND l.organization_id = _org
          )
        )
  ) THEN

      RAISE EXCEPTION 'quotation_contains_invalid_lines'
        USING ERRCODE='22023';

  END IF;

  IF EXISTS (
      SELECT 1
      FROM public.supplier_quotation_lines ql
      WHERE ql.organization_id = _org
        AND ql.quotation_id = _quotation
      GROUP BY ql.request_line_id
      HAVING count(*) <> 1
  ) THEN

      RAISE EXCEPTION 'quotation_duplicate_request_lines'
        USING ERRCODE='22023';

  END IF;

  IF _q.total_amount IS DISTINCT FROM (
      SELECT coalesce(
        sum(
          round(ql.quantity * ql.unit_price,2)
          +
          round(
            ql.quantity * ql.unit_price * ql.tax_rate / 100,
            2
          )
        ),
        0
      )
      FROM public.supplier_quotation_lines ql
      WHERE ql.organization_id = _org
        AND ql.quotation_id = _quotation
  ) THEN

      RAISE EXCEPTION 'quotation_total_does_not_reconcile'
        USING ERRCODE='22023';

  END IF;

  IF _q.rfq_id IS NOT NULL AND NOT EXISTS
 (SELECT 1 FROM public.rfq_suppliers i
      WHERE i.rfq_id = _q.rfq_id AND i.supplier_id = _q.supplier_id AND i.organization_id = _org) THEN
    RAISE EXCEPTION 'supplier_not_invited' USING ERRCODE = '42501'; END IF;

  SELECT count(DISTINCT q.supplier_id)
    INTO _count

  FROM public.supplier_quotations q

  JOIN public.suppliers s
    ON s.id = q.supplier_id
    AND s.organization_id = _org

  WHERE q.request_id = _request

    AND q.organization_id = _org

    AND q.branch_id = _request_row.branch_id

    AND q.status IN ('received','selected')

    AND s.active IS TRUE

    AND public.neo_record_operationally_enabled(
        to_jsonb(s)
    ) IS TRUE

    AND q.total_amount IS NOT NULL

    AND q.total_amount >= 0

    AND q.total_amount::text NOT IN (
        'NaN','Infinity','-Infinity'
    )

    AND (
      q.valid_until IS NULL
      OR q.valid_until >= public.neo_local_today(
        _request_row.branch_id
      )
    )

    AND q.currency = public.neo_fact_currency(
      _org,
      _request_row.branch_id
    )

    AND (
      q.rfq_id IS NULL
      OR EXISTS (
        SELECT 1
        FROM public.rfq_suppliers i
        WHERE i.rfq_id = q.rfq_id
          AND i.supplier_id = q.supplier_id
          AND i.organization_id = _org
      )
    )

    AND NOT EXISTS (
      SELECT 1
      FROM public.purchase_request_lines l
      WHERE l.request_id = _request
        AND l.organization_id = _org
        AND (
          SELECT count(*)
          FROM public.supplier_quotation_lines ql
          WHERE ql.quotation_id = q.id
            AND ql.organization_id = _org
            AND ql.request_line_id = l.id
            AND ql.quantity = l.quantity
            AND ql.unit IS NOT DISTINCT FROM l.unit
            AND ql.stock_item_id IS NOT DISTINCT FROM l.stock_item_id
            AND ql.unit_price IS NOT NULL
            AND ql.unit_price >= 0
            AND ql.unit_price::text NOT IN (
              'NaN','Infinity','-Infinity'
            )
            AND ql.tax_rate BETWEEN 0 AND 100
        ) <> 1
    );

  IF _count < 3 AND NOT _single_source THEN
    RAISE EXCEPTION 'three_quotes_or_single_source_reason_required' USING ERRCODE = '22023'; END IF;
  UPDATE public.supplier_quotations SET selected = false, status = 'received',
    selected_by = NULL, selected_at = NULL, selection_reason = NULL
    WHERE request_id = _request AND organization_id = _org AND selected IS TRUE AND id <> _quotation;
  UPDATE public.supplier_quotations SET selected = true, status = 'selected',
    selected_by = auth.uid(), selected_at = now(),
    selection_reason = CASE WHEN _single_source THEN 'Single source: ' || trim(_reason) ELSE trim(_reason) END
    WHERE id = _quotation;
  RETURN jsonb_build_object('quotation_id', _quotation, 'selected', true);
END $function$
$recommendation$;
    REVOKE ALL ON FUNCTION public.neo_procurement_recommend_supplier_quote(uuid,uuid,text,boolean)
      FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.neo_procurement_recommend_supplier_quote(uuid,uuid,text,boolean) TO authenticated;
  END IF;

  FOREACH requirement IN ARRAY ARRAY[
    'public.neo_procurement_record_supplier_quote(uuid,uuid,jsonb,text,date)',
    'public.neo_procurement_recommend_supplier_quote(uuid,uuid,text,boolean)'
  ] LOOP
    IF has_function_privilege('anon', requirement, 'EXECUTE')
      OR NOT has_function_privilege('authenticated', requirement, 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected quotation execution privileges: %', requirement;
    END IF;
  END LOOP;
END;
$restore$;

NOTIFY pgrst, 'reload schema';
COMMIT;
