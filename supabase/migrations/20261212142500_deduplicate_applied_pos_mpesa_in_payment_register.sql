BEGIN;

-- Keep both underlying records for audit. An applied provider transaction
-- linked to a registered POS receipt is evidence for that same collection.
DO $migration$
DECLARE
  signature regprocedure := 'public.neo_payment_register(uuid,date,date,text,integer)'::regprocedure;
  definition text := pg_get_functiondef(signature);
  anchor constant text := '  ), combined AS (SELECT * FROM attempt_rows UNION ALL SELECT * FROM deposit_rows)';
  exclusion constant text := $predicate$
      AND NOT EXISTS (
        SELECT 1
        FROM public.mpesa_transactions provider
        JOIN public.payment_attempts receipt
          ON receipt.organization_id = provider.organization_id
         AND receipt.branch_id IS NOT DISTINCT FROM provider.branch_id
         AND receipt.payment_table = provider.payment_table
         AND receipt.payment_id = provider.payment_id
         AND receipt.source_module = 'pos'
         AND receipt.source_record_id = provider.source_record_id
         AND receipt.method = 'mpesa'
         AND receipt.state IN ('confirmed', 'posted', 'refunded', 'voided')
        WHERE a.payment_table = 'mpesa_transactions'
          AND provider.id = a.payment_id
          AND provider.organization_id = a.organization_id
          AND provider.branch_id IS NOT DISTINCT FROM a.branch_id
          AND provider.payment_table = 'pos_payments'
          AND provider.status = 'success'
          AND provider.applied_at IS NOT NULL
      ) -- applied_pos_mpesa_register_v1
$predicate$;
BEGIN
  IF strpos(definition, 'applied_pos_mpesa_register_v1') > 0 THEN
    RETURN;
  END IF;
  IF strpos(definition, 'WITH deposit_rows AS (') = 0
     OR strpos(definition, '), attempt_rows AS (') = 0
     OR strpos(definition, anchor) = 0
     OR strpos(substr(definition, strpos(definition, anchor) + length(anchor)), anchor) > 0 THEN
    RAISE EXCEPTION 'Payment register definition differs; inspect before applying the POS M-Pesa repair';
  END IF;

  EXECUTE replace(definition, anchor, exclusion || anchor);
END;
$migration$;

COMMIT;
