CREATE OR REPLACE FUNCTION public.neo_pms_verify_direct_mpesa_receipt(
  _folio uuid, _amount numeric, _account uuid, _receipt text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  org uuid := public.current_org_id();
  actor uuid := auth.uid();
  code text := upper(btrim(coalesce(_receipt,'')));
  bill public.folios;
  notice public.neo_mpesa_direct_notices;
  payment public.payments;
  verified_payment uuid;
  claim_key text;
BEGIN
  IF org IS NULL OR actor IS NULL OR
     (public.has_permission('pms','payments.record') OR public.is_org_admin()) IS NOT TRUE THEN
    RAISE EXCEPTION 'Folio payment permission required' USING ERRCODE='42501';
  END IF;
  IF _account IS NULL OR _amount IS NULL OR NOT (_amount BETWEEN .01 AND 100000000)
     OR _amount <> round(_amount,2) OR code !~ '^[A-Z0-9]{8,16}$' THEN
    RAISE EXCEPTION 'Enter a valid M-Pesa amount, receiving account and receipt code';
  END IF;

  SELECT * INTO bill FROM public.folios WHERE id=_folio AND organization_id=org;
  IF bill.id IS NULL OR bill.branch_id IS NULL OR bill.currency IS DISTINCT FROM 'KES'
     OR public.neo_branch_in_scope(bill.branch_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Choose a KES folio in your property' USING ERRCODE='42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mpesa-receipt:'||org::text||':'||code,0));
  PERFORM public.neo_pms_collection_lock(bill.id);
  SELECT * INTO STRICT bill FROM public.folios
    WHERE id=_folio AND organization_id=org FOR UPDATE;
  IF bill.branch_id IS NULL OR bill.currency IS DISTINCT FROM 'KES'
     OR public.neo_branch_in_scope(bill.branch_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Folio property or currency changed' USING ERRCODE='42501';
  END IF;

  BEGIN
    SELECT n.* INTO STRICT notice
      FROM public.neo_mpesa_direct_notices n
     WHERE n.organization_id=org AND n.branch_id=bill.branch_id AND n.receiving_account_id=_account
       AND n.receipt=code AND n.amount=_amount
       AND (n.channel_type='till' OR
            (n.channel_type='paybill' AND n.bill_reference=upper(btrim(bill.folio_number))));
  EXCEPTION WHEN no_data_found THEN
    RETURN jsonb_build_object('status','unmatched');
  WHEN too_many_rows THEN
    RAISE EXCEPTION 'More than one provider confirmation matches. Finance must reconcile the receipt.';
  END;

  claim_key := 'folio-direct-mpesa:'||notice.id::text;
  SELECT * INTO payment FROM public.payments
   WHERE organization_id=org AND idempotency_key=claim_key;
  IF payment.id IS NOT NULL THEN
    IF payment.folio_id IS DISTINCT FROM bill.id OR payment.branch_id IS DISTINCT FROM bill.branch_id
       OR payment.amount IS DISTINCT FROM _amount OR payment.currency IS DISTINCT FROM 'KES'
       OR payment.method IS DISTINCT FROM 'mpesa' OR payment.destination_account_id IS DISTINCT FROM _account
       OR payment.status NOT IN ('confirmed','posted','completed')
       OR payment.external_reference IS DISTINCT FROM code OR payment.receipt_number IS NULL THEN
      RAISE EXCEPTION 'This receipt is already linked to another payment or needs review';
    END IF;
    RETURN jsonb_build_object('status','confirmed','payment_id',payment.id,
      'receipt_number',payment.receipt_number,'payer_name',notice.payer_name,'channel_type',notice.channel_type);
  END IF;
  PERFORM public.neo_mpesa_receipt_available(org,'payments',NULL,code,NULL);
  IF NOT EXISTS (
    SELECT 1 FROM public.neo_financial_accounts(bill.branch_id) a
     WHERE a.id=_account AND a.account_kind='mpesa' AND a.currency='KES'
       AND nullif(btrim(a.gl_code),'') IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Choose a mapped KES M-Pesa receiving account at this property';
  END IF;

  verified_payment := public.pms_record_payment(
    bill.id,_amount,'mpesa',code,'Direct M-Pesa provider confirmation',claim_key,_account
  );
  SELECT * INTO STRICT payment FROM public.payments
   WHERE id=verified_payment AND organization_id=org
     AND folio_id=bill.id AND branch_id=bill.branch_id AND amount=_amount AND currency='KES'
     AND method='mpesa' AND destination_account_id=_account AND idempotency_key=claim_key
     AND receipt_number IS NOT NULL AND status='pending' AND external_reference=code FOR UPDATE;
  INSERT INTO public.payment_allocations(organization_id,payment_id,folio_id,amount,created_by)
  VALUES(org,payment.id,bill.id,_amount,actor);
  UPDATE public.folios
     SET total_payments=coalesce(total_payments,0)+_amount,
         balance=coalesce(balance,0)-_amount,updated_at=now()
   WHERE id=bill.id AND organization_id=org;
  UPDATE public.payments SET status='confirmed',paid_at=now(),updated_at=now()
   WHERE id=payment.id AND organization_id=org;
  INSERT INTO public.audit_logs(organization_id,branch_id,user_id,action,module,record_id,new_value)
  VALUES(org,bill.branch_id,actor,'pms.mpesa.direct.confirmed','finance',payment.id::text,
    jsonb_build_object('folio_id',bill.id,'notice_id',notice.id,'receipt',code,'amount',_amount));
  RETURN jsonb_build_object('status','confirmed','payment_id',payment.id,
    'receipt_number',payment.receipt_number,'payer_name',notice.payer_name,'channel_type',notice.channel_type);
END;
$function$;

REVOKE ALL ON FUNCTION public.neo_pms_verify_direct_mpesa_receipt(uuid,numeric,uuid,text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.neo_pms_verify_direct_mpesa_receipt(uuid,numeric,uuid,text) TO authenticated;
NOTIFY pgrst, 'reload schema';
