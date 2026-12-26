BEGIN;

-- Let the cashier collect an existing event bill through the same posting
-- function. Keep Events billing creation, deposits and provider tenders under
-- their existing authority.
DO $patch$
DECLARE
  target regprocedure := to_regprocedure(
    'public.neo_event_billing_record_payment(uuid,numeric,text,text,text,text,uuid,text)'
  );
  definition text;
  authority text := 'IF NOT public.has_permission(''events'',''billing'',''create'') THEN';
  cashier_scope text := $scope$(
      COALESCE(public.has_permission('finance','collections','collect_payment'), false)
      AND COALESCE(public.has_permission('events','billing','view'), false)
      AND _entry_type IS NOT DISTINCT FROM 'payment'
      AND COALESCE(_method, 'cash') IN ('cash', 'card')
      AND _account IS NULL
  )$scope$;
  account_check text := 'acct := public.neo_assert_financial_account(org, b.branch_id, _account);';
BEGIN
  IF target IS NULL THEN
    RAISE EXCEPTION 'The existing event collection function is required';
  END IF;
  definition := pg_get_functiondef(target);
  IF position(cashier_scope IN definition) > 0 THEN RETURN; END IF;

  IF length(definition) - length(replace(definition, authority, '')) <> length(authority)
    OR length(definition) - length(replace(definition, account_check, '')) <> length(account_check)
    OR position('public.neo_branch_in_scope(b.branch_id)' IN definition) = 0
    OR position('FOR UPDATE' IN upper(definition)) = 0 THEN
    RAISE EXCEPTION 'The installed event collection function differs from the reviewed posting path';
  END IF;

  definition := replace(definition, authority,
    'IF NOT COALESCE(public.has_permission(''events'',''billing'',''create''), false) AND NOT '
    || cashier_scope || ' THEN');

  -- At this point the event is locked and an idempotent retry has already
  -- returned. Read the authoritative event lines and payments under that lock.
  definition := replace(definition, account_check, $balance$
  IF NOT COALESCE(public.has_permission('events','billing','create'), false) THEN
    SELECT COALESCE(sum(line_total) FILTER (WHERE NOT is_complimentary), 0)
      INTO charged FROM public.event_billing_items WHERE booking_id = b.id AND organization_id = org;
    SELECT COALESCE(sum(amount), 0)
      INTO paid FROM public.event_payments WHERE booking_id = b.id AND organization_id = org;
    IF _amount > greatest(charged - paid, 0) THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'amount_above_balance',
        'detail', 'The payment exceeds the outstanding event bill.');
    END IF;
  END IF;
  $balance$ || account_check);

  EXECUTE definition;
END;
$patch$;

COMMIT;
