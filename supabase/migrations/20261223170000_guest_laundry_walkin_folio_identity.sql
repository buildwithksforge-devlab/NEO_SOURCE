-- Guest laundry is a billable hotel service. Keep in-house work on the exact
-- open guest folio; give a public/walk-in customer a dedicated folio so the
-- canonical Laundry revenue posting and cashier collection have a real target.
-- The client identity makes a retry after a lost response return the same order.
BEGIN;

ALTER TABLE public.guest_laundry_orders
  ADD COLUMN IF NOT EXISTS intake_idempotency_key text,
  ADD COLUMN IF NOT EXISTS intake_request_hash text;

CREATE UNIQUE INDEX IF NOT EXISTS guest_laundry_orders_intake_identity_idx
  ON public.guest_laundry_orders (organization_id, branch_id, intake_idempotency_key)
  WHERE intake_idempotency_key IS NOT NULL;

-- Keep a durable, append-only customer progress timeline on the same order.
-- Internal notes, garment-condition details and user-entered instructions are
-- deliberately excluded from this customer-visible event record.
CREATE TABLE IF NOT EXISTS public.guest_laundry_order_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  organization_id uuid NOT NULL,
  branch_id uuid,
  order_id uuid NOT NULL REFERENCES public.guest_laundry_orders(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN ('order_placed','status_changed','posting_changed','history_snapshot')),
  from_status text,
  to_status text,
  from_posting_status text,
  to_posting_status text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_user_id uuid,
  source_channel text
);
CREATE INDEX IF NOT EXISTS guest_laundry_order_events_order_time_idx
  ON public.guest_laundry_order_events (organization_id, branch_id, order_id, occurred_at, id);
ALTER TABLE public.guest_laundry_order_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.guest_laundry_order_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.guest_laundry_order_events TO authenticated;
DROP POLICY IF EXISTS guest_laundry_order_events_select ON public.guest_laundry_order_events;
CREATE POLICY guest_laundry_order_events_select
  ON public.guest_laundry_order_events FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.guest_laundry_orders o
    WHERE o.id = order_id
      AND o.organization_id = guest_laundry_order_events.organization_id
      AND o.branch_id IS NOT DISTINCT FROM guest_laundry_order_events.branch_id
      AND (public.in_my_branch_scope(o.organization_id, o.branch_id)
           OR o.assignee_id = auth.uid() OR o.created_by = auth.uid())
  ));

CREATE OR REPLACE FUNCTION public.neo_laundry_record_order_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $event$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.guest_laundry_order_events (
      organization_id, branch_id, order_id, event_type, to_status,
      to_posting_status, actor_user_id, source_channel
    ) VALUES (
      NEW.organization_id, NEW.branch_id, NEW.id, 'order_placed', NEW.status,
      NEW.posting_status, auth.uid(), NEW.source_channel
    );
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO public.guest_laundry_order_events (
      organization_id, branch_id, order_id, event_type, from_status, to_status,
      actor_user_id, source_channel
    ) VALUES (
      NEW.organization_id, NEW.branch_id, NEW.id, 'status_changed', OLD.status,
      NEW.status, auth.uid(), NEW.source_channel
    );
  END IF;
  IF NEW.posting_status IS DISTINCT FROM OLD.posting_status THEN
    INSERT INTO public.guest_laundry_order_events (
      organization_id, branch_id, order_id, event_type,
      from_posting_status, to_posting_status, actor_user_id, source_channel
    ) VALUES (
      NEW.organization_id, NEW.branch_id, NEW.id, 'posting_changed',
      OLD.posting_status, NEW.posting_status, auth.uid(), NEW.source_channel
    );
  END IF;
  RETURN NEW;
END;
$event$;
REVOKE ALL ON FUNCTION public.neo_laundry_record_order_event() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS guest_laundry_order_event_log ON public.guest_laundry_orders;
CREATE TRIGGER guest_laundry_order_event_log
  AFTER INSERT OR UPDATE OF status, posting_status ON public.guest_laundry_orders
  FOR EACH ROW EXECUTE FUNCTION public.neo_laundry_record_order_event();

-- Preserve visibility of pre-existing Laundry orders without inventing their
-- historical transitions: one explicit baseline snapshot per order.
INSERT INTO public.guest_laundry_order_events (
  organization_id, branch_id, order_id, event_type, to_status,
  to_posting_status, source_channel
)
SELECT o.organization_id, o.branch_id, o.id, 'history_snapshot', o.status,
       o.posting_status, o.source_channel
FROM public.guest_laundry_orders o
WHERE NOT EXISTS (
  SELECT 1 FROM public.guest_laundry_order_events e
  WHERE e.organization_id = o.organization_id
    AND e.branch_id IS NOT DISTINCT FROM o.branch_id AND e.order_id = o.id
);

