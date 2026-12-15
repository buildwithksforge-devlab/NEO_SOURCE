BEGIN;

-- The existing deployment provisions mappings after the shortcode owner
-- registers the confirmation URL. The callback secret is stored as a digest.
CREATE TABLE IF NOT EXISTS public.neo_mpesa_direct_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  receiving_account_id uuid NOT NULL REFERENCES public.bank_accounts(id),
  shortcode text NOT NULL UNIQUE CHECK (shortcode ~ '^[0-9]{5,12}$'),
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[a-f0-9]{64}$'),
  enabled boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS public.neo_mpesa_direct_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id uuid NOT NULL REFERENCES public.neo_mpesa_direct_channels(id),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  receiving_account_id uuid NOT NULL REFERENCES public.bank_accounts(id),
  receipt text NOT NULL CHECK (receipt ~ '^[A-Z0-9]{8,16}$'),
  amount numeric(14,2) NOT NULL CHECK (amount > 0 AND amount <= 100000000),
  bill_reference text CHECK (length(bill_reference) <= 80),
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_id, receipt)
);

ALTER TABLE public.neo_mpesa_direct_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.neo_mpesa_direct_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.neo_mpesa_direct_channels, public.neo_mpesa_direct_notices FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.neo_mpesa_record_direct_notice(
  _token_digest text, _shortcode text, _receipt text, _amount numeric, _bill_reference text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  channel public.neo_mpesa_direct_channels%ROWTYPE;
  saved public.neo_mpesa_direct_notices%ROWTYPE;
BEGIN
  SELECT c.* INTO channel
    FROM public.neo_mpesa_direct_channels c
    JOIN public.branches b ON b.id=c.branch_id AND b.organization_id=c.organization_id AND b.active
    JOIN public.bank_accounts a ON a.id=c.receiving_account_id AND a.organization_id=c.organization_id
       AND (a.branch_id IS NULL OR a.branch_id=c.branch_id)
       AND a.active AND a.account_kind='mpesa' AND a.currency='KES' AND a.gl_account_id IS NOT NULL
    WHERE c.enabled AND c.token_digest=_token_digest AND c.shortcode=_shortcode
    FOR SHARE OF c;
  IF channel.id IS NULL THEN RETURN 'denied'; END IF;
  IF _receipt IS NULL OR _receipt !~ '^[A-Z0-9]{8,16}$'
     OR _amount IS NULL OR NOT (_amount BETWEEN 0.01 AND 100000000)
     OR round(_amount,2)<>_amount OR length(_bill_reference)>80 THEN
    RETURN 'invalid';
  END IF;
  INSERT INTO public.neo_mpesa_direct_notices(
    channel_id,organization_id,branch_id,receiving_account_id,receipt,amount,bill_reference
  ) VALUES(channel.id,channel.organization_id,channel.branch_id,channel.receiving_account_id,_receipt,_amount,_bill_reference)
    ON CONFLICT ON CONSTRAINT neo_mpesa_direct_notices_channel_id_receipt_key DO NOTHING;
  SELECT n.* INTO saved FROM public.neo_mpesa_direct_notices n
    WHERE n.channel_id=channel.id AND n.receipt=_receipt;
  IF saved.amount IS DISTINCT FROM _amount OR saved.bill_reference IS DISTINCT FROM _bill_reference
     OR saved.organization_id IS DISTINCT FROM channel.organization_id OR saved.branch_id IS DISTINCT FROM channel.branch_id
     OR saved.receiving_account_id IS DISTINCT FROM channel.receiving_account_id THEN
    RETURN 'conflict';
  END IF;
  RETURN 'stored';
END;
$function$;

CREATE OR REPLACE FUNCTION public.neo_mpesa_direct_notice_matches(_branch uuid DEFAULT NULL)
RETURNS TABLE(request_id uuid, received_at timestamptz, has_bill_reference boolean)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
  SELECT r.id, min(n.received_at), bool_or(n.bill_reference IS NOT NULL)
    FROM public.approval_requests r
    JOIN public.pos_payments p ON p.id=r.source_record_id
      AND p.organization_id=r.organization_id AND p.branch_id=r.branch_id
    JOIN public.pos_orders o ON o.id=p.order_id AND o.organization_id=p.organization_id AND o.branch_id=p.branch_id
    JOIN public.neo_mpesa_direct_notices n ON n.organization_id=p.organization_id
      AND n.branch_id=p.branch_id AND n.receiving_account_id=p.destination_account_id
      AND n.receipt=r.receipt_review_payload->>'receipt' AND n.amount=p.amount AND n.amount=r.amount
      AND (n.bill_reference IS NULL OR n.bill_reference=upper(btrim(o.order_number)))
    WHERE r.organization_id=public.current_org_id()
      AND (_branch IS NULL OR r.branch_id=_branch)
      AND public.neo_mpesa_receipt_can_approve(r.organization_id,r.branch_id) IS TRUE
      AND r.approval_type='mpesa-receipt-review' AND r.source_module='pos'
      AND r.status IN ('pending_approval','execution_failed')
      AND p.method='mpesa' AND p.currency='KES' AND p.idempotency_key LIKE 'pos-direct-mpesa:%'
    GROUP BY r.id
    HAVING count(*)=1;
$function$;

REVOKE ALL ON FUNCTION public.neo_mpesa_record_direct_notice(text,text,text,numeric,text),
  public.neo_mpesa_direct_notice_matches(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.neo_mpesa_record_direct_notice(text,text,text,numeric,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.neo_mpesa_direct_notice_matches(uuid) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
