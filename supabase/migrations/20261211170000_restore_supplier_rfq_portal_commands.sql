BEGIN;

-- Restore missing RFQ portal commands using the reviewed November migration chain.
-- Preserve each installed routine and its permissions.
DO $restore$
DECLARE
  dependency text;
BEGIN
  FOREACH dependency IN ARRAY ARRAY[
    'auth.uid()',
    'public.current_org_id()',
    'public.has_permission(text,text)',
    'public.is_org_admin()',
    'public.neo_branch_in_scope(uuid)',
    'public.neo_fact_timezone(uuid,uuid)',
    'public.neo_local_today(uuid)',
    'public.neo_record_operationally_enabled(jsonb)'
  ] LOOP
    IF to_regprocedure(dependency) IS NULL THEN
      RAISE EXCEPTION 'Missing RFQ routine prerequisite: %', dependency;
    END IF;
  END LOOP;

  IF to_regprocedure('public.next_document_number(text,text,uuid)') IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_proc
       WHERE oid = to_regprocedure('public.next_document_number(text,text,uuid,uuid)')
         AND pronargdefaults >= 1
     ) THEN
    RAISE EXCEPTION 'Missing property-scoped RFQ document numbering';
  END IF;

  FOREACH dependency IN ARRAY ARRAY[
    'public.branches',
    'public.suppliers',
    'public.stock_items',
    'public.neo_access_relationships',
    'public.purchase_requests',
    'public.purchase_request_lines',
    'public.purchase_orders',
    'public.rfqs',
    'public.rfq_suppliers',
    'public.supplier_quotations',
    'public.supplier_quotation_lines',
    'public.procurement_attempts'
  ] LOOP
    IF to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'Missing RFQ table prerequisite: %', dependency;
    END IF;
  END LOOP;

  IF to_regprocedure('public.neo_procurement_create_rfq(uuid,uuid[],date,uuid,text,text)') IS NULL THEN
    EXECUTE $routine0$
