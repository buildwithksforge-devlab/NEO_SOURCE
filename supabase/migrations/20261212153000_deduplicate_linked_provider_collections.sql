BEGIN;

-- A settled provider attempt and its exact linked receipt represent one collection.
DO $migration$
DECLARE
  signature regprocedure := 'public.neo_payment_register(uuid,date,date,text,integer)'::regprocedure;
  definition text := replace(pg_get_functiondef(signature), E'\r\n', E'\n');
  anchor constant text := '  ), combined AS (SELECT * FROM attempt_rows UNION ALL SELECT * FROM deposit_rows)';
  attempt_source constant text := '    FROM public.payment_attempts a';
  amount_column constant text := 'a.environment,a.amount,a.currency';
  detail_column constant text := 'a.state,a.state_detail,a.manual_tender';
  deposit_verification constant text := '      true AS manual_tender,' || E'\n'
    || '      verified.verified_at,NULL::uuid AS posted_journal_id,';
  deposit_source constant text := '    FROM public.reservation_deposits d';
  deposit_join constant text := $join$
    LEFT JOIN public.mpesa_transactions deposit_provider
      ON d.idempotency_key LIKE 'mpesa-deposit:%'
     AND deposit_provider.id = CASE
       WHEN d.idempotency_key ~ '^mpesa-deposit:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       THEN split_part(d.idempotency_key, ':', 2)::uuid
     END
     AND deposit_provider.organization_id = d.organization_id
     AND deposit_provider.branch_id IS NOT DISTINCT FROM d.branch_id
     AND deposit_provider.source_module = 'reservation_deposit'
     AND deposit_provider.source_record_id = d.reservation_id
     AND deposit_provider.payment_id IS NULL
     AND deposit_provider.status = 'success'
     AND deposit_provider.applied_at IS NOT NULL
     AND d.method = 'mpesa' AND d.currency = 'KES'
     AND deposit_provider.amount >= d.amount
$join$;
  excess_join constant text := $join$
    LEFT JOIN LATERAL (
      SELECT e.excess_amount, e.status
      FROM public.mpesa_transactions provider
      JOIN public.mpesa_deposit_exceptions e
        ON e.transaction_id = provider.id
       AND e.organization_id = provider.organization_id
       AND e.branch_id IS NOT DISTINCT FROM provider.branch_id
       AND e.reservation_id = provider.source_record_id
       AND e.amount_received = provider.amount
      JOIN public.reservation_deposits d
        ON d.organization_id = provider.organization_id
       AND d.branch_id IS NOT DISTINCT FROM provider.branch_id
       AND d.reservation_id = provider.source_record_id
       AND d.idempotency_key = 'mpesa-deposit:' || provider.id::text
       AND d.amount = e.amount_applied
       AND d.currency = 'KES' AND d.method = 'mpesa'
       AND d.status IN ('held', 'applied', 'forfeited', 'refunded', 'cancelled', 'voided')
      WHERE a.payment_table = 'mpesa_transactions'
        AND provider.id = a.payment_id
        AND provider.organization_id = a.organization_id
        AND provider.branch_id IS NOT DISTINCT FROM a.branch_id
        AND provider.source_module = 'reservation_deposit'
        AND provider.payment_id IS NULL
        AND provider.status = 'success' AND provider.applied_at IS NOT NULL
        AND provider.amount = a.amount
        AND e.amount_applied + e.excess_amount = provider.amount
    ) deposit_excess ON true
