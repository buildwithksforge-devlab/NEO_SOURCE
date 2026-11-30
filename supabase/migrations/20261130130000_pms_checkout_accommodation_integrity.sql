BEGIN;

-- BUNDLE3_CHECKED_IN_MISSING_ACCOMMODATION_V1
CREATE OR REPLACE FUNCTION
public.neo_pms_missing_accommodation(
    _org uuid,
    _branch uuid,
    _day date
)
RETURNS TABLE (
    stay_id uuid,
    reservation_id uuid,
    reference text,
    amount numeric
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public
AS $function$
    SELECT
        s.id,
        s.reservation_id,
        s.id::text,
        CASE
            WHEN r.organization_id=s.organization_id
              AND r.branch_id=s.branch_id
            THEN r.nightly_rate
            ELSE NULL::numeric
        END
    FROM public.stays s
    JOIN public.reservations r
      ON r.id=s.reservation_id
     AND r.organization_id=s.organization_id
     AND r.branch_id=s.branch_id
    WHERE s.organization_id=_org
      AND s.branch_id=_branch
      AND s.status IN (
          'in-house',
          'in_house',
          'checked-in',
          'checked_in'
      )
      AND r.nightly_rate>0
      AND r.nightly_rate::text
          NOT IN ('NaN','Infinity','-Infinity')
      AND _day>=r.arrival_date
      AND _day<r.departure_date
      AND NOT EXISTS (
          SELECT 1
          FROM public.folio_lines fl
          JOIN public.folios f
            ON f.id=fl.folio_id
           AND f.organization_id=s.organization_id
           AND f.branch_id=s.branch_id
           AND f.stay_id=s.id
           AND f.reservation_id=s.reservation_id
           AND f.folio_type='guest'
          WHERE fl.organization_id=s.organization_id
            AND fl.branch_id=s.branch_id
            AND fl.reservation_id=s.reservation_id
            AND fl.operational_date=_day
            AND fl.category='accommodation'
            AND fl.line_type='charge'
            AND fl.status='posted'
      );
$function$;


-- ============================================================
-- NEØ PMS accommodation financial integrity
--
-- Checkout must not infer refund / settlement from posted folio
-- lines while consumed accommodation is missing.
--
-- A reservation with future booked nights must also be amended
-- or explicitly resolved before checkout; checkout itself must
-- not silently cancel those nights.
-- ============================================================


CREATE OR REPLACE FUNCTION
public.neo_pms_checkout_accommodation_position(
    _reservation uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog,public
AS $function$
DECLARE
    v_org uuid := public.current_org_id();
    v_res public.reservations;
    v_stay public.stays;

    v_local_date date :=
        (now() AT TIME ZONE 'Africa/Nairobi')::date;

    v_consumed_until date;

    v_missing_nights integer := 0;
    v_missing_amount numeric := 0;

    v_future_nights integer := 0;
    v_future_amount numeric := 0;

    v_posted_accommodation numeric := 0;

    v_blocked boolean := false;
BEGIN

    IF auth.uid() IS NULL
       OR v_org IS NULL
    THEN
        RAISE EXCEPTION 'Active staff session required'
            USING ERRCODE='42501';
    END IF;

    IF NOT (
        public.has_permission(
            'pms','checkout.perform'
        )
        OR public.has_permission(
            'pms','departures.edit'
        )
        OR public.is_org_admin()
    ) THEN
        RAISE EXCEPTION 'Checkout review permission required'
            USING ERRCODE='42501';
    END IF;

    SELECT *
    INTO v_res
    FROM public.reservations r
    WHERE r.id=_reservation
      AND r.organization_id=v_org;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Reservation unavailable';
    END IF;

    SELECT *
    INTO v_stay
    FROM public.stays s
    WHERE s.reservation_id=_reservation
      AND s.organization_id=v_org;

    IF NOT FOUND
       OR public.neo_branch_in_scope(
           v_stay.branch_id
       ) IS NOT TRUE
       OR v_res.branch_id
          IS DISTINCT FROM v_stay.branch_id
    THEN
        RAISE EXCEPTION
          'Stay not available in the authorised property'
          USING ERRCODE='42501';
    END IF;

    IF coalesce(v_stay.status,'')
       NOT IN (
           'checked-in',
           'checked_in',
           'in-house',
           'in_house'
       )
    THEN
        RETURN jsonb_build_object(
            'reservation_id',_reservation,
            'blocked',false,
            'reason','not_in_house',
            'missing_nights',0,
            'missing_amount',0,
            'future_nights',0,
            'future_amount',0,
            'posted_accommodation',0
        );
    END IF;

    IF v_res.arrival_date IS NULL
       OR v_res.departure_date IS NULL
       OR v_res.departure_date <= v_res.arrival_date
    THEN
        RAISE EXCEPTION
          'Reservation stay dates require reconciliation';
    END IF;

    IF v_res.nightly_rate IS NULL
       OR v_res.nightly_rate < 0
       OR v_res.nightly_rate::text IN (
           'NaN','Infinity','-Infinity'
       )
    THEN
        RAISE EXCEPTION
          'Reservation nightly rate requires reconciliation';
    END IF;

    -- A night becomes a consumed accommodation obligation once its
    -- operational date has been reached.
    --
    -- Never extend beyond the reservation departure date.
    v_consumed_until :=
        least(
            v_local_date,
            v_res.departure_date - 1
        );

    IF v_consumed_until >= v_res.arrival_date THEN

        SELECT
            count(*)::integer,
            coalesce(sum(m.amount),0)
        INTO
            v_missing_nights,
            v_missing_amount
        FROM generate_series(
            v_res.arrival_date,
            v_consumed_until,
            interval '1 day'
        ) AS nights(day)

        CROSS JOIN LATERAL (
            SELECT missing.amount
            FROM public.neo_pms_missing_accommodation(
                v_org,
                v_stay.branch_id,
                nights.day::date
            ) missing
            WHERE missing.reservation_id=_reservation
              AND missing.stay_id=v_stay.id
            LIMIT 1
        ) m;

    END IF;

    -- Future nights are not automatically charged here.
    --
    -- Checkout must instead require the reservation to be amended,
    -- shortened or otherwise resolved by an authorised PMS workflow.
    --
    -- This prevents a checkout from silently cancelling contractual
    -- future accommodation.
    IF v_local_date < v_res.departure_date - 1 THEN

        v_future_nights :=
            greatest(
                v_res.departure_date -
                greatest(
                    v_local_date + 1,
                    v_res.arrival_date
                ),
                0
            );

        v_future_amount :=
            round(
                v_future_nights *
                coalesce(v_res.nightly_rate,0),
                2
            );

    END IF;

    SELECT coalesce(sum(fl.net_amount),0)
    INTO v_posted_accommodation
    FROM public.folio_lines fl
    JOIN public.folios f
      ON f.id=fl.folio_id
     AND f.organization_id=v_org
     AND f.branch_id=v_stay.branch_id
     AND f.stay_id=v_stay.id
    WHERE fl.organization_id=v_org
      AND fl.branch_id=v_stay.branch_id
      AND fl.reservation_id=_reservation
      AND fl.category='accommodation'
      AND fl.line_type='charge'
      AND fl.status='posted';

    IF v_posted_accommodation IS NULL
       OR v_posted_accommodation::text IN (
           'NaN','Infinity','-Infinity'
       )
    THEN
        RAISE EXCEPTION
          'Posted accommodation requires reconciliation';
    END IF;

    v_missing_amount :=
        round(coalesce(v_missing_amount,0),2);

    v_future_amount :=
        round(coalesce(v_future_amount,0),2);

    v_blocked :=
        v_missing_nights > 0
        OR v_future_nights > 0;

    RETURN jsonb_build_object(
        'reservation_id',_reservation,
        'stay_id',v_stay.id,
        'branch_id',v_stay.branch_id,

        'arrival_date',v_res.arrival_date,
        'departure_date',v_res.departure_date,
        'local_date',v_local_date,

        'nightly_rate',v_res.nightly_rate,

        'posted_accommodation',
            round(v_posted_accommodation,2),

        'missing_nights',v_missing_nights,
        'missing_amount',v_missing_amount,

        'future_nights',v_future_nights,
        'future_amount',v_future_amount,

        'blocked',v_blocked,

        'reason',
            CASE
                WHEN v_missing_nights > 0
                  THEN 'missing_consumed_accommodation'

                WHEN v_future_nights > 0
                  THEN 'future_booked_nights'

                ELSE 'clear'
            END,

        'message',
            CASE
                WHEN v_missing_nights > 0
                THEN format(
                    '%s consumed accommodation night(s) worth %s must be reconciled before checkout.',
                    v_missing_nights,
                    trim(
                        to_char(
                            v_missing_amount,
                            'FM999999999990.00'
                        )
                    )
                )

                WHEN v_future_nights > 0
                THEN format(
                    '%s future booked night(s) remain. Amend or resolve the stay before checkout.',
                    v_future_nights
                )

                ELSE
                    'Accommodation posting is reconciled for checkout.'
            END
    );

END;
$function$;


REVOKE ALL
ON FUNCTION
public.neo_pms_checkout_accommodation_position(uuid)
FROM PUBLIC,anon;

GRANT EXECUTE
ON FUNCTION
public.neo_pms_checkout_accommodation_position(uuid)
TO authenticated;


-- ============================================================
-- HARD SERVER-SIDE CHECKOUT GUARD
-- ============================================================

DO $install$
DECLARE
    fn regprocedure :=
      to_regprocedure(
        'public.pms_check_out(uuid,boolean,text)'
      );

    definition text;
    old_owner oid;
    old_acl aclitem[];

    anchor text :=
$anchor$
  IF stay_record.room_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.rooms r
$anchor$;

    replacement text :=
$replacement$
  -- Accommodation integrity must be established before folio
  -- credits, outstanding balances or checkout overrides are
  -- considered.
  --
  -- A folio credit created by missing nightly postings is not
  -- refundable money.
  DECLARE
      accommodation_position jsonb;
  BEGIN
      accommodation_position :=
        public.neo_pms_checkout_accommodation_position(
            _reservation
        );

      IF coalesce(
          (accommodation_position->>'blocked')::boolean,
          false
      ) IS TRUE
      THEN
          RAISE EXCEPTION '%',
            coalesce(
              accommodation_position->>'message',
              'Accommodation must be reconciled before checkout'
            )
            USING ERRCODE='23514';
      END IF;
  END;

  IF stay_record.room_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.rooms r
$replacement$;

    matches integer;
BEGIN

    IF fn IS NULL THEN
        RAISE EXCEPTION
          'Canonical checkout function is missing';
    END IF;

    SELECT
        pg_get_functiondef(fn),
        proowner,
        proacl
    INTO
        definition,
        old_owner,
        old_acl
    FROM pg_proc
    WHERE oid=fn;

    IF position(
        'neo_pms_checkout_accommodation_position'
        IN definition
    ) > 0
    THEN
        RETURN;
    END IF;

    IF position(
        'neo_folio_financial_components'
        IN definition
    ) = 0
       OR position(
        'guest.checked-out'
        IN definition
    ) = 0
       OR position(
        'folio.override'
        IN definition
    ) = 0
    THEN
        RAISE EXCEPTION
          'Installed checkout differs from reviewed canonical contract';
    END IF;

    matches :=
        (
            length(definition) -
            length(replace(definition,anchor,''))
        ) / length(anchor);

    IF matches <> 1 THEN
        RAISE EXCEPTION
          'Checkout accommodation guard boundary differs: % matches',
          matches;
    END IF;

    EXECUTE replace(
        definition,
        anchor,
        replacement
    );

    IF NOT EXISTS (
        SELECT 1
        FROM pg_proc p
        WHERE p.oid=fn
          AND p.proowner=old_owner
          AND p.proacl IS NOT DISTINCT FROM old_acl
          AND position(
              'neo_pms_checkout_accommodation_position'
              IN p.prosrc
          ) > 0
    ) THEN
        RAISE EXCEPTION
          'Checkout ownership, ACL or accommodation guard verification failed';
    END IF;

END;
$install$;


COMMIT;
