-- Use the same property-local remaining stay for the room picker and transfer.
BEGIN;

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid = to_regprocedure('public.pms_transfer_room(uuid,uuid,text,text)')
      AND md5(replace(prosrc, E'\r\n', E'\n')) IN (
        'c8a7134518b98f9d5301cfd0bfbe360a',
        '58209fd9f860bf08c1f504b5f0c2b71b'
      )
  ) THEN
    RAISE EXCEPTION 'The installed room-transfer function differs from the reviewed definition';
  END IF;
  IF to_regprocedure('public.neo_local_today(uuid)') IS NULL THEN
    RAISE EXCEPTION 'The property-local date function must be installed first';
  END IF;
END;
$guard$;

CREATE OR REPLACE FUNCTION public.pms_transfer_room(
  _reservation uuid, _to_room uuid, _reason text, _move_type text DEFAULT 'transfer'
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  _org uuid := public.current_org_id();
  _stay public.stays;
  _res public.reservations;
  _from uuid;
  _id uuid;
  _to public.rooms;
  _move_date date;
  _departure date;
  _previous_posting text;
  _released jsonb;
  _occupied jsonb;
BEGIN
  IF public.has_permission('pms','rooms.transfer') IS NOT TRUE THEN RAISE EXCEPTION 'Not permitted to transfer rooms'; END IF;
  IF btrim(COALESCE(_reason,'')) = '' THEN RAISE EXCEPTION 'A reason is required for a room move'; END IF;

  SELECT * INTO _stay FROM public.stays
   WHERE reservation_id = _reservation AND organization_id = _org FOR UPDATE;
  IF _stay.id IS NULL OR _stay.status <> 'in-house' THEN RAISE EXCEPTION 'No in-house stay for this reservation'; END IF;
  IF public.neo_branch_in_scope(_stay.branch_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'This stay belongs to a property outside your access scope' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO _res FROM public.reservations
   WHERE id = _reservation AND organization_id = _org AND branch_id = _stay.branch_id FOR UPDATE;
  IF _res.id IS NULL THEN RAISE EXCEPTION 'The stay reservation could not be verified at this property'; END IF;
  SELECT * INTO _to FROM public.rooms
   WHERE id = _to_room AND organization_id = _org AND branch_id = _stay.branch_id FOR UPDATE;
  IF _to.id IS NULL THEN RAISE EXCEPTION 'Destination room not found in this property'; END IF;
  IF _stay.room_id = _to_room THEN RAISE EXCEPTION 'Choose a different destination room'; END IF;

  _move_date := public.neo_local_today(_stay.branch_id);
  _departure := GREATEST(COALESCE(_res.departure_date, _stay.expected_departure), _move_date + 1);
  IF NOT EXISTS (
    SELECT 1 FROM public.pms_available_rooms(
      _stay.branch_id, _move_date, _departure,
      _to.room_type_id, _res.adults, _res.children, _res.group_booking_id
    ) a WHERE a.room_id = _to_room
  ) THEN
    RAISE EXCEPTION 'Destination room % is no longer available', _to.room_number;
  END IF;

  _from := _stay.room_id;
  UPDATE public.room_assignments SET status = 'moved', end_date = GREATEST(start_date + 1, _move_date), updated_at = now()
   WHERE reservation_id = _reservation AND organization_id = _org AND branch_id = _stay.branch_id AND status = 'active';
  INSERT INTO public.room_assignments
    (organization_id, branch_id, reservation_id, stay_id, room_id, start_date, end_date,
     previous_room_id, reason, assignment_type, assigned_by)
  VALUES
    (_org, _stay.branch_id, _reservation, _stay.id, _to_room, _move_date,
     _departure, _from, _reason, _move_type, auth.uid())
  RETURNING id INTO _id;

  UPDATE public.stays SET room_id = _to_room, updated_at = now() WHERE id = _stay.id;
  UPDATE public.reservations SET room_id = _to_room, updated_at = now() WHERE id = _reservation;
  _previous_posting := coalesce(current_setting('neo.system_posting', true), 'off');
  PERFORM set_config('neo.system_posting', 'on', true);
  _released := public.ops_set_room_status(_from, 'dirty', NULL, 'Guest transferred out', 'pms', _reservation, 'vacant');
  _occupied := public.ops_set_room_status(_to_room, 'occupied', NULL, 'Guest transferred in', 'pms', _reservation, 'occupied');
  PERFORM set_config('neo.system_posting', _previous_posting, true);
  IF (_released->>'ok')::boolean IS NOT TRUE OR (_occupied->>'ok')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'The room move state changes were not confirmed';
  END IF;

  INSERT INTO public.room_move_history
    (organization_id, reservation_id, stay_id, from_room_id, to_room_id, move_type, reason, moved_by)
  VALUES (_org, _reservation, _stay.id, _from, _to_room, _move_type, _reason, auth.uid());
  INSERT INTO public.tasks
    (organization_id, branch_id, reference, title, description, created_by, priority, status)
  VALUES (_org, _stay.branch_id, 'HK-MV-' || left(_id::text,8), 'Clean vacated room',
          'Guest transferred out. Room requires cleaning.', auth.uid(), 'high', 'open');
  INSERT INTO public.audit_logs
    (organization_id, branch_id, user_id, user_name, action, module, record_id, previous_value, new_value, reason)
  VALUES (_org, _stay.branch_id, auth.uid(), '', 'pms.room.transfer', 'front-office', _reservation::text,
          jsonb_build_object('room_id',_from), jsonb_build_object('room_id',_to_room), _reason);
  RETURN _id;
END;
$function$;

COMMIT;