$join$;
  exclusion constant text := $predicate$
      AND NOT EXISTS (
        SELECT 1
        FROM public.mpesa_transactions provider
        WHERE a.payment_table = 'mpesa_transactions'
          AND provider.id = a.payment_id
          AND provider.organization_id = a.organization_id
          AND provider.branch_id IS NOT DISTINCT FROM a.branch_id
          AND provider.amount = a.amount
          AND provider.status = 'success'
          AND provider.applied_at IS NOT NULL
          AND (
            (provider.payment_table = 'payments' AND EXISTS (
              SELECT 1
              FROM public.payment_attempts receipt
              WHERE receipt.payment_table = 'payments'
                AND receipt.payment_id = provider.payment_id
                AND receipt.organization_id = provider.organization_id
                AND receipt.branch_id IS NOT DISTINCT FROM provider.branch_id
                AND receipt.amount = provider.amount
                AND receipt.currency = 'KES'
                AND receipt.method = 'mpesa'
                AND receipt.state IN ('confirmed', 'posted', 'refunded', 'voided')
            ))
            OR (provider.payment_id IS NULL AND provider.source_module = 'reservation_deposit' AND EXISTS (
              SELECT 1
              FROM public.reservation_deposits deposit
              WHERE deposit.organization_id = provider.organization_id
                AND deposit.branch_id IS NOT DISTINCT FROM provider.branch_id
                AND deposit.reservation_id = provider.source_record_id
                AND deposit.idempotency_key = 'mpesa-deposit:' || provider.id::text
                AND deposit.amount = provider.amount
                AND deposit.currency = 'KES'
                AND deposit.method = 'mpesa'
                AND deposit.status IN ('held', 'applied', 'forfeited', 'refunded', 'cancelled', 'voided')
            ))
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.pos_payments payment
        JOIN public.payment_attempts receipt
          ON receipt.payment_table = 'pos_payments'
         AND receipt.payment_id = payment.id
         AND receipt.organization_id = a.organization_id
         AND receipt.branch_id IS NOT DISTINCT FROM a.branch_id
         AND receipt.source_module = 'pos'
         AND receipt.source_record_id = payment.order_id
         AND receipt.amount = a.amount
         AND receipt.currency = payment.currency
         AND (a.currency IS NULL OR receipt.currency = a.currency)
         AND receipt.method = a.method
         AND receipt.state IN ('confirmed', 'posted', 'refunded', 'voided')
        WHERE a.payment_table = 'payment_intents'
          AND a.linked_table = 'pos_payments'
          AND a.source_module = 'pos'
          AND a.method IN ('card-terminal', 'qr')
          AND a.state IN ('confirmed', 'posted')
          AND payment.id = a.linked_id
          AND payment.organization_id = a.organization_id
          AND payment.branch_id IS NOT DISTINCT FROM a.branch_id
          AND payment.order_id = a.source_record_id
          AND payment.external_reference = NULLIF(btrim(a.provider_reference), '')
      ) -- applied_folio_deposit_mpesa_register_v1
$predicate$;
BEGIN
  IF strpos(definition, 'applied_folio_deposit_mpesa_register_v1') > 0 THEN
    RETURN;
  END IF;
  -- The baseline is also valid when the shared database has yet to install the separate POS repair.
  IF strpos(definition, 'WITH deposit_rows AS (') = 0
     OR strpos(definition, '), attempt_rows AS (') = 0
     OR strpos(definition, deposit_verification) = 0
     OR strpos(definition, deposit_source || E'\n') = 0
     OR strpos(definition, attempt_source || E'\n') = 0
     OR strpos(definition, amount_column) = 0
     OR strpos(definition, detail_column) = 0
     OR strpos(definition, anchor) = 0
     OR strpos(substr(definition, strpos(definition, anchor) + length(anchor)), anchor) > 0 THEN
    RAISE EXCEPTION 'Payment register definition differs; inspect before applying the folio and deposit M-Pesa repair';
  END IF;

  definition := replace(definition, deposit_verification,
    '      deposit_provider.id IS NULL AS manual_tender,
      coalesce(verified.verified_at, deposit_provider.applied_at) AS verified_at,NULL::uuid AS posted_journal_id,');
  definition := replace(definition, deposit_source || E'\n', deposit_source || deposit_join);
  definition := replace(definition, attempt_source || E'\n', attempt_source || excess_join);
  definition := replace(definition, amount_column,
    'a.environment,coalesce(deposit_excess.excess_amount,a.amount) AS amount,a.currency');
  definition := replace(definition, detail_column, $columns$
    CASE WHEN deposit_excess.status = 'refunded' THEN 'refunded' ELSE a.state END AS state,
    CASE deposit_excess.status
      WHEN 'refund_required' THEN 'Verified M-Pesa excess only. Refund review required.'
      WHEN 'refunded' THEN 'M-Pesa deposit excess refunded.'
      WHEN 'resolved' THEN 'M-Pesa deposit excess, review resolved.'
      ELSE a.state_detail
    END AS state_detail,
    a.manual_tender
$columns$);
  EXECUTE replace(definition, anchor, exclusion || anchor);
END;
$migration$;

COMMIT;