CREATE OR REPLACE FUNCTION public.neo_guest_place_laundry_order(
  _org uuid,
  _branch uuid,
  _items jsonb,
  _express boolean,
  _handover text,
  _reservation uuid,
  _instructions text,
  _channel text,
  _intent_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_customer uuid;
  v_services jsonb;
  v_res public.reservations%ROWTYPE;
  v_stay public.stays%ROWTYPE;
  v_folio public.folios%ROWTYPE;
  v_existing public.guest_laundry_orders%ROWTYPE;
  v_resident boolean := false;
  v_folio_number text;
  v_order uuid;
  v_number text;
  v_item jsonb;
  v_price public.laundry_price_items%ROWTYPE;
  v_quantity numeric;
  v_unit_price numeric;
  v_line_total numeric;
  v_subtotal numeric := 0;
  v_tax numeric := 0;
  v_tax_rate numeric;
  v_payment_intent text := 'pay_on_collection';
  v_key text := nullif(btrim(_intent_key), '');
  v_hash text;
  v_count integer;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_signed_in');
  END IF;
  IF _org IS NULL OR _branch IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.branches b
    WHERE b.id = _branch AND b.organization_id = _org AND b.active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Select an active property in this organisation' USING ERRCODE = '42501';
  END IF;
  IF v_key IS NULL OR length(v_key) > 200 THEN
    RAISE EXCEPTION 'A laundry request identity is required';
  END IF;
  IF _handover NOT IN ('drop_off', 'collection', 'delivery') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_handover');
  END IF;
  IF _items IS NULL OR jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_items');
  END IF;

  SELECT c.id INTO v_customer
  FROM public.customers c
  WHERE c.auth_user_id = v_uid AND c.organization_id = _org AND c.merged_into_id IS NULL
  ORDER BY c.created_at DESC, c.id DESC
  LIMIT 1;
  IF v_customer IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_customer_record');
  END IF;

  v_hash := md5(jsonb_build_object(
    'branch', _branch, 'customer', v_customer, 'items', _items,
    'express', coalesce(_express, false), 'handover', _handover,
    'reservation', _reservation, 'instructions', nullif(btrim(_instructions), ''),
    'channel', coalesce(nullif(btrim(_channel), ''), 'NEO_APP')
  )::text);
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'guest-laundry:' || _org::text || ':' || _branch::text || ':' || v_uid::text || ':' || v_key, 0
  ));
  SELECT * INTO v_existing
  FROM public.guest_laundry_orders o
  WHERE o.organization_id = _org AND o.branch_id = _branch
    AND o.intake_idempotency_key = v_key AND o.requested_by_user = v_uid;
  IF v_existing.id IS NOT NULL THEN
    IF v_existing.intake_request_hash IS DISTINCT FROM v_hash THEN
      RAISE EXCEPTION 'This request identity already belongs to different laundry. Review the saved order before starting another.';
    END IF;
    SELECT f.folio_number INTO v_folio_number FROM public.folios f
    WHERE f.id = v_existing.folio_id AND f.organization_id = _org AND f.branch_id = _branch;
    RETURN jsonb_build_object(
      'ok', true, 'idempotent', true, 'order_id', v_existing.id,
      'laundry_number', v_existing.laundry_number, 'total', v_existing.total,
      'payment_intent', v_existing.payment_intent, 'resident', v_existing.resident,
      'folio_id', v_existing.folio_id, 'folio_number', v_folio_number
    );
  END IF;

  SELECT pe.services INTO v_services
  FROM public.neo_public_experience pe
  WHERE pe.organization_id = _org AND pe.branch_id = _branch;
  IF v_services IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'laundry_not_offered');
  END IF;

  IF _reservation IS NOT NULL THEN
    SELECT r.* INTO v_res
    FROM public.reservations r
    LEFT JOIN public.neo_stay_verifications v
      ON v.reservation_id = r.id AND v.auth_user_id = v_uid AND v.revoked_at IS NULL
    WHERE r.id = _reservation AND r.organization_id = _org AND r.branch_id = _branch
      AND (r.customer_id = v_customer OR v.id IS NOT NULL);
    IF v_res.id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'stay_not_yours');
    END IF;
    SELECT count(*) INTO v_count
    FROM public.stays s
    WHERE s.organization_id = _org AND s.branch_id = _branch
      AND s.reservation_id = _reservation AND s.checked_out_at IS NULL
      AND s.status IN ('in-house', 'checked-in');
    IF v_count <> 1 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'stay_not_active');
    END IF;
    SELECT * INTO v_stay
    FROM public.stays s
    WHERE s.organization_id = _org AND s.branch_id = _branch
      AND s.reservation_id = _reservation AND s.checked_out_at IS NULL
      AND s.status IN ('in-house', 'checked-in')
    FOR SHARE;
    -- A verified additional guest may use the reservation's stay folio even
    -- though the primary reservation customer owns the folio record.
    v_resident := true;
  END IF;

  IF v_resident AND coalesce((v_services->>'laundry_resident')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'resident_laundry_off');
  END IF;
  IF NOT v_resident AND coalesce((v_services->>'laundry_public')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'public_laundry_off');
  END IF;
  IF _handover = 'collection' AND NOT v_resident
     AND coalesce((v_services->>'laundry_collection')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'collection_off');
  END IF;
  IF _handover = 'delivery' AND coalesce((v_services->>'laundry_delivery')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'delivery_off');
  END IF;

  IF v_resident THEN
    SELECT count(*) INTO v_count
    FROM public.folios f
    WHERE f.organization_id = _org AND f.branch_id = _branch
      AND f.reservation_id = _reservation AND f.stay_id = v_stay.id
      AND f.folio_type = 'guest' AND f.status = 'open'
      AND f.corporate_account_id IS NULL AND f.group_booking_id IS NULL;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'The active stay must have exactly one open guest folio; Laundry will not select a group or corporate folio.';
    END IF;
    SELECT * INTO v_folio
    FROM public.folios f
    WHERE f.organization_id = _org AND f.branch_id = _branch
      AND f.reservation_id = _reservation AND f.stay_id = v_stay.id
      AND f.folio_type = 'guest' AND f.status = 'open'
      AND f.corporate_account_id IS NULL AND f.group_booking_id IS NULL
    FOR UPDATE;
    v_payment_intent := 'charge_to_room';
  ELSE
    v_folio_number := public.next_document_number('invoice');
    INSERT INTO public.folios (
      organization_id, branch_id, folio_number, folio_type, customer_id,
      currency, status, created_by
    ) VALUES (
      _org, _branch, v_folio_number, 'guest', v_customer,
      public.neo_fact_currency(_org, _branch), 'open', v_uid
    ) RETURNING * INTO v_folio;
  END IF;

  IF v_folio.currency IS DISTINCT FROM public.neo_fact_currency(_org, _branch) THEN
    RAISE EXCEPTION 'The guest folio currency differs from the property laundry currency';
  END IF;

  v_number := public.next_document_number('laundry');
  INSERT INTO public.guest_laundry_orders (
    organization_id, branch_id, laundry_number, customer_id, reservation_id, folio_id, room_id,
    service_type, express, special_instructions, status,
    source_channel, requested_by_user, handover_mode, payment_intent, resident,
    created_by, intake_idempotency_key, intake_request_hash
  ) VALUES (
    _org, _branch, v_number, v_customer, CASE WHEN v_resident THEN _reservation ELSE NULL END,
    v_folio.id, CASE WHEN v_resident THEN v_stay.room_id ELSE NULL END,
    'normal', coalesce(_express, false), nullif(btrim(_instructions), ''),
    CASE WHEN _handover = 'drop_off' THEN 'requested' ELSE 'awaiting-collection' END,
    coalesce(nullif(btrim(_channel), ''), 'NEO_APP'), v_uid, _handover,
    v_payment_intent, v_resident, v_uid, v_key, v_hash
  ) RETURNING id, laundry_number INTO v_order, v_number;

  FOR v_item IN SELECT value FROM jsonb_array_elements(_items) AS item(value) LOOP
    IF jsonb_typeof(v_item->'quantity') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Laundry quantity must be a positive number';
    END IF;
    v_quantity := (v_item->>'quantity')::numeric;
    IF v_quantity <= 0 OR v_quantity::text IN ('NaN', 'Infinity', '-Infinity') THEN
      RAISE EXCEPTION 'Laundry quantity must be positive and finite';
    END IF;
    SELECT * INTO v_price
    FROM public.laundry_price_items p
    WHERE p.id = nullif(v_item->>'price_item_id', '')::uuid
      AND p.organization_id = _org AND (p.branch_id = _branch OR p.branch_id IS NULL)
      AND p.active IS TRUE
    FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Laundry item is not on this hotel''s active price list';
    END IF;
    v_unit_price := CASE
      WHEN coalesce(_express, false) AND coalesce(v_price.express_price, 0) > 0
        THEN v_price.express_price ELSE v_price.normal_price END;
    v_tax_rate := coalesce(v_price.tax_rate, 0);
    IF v_unit_price < 0 OR v_tax_rate < 0
       OR v_unit_price::text IN ('NaN', 'Infinity', '-Infinity')
       OR v_tax_rate::text IN ('NaN', 'Infinity', '-Infinity') THEN
      RAISE EXCEPTION 'Correct the configured Laundry price or tax before accepting this order';
    END IF;
    v_line_total := round(v_quantity * v_unit_price, 2);
    v_subtotal := v_subtotal + v_line_total;
    v_tax := v_tax + round(v_line_total * v_tax_rate / 100.0, 2);
    INSERT INTO public.guest_laundry_items (
      organization_id, order_id, price_item_id, description, service_type,
      quantity, unit_price, tax_rate, line_total
    ) VALUES (
      _org, v_order, v_price.id, v_price.name, v_price.service_type,
      v_quantity, v_unit_price, v_tax_rate, v_line_total
    );
  END LOOP;
  IF v_subtotal <= 0 THEN
    RAISE EXCEPTION 'A Laundry order needs at least one item with a positive configured price';
  END IF;
  UPDATE public.guest_laundry_orders
  SET subtotal = v_subtotal, tax_amount = v_tax,
      total = v_subtotal + v_tax, updated_at = now()
  WHERE id = v_order AND organization_id = _org AND branch_id = _branch;

  RETURN jsonb_build_object(
    'ok', true, 'idempotent', false, 'order_id', v_order,
    'laundry_number', v_number, 'total', v_subtotal + v_tax,
    'payment_intent', v_payment_intent, 'resident', v_resident,
    'folio_id', v_folio.id, 'folio_number', v_folio.folio_number
  );
