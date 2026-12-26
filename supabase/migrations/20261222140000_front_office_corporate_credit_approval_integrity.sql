-- Corporate credit terms must become active only through a completed,
-- non-self-approved Approval Centre decision. Pending accounts remain usable
-- for reservations and group planning, but cannot accept corporate charges.

ALTER TABLE public.approval_requests
  ADD COLUMN IF NOT EXISTS execution_payload jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.corporate_credit_settings
  ALTER COLUMN credit_status SET DEFAULT 'pending';

-- Backfill safe zero-limit settings for existing companies that predate the
-- credit-settings row. Existing settings and balances are not rewritten.
INSERT INTO public.corporate_credit_settings
  (organization_id, corporate_account_id, credit_status, credit_limit, created_by)
SELECT a.organization_id, a.id, 'pending', 0, a.created_by
FROM public.corporate_accounts a
WHERE NOT EXISTS (
  SELECT 1 FROM public.corporate_credit_settings s
  WHERE s.corporate_account_id = a.id
);

CREATE OR REPLACE FUNCTION public.neo_seed_corporate_credit_settings()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO public.corporate_credit_settings
    (organization_id, corporate_account_id, credit_status, credit_limit, created_by)
  VALUES (NEW.organization_id, NEW.id, 'pending', 0, NEW.created_by)
  ON CONFLICT (corporate_account_id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_seed_corporate_credit_settings ON public.corporate_accounts;
CREATE TRIGGER trg_seed_corporate_credit_settings
  AFTER INSERT ON public.corporate_accounts
  FOR EACH ROW EXECUTE FUNCTION public.neo_seed_corporate_credit_settings();

CREATE OR REPLACE FUNCTION public.neo_guard_corporate_credit_activation()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.credit_status = 'approved' AND NOT EXISTS (
    SELECT 1
    FROM public.approval_requests r
    WHERE r.id = NEW.last_approval_request_id
      AND r.organization_id = NEW.organization_id
      AND r.approval_type = 'credit-account'
      AND r.source_module = 'credit-account'
      AND r.source_record_id = NEW.corporate_account_id
      AND r.status = 'executing'
      AND r.execution_status = 'running'
      AND r.approver_id = NEW.approved_by
      AND NEW.approved_by IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Corporate credit can only be activated by the authorised approval workflow';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_corporate_credit_activation ON public.corporate_credit_settings;
CREATE TRIGGER trg_guard_corporate_credit_activation
  BEFORE INSERT OR UPDATE OF credit_status, credit_limit, approved_by, approved_at,
    last_approval_request_id ON public.corporate_credit_settings
  FOR EACH ROW EXECUTE FUNCTION public.neo_guard_corporate_credit_activation();

-- Execute a credit request in the same transaction as the final approval.
CREATE OR REPLACE FUNCTION public.neo_approval_execute(_request uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r public.approval_requests;
  _err text;
  _did boolean := false;
  _refund uuid;
  _terms integer;
  _account_name text;
BEGIN
  SELECT * INTO r FROM public.approval_requests WHERE id = _request FOR UPDATE;
  IF r.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'not found'); END IF;
  IF r.execution_status = 'succeeded' THEN
    RETURN jsonb_build_object('ok', true, 'idempotent', true);
  END IF;
  IF r.status NOT IN ('approved_pending_execution','execution_failed','executing') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'request is not awaiting execution');
  END IF;

  UPDATE public.approval_requests SET status = 'executing', execution_status = 'running' WHERE id = r.id;

  BEGIN
    -- Preserve the existing M-Pesa receipt-review approval path.
    IF r.approval_type = 'mpesa-receipt-review' THEN
      PERFORM public.neo_mpesa_receipt_review_execute(r.id);
      _did := true;
    END IF;

    UPDATE public.purchase_requests
       SET status = 'approved', approved_by = r.approver_id, approved_at = now()
     WHERE approval_request_id = r.id AND status <> 'approved';
    IF FOUND THEN _did := true; END IF;

    IF r.source_module = 'pos' AND r.source_record_id IS NOT NULL AND r.approval_type = 'void' THEN
      UPDATE public.pos_orders SET status = 'voided'
       WHERE id = r.source_record_id AND status <> 'voided';
      IF FOUND THEN _did := true; END IF;
    END IF;

    -- Preserve the existing folio and POS refund execution paths.
    FOR _refund IN
      SELECT id FROM public.refunds
       WHERE approval_request_id = r.id AND status NOT IN ('processed','rejected')
    LOOP
      UPDATE public.refunds
         SET status = 'processed', approved_by = r.approver_id, processed_at = now(), updated_at = now()
       WHERE id = _refund;
      PERFORM public.neo_finance_post_refund('folio_refund', _refund, true);
      _did := true;
    END LOOP;

    IF r.source_module = 'pos' AND r.approval_type = 'refund' AND r.source_record_id IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM public.pos_refund_requests WHERE id = r.source_record_id AND status = 'pending') THEN
        PERFORM public.neo_pos_refund_decide(r.source_record_id, true, 'Approved via approval request');
        _did := true;
      END IF;
    END IF;

    -- Preserve the independent cashier variance approval path.
    IF r.approval_type = 'cash-variance' THEN
      IF r.approver_id IS NULL OR r.approver_id = r.requester_id THEN
        RAISE EXCEPTION 'Cash variance requires an independent recorded approver';
      END IF;
      IF (
        SELECT count(*) FROM public.pos_shifts s
        WHERE s.review_approval_request_id = r.id
          AND s.organization_id = r.organization_id
          AND s.branch_id IS NOT DISTINCT FROM r.branch_id
      ) <> 1 THEN
        RAISE EXCEPTION 'Cash variance approval must link to exactly one property till';
      END IF;
      UPDATE public.pos_shifts s
         SET status = 'closed', reviewed_by = r.approver_id, reviewed_at = now(), updated_at = now()
       WHERE s.review_approval_request_id = r.id
         AND s.organization_id = r.organization_id
         AND s.branch_id IS NOT DISTINCT FROM r.branch_id
         AND s.cashier_id = r.requester_id
         AND s.status = 'variance-review'
         AND abs(s.variance) = r.amount
         AND nullif(btrim(s.variance_reason), '') IS NOT NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Till is not awaiting this variance decision, or its amount or maker differs';
      END IF;
      _did := true;
    END IF;

    -- A company credit request only executes after the independent final
    -- approval. The visible request text is compared to its stored payload.
    IF r.approval_type = 'credit-account' AND r.source_module = 'credit-account'
       AND r.source_record_id IS NOT NULL THEN
      IF r.approver_id IS NULL OR r.approver_id = r.requester_id THEN
        RAISE EXCEPTION 'A different authorised approver is required for corporate credit';
      END IF;
      IF r.amount IS NULL OR r.amount <= 0 THEN
        RAISE EXCEPTION 'Approved corporate credit limit must be greater than zero';
      END IF;
      SELECT a.legal_name INTO _account_name FROM public.corporate_accounts a
       WHERE a.id = r.source_record_id AND a.organization_id = r.organization_id
         AND a.account_status = 'active';
      IF _account_name IS NULL THEN
        RAISE EXCEPTION 'Corporate account is missing, inactive, or outside this organisation';
      END IF;
      IF position(lower(_account_name) in lower(r.reason)) = 0 THEN
        RAISE EXCEPTION 'Approval request does not identify the corporate account it will update';
      END IF;

      _terms := NULLIF(r.execution_payload->>'payment_terms_days', '')::integer;
      IF _terms IS NULL OR _terms < 0
         OR position(lower(format('requested limit %s', r.amount::text)) in lower(r.notes)) = 0
         OR position(lower(format('payment terms %s days', _terms)) in lower(r.notes)) = 0 THEN
        RAISE EXCEPTION 'Approved credit amount or payment terms do not match the request details shown to the approver';
      END IF;
      UPDATE public.corporate_credit_settings
         SET credit_status = 'approved',
             credit_limit = r.amount,
             payment_terms_days = COALESCE(_terms, payment_terms_days),
             approved_by = r.approver_id,
             approved_at = now(),
             last_approval_request_id = r.id,
             suspension_reason = '',
             updated_at = now()
       WHERE organization_id = r.organization_id
         AND corporate_account_id = r.source_record_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Corporate credit settings row is missing'; END IF;
      _did := true;
    END IF;

    UPDATE public.approval_requests
       SET status = 'completed',
           execution_status = CASE WHEN _did THEN 'succeeded' ELSE 'not_required' END,
           execution_error = '', executed_at = now(), completed_at = now()
     WHERE id = r.id;
    RETURN jsonb_build_object('ok', true, 'executed', _did);
  EXCEPTION WHEN OTHERS THEN
    _err := SQLERRM;
    UPDATE public.approval_requests
       SET status = 'execution_failed', execution_status = 'failed', execution_error = _err
     WHERE id = r.id;
    INSERT INTO public.approval_execution_failures
      (organization_id, request_id, source_module, source_record_id, error_message)
    VALUES (r.organization_id, r.id, r.source_module, r.source_record_id, _err);
    RETURN jsonb_build_object('ok', false, 'error', _err);
  END;
END;
$$;

-- Serialize corporate folio charges on the credit-settings row. The existing
-- check remains the single balance/expiry/property guard; this lock ensures
-- simultaneous charges re-read exposure after the prior transaction commits.
CREATE OR REPLACE FUNCTION public.corp_assert_credit(
  _account uuid, _branch uuid, _customer uuid, _amount numeric)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO 'public', pg_temp AS $$
DECLARE _res jsonb;
BEGIN
  PERFORM 1 FROM public.corporate_credit_settings
   WHERE corporate_account_id = _account
     AND organization_id = public.current_org_id()
   FOR UPDATE;
  _res := public.corp_credit_check(_account, _branch, _customer, _amount);
  IF NOT (_res->>'allowed')::boolean THEN
    RAISE EXCEPTION 'Corporate credit refused: %', array_to_string(
      ARRAY(SELECT jsonb_array_elements_text(_res->'reasons')), '; ');
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.neo_seed_corporate_credit_settings() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.neo_guard_corporate_credit_activation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.neo_approval_execute(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.corp_assert_credit(uuid,uuid,uuid,numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_approval_execute(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.corp_assert_credit(uuid,uuid,uuid,numeric) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
