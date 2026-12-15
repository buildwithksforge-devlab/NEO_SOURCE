-- Keep the existing statement lifecycle and admit the states used by Banking.
ALTER TABLE public.bank_statement_entries
  DROP CONSTRAINT IF EXISTS bank_statement_entries_status_check,
  ADD CONSTRAINT bank_statement_entries_status_check
    CHECK (status IN (
      'unreconciled','partially_reconciled','reconciled','exception','disputed',
      'unmatched','matched','explained'
    ));

CREATE OR REPLACE FUNCTION public.neo_bank_statement_import(_account uuid, _rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  org uuid := public.current_org_id();
  acct public.bank_accounts;
  imported int := 0;
  skipped int := 0;
  r jsonb;
  inserted uuid;
BEGIN
  IF org IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_organisation'); END IF;
  IF (public.has_permission('finance','banking','manage') OR public.has_permission('finance','edit')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Not permitted to import bank statements' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO acct FROM public.bank_accounts WHERE id = _account AND organization_id = org;
  IF acct.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'account_not_found'); END IF;
  IF jsonb_typeof(_rows) IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'rows_not_a_list');
  END IF;

  FOR r IN SELECT * FROM jsonb_array_elements(_rows) LOOP
    IF coalesce((r->>'amount')::numeric, 0) = 0 OR (r->>'value_date') IS NULL THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    INSERT INTO public.bank_statement_entries
      (organization_id, bank_account_id, value_date, description, external_reference,
       amount, direction, fees, status, imported_by)
    VALUES (org, _account, (r->>'value_date')::date, coalesce(r->>'description',''),
       coalesce(r->>'reference',''), (r->>'amount')::numeric,
       CASE WHEN (r->>'amount')::numeric < 0 THEN 'debit' ELSE 'credit' END,
       coalesce((r->>'fees')::numeric, 0), 'unmatched', auth.uid())
    ON CONFLICT DO NOTHING
    RETURNING id INTO inserted;
    IF inserted IS NULL THEN skipped := skipped + 1; ELSE imported := imported + 1; END IF;
  END LOOP;

  INSERT INTO public.audit_logs (organization_id, action, module, record_id, new_value, reason)
  VALUES (org, 'bank.statement.import', 'finance', _account::text,
    jsonb_build_object('imported', imported, 'skipped', skipped), 'Bank statement import');
  RETURN jsonb_build_object('ok', true, 'imported', imported, 'skipped', skipped);
END;
$$;

REVOKE ALL ON FUNCTION public.neo_bank_statement_import(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_bank_statement_import(uuid, jsonb) TO authenticated, service_role;
