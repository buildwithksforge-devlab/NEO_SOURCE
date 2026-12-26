BEGIN;

DO $migration$
DECLARE
  signature regprocedure := 'public.neo_payment_intent_open(text,uuid,text,numeric,uuid,text,text,text,uuid)'::regprocedure;
  definition text := replace(pg_get_functiondef(signature), E'\r\n', E'\n');
  declarations constant text := E'  env text;\nBEGIN';
  old_link constant text := $old$
    IF NOT EXISTS (
      SELECT 1 FROM public.pos_payments
       WHERE id = _link_id AND organization_id = org
    ) THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'link_not_found');
    END IF;
$old$;
  saved_tender constant text := $new$
    -- pos_provider_saved_tender_v1
    SELECT p.* INTO saved_pos_tender
    FROM public.pos_payments p
    WHERE p.id = _link_id
      AND p.organization_id = org
      AND p.branch_id = _branch
      AND public.neo_branch_in_scope(p.branch_id) IS TRUE
      AND p.order_id = _source_record
      AND p.method = _method
      AND p.amount = _amount
      AND p.currency IS NOT NULL
      AND (_currency IS NULL OR p.currency = _currency)
      AND p.status IN ('initiated', 'pending')
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'link_not_found',
        'detail', 'The saved POS payment is unavailable or does not match this request.');
    END IF;
    _currency := saved_pos_tender.currency;

    SELECT a.* INTO saved_intent
    FROM public.payment_attempts a
    WHERE a.organization_id = org
      AND a.branch_id = saved_pos_tender.branch_id
      AND a.payment_table = 'payment_intents'
      AND a.linked_table = 'pos_payments' AND a.linked_id = saved_pos_tender.id
      AND a.source_record_id = saved_pos_tender.order_id
      AND a.method = saved_pos_tender.method
      AND a.amount = saved_pos_tender.amount
      AND (a.currency = saved_pos_tender.currency OR a.currency IS NULL)
      AND a.state IN ('requested', 'pending')
    ORDER BY a.requested_at, a.id
    LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object('ok', true, 'intent_id', saved_intent.payment_id,
        'attempt_id', saved_intent.id, 'provider', saved_intent.provider_code,
        'environment', saved_intent.environment, 'reused', true);
    END IF;
$new$;
BEGIN
  IF strpos(definition, 'pos_provider_saved_tender_v1') > 0 THEN
    RETURN;
  END IF;
  IF strpos(definition, declarations) = 0
     OR strpos(definition, replace(old_link, E'\r\n', E'\n')) = 0 THEN
    RAISE EXCEPTION 'Payment intent definition differs; inspect before binding the POS tender';
  END IF;

  definition := replace(definition, declarations,
    E'  env text;\n  saved_pos_tender public.pos_payments;\n  saved_intent public.payment_attempts;\nBEGIN');
  EXECUTE replace(definition, replace(old_link, E'\r\n', E'\n'), saved_tender);
END;
$migration$;

DO $migration$
DECLARE
  signature regprocedure := 'public.neo_payment_intent_apply(text,text,text,text,jsonb)'::regprocedure;
  definition text := replace(pg_get_functiondef(signature), E'\r\n', E'\n');
  state_update constant text := E'  UPDATE public.payment_attempts\n     SET state = next_state,';
  confirmation constant text := $old$
      UPDATE public.pos_payments
         SET status = 'confirmed',
             provider_status = 'provider-confirmed',
             paid_at = COALESCE(paid_at, now()),
             external_reference = COALESCE(external_reference, NULLIF(_provider_reference, '')),
             updated_at = now()
       WHERE id = attempt.linked_id
         AND status IN ('initiated', 'pending')
       RETURNING order_id INTO ord;
$old$;
  validate_link constant text := $new$
  -- pos_provider_receipt_v1
  IF attempt.linked_table = 'pos_payments' THEN
    PERFORM 1 FROM public.pos_payments p
    WHERE p.id = attempt.linked_id
      AND p.organization_id = attempt.organization_id
      AND p.branch_id = attempt.branch_id
      AND p.order_id = attempt.source_record_id
      AND p.method = attempt.method AND p.amount = attempt.amount
      AND p.currency IS NOT NULL
      AND (attempt.currency IS NULL OR p.currency = attempt.currency)
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'linked_payment_mismatch');
    END IF;
  END IF;

$new$;
  issue_receipt constant text := $new$
      UPDATE public.pos_payments
         SET status = 'confirmed', provider_status = 'provider-confirmed',
             paid_at = COALESCE(paid_at, now()),
             external_reference = COALESCE(NULLIF(btrim(_provider_reference), ''), external_reference),
             receipt_number = COALESCE(NULLIF(btrim(receipt_number), ''),
               public.next_document_number('receipt', 'RCP', attempt.branch_id, attempt.organization_id)),
             updated_at = now()
       WHERE id = attempt.linked_id
         AND status IN ('initiated', 'pending')
       RETURNING order_id INTO ord;
$new$;
BEGIN
  IF strpos(definition, 'pos_provider_receipt_v1') > 0 THEN
    RETURN;
  END IF;
  IF strpos(definition, state_update) = 0
     OR strpos(definition, replace(confirmation, E'\r\n', E'\n')) = 0 THEN
    RAISE EXCEPTION 'Payment callback definition differs; inspect before binding the POS receipt';
  END IF;

  definition := replace(definition, state_update, validate_link || state_update);
  EXECUTE replace(definition, replace(confirmation, E'\r\n', E'\n'), issue_receipt);
END;
$migration$;

COMMIT;
