BEGIN;

ALTER TABLE public.neo_mpesa_direct_channels
  ADD COLUMN IF NOT EXISTS channel_type text NOT NULL DEFAULT 'legacy'
    CHECK (channel_type IN ('legacy','paybill','till'));
ALTER TABLE public.neo_mpesa_direct_channels
  ADD CONSTRAINT neo_mpesa_direct_enabled_channel_type
  CHECK (NOT enabled OR channel_type IN ('paybill','till')) NOT VALID;

ALTER TABLE public.neo_mpesa_direct_notices
  ADD COLUMN IF NOT EXISTS channel_type text NOT NULL DEFAULT 'legacy'
    CHECK (channel_type IN ('legacy','paybill','till')),
  ADD COLUMN IF NOT EXISTS transaction_at timestamptz,
  ADD COLUMN IF NOT EXISTS payer_name text CHECK (length(payer_name) <= 100);

CREATE FUNCTION public.neo_mpesa_snapshot_direct_channel_type()
RETURNS trigger LANGUAGE plpgsql SET search_path TO public, pg_temp AS $function$
BEGIN
  SELECT channel_type INTO NEW.channel_type
    FROM public.neo_mpesa_direct_channels WHERE id=NEW.channel_id;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_mpesa_snapshot_direct_channel_type()
  FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER neo_mpesa_snapshot_direct_channel_type
  BEFORE INSERT ON public.neo_mpesa_direct_notices FOR EACH ROW
  EXECUTE FUNCTION public.neo_mpesa_snapshot_direct_channel_type();

-- Existing callback deployments may keep calling the original intake.
CREATE FUNCTION public.neo_mpesa_record_direct_notice_v2(
  _token_digest text, _shortcode text, _receipt text, _amount numeric,
  _bill_reference text, _transaction_at timestamptz, _payer_name text
)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE _result text;
BEGIN
  IF length(_payer_name) > 100 THEN RETURN 'invalid'; END IF;
  _result := public.neo_mpesa_record_direct_notice(_token_digest, _shortcode, _receipt, _amount, _bill_reference);
  IF _result = 'stored' THEN
    UPDATE public.neo_mpesa_direct_notices n
       SET transaction_at=coalesce(n.transaction_at,_transaction_at),
           payer_name=coalesce(n.payer_name,nullif(btrim(_payer_name),''))
      FROM public.neo_mpesa_direct_channels c
     WHERE c.id=n.channel_id AND c.token_digest=_token_digest AND c.shortcode=_shortcode
       AND n.receipt=_receipt AND n.amount=_amount
       AND ((n.transaction_at IS NULL AND _transaction_at IS NOT NULL)
         OR (n.payer_name IS NULL AND nullif(btrim(_payer_name),'') IS NOT NULL));
  END IF;
  RETURN _result;
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_mpesa_record_direct_notice_v2(text,text,text,numeric,text,timestamptz,text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.neo_mpesa_record_direct_notice_v2(text,text,text,numeric,text,timestamptz,text) TO service_role;

DROP FUNCTION public.neo_mpesa_direct_notice_matches(uuid);
CREATE FUNCTION public.neo_mpesa_direct_notice_matches(_branch uuid DEFAULT NULL)
RETURNS TABLE(request_id uuid, received_at timestamptz, has_bill_reference boolean,
  channel_type text, transaction_at timestamptz, payer_name text, account_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT r.id, min(n.received_at), bool_or(n.channel_type <> 'till' AND n.bill_reference IS NOT NULL),
         min(n.channel_type), min(n.transaction_at), min(n.payer_name), min(a.name)
    FROM public.approval_requests r
    JOIN public.pos_payments p ON p.id=r.source_record_id
      AND p.organization_id=r.organization_id AND p.branch_id=r.branch_id
    JOIN public.pos_orders o ON o.id=p.order_id AND o.organization_id=p.organization_id AND o.branch_id=p.branch_id
    JOIN public.neo_mpesa_direct_notices n ON n.organization_id=p.organization_id
      AND n.branch_id=p.branch_id AND n.receiving_account_id=p.destination_account_id
      AND n.receipt=r.receipt_review_payload->>'receipt' AND n.amount=p.amount AND n.amount=r.amount
      AND (n.channel_type='till'
        OR n.bill_reference=upper(btrim(o.order_number))
        OR (n.channel_type='legacy' AND n.bill_reference IS NULL))
    JOIN public.bank_accounts a ON a.id=n.receiving_account_id AND a.organization_id=n.organization_id
    WHERE r.organization_id=public.current_org_id()
      AND (_branch IS NULL OR r.branch_id=_branch)
      AND public.neo_mpesa_receipt_can_approve(r.organization_id,r.branch_id) IS TRUE
      AND r.approval_type='mpesa-receipt-review' AND r.source_module='pos'
      AND r.status IN ('pending_approval','execution_failed')
      AND p.method='mpesa' AND p.currency='KES' AND p.idempotency_key LIKE 'pos-direct-mpesa:%'
    GROUP BY r.id
    HAVING count(*)=1;
$function$;
REVOKE ALL ON FUNCTION public.neo_mpesa_direct_notice_matches(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.neo_mpesa_direct_notice_matches(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