CREATE FUNCTION public.neo_procurement_create_rfq(_request uuid, _suppliers uuid[], _closes_at date, _attempt uuid, _title text DEFAULT NULL::text, _notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE _org uuid := public.current_org_id(); _r public.purchase_requests%ROWTYPE;
  _rfq uuid; _number text; _prior jsonb; _supplier_count integer;
BEGIN
  IF _org IS NULL OR NOT (public.has_permission('procurement','quotations.manage')
    OR public.has_permission('procurement','orders.create') OR public.is_org_admin()) THEN
    RAISE EXCEPTION 'insufficient_privilege' USING ERRCODE='42501'; END IF;
  IF _attempt IS NULL THEN RAISE EXCEPTION 'attempt_key_required' USING ERRCODE='22023'; END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      _org::text || ':rfq.create:' || _attempt::text,
      0
    )
  );

  IF auth.uid() IS NULL THEN

    RAISE EXCEPTION 'authentication_required'
      USING ERRCODE='42501';

  END IF;

  IF _suppliers IS NULL

    OR cardinality(_suppliers) = 0

    OR array_position(_suppliers,NULL::uuid) IS NOT NULL

    OR cardinality(_suppliers) <> (

      SELECT count(DISTINCT s)

      FROM unnest(_suppliers) s

    )

  THEN

    RAISE EXCEPTION 'invalid_supplier_invitation_list'
      USING ERRCODE='22023';

  END IF;

  PERFORM pg_advisory_xact_lock(

    hashtextextended(

      _org::text || ':rfq.create:' || _attempt::text,

      0

    )

  );

  SELECT result INTO _prior
  FROM public.procurement_attempts

  WHERE organization_id = _org

    AND action = 'rfq.create'

    AND attempt_key = _attempt;

  IF _prior IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.rfqs f
      WHERE f.id = (_prior->>'id')::uuid
        AND f.organization_id = _org
        AND f.request_id = _request
        AND public.neo_branch_in_scope(f.branch_id) IS TRUE
    ) THEN
      RAISE EXCEPTION 'rfq_attempt_outside_authorized_scope'
        USING ERRCODE='42501';
    END IF;

    IF EXISTS (
      SELECT supplier_id
      FROM public.rfq_suppliers
      WHERE rfq_id = (_prior->>'id')::uuid
        AND organization_id = _org
      EXCEPT
      SELECT unnest(_suppliers)
    ) OR EXISTS (
      SELECT unnest(_suppliers)
      EXCEPT
      SELECT supplier_id
      FROM public.rfq_suppliers
      WHERE rfq_id = (_prior->>'id')::uuid
        AND organization_id = _org
    ) THEN
      RAISE EXCEPTION 'rfq_attempt_supplier_mismatch'
        USING ERRCODE='22023';
    END IF;

    RETURN _prior || jsonb_build_object('replayed', true);
  END IF;

  SELECT * INTO _r FROM public.purchase_requests WHERE id = _request
    AND organization_id = _org FOR UPDATE;
  IF _r.id IS NULL OR _r.status <> 'approved' OR _r.branch_id IS NULL
    OR NOT public.neo_branch_in_scope(_r.branch_id) THEN
    RAISE EXCEPTION 'approved_property_request_required' USING ERRCODE='22023'; END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_orders WHERE request_id = _request
    AND organization_id = _org AND status NOT IN ('cancelled','voided')) THEN
    RAISE EXCEPTION 'request_already_ordered' USING ERRCODE='22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.purchase_request_lines WHERE request_id = _request
    AND organization_id = _org) THEN
    RAISE EXCEPTION 'request_has_no_lines' USING ERRCODE='22023'; END IF;
  _supplier_count := (SELECT count(DISTINCT x) FROM unnest(_suppliers) x);
  IF COALESCE(_supplier_count, 0) = 0 OR
    _supplier_count <> (SELECT count(*) FROM public.suppliers

WHERE organization_id = _org
  AND id = ANY(_suppliers)
  AND active IS TRUE
  AND public.neo_record_operationally_enabled(
      to_jsonb(suppliers)
  ) IS TRUE) THEN

    RAISE EXCEPTION 'invalid_supplier_invitation' USING ERRCODE='22023'; END IF;
  IF _closes_at IS NOT NULL AND _closes_at < public.neo_local_today(_r.branch_id) THEN
    RAISE EXCEPTION 'closing_date_in_past' USING ERRCODE='22023'; END IF;

  IF EXISTS (
    SELECT 1
    FROM public.purchase_request_lines l
    WHERE l.request_id = _request
      AND l.organization_id = _org
      AND (
        l.quantity IS NULL
        OR l.quantity <= 0
        OR l.quantity::text IN (
          'NaN','Infinity','-Infinity'
        )
        OR NULLIF(btrim(l.unit),'') IS NULL
      )
  ) THEN
    RAISE EXCEPTION 'invalid_purchase_request_line_quantity_or_unit'
      USING ERRCODE='22023';
  END IF;

  _number := public.next_document_number(
    'rfq',
    'RFQ',
    _r.branch_id
  );

  IF _number IS NULL OR length(btrim(_number)) = 0 THEN
    RAISE EXCEPTION 'rfq_number_generation_failed';
  END IF;

  INSERT INTO public.rfqs (organization_id, branch_id, request_id, rfq_number,
    title, status, issued_at, closes_at, notes, created_by)
  VALUES (_org, _r.branch_id, _request, _number, NULLIF(trim(_title),''),
    'issued', now(), ((_closes_at + 1)::timestamp AT TIME ZONE public.neo_fact_timezone(_org, _r.branch_id)), NULLIF(trim(_notes),''), auth.uid())
  RETURNING id INTO _rfq;
  INSERT INTO public.rfq_suppliers (organization_id, rfq_id, supplier_id, dispatch_state)
    SELECT _org, _rfq, id, 'prepared' FROM public.suppliers
      WHERE organization_id = _org AND id = ANY(_suppliers);
  _prior := jsonb_build_object('id', _rfq, 'rfq_number', _number,
    'invited', _supplier_count, 'dispatch_state', 'prepared');
  INSERT INTO public.procurement_attempts
    (organization_id, action, attempt_key, record_id, result)
  VALUES (_org, 'rfq.create', _attempt, _rfq, _prior);
  RETURN _prior;
END $function$
$routine0$;
    REVOKE ALL ON FUNCTION public.neo_procurement_create_rfq(uuid,uuid[],date,uuid,text,text) FROM PUBLIC, anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION public.neo_procurement_create_rfq(uuid,uuid[],date,uuid,text,text) TO authenticated;
  END IF;

  IF to_regprocedure('public.neo_partner_supplier_rfqs(uuid,uuid)') IS NULL THEN
    EXECUTE $routine1$
