BEGIN;

DO $migration$
DECLARE
  _definition text := replace(pg_get_functiondef('public.neo_stores_shortage_to_pr(uuid,text)'::regprocedure),
    chr(13) || chr(10), chr(10));
  _lookup text := E'  FROM public.internal_requisitions\n  WHERE id = _requisition;';
  _scoped_lookup text := E'  FROM public.internal_requisitions\n  WHERE id = _requisition\n    AND organization_id = public.current_org_id()\n  FOR UPDATE;';
  _scope_check text := '  IF _req.branch_id IS NULL OR public.neo_branch_in_scope(_req.branch_id) IS NOT TRUE THEN';
  _handoff text := '  IF _req.purchase_request_id IS NOT NULL THEN';
  _quantity_cap text := 'COALESCE(l.quantity_approved, l.quantity_requested)';
  _state_check text := '  IF _req.status NOT IN (''awaiting-stores'', ''ready-for-issue'', ''partially-approved'', ''partially-issued'', ''issued'', ''received'') THEN';
BEGIN
  IF strpos(_definition, _scoped_lookup) > 0 AND strpos(_definition, _scope_check) > 0
     AND strpos(_definition, _state_check) > 0 AND strpos(_definition, _quantity_cap) = 0 THEN
    RETURN;
  END IF;
  IF strpos(_definition, _lookup) = 0 OR strpos(_definition, _handoff) = 0
     OR strpos(_definition, _quantity_cap) = 0 THEN
    RAISE EXCEPTION 'Unexpected requisition shortage function definition';
  END IF;

  -- Serialize shortage calculation with stock issue and repeated handoff requests.
  _definition := replace(_definition, _lookup, _scoped_lookup);
  _definition := replace(_definition, _handoff, _scope_check
      || E'\n    RAISE EXCEPTION ''Requisition belongs to a property outside your access scope'' USING ERRCODE = ''42501'';\n  END IF;\n\n'
      || _handoff);
  _definition := replace(_definition, '  CREATE TEMP TABLE _shortage', _state_check
      || E'\n    RAISE EXCEPTION ''The requisition must reach Stores before routing a shortage'' USING ERRCODE = ''23514'';\n  END IF;\n\n'
      || '  CREATE TEMP TABLE _shortage');
  _definition := replace(_definition, _quantity_cap, 'COALESCE(l.quantity_requested, 0)');
  EXECUTE _definition;
END;
$migration$;

DO $quotation$
DECLARE
  _definition text := pg_get_functiondef('public.neo_procurement_order_from_request(uuid,uuid,date,uuid,uuid)'::regprocedure);
  _multiple_guard text := 'IF _quote_count > 1 THEN';
  _required_quote text := 'select_an_itemized_supplier_quote_before_ordering';
BEGIN
  -- Older deployed order commands accept zero recommendations. Preserve their existing
  -- validation and posting logic while requiring exactly one eligible recommendation.
  IF strpos(_definition, _required_quote) > 0 THEN
    RETURN;
  END IF;
  IF strpos(_definition, _multiple_guard) = 0
     OR strpos(_definition, 'Resolve the multiple recommended quotations before creating this LPO') = 0 THEN
    RAISE EXCEPTION 'Unexpected purchase order quotation guard';
  END IF;
  EXECUTE replace(_definition, _multiple_guard,
    format(E'IF _quote_count = 0 THEN\n    RAISE EXCEPTION %L USING ERRCODE = ''22023'';\n  END IF;\n  %s',
      _required_quote, _multiple_guard));
END;
$quotation$;

NOTIFY pgrst, 'reload schema';
COMMIT;
