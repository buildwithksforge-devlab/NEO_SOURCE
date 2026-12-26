CREATE FUNCTION public.neo_finance_set_restaurant_revenue_account(_account uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $function$
DECLARE
  org uuid := public.current_org_id();
  account_code text;
  previous_account uuid;
BEGIN
  IF auth.uid() IS NULL OR org IS NULL
     OR public.current_access_scope() IS DISTINCT FROM 'organisation'
     OR public.is_org_admin() IS NOT TRUE THEN
    RAISE EXCEPTION 'Organization administrator access is required' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('restaurant-revenue:' || org::text, 0));
  SELECT a.code INTO account_code
  FROM public.chart_of_accounts a
  WHERE a.id = _account AND a.organization_id = org
    AND a.active AND a.postable AND NOT a.is_header
    AND a.category IN ('revenue', 'other_income')
  FOR SHARE;
  IF account_code IS NULL THEN
    RAISE EXCEPTION 'Choose an active, postable revenue account from this organization';
  END IF;

  SELECT m.credit_account_id INTO previous_account
  FROM public.account_mappings m
  WHERE m.organization_id = org AND m.source_module = 'restaurant'
    AND m.event_key = 'revenue' AND m.payment_method IS NULL AND m.branch_id IS NULL
  FOR UPDATE;

  INSERT INTO public.account_mappings(
    organization_id, source_module, event_key, credit_account_id, active, created_by
  )
  VALUES (org, 'restaurant', 'revenue', _account, true, auth.uid())
  ON CONFLICT (
    organization_id, source_module, event_key,
    (coalesce(payment_method, '')), (coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
  )
  DO UPDATE SET credit_account_id = excluded.credit_account_id, active = true, updated_at = now();

  IF public.neo_gl_revenue_code_scoped(org, 'dine-in', NULL) IS DISTINCT FROM account_code THEN
    RAISE EXCEPTION 'The selected account did not resolve for dine-in posting';
  END IF;

  INSERT INTO public.audit_logs(
    organization_id, user_id, action, module, record_id, previous_value, new_value
  )
  VALUES (org, auth.uid(), 'finance.restaurant_revenue_account.saved', 'finance', _account::text,
    jsonb_build_object('account_id', previous_account),
    jsonb_build_object('account_id', _account, 'account_code', account_code));
  RETURN account_code;
END;
$function$;

REVOKE ALL ON FUNCTION public.neo_finance_set_restaurant_revenue_account(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_finance_set_restaurant_revenue_account(uuid) TO authenticated;