CREATE FUNCTION public.neo_partner_supplier_rfqs(_branch uuid, _relationship uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE _rel public.neo_access_relationships%ROWTYPE; _org uuid;
BEGIN
  SELECT organization_id INTO _org FROM public.branches WHERE id = _branch AND active IS TRUE;
  SELECT * INTO _rel FROM public.neo_access_relationships
   WHERE id = _relationship AND auth_user_id = auth.uid() AND door = 'partner'
     AND status = 'active' AND organization_id = _org AND supplier_id IS NOT NULL
     AND (branch_id IS NULL OR branch_id = _branch);
  IF _rel.id IS NULL THEN RAISE EXCEPTION 'supplier_access_denied' USING ERRCODE = '42501'; END IF;
  RETURN COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.issued_at DESC) FROM (

    SELECT f.id, f.rfq_number, f.title, f.notes, f.issued_at, f.closes_at,

      invited.dispatch_state,

      CASE

        WHEN f.closes_at IS NOT NULL
          AND now() > f.closes_at
        THEN 'closed'

        WHEN NOT EXISTS (
          SELECT 1
          FROM public.purchase_requests pr
          WHERE pr.id = f.request_id
            AND pr.organization_id = _org
            AND pr.status = 'approved'
        )
        THEN 'request-unavailable'

        WHEN EXISTS (
          SELECT 1
          FROM public.purchase_orders po
          WHERE po.request_id = f.request_id
            AND po.organization_id = _org
            AND po.status NOT IN ('cancelled','voided')
        )
        THEN 'ordered'

        WHEN EXISTS (
          SELECT 1
          FROM public.supplier_quotations sq
          WHERE sq.rfq_id = f.id
            AND sq.organization_id = _org
            AND sq.supplier_id = _rel.supplier_id
            AND sq.selected IS TRUE
        )
        THEN 'selected'

        ELSE 'accepting-quotations'

      END AS response_state,

      (SELECT s.currency FROM public.suppliers s WHERE s.id = _rel.supplier_id
        AND s.organization_id = _org) AS currency,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', l.id, 'description', COALESCE(i.name, l.description),
        'quantity', l.quantity, 'unit', l.unit) ORDER BY l.created_at, l.id), '[]'::jsonb)
       FROM public.purchase_request_lines l LEFT JOIN public.stock_items i ON i.id = l.stock_item_id
       WHERE l.request_id = f.request_id AND l.organization_id = _org) AS lines,
      (SELECT jsonb_build_object('number', q.quotation_number, 'total', q.total_amount,
        'status', q.status, 'submitted_at', q.created_at)
       FROM public.supplier_quotations q WHERE q.rfq_id = f.id
         AND q.supplier_id = _rel.supplier_id AND q.organization_id = _org
         AND q.status <> 'superseded' ORDER BY q.created_at DESC LIMIT 1) AS response
    FROM public.rfqs f
    JOIN public.rfq_suppliers invited ON invited.rfq_id = f.id
      AND invited.supplier_id = _rel.supplier_id AND invited.organization_id = _org
    WHERE f.organization_id = _org AND f.branch_id = _branch AND f.status = 'issued'

       AND invited.dispatch_state IN (
         'prepared',
         'ready-to-send',
         'downloaded',
         'marked-sent',
         'sent'
       )
       AND EXISTS (
         SELECT 1
         FROM public.suppliers s
         WHERE s.id = _rel.supplier_id
           AND s.organization_id = _org
           AND s.active IS TRUE
           AND public.neo_record_operationally_enabled(
             to_jsonb(s)
           ) IS TRUE
       )

    ORDER BY f.issued_at DESC LIMIT 50
  ) r), '[]'::jsonb);
