BEGIN;
SET LOCAL search_path = public, pg_temp;

-- A group has one explicit folio policy. Existing records remain individual.
ALTER TABLE public.group_bookings
  ADD COLUMN IF NOT EXISTS billing_mode text NOT NULL DEFAULT 'separate',
  ADD COLUMN IF NOT EXISTS corporate_contact_id uuid REFERENCES public.corporate_contacts(id) ON DELETE SET NULL;

-- Per guest, companies may cover all, some, or none of the stay. NULL inherits
-- the group default; explicit targets are stored for mixed billing groups.
ALTER TABLE public.group_rooming_list
  ADD COLUMN IF NOT EXISTS folio_target text;
DO $folio_target_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.group_rooming_list'::regclass
    AND conname='group_rooming_list_folio_target_check') THEN
    ALTER TABLE public.group_rooming_list ADD CONSTRAINT group_rooming_list_folio_target_check
      CHECK (folio_target IS NULL OR folio_target IN ('master','guest')) NOT VALID;
  END IF;
END;
$folio_target_check$;
ALTER TABLE public.group_rooming_list VALIDATE CONSTRAINT group_rooming_list_folio_target_check;

CREATE OR REPLACE FUNCTION public.neo_group_rooming_scope_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $function$
DECLARE g public.group_bookings; b public.group_room_blocks;
BEGIN
  SELECT * INTO g FROM public.group_bookings WHERE id=NEW.group_booking_id AND organization_id=NEW.organization_id;
  IF NOT FOUND OR NEW.branch_id IS DISTINCT FROM g.branch_id OR NOT coalesce(public.neo_branch_in_scope(g.branch_id),false) THEN
    RAISE EXCEPTION 'Rooming guest must belong to this group and property' USING ERRCODE='42501';
  END IF;
  IF NEW.arrival_date < g.arrival_date OR NEW.departure_date > g.departure_date
     OR NEW.departure_date <= NEW.arrival_date THEN
    RAISE EXCEPTION 'Guest stay dates must fall inside the group booking';
  END IF;
  IF NEW.folio_target IS NOT NULL AND NEW.folio_target NOT IN ('master','guest') THEN
    RAISE EXCEPTION 'Choose group default, company master or guest folio';
  END IF;
  IF NEW.block_id IS NOT NULL THEN
    SELECT * INTO b FROM public.group_room_blocks WHERE id=NEW.block_id AND organization_id=NEW.organization_id;
    IF NOT FOUND OR b.group_booking_id IS DISTINCT FROM g.id THEN RAISE EXCEPTION 'Room block does not belong to this group'; END IF;
    IF NEW.arrival_date < b.start_date OR NEW.departure_date > b.end_date OR NEW.departure_date <= NEW.arrival_date THEN
      RAISE EXCEPTION 'Guest dates must fall within the selected room block';
    END IF;
  END IF;
  IF NEW.room_type_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.room_types rt WHERE rt.id=NEW.room_type_id AND rt.organization_id=NEW.organization_id
      AND (rt.branch_id IS NULL OR rt.branch_id=g.branch_id)
  ) THEN RAISE EXCEPTION 'Guest room type does not belong to this property' USING ERRCODE='23514'; END IF;
  IF coalesce(btrim(NEW.guest_name),'')='' OR NEW.adults<1 OR NEW.children<0 THEN
    RAISE EXCEPTION 'Enter a guest name and valid adult/child counts';
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS neo_group_rooming_scope_guard_trg ON public.group_rooming_list;
CREATE TRIGGER neo_group_rooming_scope_guard_trg BEFORE INSERT OR UPDATE OF organization_id,branch_id,
  group_booking_id,block_id,arrival_date,departure_date,guest_name,adults,children,folio_target
ON public.group_rooming_list FOR EACH ROW EXECUTE FUNCTION public.neo_group_rooming_scope_guard();

-- The rooming-list screen is authorized by the Front Office group capability;
-- retain explicit organization and property checks at the table boundary too.
DROP POLICY IF EXISTS staff_insert_group_rooming_list ON public.group_rooming_list;
CREATE POLICY staff_insert_group_rooming_list ON public.group_rooming_list FOR INSERT TO authenticated
  WITH CHECK (organization_id=public.current_org_id()
    AND branch_id=ANY(public.current_branch_ids())
    AND (public.has_permission('pms','write') OR public.has_permission('front-office','groups','create')
      OR public.has_permission('front-office','groups','edit') OR public.is_org_admin()));
DROP POLICY IF EXISTS staff_update_group_rooming_list ON public.group_rooming_list;
CREATE POLICY staff_update_group_rooming_list ON public.group_rooming_list FOR UPDATE TO authenticated
  USING (organization_id=public.current_org_id() AND branch_id=ANY(public.current_branch_ids())
    AND (public.has_permission('pms','write') OR public.has_permission('front-office','groups','edit')
      OR public.is_org_admin()))
  WITH CHECK (organization_id=public.current_org_id() AND branch_id=ANY(public.current_branch_ids()));
