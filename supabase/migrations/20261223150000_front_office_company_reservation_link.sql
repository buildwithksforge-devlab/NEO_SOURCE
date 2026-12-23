-- Keep an individual guest named on the reservation while linking the booking
-- and stay to the company that is responsible for the agreed billing.
CREATE OR REPLACE FUNCTION public.neo_reservation_company_link_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  _account_status text;
  _credit_status text;
  _credit_limit numeric;
BEGIN
  IF NEW.corporate_account_id IS NULL THEN
    IF NEW.guarantee_method IN ('corporate-credit', 'company-lpo') THEN
      RAISE EXCEPTION 'Select a company account before using a company guarantee'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  SELECT a.account_status, s.credit_status, s.credit_limit
    INTO _account_status, _credit_status, _credit_limit
    FROM public.corporate_accounts a
    LEFT JOIN public.corporate_credit_settings s
      ON s.corporate_account_id = a.id
     AND s.organization_id = a.organization_id
   WHERE a.id = NEW.corporate_account_id
     AND a.organization_id = NEW.organization_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company account is outside this workspace'
      USING ERRCODE = '23514';
  END IF;
  IF _account_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Company account is not active for new reservations'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.guarantee_method = 'corporate-credit'
     AND (_credit_status IS DISTINCT FROM 'approved' OR coalesce(_credit_limit, 0) <= 0) THEN
    RAISE EXCEPTION 'Company billing requires approved positive credit terms'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reservation_company_link_guard ON public.reservations;
CREATE TRIGGER trg_reservation_company_link_guard
  BEFORE INSERT OR UPDATE OF corporate_account_id, organization_id, guarantee_method
  ON public.reservations
  FOR EACH ROW
  EXECUTE FUNCTION public.neo_reservation_company_link_guard();

REVOKE ALL ON FUNCTION public.neo_reservation_company_link_guard() FROM PUBLIC, anon, authenticated;

-- Checkout previously made one HTTP/RPC round-trip per linked folio. Batch the
-- calls at the transport boundary while retaining the canonical single-folio
-- projection (and its authorization checks) for every row.
CREATE OR REPLACE FUNCTION public.neo_folio_projections(_folios uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'folio_id', requested.folio_id,
        'projection', public.neo_folio_projection(requested.folio_id)
      ) ORDER BY requested.folio_id
    ),
    '[]'::jsonb
  )
  FROM (
    SELECT DISTINCT requested.folio_id
    FROM unnest(coalesce(_folios, ARRAY[]::uuid[])) AS requested(folio_id)
  ) requested
  JOIN public.folios f ON f.id = requested.folio_id;
$$;

REVOKE ALL ON FUNCTION public.neo_folio_projections(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_folio_projections(uuid[]) TO authenticated;

-- Match the exact tenant/company/time filters used by the company history
-- panel; avoid one broad index per separately searched column.
CREATE INDEX IF NOT EXISTS reservations_company_history_idx
  ON public.reservations (organization_id, corporate_account_id, created_at DESC)
  WHERE corporate_account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS group_bookings_company_history_idx
  ON public.group_bookings (organization_id, corporate_account_id, created_at DESC)
  WHERE corporate_account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stays_reservation_scope_idx
  ON public.stays (organization_id, reservation_id)
  WHERE reservation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS folios_stay_checkout_idx
  ON public.folios (organization_id, stay_id, id)
  WHERE stay_id IS NOT NULL;
NOTIFY pgrst, 'reload schema';