END $function$
$routine1$;
    REVOKE ALL ON FUNCTION public.neo_partner_supplier_rfqs(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION public.neo_partner_supplier_rfqs(uuid,uuid) TO authenticated;
  END IF;

  IF to_regprocedure('public.neo_partner_supplier_quote_submit(uuid,uuid,uuid,jsonb,text,uuid)') IS NULL THEN
    EXECUTE $routine2$
CREATE FUNCTION public.neo_partner_supplier_quote_submit(_branch uuid, _relationship uuid, _rfq uuid, _lines jsonb, _notes text DEFAULT NULL::text, _attempt uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE _rel public.neo_access_relationships%ROWTYPE; _org uuid; _f public.rfqs%ROWTYPE;
  _line jsonb; _id uuid; _price numeric; _tax numeric; _lead integer;
  _total numeric := 0; _expected integer; _quote uuid; _number text; _prior jsonb; _currency text;
BEGIN
  SELECT organization_id INTO _org FROM public.branches WHERE id = _branch AND active IS TRUE;
  SELECT * INTO _rel FROM public.neo_access_relationships
   WHERE id = _relationship AND auth_user_id = auth.uid() AND door = 'partner'
     AND status = 'active' AND organization_id = _org AND supplier_id IS NOT NULL
     AND (branch_id IS NULL OR branch_id = _branch);
  IF _rel.id IS NULL THEN RAISE EXCEPTION 'supplier_access_denied' USING ERRCODE = '42501'; END IF;
  SELECT currency INTO _currency FROM public.suppliers

    WHERE id = _rel.supplier_id
      AND organization_id = _org
      AND active IS TRUE
      AND public.neo_record_operationally_enabled(
        to_jsonb(suppliers)
      ) IS TRUE;

  IF _currency IS NULL THEN RAISE EXCEPTION 'supplier_not_active' USING ERRCODE='22023'; END IF;
  IF _attempt IS NULL THEN RAISE EXCEPTION 'attempt_key_required' USING ERRCODE='22023'; END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      _org::text || ':partner.quote.submit:' || _attempt::text,
      0
    )
  );

  SELECT result INTO _prior FROM public.procurement_attempts WHERE organization_id = _org

    AND action = 'partner.quote.submit' AND attempt_key = _attempt;
  IF _prior IS NOT NULL THEN
    IF _prior->>'rfq_id' <> _rfq::text THEN
      RAISE EXCEPTION 'attempt_key_reused' USING ERRCODE='22023'; END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.supplier_quotations q
      WHERE q.id = (_prior->>'quotation_id')::uuid
        AND q.organization_id = _org
        AND q.supplier_id = _rel.supplier_id
        AND q.branch_id = _branch
        AND q.rfq_id = _rfq
    ) THEN
      RAISE EXCEPTION 'quotation_attempt_outside_supplier_scope'
        USING ERRCODE='42501';
    END IF;

    IF jsonb_typeof(_lines) IS DISTINCT FROM 'array' THEN

      RAISE EXCEPTION 'quote_lines_required'
        USING ERRCODE='22023';

    END IF;

    IF NOT EXISTS (

      SELECT 1

      FROM public.supplier_quotations q

      WHERE q.id = (_prior->>'quotation_id')::uuid

        AND q.organization_id = _org

        AND q.branch_id = _branch

        AND q.rfq_id = _rfq

        AND q.supplier_id = _rel.supplier_id

        AND q.notes IS NOT DISTINCT FROM
          NULLIF(trim(_notes),'')

        AND (

          SELECT count(*)

          FROM public.supplier_quotation_lines l

          WHERE l.quotation_id = q.id

            AND l.organization_id = _org

        ) = jsonb_array_length(_lines)

        AND (

          SELECT count(
            DISTINCT x->>'request_line_id'
          )

          FROM jsonb_array_elements(_lines) x

        ) = jsonb_array_length(_lines)

        AND NOT EXISTS (

          SELECT 1

          FROM jsonb_array_elements(_lines) x

          WHERE NOT EXISTS (

            SELECT 1

            FROM public.supplier_quotation_lines l

            WHERE l.quotation_id = q.id

              AND l.organization_id = _org

              AND l.request_line_id =
                (x->>'request_line_id')::uuid

              AND l.unit_price =
                (x->>'unit_price')::numeric

              AND l.tax_rate =
                coalesce(
                  (x->>'tax_rate')::numeric,0
                )

              AND l.lead_time_days IS NOT DISTINCT FROM
                nullif(
                  x->>'lead_time_days',''
                )::integer

              AND l.notes IS NOT DISTINCT FROM
                nullif(trim(x->>'notes'),'')

          )

        )

    ) THEN

      RAISE EXCEPTION 'quotation_retry_payload_mismatch'
        USING ERRCODE='22023';

    END IF;

    RETURN _prior || jsonb_build_object('replayed',true);

  END IF;
  SELECT * INTO _f FROM public.rfqs WHERE id = _rfq AND organization_id = _org
    AND branch_id = _branch AND status = 'issued' FOR UPDATE;
  IF _f.id IS NULL OR NOT EXISTS (SELECT 1 FROM public.rfq_suppliers
      WHERE rfq_id = _rfq AND supplier_id = _rel.supplier_id AND organization_id = _org

        AND dispatch_state IN (
          'prepared',
          'ready-to-send',
          'downloaded',
          'marked-sent',
          'sent'
        ))

    THEN RAISE EXCEPTION 'rfq_not_available' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM public.purchase_requests WHERE id = _f.request_id
    AND organization_id = _org FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.purchase_requests WHERE id = _f.request_id
    AND organization_id = _org AND status = 'approved') THEN
    RAISE EXCEPTION 'request_not_approved' USING ERRCODE='22023'; END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_orders WHERE request_id = _f.request_id
    AND organization_id = _org AND status NOT IN ('cancelled','voided')) THEN
    RAISE EXCEPTION 'request_already_ordered' USING ERRCODE='22023'; END IF;
  IF _f.closes_at IS NOT NULL AND now() > _f.closes_at THEN
    RAISE EXCEPTION 'rfq_closed' USING ERRCODE = '22023'; END IF;
  IF EXISTS (SELECT 1 FROM public.supplier_quotations WHERE rfq_id = _rfq
    AND supplier_id = _rel.supplier_id AND selected IS TRUE) THEN
    RAISE EXCEPTION 'quotation_already_selected' USING ERRCODE = '22023'; END IF;
  IF jsonb_typeof(_lines) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'quote_lines_required' USING ERRCODE = '22023'; END IF;
  SELECT count(*) INTO _expected FROM public.purchase_request_lines
    WHERE request_id = _f.request_id AND organization_id = _org;
  IF _expected = 0 OR jsonb_array_length(_lines) <> _expected THEN
    RAISE EXCEPTION 'quote_every_requested_line' USING ERRCODE = '22023'; END IF;
  FOR _line IN SELECT value FROM jsonb_array_elements(_lines) LOOP
    IF jsonb_typeof(_line) <> 'object' OR (_line->>'request_line_id') IS NULL
      OR (_line->>'unit_price') IS NULL THEN
      RAISE EXCEPTION 'invalid_quote_line' USING ERRCODE = '22023'; END IF;
    _id := (_line->>'request_line_id')::uuid;
    _price := (_line->>'unit_price')::numeric;
    _tax := COALESCE((_line->>'tax_rate')::numeric, 0);
    _lead := NULLIF(_line->>'lead_time_days', '')::integer;