DO $billing_mode_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.group_bookings'::regclass
       AND conname = 'group_bookings_billing_mode_check'
  ) THEN
    ALTER TABLE public.group_bookings
      ADD CONSTRAINT group_bookings_billing_mode_check
      CHECK (billing_mode IN ('master','separate')) NOT VALID;
  END IF;
END;
$billing_mode_check$;
ALTER TABLE public.group_bookings VALIDATE CONSTRAINT group_bookings_billing_mode_check;

-- Guard tenant ownership even when the group is created through the privileged RPC.
CREATE OR REPLACE FUNCTION public.neo_group_booking_scope_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.billing_mode NOT IN ('master','separate') THEN
    RAISE EXCEPTION 'Choose one group master folio or separate guest folios';
  END IF;
  IF NEW.corporate_account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.corporate_accounts c
     WHERE c.id = NEW.corporate_account_id
       AND c.organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'Corporate account does not belong to this workspace' USING ERRCODE='23514';
  END IF;
  IF NEW.corporate_contact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.corporate_contacts c
     WHERE c.id=NEW.corporate_contact_id AND c.organization_id=NEW.organization_id
       AND c.corporate_account_id=NEW.corporate_account_id AND c.active
       AND (NEW.contact_customer_id IS NULL OR c.customer_id IS NULL OR c.customer_id=NEW.contact_customer_id)
  ) THEN
    RAISE EXCEPTION 'Corporate contact must be active and belong to the selected company' USING ERRCODE='23514';
  END IF;
  IF NEW.contact_customer_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.customers c WHERE c.id=NEW.contact_customer_id AND c.organization_id=NEW.organization_id
      AND (c.branch_id IS NULL OR c.branch_id=NEW.branch_id)
  ) THEN RAISE EXCEPTION 'Group booking contact is outside this workspace or property' USING ERRCODE='23514'; END IF;
  IF NEW.rate_plan_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.rate_plans p
     WHERE p.id = NEW.rate_plan_id AND p.organization_id = NEW.organization_id
       AND p.status = 'active'
       AND (p.branch_id IS NULL OR p.branch_id = NEW.branch_id)
  ) THEN
    RAISE EXCEPTION 'Rate plan does not belong to this property' USING ERRCODE='23514';
  END IF;
  IF NEW.meal_plan_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.meal_plans p
     WHERE p.id = NEW.meal_plan_id AND p.organization_id = NEW.organization_id
       AND p.status = 'active'
       AND (p.branch_id IS NULL OR p.branch_id = NEW.branch_id)
  ) THEN
    RAISE EXCEPTION 'Meal board does not belong to this property' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS neo_group_booking_scope_guard_trg ON public.group_bookings;
CREATE TRIGGER neo_group_booking_scope_guard_trg
BEFORE INSERT OR UPDATE OF corporate_account_id, corporate_contact_id, contact_customer_id, rate_plan_id, meal_plan_id, billing_mode, organization_id, branch_id
ON public.group_bookings
FOR EACH ROW EXECUTE FUNCTION public.neo_group_booking_scope_guard();