END;
$function$;

-- Return only the signed-in customer's own orders and the linked folio
-- summary, so resident and walk-in charges can be followed without exposing
-- any other guest's balance.
CREATE OR REPLACE FUNCTION public.neo_guest_my_laundry(_org uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_customer uuid;
  v_rows jsonb;
BEGIN
  IF v_uid IS NULL THEN RETURN '[]'::jsonb; END IF;
  SELECT c.id INTO v_customer
  FROM public.customers c
  WHERE c.auth_user_id = v_uid AND c.organization_id = _org AND c.merged_into_id IS NULL
  ORDER BY c.created_at DESC, c.id DESC
  LIMIT 1;
  IF v_customer IS NULL THEN RETURN '[]'::jsonb; END IF;

  SELECT coalesce(jsonb_agg(row_to_json(t) ORDER BY t.requested_at DESC), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT o.id, o.laundry_number, o.status, o.requested_at, o.delivered_at,
           o.total, o.payment_intent, o.handover_mode, o.express, o.resident,
           o.source_channel, b.name AS property_name,
           f.folio_number, f.balance AS folio_balance, f.status AS folio_status,
           (SELECT coalesce(jsonb_agg(jsonb_build_object(
                     'event_type', e.event_type, 'from_status', e.from_status,
                     'to_status', e.to_status,
                     'from_posting_status', e.from_posting_status,
                     'to_posting_status', e.to_posting_status,
                     'occurred_at', e.occurred_at) ORDER BY e.event_sequence), '[]'::jsonb)
              FROM public.guest_laundry_order_events e
             WHERE e.organization_id = o.organization_id AND e.branch_id IS NOT DISTINCT FROM o.branch_id
               AND e.order_id = o.id
               AND o.organization_id = _org AND o.customer_id = v_customer) AS events,
           (SELECT coalesce(jsonb_agg(jsonb_build_object(
                     'description', i.description, 'quantity', i.quantity,
                     'line_total', i.line_total)), '[]'::jsonb)
              FROM public.guest_laundry_items i
             WHERE i.order_id = o.id AND i.organization_id = _org) AS items
    FROM public.guest_laundry_orders o
    LEFT JOIN public.branches b ON b.id = o.branch_id AND b.organization_id = o.organization_id
    LEFT JOIN public.folios f ON f.id = o.folio_id AND f.organization_id = o.organization_id
                            AND f.branch_id = o.branch_id
    WHERE o.organization_id = _org AND o.customer_id = v_customer
    ORDER BY o.requested_at DESC
    LIMIT 40
  ) t;
  RETURN v_rows;
END;
$function$;

-- The old eight-argument routine could select any open folio for a reservation
-- and did not accept a retry identity. Force the guest app through this command.
REVOKE ALL ON FUNCTION public.neo_guest_place_laundry_order(uuid,uuid,jsonb,boolean,text,uuid,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.neo_guest_place_laundry_order(uuid,uuid,jsonb,boolean,text,uuid,text,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_guest_place_laundry_order(uuid,uuid,jsonb,boolean,text,uuid,text,text,text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.neo_guest_my_laundry(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_guest_my_laundry(uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