IF _price IS NULL
  OR _price::text IN ('NaN','Infinity','-Infinity')
  OR _tax::text IN ('NaN','Infinity','-Infinity')
  OR _price < 0 OR _price > 100000000
  OR _tax < 0 OR _tax > 100

      OR (_lead IS NOT NULL AND (_lead < 0 OR _lead > 3650)) THEN
      RAISE EXCEPTION 'invalid_quote_price_or_terms' USING ERRCODE = '22023'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.purchase_request_lines l WHERE l.id = _id
      AND l.request_id = _f.request_id AND l.organization_id = _org) THEN
      RAISE EXCEPTION 'quote_line_not_in_request' USING ERRCODE = '22023'; END IF;
  END LOOP;
  IF (SELECT count(DISTINCT x->>'request_line_id') FROM jsonb_array_elements(_lines) x) <> _expected THEN
    RAISE EXCEPTION 'duplicate_quote_line' USING ERRCODE = '22023'; END IF;
  UPDATE public.supplier_quotations SET status = 'superseded'
    WHERE rfq_id = _rfq AND supplier_id = _rel.supplier_id
      AND organization_id = _org AND status = 'received';
  _number := 'SQ-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
  INSERT INTO public.supplier_quotations
    (organization_id, branch_id, supplier_id, request_id, rfq_id, quotation_number,
      status, notes, valid_until, total_amount, currency)
    VALUES (_org, _branch, _rel.supplier_id, _f.request_id, _rfq, _number,
      'received', NULLIF(trim(_notes), ''), NULL, 0, _currency)
    RETURNING id INTO _quote;
  INSERT INTO public.supplier_quotation_lines
    (organization_id, quotation_id, request_line_id, stock_item_id, description,
      quantity, unit, unit_price, tax_rate, lead_time_days, notes)
  SELECT _org, _quote, l.id, l.stock_item_id, l.description, l.quantity, l.unit,
    (x.value->>'unit_price')::numeric, COALESCE((x.value->>'tax_rate')::numeric, 0),
    NULLIF(x.value->>'lead_time_days', '')::integer, NULLIF(trim(x.value->>'notes'), '')
  FROM jsonb_array_elements(_lines) x
  JOIN public.purchase_request_lines l ON l.id = (x.value->>'request_line_id')::uuid
    AND l.request_id = _f.request_id AND l.organization_id = _org;
  SELECT COALESCE(sum(round(quantity * unit_price, 2) +
    round(quantity * unit_price * tax_rate / 100, 2)), 0)
    INTO _total FROM public.supplier_quotation_lines WHERE quotation_id = _quote;
  UPDATE public.supplier_quotations SET total_amount = _total WHERE id = _quote;
  UPDATE public.rfq_suppliers SET responded_at = now() WHERE rfq_id = _rfq
    AND supplier_id = _rel.supplier_id AND organization_id = _org;
  _prior := jsonb_build_object('quotation_id', _quote, 'quotation_number', _number,
    'total_amount', _total, 'rfq_id', _rfq);
  INSERT INTO public.procurement_attempts (organization_id, action, attempt_key, record_id, result)
    VALUES (_org, 'partner.quote.submit', _attempt, _quote, _prior);
  RETURN _prior;
