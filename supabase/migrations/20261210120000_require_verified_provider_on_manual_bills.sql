BEGIN;

DO $migration$
DECLARE
  _target regprocedure;
  _definition text;
  _anchor text;
  _guard text;
  _message constant text := 'Provider payment requires the original verified collection';
BEGIN
  FOR _target, _anchor IN
    SELECT * FROM (VALUES
      ('public.neo_event_billing_record_payment(uuid,numeric,text,text,text,text,uuid,text)'::regprocedure,
       'acct := public.neo_assert_financial_account(org, b.branch_id, _account);'),
      ('public.neo_delivery_record_payment_v2(uuid,numeric,text,text,text,text,uuid,uuid)'::regprocedure,
       'v_balance := round(coalesce(inv.balance, 0)::numeric, 2);')
    ) AS commands(signature, anchor)
  LOOP
    _definition := pg_get_functiondef(_target);
    IF strpos(_definition, _message) > 0 THEN
      CONTINUE;
    END IF;
    IF length(_definition) - length(replace(_definition, _anchor, '')) <> length(_anchor)
       OR strpos(_definition, 'neo_branch_in_scope') = 0 THEN
      RAISE EXCEPTION 'Unexpected manual payment function definition for %', _target;
    END IF;

    -- Keep the existing permission and replay path. A manual entry cannot
    -- create a confirmed receipt for any alias of a provider-backed tender.
    _guard := format($guard$
      IF regexp_replace(lower(btrim(coalesce(_method, ''))), '[^a-z0-9]+', '', 'g')
         IN ('mpesa', 'mobilemoney', 'cardterminal', 'qr', 'qrcode', 'qrpayments') THEN
        RAISE EXCEPTION %L USING ERRCODE = '23514';
      END IF;
    $guard$, _message);
    EXECUTE replace(_definition, _anchor, _guard || _anchor);
  END LOOP;
END;
$migration$;

NOTIFY pgrst, 'reload schema';
COMMIT;