-- Room blocks must carry a rate/board valid for the same group and property.
CREATE OR REPLACE FUNCTION public.neo_group_room_block_scope_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE g public.group_bookings;
BEGIN
  SELECT * INTO g FROM public.group_bookings
   WHERE id=NEW.group_booking_id AND organization_id=NEW.organization_id;
  IF NOT FOUND OR g.branch_id IS NULL OR NOT coalesce(public.neo_branch_in_scope(g.branch_id),false) THEN
    RAISE EXCEPTION 'Room block must belong to a group in your property' USING ERRCODE='42501';
  END IF;
  IF NEW.start_date < g.arrival_date OR NEW.end_date > g.departure_date OR NEW.end_date <= NEW.start_date THEN
    RAISE EXCEPTION 'Room block dates must fall inside the group dates';
  END IF;
  IF coalesce(NEW.rooms_blocked,0) < 1 OR coalesce(NEW.rooms_picked_up,0) < 0
     OR coalesce(NEW.rooms_released,0) < 0
     OR (NEW.status <> 'released' AND NEW.rooms_picked_up + NEW.rooms_released > NEW.rooms_blocked)
     OR coalesce(NEW.complimentary_rooms,0) < 0 OR NEW.complimentary_rooms > NEW.rooms_blocked THEN
    RAISE EXCEPTION 'Room block quantities are inconsistent';
  END IF;
  IF NEW.rate_amount IS NULL OR NEW.rate_amount < 0 OR NEW.rate_amount::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Room block rate must be a finite nonnegative amount';
  END IF;
  IF NEW.room_type_id IS NOT NULL
     AND (TG_OP='INSERT' OR NEW.room_type_id IS DISTINCT FROM OLD.room_type_id
       OR NEW.organization_id IS DISTINCT FROM OLD.organization_id OR NEW.group_booking_id IS DISTINCT FROM OLD.group_booking_id)
     AND NOT EXISTS (
    SELECT 1 FROM public.room_types rt WHERE rt.id=NEW.room_type_id AND rt.organization_id=NEW.organization_id
      AND (rt.branch_id IS NULL OR rt.branch_id=g.branch_id)
  ) THEN RAISE EXCEPTION 'Room type does not belong to this property' USING ERRCODE='23514'; END IF;
  IF NEW.rate_plan_id IS NOT NULL
     AND (TG_OP='INSERT' OR NEW.rate_plan_id IS DISTINCT FROM OLD.rate_plan_id
       OR NEW.room_type_id IS DISTINCT FROM OLD.room_type_id OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
       OR NEW.group_booking_id IS DISTINCT FROM OLD.group_booking_id)
     AND NOT EXISTS (
    SELECT 1 FROM public.rate_plans p WHERE p.id=NEW.rate_plan_id AND p.organization_id=NEW.organization_id
      AND p.status='active' AND (p.branch_id IS NULL OR p.branch_id=g.branch_id)
      AND (NOT p.corporate_only OR g.corporate_account_id IS NOT NULL)
      AND (p.room_type_id IS NULL OR NEW.room_type_id IS NULL OR p.room_type_id=NEW.room_type_id)
  ) THEN RAISE EXCEPTION 'Rate plan is inactive or does not match this property and room type' USING ERRCODE='23514'; END IF;
  IF NEW.meal_plan_id IS NOT NULL
     AND (TG_OP='INSERT' OR NEW.meal_plan_id IS DISTINCT FROM OLD.meal_plan_id
       OR NEW.organization_id IS DISTINCT FROM OLD.organization_id OR NEW.group_booking_id IS DISTINCT FROM OLD.group_booking_id)
     AND NOT EXISTS (
    SELECT 1 FROM public.meal_plans p WHERE p.id=NEW.meal_plan_id AND p.organization_id=NEW.organization_id
      AND p.status='active' AND (p.branch_id IS NULL OR p.branch_id=g.branch_id)
  ) THEN RAISE EXCEPTION 'Meal board is inactive or does not belong to this property' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS neo_group_room_block_scope_guard_trg ON public.group_room_blocks;
CREATE TRIGGER neo_group_room_block_scope_guard_trg
BEFORE INSERT OR UPDATE OF organization_id, group_booking_id, room_type_id, rooms_blocked,
  rooms_picked_up, rooms_released, complimentary_rooms, rate_amount, rate_plan_id, meal_plan_id, start_date, end_date
ON public.group_room_blocks FOR EACH ROW EXECUTE FUNCTION public.neo_group_room_block_scope_guard();

DROP POLICY IF EXISTS staff_insert_group_room_blocks ON public.group_room_blocks;
CREATE POLICY staff_insert_group_room_blocks ON public.group_room_blocks FOR INSERT TO authenticated
  WITH CHECK (organization_id=public.current_org_id()
    AND (public.has_permission('pms','write') OR public.has_permission('front-office','groups','create')
      OR public.has_permission('front-office','groups','edit') OR public.is_org_admin())
    AND EXISTS (SELECT 1 FROM public.group_bookings g WHERE g.id=group_room_blocks.group_booking_id
      AND g.organization_id=group_room_blocks.organization_id AND g.branch_id=ANY(public.current_branch_ids())));
DROP POLICY IF EXISTS staff_update_group_room_blocks ON public.group_room_blocks;
CREATE POLICY staff_update_group_room_blocks ON public.group_room_blocks FOR UPDATE TO authenticated
  USING (organization_id=public.current_org_id()
    AND (public.has_permission('pms','write') OR public.has_permission('front-office','groups','edit') OR public.is_org_admin())
    AND EXISTS (SELECT 1 FROM public.group_bookings g WHERE g.id=group_room_blocks.group_booking_id
      AND g.organization_id=group_room_blocks.organization_id AND g.branch_id=ANY(public.current_branch_ids())))
  WITH CHECK (organization_id=public.current_org_id()
    AND EXISTS (SELECT 1 FROM public.group_bookings g WHERE g.id=group_room_blocks.group_booking_id
      AND g.organization_id=group_room_blocks.organization_id AND g.branch_id=ANY(public.current_branch_ids())));

-- Replace the guarded group creator with account, plans, and folio mode. Some
-- managed tenants are missing this RPC entirely; when present, require the
-- reviewed property and audit guards before replacing it.
DO $creator_baseline$
DECLARE d text;
BEGIN
  IF to_regprocedure('public.pms_group_create(jsonb)') IS NOT NULL THEN
    d := pg_get_functiondef(to_regprocedure('public.pms_group_create(jsonb)'));
    IF d NOT LIKE '%current_branch_ids()%'
       OR d NOT LIKE '%groups%create%'
       OR d NOT LIKE '%group_block_events%' THEN
      RAISE EXCEPTION 'Installed group creator differs from the reviewed guarded workflow';
    END IF;
  END IF;
