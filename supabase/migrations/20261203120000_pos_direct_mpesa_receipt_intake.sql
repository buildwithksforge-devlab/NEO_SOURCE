BEGIN;

-- A Paybill/Till receipt reported by staff is a claim for independent review.
-- The existing POS and receipt routines retain their scope and settlement checks.
CREATE OR REPLACE FUNCTION public.neo_pos_submit_direct_mpesa_receipt(
  _order uuid, _amount numeric, _account uuid, _receipt text, _evidence text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  receipt_code text := upper(btrim(coalesce(_receipt,'')));
  evidence text := btrim(coalesce(_evidence,''));
  account_name text;
  order_branch uuid;
  payment_id uuid;
  payment jsonb;
  claim_key text;
BEGIN
  IF auth.uid() IS NULL OR public.current_org_id() IS NULL THEN
    RAISE EXCEPTION 'Sign in before submitting a receipt' USING ERRCODE='42501';
  END IF;
  IF _order IS NULL OR _account IS NULL OR _amount IS NULL OR _amount <= 0
     OR _amount::text IN ('NaN','Infinity','-Infinity') OR _amount <> round(_amount,2)
     OR receipt_code !~ '^[A-Z0-9]{8,16}$' OR length(evidence) NOT BETWEEN 10 AND 1200 THEN
    RAISE EXCEPTION 'Enter the amount, receiving account, receipt code and evidence';
  END IF;
  SELECT branch_id INTO order_branch FROM public.pos_orders
  WHERE id=_order AND organization_id=public.current_org_id() AND currency='KES';
  IF order_branch IS NULL OR public.neo_branch_in_scope(order_branch) IS NOT TRUE THEN
    RAISE EXCEPTION 'Choose a KES bill in your property' USING ERRCODE='42501';
  END IF;
  SELECT name INTO account_name FROM public.neo_financial_accounts(order_branch)
  WHERE id=_account AND account_kind='mpesa' AND currency='KES' AND nullif(btrim(gl_code),'') IS NOT NULL;
  IF account_name IS NULL THEN
    RAISE EXCEPTION 'Choose a mapped KES M-Pesa receiving account at this property';
  END IF;

  claim_key := 'pos-direct-mpesa:' || _order::text || ':' || receipt_code;
  PERFORM pg_advisory_xact_lock(hashtextextended(claim_key,0));
  payment := public.pos_record_payment_attempt(
    _order_id => _order, _amount => _amount, _method => 'mpesa',
    _reference => claim_key, _idempotency_key => claim_key,
    _manual_confirm => false, _account => _account
  );
  payment_id := nullif(payment->>'payment_id','')::uuid;
  IF payment_id IS NULL OR payment->>'status' IS NULL
     OR payment->>'status' NOT IN ('pending','initiated','failed','confirmed') THEN
    RAISE EXCEPTION 'The pending payment could not be verified';
  END IF;
  RETURN public.neo_mpesa_receipt_review_request(
    payment_id, receipt_code, 'Receiving account: ' || left(account_name,150) || '. ' || evidence
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.neo_pos_submit_direct_mpesa_receipt(uuid,numeric,uuid,text,text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.neo_pos_submit_direct_mpesa_receipt(uuid,numeric,uuid,text,text)
  TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
