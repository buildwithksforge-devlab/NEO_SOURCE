BEGIN;

-- Extend the existing migration register; operational records are still owned
-- by the canonical reservation and journal commands.
CREATE POLICY commercial_onboarding_property ON public.data_migration_batches
AS RESTRICTIVE FOR ALL TO authenticated
USING (data_type NOT IN ('reservations','opening_balances') OR
       (branch_id IS NOT NULL AND public.neo_branch_in_scope(branch_id) IS TRUE))
WITH CHECK (data_type NOT IN ('reservations','opening_balances') OR
            (branch_id IS NOT NULL AND public.neo_branch_in_scope(branch_id) IS TRUE));

CREATE FUNCTION public.neo_run_commercial_onboarding(_batch uuid, _after integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, public AS $function$
DECLARE
  b public.data_migration_batches;
  r public.data_migration_rows;
  task record;
  room public.rooms;
  rate public.rate_plans;
  values_json jsonb;
  resolved jsonb;
  payload jsonb;
  result jsonb;
  record_id uuid;
  source_id uuid;
  arrival date;
  departure date;
  posting_date date;
  posting_currency text;
  v_adults integer;
  v_children integer;
  nightly numeric;
  total numeric;
  tax numeric;
  discount numeric;
  lines jsonb;
  debit numeric;
  credit numeric;
  cursor_row integer := greatest(coalesce(_after,0),0);
  imported integer;
  failed integer;
  remaining integer;
  more boolean;
BEGIN
  SELECT * INTO b FROM public.data_migration_batches
  WHERE id=_batch AND organization_id=public.current_org_id() FOR UPDATE;
  IF NOT FOUND OR auth.uid() IS NULL OR public.is_active_staff() IS NOT TRUE
     OR public.current_access_scope() IS NULL OR public.current_access_scope()='technical'
     OR b.branch_id IS NULL OR public.neo_branch_in_scope(b.branch_id) IS NOT TRUE
     OR b.reversed_at IS NOT NULL OR b.data_type NOT IN ('reservations','opening_balances')
     OR b.stage NOT IN ('ready','importing','failed','completed_with_exceptions','completed')
     OR public.has_permission('migration','edit') IS NOT TRUE
     OR (b.data_type='reservations' AND public.has_permission('pms','reservations.create') IS NOT TRUE)
     OR (b.data_type='opening_balances' AND (
       public.has_permission('finance','journals.create') IS NOT TRUE
       OR public.has_permission('finance','approve') IS NOT TRUE))
  THEN
    RAISE EXCEPTION 'Operational import is unavailable or permission was denied' USING ERRCODE='42501';
  END IF;
  IF b.row_count IS DISTINCT FROM (SELECT count(*) FROM public.data_migration_rows
      WHERE batch_id=b.id AND organization_id=b.organization_id)
     OR EXISTS (SELECT 1 FROM public.data_migration_rows WHERE batch_id=b.id
       AND (organization_id IS DISTINCT FROM b.organization_id OR action='update'))
  THEN
    RAISE EXCEPTION 'Operational imports require complete staging and create-only decisions';
  END IF;

  -- A financial group is never split at a page boundary. Cursor is the first
  -- source row of a group, so interleaved lines cannot hide the next journal.
  FOR task IN
    SELECT CASE WHEN b.data_type='opening_balances'
             THEN coalesce(normalized_values->>'journal_reference','') ELSE id::text END AS key,
           min(row_number) AS first_row
    FROM public.data_migration_rows
    WHERE batch_id=b.id AND organization_id=b.organization_id AND action='create'
    GROUP BY 1
    HAVING bool_or(imported_at IS NULL) AND min(row_number)>cursor_row
    ORDER BY min(row_number) LIMIT 100
  LOOP
    cursor_row := task.first_row;
    BEGIN
      PERFORM 1 FROM public.data_migration_rows
      WHERE batch_id=b.id AND organization_id=b.organization_id AND action='create'
        AND CASE WHEN b.data_type='opening_balances'
          THEN coalesce(normalized_values->>'journal_reference','') ELSE id::text END=task.key
      ORDER BY row_number FOR UPDATE;
      SELECT * INTO STRICT r FROM public.data_migration_rows
      WHERE batch_id=b.id AND organization_id=b.organization_id AND row_number=task.first_row;
      values_json := r.normalized_values;
      resolved := values_json->'_resolved';
      source_id := r.id;

      IF b.data_type='reservations' THEN
        arrival := (values_json->>'arrival_date')::date;
        departure := (values_json->>'departure_date')::date;
        v_adults := (values_json->>'adults')::integer;
        v_children := coalesce(nullif(values_json->>'children','')::integer,0);
        nightly := (values_json->>'nightly_rate')::numeric;
        total := (values_json->>'total_amount')::numeric;
        tax := coalesce(nullif(values_json->>'tax_amount','')::numeric,0);
        discount := coalesce(nullif(values_json->>'discount_amount','')::numeric,0);
        IF nullif(btrim(values_json->>'confirmation_number'),'') IS NULL
           OR arrival IS NULL OR departure IS NULL OR arrival<public.neo_local_today(b.branch_id)
           OR departure<=arrival OR v_adults IS NULL OR v_adults<1 OR v_children<0
           OR EXISTS (SELECT 1 FROM unnest(ARRAY[nightly,total,tax,discount]) n
             WHERE n IS NULL OR n<0 OR n::text IN ('NaN','Infinity','-Infinity') OR n<>round(n,2))
           OR round(nightly*(departure-arrival)+tax-discount,2)<>round(total,2)
        THEN RAISE EXCEPTION 'Future reservation dates, occupancy, reference or agreed price are invalid'; END IF;
        IF NOT EXISTS (SELECT 1 FROM public.customers c
          WHERE c.id=(resolved->>'customer')::uuid AND c.organization_id=b.organization_id
            AND public.neo_record_operationally_enabled(to_jsonb(c)) IS TRUE)
        THEN RAISE EXCEPTION 'Resolve an existing guest in this workspace'; END IF;
        SELECT * INTO STRICT room FROM public.rooms
        WHERE id=(resolved->>'room')::uuid AND organization_id=b.organization_id
          AND branch_id=b.branch_id AND status='active' FOR UPDATE;
        SELECT * INTO STRICT rate FROM public.rate_plans
        WHERE id=(resolved->>'rate_plan')::uuid AND organization_id=b.organization_id
          AND (branch_id IS NULL OR branch_id=b.branch_id) AND status='active'
          AND (room_type_id IS NULL OR room_type_id=room.room_type_id)
          AND currency=public.neo_fact_currency(b.organization_id,b.branch_id);
        -- Preserve the source reference. Re-uploading a booking is an error,
        -- while retrying an already imported row is a no-op above.
        PERFORM pg_advisory_xact_lock(hashtextextended(
          b.organization_id::text||':reservation-import:'||btrim(values_json->>'confirmation_number'),0));
        IF EXISTS (SELECT 1 FROM public.reservations
          WHERE organization_id=b.organization_id
            AND confirmation_number=btrim(values_json->>'confirmation_number'))
        THEN RAISE EXCEPTION 'This confirmation already exists; use the reservation workflow to amend it'; END IF;
        payload := jsonb_build_object(
          'branch_id',b.branch_id,'confirmation_number',btrim(values_json->>'confirmation_number'),
          'customer_id',resolved->>'customer','room_id',room.id,'room_type_id',room.room_type_id,
          'rate_plan_id',rate.id,'meal_plan_id',rate.meal_plan_id,
          'arrival_date',arrival,'departure_date',departure,'adults',v_adults,'children',v_children,
          'nightly_rate',nightly,'tax_amount',tax,'discount_amount',discount,'total_amount',total,
          'balance',total,'status','confirmed','booking_source','direct',
          'rate_source','manual','rate_override_reason','Legacy import '||b.reference,
          'rate_quoted_amount',nightly,'special_requests',coalesce(values_json->>'special_requests',''));
        result := public.neo_reservation_create(payload,'reservation-import:'||r.id::text);
        record_id := (result->>'id')::uuid;
        IF record_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.reservations res
          WHERE res.id=record_id AND res.organization_id=b.organization_id AND res.branch_id=b.branch_id
            AND res.confirmation_number=btrim(values_json->>'confirmation_number')
            AND res.customer_id=(resolved->>'customer')::uuid AND res.room_id=room.id
            AND res.arrival_date=arrival AND res.departure_date=departure
            AND res.rate_plan_id=rate.id AND res.adults=v_adults AND res.children=v_children
            AND res.nightly_rate=nightly AND res.tax_amount=tax AND res.discount_amount=discount
            AND res.total_amount=total AND res.balance=total AND res.status='confirmed' AND res.deposit_paid=0)
        THEN RAISE EXCEPTION 'Reservation creation did not reconcile with its source row'; END IF;
      ELSE
        IF nullif(btrim(task.key),'') IS NULL THEN RAISE EXCEPTION 'Journal reference is required'; END IF;
        posting_date := (values_json->>'accounting_date')::date;
        posting_currency := upper(btrim(values_json->>'currency'));
        IF posting_date IS NULL OR posting_currency IS DISTINCT FROM
          public.neo_fact_currency(b.organization_id,b.branch_id)
        THEN RAISE EXCEPTION 'Opening journal date and property currency are required'; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended(
          b.organization_id::text||':'||b.branch_id::text||':opening-import:'||btrim(task.key),0));
        IF EXISTS (SELECT 1 FROM public.data_migration_rows mr
          JOIN public.data_migration_batches mb ON mb.id=mr.batch_id AND mb.organization_id=mr.organization_id
          WHERE mb.organization_id=b.organization_id AND mb.branch_id=b.branch_id
            AND mb.data_type='opening_balances' AND mr.imported_at IS NOT NULL
            AND btrim(mr.normalized_values->>'journal_reference')=btrim(task.key))
        THEN RAISE EXCEPTION 'Opening journal reference was already imported'; END IF;
        lines := '[]'::jsonb;
        FOR r IN SELECT * FROM public.data_migration_rows
          WHERE batch_id=b.id AND organization_id=b.organization_id AND action='create'
            AND coalesce(normalized_values->>'journal_reference','')=task.key ORDER BY row_number
        LOOP
          values_json := r.normalized_values;
          debit := (values_json->>'debit')::numeric;
          credit := (values_json->>'credit')::numeric;
          IF (values_json->>'accounting_date')::date IS DISTINCT FROM posting_date
             OR upper(btrim(values_json->>'currency')) IS DISTINCT FROM posting_currency
             OR debit IS NULL OR credit IS NULL OR debit<0 OR credit<0
             OR debit::text IN ('NaN','Infinity','-Infinity') OR credit::text IN ('NaN','Infinity','-Infinity')
             OR debit<>round(debit,2) OR credit<>round(credit,2)
             OR (round(debit,2)>0)=(round(credit,2)>0)
             OR NOT EXISTS (SELECT 1 FROM public.chart_of_accounts a
               WHERE a.id=(values_json->'_resolved'->>'account')::uuid
                 AND a.organization_id=b.organization_id AND a.active IS TRUE
                 AND a.postable IS TRUE AND a.is_header IS NOT TRUE)
          THEN RAISE EXCEPTION 'Opening journal lines require one-sided finite amounts, one date/currency and active postable accounts'; END IF;
          lines := lines||jsonb_build_array(jsonb_build_object(
            'code',(SELECT code FROM public.chart_of_accounts WHERE id=(values_json->'_resolved'->>'account')::uuid),
            'debit',round(debit,2),'credit',round(credit,2)));
        END LOOP;
        SELECT sum((x->>'debit')::numeric),sum((x->>'credit')::numeric)
          INTO debit,credit FROM jsonb_array_elements(lines) x;
        IF debit IS NULL OR debit<=0 OR debit<>credit THEN
          RAISE EXCEPTION 'Opening journal must balance; no balancing amount is generated'; END IF;
        result := public.neo_gl_post(b.organization_id,b.branch_id,'finance','onboarding_opening_balance',
          source_id,'opening',posting_date,posting_currency,'Opening balance '||btrim(task.key),lines);
        record_id := (result->>'journal_id')::uuid;
        IF record_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.journal_entries j
          WHERE j.id=record_id AND j.organization_id=b.organization_id AND j.branch_id=b.branch_id
            AND j.status='posted' AND j.accounting_date=posting_date AND j.currency=posting_currency
            AND j.source_document_id=source_id AND j.source_document_type='onboarding_opening_balance:opening'
            AND j.total_debit=debit AND j.total_credit=credit)
          OR EXISTS (
            WITH wanted AS (SELECT x->>'code' code,sum((x->>'debit')::numeric) d,sum((x->>'credit')::numeric) c
              FROM jsonb_array_elements(lines) x GROUP BY 1),
            actual AS (SELECT a.code,sum(l.debit) d,sum(l.credit) c FROM public.journal_entry_lines l
              JOIN public.chart_of_accounts a ON a.id=l.account_id AND a.organization_id=b.organization_id
              WHERE l.journal_id=record_id AND l.organization_id=b.organization_id GROUP BY a.code)
            SELECT 1 FROM wanted w FULL JOIN actual a USING(code)
              WHERE coalesce(w.d,0)<>coalesce(a.d,0) OR coalesce(w.c,0)<>coalesce(a.c,0))
        THEN RAISE EXCEPTION 'Opening journal evidence does not match its approved source lines'; END IF;
      END IF;
      UPDATE public.data_migration_rows SET imported_record_id=record_id,imported_at=now(),
        status='imported',severity=NULL,error_message=NULL
      WHERE batch_id=b.id AND organization_id=b.organization_id AND action='create' AND imported_at IS NULL
        AND CASE WHEN b.data_type='opening_balances'
          THEN coalesce(normalized_values->>'journal_reference','') ELSE id::text END=task.key;
    EXCEPTION WHEN OTHERS THEN
      -- Group-level subtransaction rolls back reservation/assignment/journal
      -- creation, while leaving source rows available for correction and retry.
      UPDATE public.data_migration_rows SET status='failed',severity='blocker',error_message=left(SQLERRM,1000)
      WHERE batch_id=b.id AND organization_id=b.organization_id AND action='create' AND imported_at IS NULL
        AND CASE WHEN b.data_type='opening_balances'
          THEN coalesce(normalized_values->>'journal_reference','') ELSE id::text END=task.key;
    END;
  END LOOP;
  SELECT count(*) FILTER (WHERE imported_at IS NOT NULL),
    count(*) FILTER (WHERE status='failed' AND imported_at IS NULL),
    count(*) FILTER (WHERE action='create' AND imported_at IS NULL)
  INTO imported,failed,remaining FROM public.data_migration_rows
  WHERE batch_id=b.id AND organization_id=b.organization_id;
  SELECT EXISTS (SELECT 1 FROM public.data_migration_rows
    WHERE batch_id=b.id AND organization_id=b.organization_id AND action='create'
    GROUP BY CASE WHEN b.data_type='opening_balances' THEN coalesce(normalized_values->>'journal_reference','') ELSE id::text END
    HAVING bool_or(imported_at IS NULL) AND min(row_number)>cursor_row) INTO more;
  UPDATE public.data_migration_batches SET
    stage=CASE WHEN more THEN 'importing' WHEN remaining=0 THEN 'completed'
      WHEN imported>0 THEN 'completed_with_exceptions' ELSE 'failed' END,
    status=CASE WHEN more THEN 'importing' WHEN remaining=0 OR imported>0 THEN 'imported' ELSE 'failed' END,
    imported_rows=imported,failed_rows=failed,processed_rows=imported+failed,
    import_summary=jsonb_build_object('imported',imported,'failed',failed,'remaining',remaining)
  WHERE id=b.id;
  RETURN jsonb_build_object('imported',imported,'failed',failed,'remaining',remaining,'next_row',cursor_row,'more',more);
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_run_commercial_onboarding(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.neo_run_commercial_onboarding(uuid,integer) TO authenticated;

CREATE FUNCTION public.neo_commercial_import_evidence_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
BEGIN
  IF TG_TABLE_NAME='data_migration_batches' THEN
    IF OLD.data_type IN ('reservations','opening_balances','opening_stock','stock_thresholds') AND EXISTS (
      SELECT 1 FROM public.data_migration_rows WHERE batch_id=OLD.id AND imported_at IS NOT NULL)
      AND (TG_OP='DELETE' OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
        OR NEW.branch_id IS DISTINCT FROM OLD.branch_id OR NEW.data_type IS DISTINCT FROM OLD.data_type
        OR NEW.row_count IS DISTINCT FROM OLD.row_count OR NEW.reversed_at IS DISTINCT FROM OLD.reversed_at
        OR (NEW.stage IN ('draft','prepared','ready') AND OLD.stage NOT IN ('draft','prepared','ready')))
    THEN RAISE EXCEPTION 'Completed operational imports must be corrected in their owning workflow'; END IF;
  ELSIF OLD.imported_at IS NOT NULL AND EXISTS (SELECT 1 FROM public.data_migration_batches
    WHERE id=OLD.batch_id AND data_type IN ('reservations','opening_balances','opening_stock','stock_thresholds')) THEN
    RAISE EXCEPTION 'Imported source evidence is immutable';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.neo_commercial_import_evidence_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER neo_commercial_import_batch_evidence BEFORE UPDATE OR DELETE ON public.data_migration_batches
FOR EACH ROW EXECUTE FUNCTION public.neo_commercial_import_evidence_guard();
CREATE TRIGGER neo_commercial_import_row_evidence BEFORE UPDATE OR DELETE ON public.data_migration_rows
FOR EACH ROW EXECUTE FUNCTION public.neo_commercial_import_evidence_guard();
NOTIFY pgrst,'reload schema';
COMMIT;