END;
$creator_baseline$;

CREATE OR REPLACE FUNCTION public.pms_group_create(_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_org_id();
  v_branch uuid := nullif(_payload->>'branch_id','')::uuid;
  v_account uuid := nullif(_payload->>'corporate_account_id','')::uuid;
  v_contact uuid := nullif(_payload->>'corporate_contact_id','')::uuid;
  v_contact_customer uuid := nullif(_payload->>'contact_customer_id','')::uuid;
  v_rate_plan uuid := nullif(_payload->>'rate_plan_id','')::uuid;
  v_meal_plan uuid := nullif(_payload->>'meal_plan_id','')::uuid;
  v_id uuid;
  v_ref text;
  v_mode text := coalesce(nullif(_payload->>'billing_mode',''),'separate');
  v_deposit numeric := coalesce(nullif(_payload->>'deposit_required','')::numeric,0);
BEGIN
  IF v_org IS NULL THEN RAISE EXCEPTION 'No organisation context'; END IF;
  IF NOT (public.has_permission('front-office','groups','create') OR public.has_permission('pms','write') OR public.is_org_admin()) THEN
    RAISE EXCEPTION 'Not permitted to create group bookings';
  END IF;
  IF v_branch IS NULL OR NOT (v_branch = ANY(public.current_branch_ids())) THEN
    RAISE EXCEPTION 'Group booking must belong to your property' USING ERRCODE='42501';
  END IF;
  IF coalesce(btrim(_payload->>'name'),'')='' THEN RAISE EXCEPTION 'Group name is required'; END IF;
  IF nullif(_payload->>'arrival_date','')::date IS NULL
     OR nullif(_payload->>'departure_date','')::date IS NULL
     OR (_payload->>'departure_date')::date <= (_payload->>'arrival_date')::date THEN
    RAISE EXCEPTION 'Choose a valid group stay date range';
  END IF;
  IF v_mode NOT IN ('master','separate') THEN RAISE EXCEPTION 'Invalid group folio mode'; END IF;
  IF v_deposit < 0 OR v_deposit::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Deposit required must be a finite nonnegative amount';
  END IF;
  IF v_account IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.corporate_accounts c WHERE c.id=v_account AND c.organization_id=v_org
  ) THEN RAISE EXCEPTION 'Corporate account does not belong to this workspace' USING ERRCODE='23514'; END IF;
  IF v_contact IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.corporate_contacts c WHERE c.id=v_contact AND c.organization_id=v_org
      AND c.corporate_account_id=v_account AND c.active
      AND (v_contact_customer IS NULL OR c.customer_id IS NULL OR c.customer_id=v_contact_customer)
  ) THEN RAISE EXCEPTION 'Corporate contact must be active and belong to the selected company' USING ERRCODE='23514'; END IF;
  IF v_contact_customer IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.customers c WHERE c.id=v_contact_customer AND c.organization_id=v_org
      AND (c.branch_id IS NULL OR c.branch_id=v_branch)
  ) THEN RAISE EXCEPTION 'Group booking contact is outside this workspace or property' USING ERRCODE='23514'; END IF;
  IF v_rate_plan IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.rate_plans p WHERE p.id=v_rate_plan AND p.organization_id=v_org
      AND p.status='active' AND (p.branch_id IS NULL OR p.branch_id=v_branch)
      AND (NOT p.corporate_only OR v_account IS NOT NULL)
  ) THEN RAISE EXCEPTION 'Rate plan does not belong to this property' USING ERRCODE='23514'; END IF;
  IF v_meal_plan IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.meal_plans p WHERE p.id=v_meal_plan AND p.organization_id=v_org
      AND p.status='active' AND (p.branch_id IS NULL OR p.branch_id=v_branch)
  ) THEN RAISE EXCEPTION 'Meal board does not belong to this property' USING ERRCODE='23514'; END IF;

  v_ref := 'GRP-' || to_char(now(),'YYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,5));
  INSERT INTO public.group_bookings(
    organization_id, branch_id, reference, name, group_type, organizer,
    corporate_account_id, corporate_contact_id, contact_customer_id, arrival_date, departure_date,
    rooms_count, guests_count, cutoff_date, rate_plan_id, meal_plan_id,
    deposit_policy, billing_instructions, billing_mode, status, deposit_required,
    deposit_paid, cancellation_terms, created_by
  ) VALUES (
    v_org, v_branch, v_ref, btrim(_payload->>'name'),
    coalesce(nullif(_payload->>'group_type',''),'group'),
    nullif(btrim(coalesce(_payload->>'organizer','')),''), v_account,
    v_contact,v_contact_customer,
    (_payload->>'arrival_date')::date, (_payload->>'departure_date')::date,
    greatest(coalesce(nullif(_payload->>'rooms_count','')::int,0),0),
    greatest(coalesce(nullif(_payload->>'guests_count','')::int,0),0),
    nullif(_payload->>'cutoff_date','')::date, v_rate_plan, v_meal_plan,
    nullif(_payload->>'deposit_policy',''), nullif(_payload->>'billing_instructions',''),
    v_mode, coalesce(nullif(_payload->>'status',''),'tentative'), v_deposit,
    0, nullif(_payload->>'cancellation_terms',''), auth.uid()
  ) RETURNING id INTO v_id;
  INSERT INTO public.group_block_events(organization_id,group_booking_id,event_type,new_value,actor_id,reason)
  VALUES(v_org,v_id,'created',jsonb_build_object('reference',v_ref,'status',coalesce(nullif(_payload->>'status',''),'tentative'),
    'corporate_account_id',v_account,'corporate_contact_id',v_contact,'billing_mode',v_mode,'rate_plan_id',v_rate_plan,'meal_plan_id',v_meal_plan),
    auth.uid(),'Group booking created');
  RETURN jsonb_build_object('ok',true,'id',v_id,'reference',v_ref);
END;
$function$;
REVOKE ALL ON FUNCTION public.pms_group_create(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_group_create(jsonb) TO authenticated, service_role;

-- Convert a rooming row once, serializing block pickup and checking every date
-- against the group and its room block. This feeds the existing arrivals view.
DO $convert_baseline$
DECLARE d text;
BEGIN
  IF to_regprocedure('public.pms_group_convert_rooming(uuid,uuid)') IS NOT NULL THEN
    d := pg_get_functiondef(to_regprocedure('public.pms_group_convert_rooming(uuid,uuid)'));
    IF d NOT LIKE '%rooming:%'
       OR d NOT LIKE '%rooms_picked_up%'
       OR d NOT LIKE '%group_bookings%' THEN
      RAISE EXCEPTION 'Installed rooming converter differs from the reviewed guarded workflow';
    END IF;
  END IF;
END;
$convert_baseline$;

CREATE OR REPLACE FUNCTION public.pms_group_convert_rooming(_row uuid, _room uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  r public.group_rooming_list;
  g public.group_bookings;
  b public.group_room_blocks;
  room_row public.rooms;
  v_customer uuid;
  v_res uuid;
  v_conf text;
  v_nightly_rate numeric;
  v_rate_plan uuid;
  v_folio_target text;
  v_org uuid := public.current_org_id();
BEGIN
  IF v_org IS NULL OR NOT (public.has_permission('front-office','groups','edit') OR public.has_permission('pms','write') OR public.is_org_admin()) THEN
    RAISE EXCEPTION 'Not permitted to convert group guests' USING ERRCODE='42501';
  END IF;
  SELECT * INTO r FROM public.group_rooming_list WHERE id=_row AND organization_id=v_org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Rooming list row not found'; END IF;
  IF r.reservation_id IS NOT NULL THEN
    RETURN jsonb_build_object('reservation_id',r.reservation_id,'already',true);
  END IF;
  SELECT * INTO g FROM public.group_bookings
   WHERE id=r.group_booking_id AND organization_id=v_org FOR UPDATE;
  IF NOT FOUND OR g.branch_id IS NULL OR NOT coalesce(public.neo_branch_in_scope(g.branch_id),false) THEN
    RAISE EXCEPTION 'Group is outside your property access' USING ERRCODE='42501';
  END IF;
  IF g.status IN ('cancelled','canceled','released','closed') THEN
    RAISE EXCEPTION 'Group is % and cannot take new rooms',g.status;
  END IF;
  IF r.branch_id IS DISTINCT FROM g.branch_id
     OR r.arrival_date < g.arrival_date OR r.departure_date > g.departure_date
     OR r.departure_date <= r.arrival_date THEN
    RAISE EXCEPTION 'Guest stay dates or property fall outside the group booking';
  END IF;
  IF coalesce(btrim(r.guest_name),'')='' OR coalesce(r.adults,0)<1 OR coalesce(r.children,0)<0 THEN
    RAISE EXCEPTION 'Enter a guest name and valid adult/child counts';
  END IF;
  v_folio_target := coalesce(r.folio_target,CASE WHEN g.billing_mode='master' THEN 'master' ELSE 'guest' END);
  IF r.block_id IS NOT NULL THEN
    SELECT * INTO b FROM public.group_room_blocks WHERE id=r.block_id AND organization_id=v_org FOR UPDATE;
    IF NOT FOUND OR b.group_booking_id IS DISTINCT FROM g.id THEN RAISE EXCEPTION 'Room block does not belong to this group'; END IF;
    IF b.status <> 'active' OR r.arrival_date < b.start_date OR r.departure_date > b.end_date THEN
      RAISE EXCEPTION 'Guest stay dates fall outside the active room block';
    END IF;
    IF b.room_type_id IS NOT NULL AND r.room_type_id IS DISTINCT FROM b.room_type_id THEN
      RAISE EXCEPTION 'Guest room type does not match the selected room block';
    END IF;
    IF coalesce(b.rooms_picked_up,0) >= coalesce(b.rooms_blocked,0) THEN
      RAISE EXCEPTION 'The room block has no rooms remaining';
    END IF;
  END IF;
  IF _room IS NOT NULL THEN
    SELECT * INTO room_row FROM public.rooms
     WHERE id=_room AND organization_id=v_org AND branch_id=g.branch_id FOR UPDATE;
    IF NOT FOUND OR room_row.room_type_id IS DISTINCT FROM coalesce(r.room_type_id,b.room_type_id) THEN
      RAISE EXCEPTION 'Selected room does not match this property and room type';
    END IF;
    IF room_row.status IS DISTINCT FROM 'active' OR room_row.maintenance_status IS DISTINCT FROM 'operational'
       OR EXISTS (SELECT 1 FROM public.room_assignments a WHERE a.room_id=room_row.id AND a.status='active'
         AND daterange(a.start_date,a.end_date,'[)') && daterange(r.arrival_date,r.departure_date,'[)'))
       OR EXISTS (SELECT 1 FROM public.room_blocks rb WHERE rb.room_id=room_row.id AND rb.status='active'
         AND daterange(rb.start_date,rb.end_date,'[]') && daterange(r.arrival_date,r.departure_date,'[)')) THEN
      RAISE EXCEPTION 'Selected room is unavailable for these dates';
    END IF;
  END IF;

  v_customer := r.customer_id;
  IF v_customer IS NULL THEN
    INSERT INTO public.customers(organization_id,branch_id,full_name,email,phone,customer_type)
    VALUES(v_org,g.branch_id,btrim(r.guest_name),nullif(r.email,''),nullif(r.phone,''),'individual')
    RETURNING id INTO v_customer;
  END IF;
  v_rate_plan := coalesce(b.rate_plan_id,g.rate_plan_id);
  SELECT rp.base_rate INTO v_nightly_rate FROM public.rate_plans rp
   WHERE rp.id=v_rate_plan AND rp.organization_id=v_org AND rp.status='active'
     AND (rp.branch_id IS NULL OR rp.branch_id=g.branch_id);
  v_nightly_rate := CASE WHEN r.complimentary THEN 0 ELSE coalesce(nullif(b.rate_amount,0),v_nightly_rate,0) END;
  IF NOT r.complimentary AND v_nightly_rate <= 0 THEN
    RAISE EXCEPTION 'Set a positive room-block or rate-plan nightly price, or mark this guest complimentary';
  END IF;
  v_conf := 'GRP-'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,8));
  INSERT INTO public.reservations(
    organization_id,branch_id,confirmation_number,customer_id,corporate_account_id,group_booking_id,
    booking_source,reservation_type,arrival_date,departure_date,adults,children,room_type_id,room_id,
    rate_plan_id,meal_plan_id,nightly_rate,special_requests,status,created_by,idempotency_key
  ) VALUES (
    v_org,g.branch_id,v_conf,v_customer,
    CASE WHEN v_folio_target='master' THEN g.corporate_account_id ELSE NULL END,
    g.id,'group','group',r.arrival_date,r.departure_date,
    greatest(coalesce(r.adults,1),1),greatest(coalesce(r.children,0),0),coalesce(r.room_type_id,b.room_type_id),_room,
    v_rate_plan,coalesce(b.meal_plan_id,g.meal_plan_id),v_nightly_rate,
    r.special_requests,'confirmed',auth.uid(),'rooming:'||r.id::text
  ) RETURNING id INTO v_res;
  UPDATE public.group_rooming_list SET customer_id=v_customer,reservation_id=v_res,room_id=_room,status='confirmed',updated_at=now() WHERE id=r.id;
  IF b.id IS NOT NULL THEN
    UPDATE public.group_room_blocks SET rooms_picked_up=coalesce(rooms_picked_up,0)+1,updated_at=now() WHERE id=b.id;
  END IF;
  IF g.status='tentative' THEN
    UPDATE public.group_bookings SET status='confirmed',updated_at=now() WHERE id=g.id;
    INSERT INTO public.group_block_events(organization_id,group_booking_id,event_type,previous_value,new_value,actor_id,reason)
    VALUES(v_org,g.id,'status',jsonb_build_object('status','tentative'),jsonb_build_object('status','confirmed'),auth.uid(),'First named guest converted to a reservation');
  END IF;
  INSERT INTO public.group_block_events(organization_id,group_booking_id,block_id,event_type,new_value,actor_id,reason)
  VALUES(v_org,g.id,b.id,'pickup',jsonb_build_object('rooming_row',r.id,'reservation',v_res,'guest',r.guest_name,'room',_room,'folio_target',v_folio_target),auth.uid(),'Rooming list conversion');
  RETURN jsonb_build_object('reservation_id',v_res,'confirmation_number',v_conf);
END;
$function$;
REVOKE ALL ON FUNCTION public.pms_group_convert_rooming(uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_group_convert_rooming(uuid,uuid) TO authenticated, service_role;

-- Safe, repeatable consolidation: only a master-mode group can move charges,
-- only inside its property, and not while guest folios contain any payments.
CREATE OR REPLACE FUNCTION public.pms_group_consolidate_folios(_group uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  g public.group_bookings;
  v_master uuid;
  v_line record;
  v_count integer := 0;
BEGIN
  IF auth.uid() IS NULL OR public.current_org_id() IS NULL
     OR NOT coalesce(public.has_permission('pms','folios.post_charge'),false)
     OR NOT coalesce(public.has_permission('front-office','groups','edit')
       OR public.has_permission('pms','write') OR public.is_org_admin(),false) THEN
    RAISE EXCEPTION 'Not permitted to consolidate group folios' USING ERRCODE='42501';
  END IF;
  SELECT * INTO g FROM public.group_bookings
   WHERE id=_group AND organization_id=public.current_org_id() FOR UPDATE;
  IF NOT FOUND OR g.branch_id IS NULL OR NOT coalesce(public.neo_branch_in_scope(g.branch_id),false) THEN
    RAISE EXCEPTION 'Group is outside your property access' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.group_rooming_list rl WHERE rl.group_booking_id=g.id
    AND coalesce(rl.folio_target,CASE WHEN g.billing_mode='master' THEN 'master' ELSE 'guest' END)='master') THEN
    RAISE EXCEPTION 'No guests in this group are assigned to the company master folio';
  END IF;
  IF g.status IN ('cancelled','canceled','released','closed') THEN RAISE EXCEPTION 'Closed group cannot be consolidated'; END IF;
  IF EXISTS (
    SELECT 1 FROM public.payments p JOIN public.folios f ON f.id=p.folio_id AND f.organization_id=p.organization_id
    JOIN public.reservations r ON r.id=f.reservation_id AND r.organization_id=f.organization_id
    WHERE r.group_booking_id=g.id AND p.organization_id=g.organization_id
      AND EXISTS (SELECT 1 FROM public.group_rooming_list rl WHERE rl.reservation_id=r.id
        AND coalesce(rl.folio_target,CASE WHEN g.billing_mode='master' THEN 'master' ELSE 'guest' END)='master')
      AND (p.status IS NULL OR p.status NOT IN ('failed','rejected','cancelled','voided','reversed'))
  ) THEN
    RAISE EXCEPTION 'A guest folio already has a payment. Reconcile or reallocate it before consolidation';
  END IF;
  v_master := public.pms_group_master_folio(g.id);
  IF NOT EXISTS (SELECT 1 FROM public.folios WHERE id=v_master AND organization_id=g.organization_id
    AND branch_id=g.branch_id AND group_booking_id=g.id AND folio_type='master' AND status='open') THEN
    RAISE EXCEPTION 'The group master folio is not open for this property';
  END IF;
  FOR v_line IN
    SELECT fl.id
      FROM public.folio_lines fl
      JOIN public.folios f ON f.id=fl.folio_id AND f.organization_id=fl.organization_id
      JOIN public.reservations r ON r.id=f.reservation_id AND r.organization_id=f.organization_id
     WHERE r.group_booking_id=g.id AND r.organization_id=g.organization_id AND r.branch_id=g.branch_id
       AND fl.branch_id=g.branch_id AND f.branch_id=g.branch_id AND f.folio_type<>'master'
       AND EXISTS (SELECT 1 FROM public.group_rooming_list rl WHERE rl.reservation_id=r.id
         AND coalesce(rl.folio_target,CASE WHEN g.billing_mode='master' THEN 'master' ELSE 'guest' END)='master')
       AND f.status='open' AND fl.status='posted' AND fl.line_type='charge'
       AND coalesce(fl.net_amount,0)>0
       AND NOT EXISTS (SELECT 1 FROM public.folio_lines rev WHERE rev.organization_id=fl.organization_id AND rev.reverses_line_id=fl.id)
     ORDER BY fl.id
     FOR UPDATE OF fl
  LOOP
    PERFORM public.folio_transfer_line(v_line.id,v_master,'Group '||g.reference||' master billing');
    v_count := v_count+1;
  END LOOP;
  INSERT INTO public.group_block_events(organization_id,group_booking_id,event_type,new_value,actor_id,reason)
  VALUES(g.organization_id,g.id,'folio-consolidation',jsonb_build_object('master_folio_id',v_master,'transferred_lines',v_count),auth.uid(),'Consolidate eligible guest charges to group master folio');
  RETURN jsonb_build_object('ok',true,'group_id',g.id,'master_folio_id',v_master,'transferred',v_count);
END;
$function$;
REVOKE ALL ON FUNCTION public.pms_group_consolidate_folios(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_group_consolidate_folios(uuid) TO authenticated, service_role;

-- Group deposits are recorded as confirmed in this legacy flow. Exclude M-Pesa
-- so an unverified typed code can never be treated as a confirmed provider payment.
DO $deposit_baseline$
DECLARE d text;
BEGIN
  IF to_regprocedure('public.pms_group_record_deposit(uuid,numeric,text,text)') IS NULL THEN
    RAISE EXCEPTION 'Group deposit command is not installed';
  END IF;
  d := pg_get_functiondef(to_regprocedure('public.pms_group_record_deposit(uuid,numeric,text,text)'));
  IF d NOT LIKE '%attempt_key%'
     OR d NOT LIKE '%pms_group_master_folio%'
     OR d NOT LIKE '%group-deposit:%' THEN
    RAISE EXCEPTION 'Installed group deposit command differs from the reviewed idempotent workflow';
  END IF;
END;
$deposit_baseline$;

CREATE OR REPLACE FUNCTION public.pms_group_record_deposit(_group uuid, _amount numeric, _method text, _reference text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  booking public.group_bookings;
  master public.folios;
  payment public.payments;
  folio_key uuid;
  reference_text text := nullif(btrim(_reference),'');
  method_text text := coalesce(nullif(lower(btrim(_method)),''),'cash');
  attempt_key text;
BEGIN
  IF _amount IS NULL OR _amount::text IN ('NaN','Infinity','-Infinity') OR _amount<=0 OR _amount<>round(_amount,2) THEN
    RAISE EXCEPTION 'Enter a positive deposit amount with at most two decimal places' USING ERRCODE='22023';
  END IF;
  IF reference_text IS NULL OR length(reference_text)>120 THEN
    RAISE EXCEPTION 'Enter the receipt or payment reference (up to 120 characters)' USING ERRCODE='22023';
  END IF;
  folio_key := public.pms_group_master_folio(_group);
  SELECT * INTO STRICT master FROM public.folios WHERE id=folio_key;
  SELECT * INTO STRICT booking FROM public.group_bookings WHERE id=_group;
  attempt_key := 'group-deposit:'||booking.id::text||':'||reference_text;
  SELECT * INTO payment FROM public.payments WHERE organization_id=booking.organization_id AND idempotency_key=attempt_key FOR UPDATE;
  IF FOUND THEN
    IF payment.folio_id IS DISTINCT FROM master.id OR payment.branch_id IS DISTINCT FROM booking.branch_id
       OR payment.source_module IS DISTINCT FROM 'pms.groups' OR payment.source_record_id IS DISTINCT FROM booking.id
       OR payment.currency IS DISTINCT FROM master.currency OR payment.amount IS DISTINCT FROM _amount
       OR payment.method IS DISTINCT FROM method_text THEN
      RAISE EXCEPTION 'This reference already belongs to a different deposit. Review the saved payment' USING ERRCODE='23514';
    END IF;
    IF payment.status NOT IN ('confirmed','posted','completed') OR payment.status IS NULL THEN
      RAISE EXCEPTION 'This reference belongs to a deposit that is not confirmed. Review the saved payment' USING ERRCODE='23514';
    END IF;
    RETURN jsonb_build_object('duplicate',true,'payment_id',payment.id,'folio_id',master.id,'currency',master.currency);
  END IF;
  IF method_text IN ('mobile-money','mpesa','m-pesa','mpesa-stk','stk-push') THEN
    RAISE EXCEPTION 'M-Pesa deposits must be confirmed through the verified payment flow before recording on a group folio' USING ERRCODE='42501';
  END IF;
  IF method_text NOT IN ('cash','card','bank-transfer','cheque') THEN
    RAISE EXCEPTION 'Choose an allowed, independently received deposit method' USING ERRCODE='22023';
  END IF;
  IF master.status IS DISTINCT FROM 'open' OR booking.status IN ('cancelled','canceled','closed') THEN
    RAISE EXCEPTION 'This group or master folio is closed to new deposits';
  END IF;
  INSERT INTO public.payments(organization_id,branch_id,folio_id,customer_id,amount,currency,method,
    external_reference,status,received_by,source_module,source_record_id,idempotency_key,notes)
  VALUES(booking.organization_id,booking.branch_id,master.id,booking.contact_customer_id,_amount,master.currency,
    method_text,reference_text,'confirmed',auth.uid(),'pms.groups',booking.id,attempt_key,'Group deposit')
  RETURNING * INTO payment;
  UPDATE public.group_bookings SET deposit_paid=coalesce(deposit_paid,0)+_amount,updated_at=now() WHERE id=booking.id;
  INSERT INTO public.group_block_events(organization_id,group_booking_id,event_type,new_value,actor_id,reason)
  VALUES(booking.organization_id,booking.id,'deposit',jsonb_build_object('amount',_amount,'currency',master.currency,
    'method',method_text,'payment',payment.id,'folio_id',master.id),auth.uid(),'Group deposit received');
  RETURN jsonb_build_object('duplicate',false,'payment_id',payment.id,'folio_id',master.id,'currency',master.currency);
END;
$function$;
REVOKE ALL ON FUNCTION public.pms_group_record_deposit(uuid,numeric,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_group_record_deposit(uuid,numeric,text,text) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
