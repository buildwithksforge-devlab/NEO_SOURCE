BEGIN;

-- Operational migration execution.
-- Reuses the existing Migration Centre, reservation engine
-- and canonical Finance journal engine.

CREATE TABLE public.neo_operational_migration_receipts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    branch_id uuid NOT NULL,
    domain text NOT NULL,
    source_reference text NOT NULL,
    source_payload jsonb NOT NULL,
    imported_record_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid,
    UNIQUE (
        organization_id,
        branch_id,
        domain,
        source_reference
    )
);

ALTER TABLE public.neo_operational_migration_receipts
ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.neo_operational_migration_receipts
FROM PUBLIC,anon,authenticated;


CREATE OR REPLACE FUNCTION
public.neo_run_operational_onboarding(
    _batch uuid,
    _after integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog,public
AS $function$
#variable_conflict use_column
DECLARE
    b public.data_migration_batches;
    r public.data_migration_rows;
    receipt public.neo_operational_migration_receipts;
    fields jsonb;
    payload jsonb;
    result jsonb;
    journal_lines jsonb;
    source_ref text;
    record_id uuid;
    source_id uuid;
    customer_id uuid;
    room_id uuid;
    room_type_id uuid;
    rate_plan_id uuid;
    arrival_date date;
    departure_date date;
    posting_date date;
    currency_code text;
    adults_count integer;
    children_count integer;
    nightly_amount numeric;
    total_amount numeric;
    tax_amount numeric;
    discount_amount numeric;
    debit_total numeric;
    credit_total numeric;
    imported_count integer;
    failed_count integer;
    remaining_count integer;
    next_row integer := greatest(coalesce(_after,0),0);
    more boolean;
BEGIN

    SELECT * INTO b
    FROM public.data_migration_batches
    WHERE id = _batch
      AND organization_id = public.current_org_id()
    FOR UPDATE;

    IF NOT FOUND
       OR auth.uid() IS NULL
       OR b.branch_id IS NULL
       OR b.reversed_at IS NOT NULL
       OR public.current_access_scope() IS NULL
       OR public.current_access_scope() = 'technical'
       OR public.neo_branch_in_scope(b.branch_id) IS NOT TRUE
       OR public.has_permission('migration','edit') IS NOT TRUE
       OR b.data_type NOT IN ('reservations','opening_balances')
       OR b.stage NOT IN (
           'ready','importing','failed',
           'completed_with_exceptions','completed'
       )
    THEN
        RAISE EXCEPTION
            'Operational migration is unavailable or permission denied'
            USING ERRCODE = '42501';
    END IF;

    IF b.data_type = 'reservations'
       AND public.has_permission(
           'pms','reservations.create'
       ) IS NOT TRUE
    THEN
        RAISE EXCEPTION 'Reservation migration permission required'
            USING ERRCODE = '42501';
    END IF;

    IF b.data_type = 'opening_balances'
       AND public.has_permission(
           'finance','journals.create'
       ) IS NOT TRUE
    THEN
        RAISE EXCEPTION 'Finance journal permission required'
            USING ERRCODE = '42501';
    END IF;

    IF b.row_count IS DISTINCT FROM (
        SELECT count(*)
        FROM public.data_migration_rows
        WHERE batch_id = b.id
          AND organization_id = b.organization_id
    ) THEN
        RAISE EXCEPTION 'Migration staging is incomplete';
    END IF;

    -- Do not declare unresolved or unsupported update
    -- rows imported merely because no create rows remain.
    IF EXISTS (
        SELECT 1
        FROM public.data_migration_rows pending
        WHERE pending.batch_id=b.id
          AND pending.organization_id=b.organization_id
          AND pending.imported_at IS NULL
          AND (
              pending.action IS NULL
              OR pending.action NOT IN ('create','skip')
          )
    ) THEN
        RAISE EXCEPTION
            'Resolve all migration decisions before operational execution';
    END IF;

    UPDATE public.data_migration_batches
    SET stage='importing',status='importing'
    WHERE id=b.id;

    -- ==========================================
    -- FUTURE RESERVATIONS
    -- ==========================================

    IF b.data_type = 'reservations' THEN

        FOR r IN
            SELECT *
            FROM public.data_migration_rows
            WHERE batch_id=b.id
              AND organization_id=b.organization_id
              AND imported_at IS NULL
              AND action='create'
              AND row_number>next_row
            ORDER BY row_number
            LIMIT 100
            FOR UPDATE
        LOOP

            next_row := r.row_number;

            BEGIN

                fields := r.normalized_values;

                source_ref :=
                    nullif(btrim(fields->>'legacy_reference'),'');

                IF source_ref IS NULL THEN
                    RAISE EXCEPTION
                        'An original reservation reference is required';
                END IF;

                customer_id :=
                    nullif(fields->'_resolved'->>'customer','')::uuid;

                room_id :=
                    nullif(fields->'_resolved'->>'room','')::uuid;

                room_type_id :=
                    nullif(fields->'_resolved'->>'room_type','')::uuid;

                rate_plan_id :=
                    nullif(fields->'_resolved'->>'rate_plan','')::uuid;

                arrival_date := (fields->>'arrival_date')::date;
                departure_date := (fields->>'departure_date')::date;

                adults_count :=
                    coalesce((fields->>'adults')::integer,1);

                children_count :=
                    coalesce((fields->>'children')::integer,0);

                nightly_amount :=
                    (fields->>'nightly_rate')::numeric;

                total_amount :=
                    (fields->>'total_amount')::numeric;

                tax_amount :=
                    coalesce(
                        nullif(fields->>'tax_amount','')::numeric,
                        0
                    );

                discount_amount :=
                    coalesce(
                        nullif(fields->>'discount_amount','')::numeric,
                        0
                    );

                IF arrival_date IS NULL
                   OR departure_date IS NULL
                   OR departure_date<=arrival_date
                   OR arrival_date<current_date
                   OR adults_count<1
                   OR children_count<0
                   OR room_id IS NULL
                   OR room_type_id IS NULL
                   OR rate_plan_id IS NULL
                   OR customer_id IS NULL
                THEN
                    RAISE EXCEPTION
                        'Invalid future reservation dates, guest, room, rate or occupancy';
                END IF;

                IF EXISTS (
                    SELECT 1
                    FROM unnest(ARRAY[
                        nightly_amount,
                        total_amount,
                        tax_amount,
                        discount_amount
                    ]) value
                    WHERE value IS NULL
                       OR value<0
                       OR value::text IN (
                           'NaN','Infinity','-Infinity'
                       )
                ) THEN
                    RAISE EXCEPTION
                        'Reservation amounts must be finite and nonnegative';
                END IF;

                IF NOT EXISTS (
                    SELECT 1
                    FROM public.customers c
                    WHERE c.id=customer_id
                      AND c.organization_id=b.organization_id
                ) THEN
                    RAISE EXCEPTION 'Guest is outside organisation scope';
                END IF;

                IF NOT EXISTS (
                    SELECT 1
                    FROM public.rooms rm
                    WHERE rm.id=room_id
                      AND rm.organization_id=b.organization_id
                      AND rm.branch_id=b.branch_id
                      AND rm.room_type_id=room_type_id
                ) THEN
                    RAISE EXCEPTION 'Room does not match the selected property and room type';
                END IF;

                IF NOT EXISTS (
                    SELECT 1
                    FROM public.rate_plans rp
                    WHERE rp.id=rate_plan_id
                      AND rp.organization_id=b.organization_id
                      AND (
                          rp.branch_id IS NULL
                          OR rp.branch_id=b.branch_id
                      )
                ) THEN
                    RAISE EXCEPTION 'Rate plan is unavailable in this property';
                END IF;

                IF coalesce(fields->>'status','tentative')
                   NOT IN ('tentative','confirmed')
                THEN
                    RAISE EXCEPTION
                        'Only eligible future reservations may use this import';
                END IF;

                payload := jsonb_build_object(
                    'branch_id',b.branch_id,
                    'customer_id',customer_id,
                    'room_id',room_id,
                    'room_type_id',room_type_id,
                    'rate_plan_id',rate_plan_id,
                    'arrival_date',arrival_date,
                    'departure_date',departure_date,
                    'adults',adults_count,
                    'children',children_count,
                    'nightly_rate',nightly_amount,
                    'tax_amount',tax_amount,
                    'discount_amount',discount_amount,
                    'total_amount',total_amount,
                    'balance',total_amount,
                    'external_reference',source_ref,
                    'booking_source','direct',
                    'status',coalesce(
                        fields->>'status','tentative'
                    ),
                    'special_requests',coalesce(
                        fields->>'special_requests',''
                    )
                );

                PERFORM pg_advisory_xact_lock(
                    hashtextextended(
                        b.organization_id::text || ':' ||
                        b.branch_id::text || ':reservation:' ||
                        source_ref,0
                    )
                );

                SELECT * INTO receipt
                FROM public.neo_operational_migration_receipts
                WHERE organization_id=b.organization_id
                  AND branch_id=b.branch_id
                  AND domain='reservations'
                  AND source_reference=source_ref;

                IF FOUND THEN

                    IF receipt.source_payload
                       IS DISTINCT FROM payload
                       OR receipt.imported_record_id IS NULL
                    THEN
                        RAISE EXCEPTION
                            'Reservation migration reference conflicts with previous evidence';
                    END IF;

                    record_id := receipt.imported_record_id;

                    IF NOT EXISTS (
                        SELECT 1 FROM public.reservations saved
                        WHERE saved.id=record_id
                          AND saved.organization_id=b.organization_id
                          AND saved.branch_id=b.branch_id
                          AND saved.external_reference=source_ref
                    ) THEN
                        RAISE EXCEPTION
                            'Previously imported reservation requires reconciliation';
                    END IF;

                ELSE

                    IF EXISTS (
                        SELECT 1 FROM public.reservations existing
                        WHERE existing.organization_id=b.organization_id
                          AND existing.branch_id=b.branch_id
                          AND existing.external_reference=source_ref
                    ) THEN
                        RAISE EXCEPTION
                            'Reservation reference already exists; reconcile the existing booking';
                    END IF;

                    INSERT INTO public.neo_operational_migration_receipts (
                        organization_id,branch_id,domain,
                        source_reference,source_payload,created_by
                    )
                    VALUES (
                        b.organization_id,b.branch_id,'reservations',
                        source_ref,payload,auth.uid()
                    )
                    RETURNING id INTO source_id;

                    result := public.neo_reservation_create(
                        payload,
                        'migration-reservation:' || source_id::text
                    );

                    IF (result->>'ok')::boolean IS NOT TRUE THEN
                        RAISE EXCEPTION
                            'Reservation engine did not confirm creation';
                    END IF;

                    record_id := (result->>'id')::uuid;

                    IF NOT EXISTS (
                        SELECT 1
                        FROM public.reservations saved
                        WHERE saved.id=record_id
                          AND saved.organization_id=b.organization_id
                          AND saved.branch_id=b.branch_id
                          AND saved.external_reference=source_ref
                    ) THEN
                        RAISE EXCEPTION
                            'Reservation execution evidence does not reconcile';
                    END IF;

                    UPDATE public.neo_operational_migration_receipts
                    SET imported_record_id=record_id
                    WHERE id=source_id;

                END IF;

                UPDATE public.data_migration_rows
                SET imported_record_id=record_id,
                    imported_at=now(),
                    status='imported',
                    severity=NULL,
                    error_message=NULL
                WHERE id=r.id;

            EXCEPTION WHEN OTHERS THEN

                UPDATE public.data_migration_rows
                SET status='failed',
                    severity='blocker',
                    error_message=left(SQLERRM,1000)
                WHERE id=r.id;

            END;

        END LOOP;

    -- ==========================================
    -- FINANCE OPENING BALANCES
    -- ==========================================

    ELSE

        -- Every journal in the batch must be balanced.
        -- No individual journal line is posted separately.

        BEGIN

            IF EXISTS (
                SELECT 1
                FROM public.data_migration_rows
                WHERE batch_id=b.id
                  AND organization_id=b.organization_id
                  AND imported_at IS NOT NULL
            ) AND EXISTS (
                SELECT 1
                FROM public.data_migration_rows
                WHERE batch_id=b.id
                  AND organization_id=b.organization_id
                  AND imported_at IS NULL
                  AND action='create'
            ) THEN
                RAISE EXCEPTION
                    'Partially posted opening balance batch needs reconciliation';
            END IF;

            IF EXISTS (
                SELECT 1
                FROM public.data_migration_rows
                WHERE batch_id=b.id
                  AND organization_id=b.organization_id
                  AND imported_at IS NULL
                  AND action='create'
            ) THEN

                SELECT
                    count(DISTINCT normalized_values->>'journal_reference'),
                    min(normalized_values->>'journal_reference')
                INTO imported_count,source_ref
                FROM public.data_migration_rows
                WHERE batch_id=b.id
                  AND organization_id=b.organization_id
                  AND action='create';

                IF imported_count<>1
                   OR nullif(btrim(source_ref),'') IS NULL
                THEN
                    RAISE EXCEPTION
                        'Use one complete balanced opening journal per migration batch';
                END IF;

                IF EXISTS (
                    SELECT 1
                    FROM public.data_migration_rows
                    WHERE batch_id=b.id
                      AND organization_id=b.organization_id
                      AND (
                          action IS DISTINCT FROM 'create'
                          OR normalized_values->>'journal_reference'
                             IS DISTINCT FROM source_ref
                      )
                ) THEN
                    RAISE EXCEPTION
                        'Every opening journal row must be included and resolved';
                END IF;

                SELECT
                    min((normalized_values->>'opening_date')::date),
                    min(normalized_values->>'currency')
                INTO posting_date,currency_code
                FROM public.data_migration_rows
                WHERE batch_id=b.id
                  AND organization_id=b.organization_id;

                IF posting_date IS NULL
                   OR currency_code IS NULL
                   OR EXISTS (
                       SELECT 1
                       FROM public.data_migration_rows
                       WHERE batch_id=b.id
                         AND organization_id=b.organization_id
                         AND (
                             (normalized_values->>'opening_date')::date
                                 IS DISTINCT FROM posting_date
                             OR normalized_values->>'currency'
                                 IS DISTINCT FROM currency_code
                         )
                   )
                THEN
                    RAISE EXCEPTION
                        'Opening journal requires one accounting date and currency';
                END IF;

                IF EXISTS (
                    SELECT 1
                    FROM public.data_migration_rows mr
                    WHERE mr.batch_id=b.id
                      AND mr.organization_id=b.organization_id
                      AND (
                          NOT EXISTS (
                              SELECT 1
                              FROM public.chart_of_accounts a
                              WHERE a.organization_id=b.organization_id
                                AND a.code=mr.normalized_values->>'account_code'
                          )
                          OR coalesce(
                              (mr.normalized_values->>'debit')::numeric,0
                          )<0
                          OR coalesce(
                              (mr.normalized_values->>'credit')::numeric,0
                          )<0
                          OR coalesce(
                              (mr.normalized_values->>'debit')::numeric,0
                          )::text IN ('NaN','Infinity','-Infinity')
                          OR coalesce(
                              (mr.normalized_values->>'credit')::numeric,0
                          )::text IN ('NaN','Infinity','-Infinity')
                          OR (
                              coalesce(
                                  (mr.normalized_values->>'debit')::numeric,0
                              )>0
                              AND coalesce(
                                  (mr.normalized_values->>'credit')::numeric,0
                              )>0
                          )
                      )
                ) THEN
                    RAISE EXCEPTION
                        'Opening journal contains invalid accounts or amounts';
                END IF;

                SELECT
                    sum(round(coalesce(
                        (normalized_values->>'debit')::numeric,0
                    ),2)),
                    sum(round(coalesce(
                        (normalized_values->>'credit')::numeric,0
                    ),2)),
                    jsonb_agg(
                        jsonb_build_object(
                            'code',normalized_values->>'account_code',
                            'description',coalesce(
                                normalized_values->>'description',
                                'Opening balance'
                            ),
                            'debit',round(coalesce(
                                (normalized_values->>'debit')::numeric,0
                            ),2),
                            'credit',round(coalesce(
                                (normalized_values->>'credit')::numeric,0
                            ),2)
                        )
                        ORDER BY row_number
                    )
                INTO debit_total,credit_total,journal_lines
                FROM public.data_migration_rows
                WHERE batch_id=b.id
                  AND organization_id=b.organization_id;

                IF debit_total IS NULL
                   OR debit_total<=0
                   OR debit_total IS DISTINCT FROM credit_total
                   OR debit_total::text IN (
                       'NaN','Infinity','-Infinity'
                   )
                THEN
                    RAISE EXCEPTION
                        'Opening journal must contain balanced positive totals';
                END IF;

                payload := jsonb_build_object(
                    'date',posting_date,
                    'currency',currency_code,
                    'lines',journal_lines
                );

                PERFORM pg_advisory_xact_lock(
                    hashtextextended(
                        b.organization_id::text || ':' ||
                        b.branch_id::text || ':opening-finance:' ||
                        source_ref,0
                    )
                );

                SELECT * INTO receipt
                FROM public.neo_operational_migration_receipts
                WHERE organization_id=b.organization_id
                  AND branch_id=b.branch_id
                  AND domain='opening_balances'
                  AND source_reference=source_ref;

                IF FOUND THEN

                    IF receipt.source_payload
                       IS DISTINCT FROM payload
                       OR receipt.imported_record_id IS NULL
                    THEN
                        RAISE EXCEPTION
                            'Opening journal reference conflicts with previous evidence';
                    END IF;

                    record_id := receipt.imported_record_id;
                    source_id := receipt.id;

                ELSE

                    INSERT INTO public.neo_operational_migration_receipts (
                        organization_id,branch_id,domain,
                        source_reference,source_payload,created_by
                    )
                    VALUES (
                        b.organization_id,b.branch_id,
                        'opening_balances',source_ref,payload,auth.uid()
                    )
                    RETURNING id INTO source_id;

                    result := public.neo_gl_post(
                        b.organization_id,
                        b.branch_id,
                        'finance',
                        'migration-opening-balance',
                        source_id,
                        'opening',
                        posting_date,
                        currency_code,
                        'Opening balance migration: ' || source_ref,
                        journal_lines
                    );

                    IF (result->>'ok')::boolean IS NOT TRUE THEN
                        RAISE EXCEPTION
                            'Finance engine did not confirm posting';
                    END IF;

                    record_id := (result->>'journal_id')::uuid;

                END IF;

                IF NOT EXISTS (
                    SELECT 1
                    FROM public.journal_entries j
                    WHERE j.id=record_id
                      AND j.organization_id=b.organization_id
                      AND j.branch_id=b.branch_id
                      AND j.accounting_date=posting_date
                      AND j.currency=currency_code
                      AND j.source_document_id=source_id
                      AND j.source_document_type=
                          'migration-opening-balance:opening'
                      AND j.status='posted'
                      AND j.reversed_by_journal_id IS NULL
                      AND j.total_debit=debit_total
                      AND j.total_credit=credit_total
                ) THEN
                    RAISE EXCEPTION
                        'Opening journal posting evidence does not reconcile';
                END IF;

                UPDATE public.neo_operational_migration_receipts
                SET imported_record_id=record_id
                WHERE id=source_id;

                UPDATE public.data_migration_rows
                SET imported_record_id=record_id,
                    imported_at=now(),
                    status='imported',
                    severity=NULL,
                    error_message=NULL
                WHERE batch_id=b.id
                  AND organization_id=b.organization_id
                  AND action='create';

            END IF;

        EXCEPTION WHEN OTHERS THEN

            UPDATE public.data_migration_rows
            SET status='failed',
                severity='blocker',
                error_message=left(SQLERRM,1000)
            WHERE batch_id=b.id
              AND organization_id=b.organization_id
              AND imported_at IS NULL
              AND action='create';

        END;

    END IF;

    SELECT
        count(*) FILTER (
            WHERE imported_at IS NOT NULL
        ),
        count(*) FILTER (
            WHERE imported_at IS NULL AND status='failed'
        ),
        count(*) FILTER (
            WHERE imported_at IS NULL AND action='create'
        ),
        coalesce(
            bool_or(
                imported_at IS NULL
                AND action='create'
                AND row_number>next_row
            ),false
        )
    INTO imported_count,failed_count,remaining_count,more
    FROM public.data_migration_rows
    WHERE batch_id=b.id
      AND organization_id=b.organization_id;

    IF b.data_type='opening_balances' THEN
        more := false;
    END IF;

    UPDATE public.data_migration_batches
    SET stage=CASE
            WHEN more THEN 'importing'
            WHEN remaining_count=0 THEN 'completed'
            WHEN imported_count>0 THEN 'completed_with_exceptions'
            ELSE 'failed'
        END,
        status=CASE
            WHEN more THEN 'importing'
            WHEN remaining_count=0 OR imported_count>0 THEN 'imported'
            ELSE 'failed'
        END,
        imported_rows=imported_count,
        failed_rows=failed_count,
        processed_rows=imported_count+failed_count,
        import_summary=jsonb_build_object(
            'imported',imported_count,
            'failed',failed_count,
            'remaining',remaining_count
        )
    WHERE id=b.id;

    RETURN jsonb_build_object(
        'imported',imported_count,
        'failed',failed_count,
        'remaining',remaining_count,
        'next_row',next_row,
        'more',more
    );

END;
$function$;

-- Keep this candidate executor private until integrated
-- acceptance and cutover accounting checks pass.

REVOKE ALL ON FUNCTION
public.neo_run_operational_onboarding(uuid,integer)
FROM PUBLIC,anon,authenticated;

COMMIT;