END $function$
$routine2$;
    REVOKE ALL ON FUNCTION public.neo_partner_supplier_quote_submit(uuid,uuid,uuid,jsonb,text,uuid) FROM PUBLIC, anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION public.neo_partner_supplier_quote_submit(uuid,uuid,uuid,jsonb,text,uuid) TO authenticated;
  END IF;

  IF to_regprocedure('public.neo_procurement_record_rfq_dispatch(uuid,text,text)') IS NULL THEN
    EXECUTE $routine3$
CREATE FUNCTION public.neo_procurement_record_rfq_dispatch(
  _invite uuid, _channel text, _note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _org uuid := public.current_org_id(); _branch uuid; _state text;
BEGIN
  IF _org IS NULL OR NOT (public.has_permission('procurement','quotations.manage')
    OR public.has_permission('procurement','orders.create') OR public.is_org_admin()) THEN
    RAISE EXCEPTION 'insufficient_privilege' USING ERRCODE='42501'; END IF;
  IF _channel NOT IN ('email','whatsapp','hand-delivered') THEN
    RAISE EXCEPTION 'dispatch_channel_required' USING ERRCODE='22023'; END IF;
  SELECT f.branch_id, i.dispatch_state INTO _branch, _state
    FROM public.rfq_suppliers i JOIN public.rfqs f ON f.id = i.rfq_id
    WHERE i.id = _invite AND i.organization_id = _org AND f.organization_id = _org
      AND f.status = 'issued' FOR UPDATE OF i;
  IF _branch IS NULL OR NOT public.neo_branch_in_scope(_branch) THEN
    RAISE EXCEPTION 'invitation_not_available' USING ERRCODE='42501'; END IF;
  IF _state IN ('marked-sent','sent') THEN
    RETURN jsonb_build_object('dispatch_state', _state, 'replayed', true); END IF;
  UPDATE public.rfq_suppliers SET dispatch_state = 'marked-sent',
    dispatch_channel = _channel, dispatch_note = NULLIF(trim(_note),''),
    dispatched_at = now(), dispatched_by = auth.uid() WHERE id = _invite;
  RETURN jsonb_build_object('dispatch_state', 'marked-sent');
END $$
$routine3$;
    REVOKE ALL ON FUNCTION public.neo_procurement_record_rfq_dispatch(uuid,text,text) FROM PUBLIC, anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION public.neo_procurement_record_rfq_dispatch(uuid,text,text) TO authenticated;
  END IF;
END;
$restore$;

NOTIFY pgrst, 'reload schema';
COMMIT;
