CREATE OR REPLACE FUNCTION public.neo_guest_request_manager(
  _org uuid, _branch uuid, _department uuid, _exclude uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
  SELECT COALESCE(
    (SELECT p.id FROM public.departments d
      JOIN public.profiles p ON p.id=d.manager_id AND p.organization_id=d.organization_id
      WHERE d.id=_department AND d.organization_id=_org AND d.active
        AND (d.branch_id=_branch OR d.branch_id IS NULL)
        AND (p.branch_id=_branch OR p.branch_id IS NULL)
        AND p.account_type='staff' AND p.account_status='active' AND p.id IS DISTINCT FROM _exclude),
    (SELECT p.id FROM public.profiles p
      WHERE p.organization_id=_org AND p.account_type='staff' AND p.account_status='active'
        AND (p.branch_id=_branch OR p.branch_id IS NULL) AND p.id IS DISTINCT FROM _exclude
        AND EXISTS (SELECT 1 FROM public.user_roles ur JOIN public.roles r
          ON r.id=ur.role_id AND r.organization_id=ur.organization_id
          WHERE ur.organization_id=_org AND ur.user_id=p.id AND r.active AND r.role_status='active'
            AND (r.normalized_role_key='operations-manager' OR r.template_key='operations-manager'))
      ORDER BY (p.branch_id=_branch) DESC NULLS LAST, p.id LIMIT 1)
  ) WHERE _branch IS NOT NULL
$function$;
REVOKE ALL ON FUNCTION public.neo_guest_request_manager(uuid,uuid,uuid,uuid)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.neo_route_new_guest_request()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE keys text[];
BEGIN
  IF NEW.branch_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.department_id IS NULL THEN
    keys := CASE NEW.category
      WHEN 'housekeeping' THEN ARRAY['housekeeping']
      WHEN 'maintenance' THEN ARRAY['maintenance']
      WHEN 'laundry' THEN ARRAY['laundry']
      WHEN 'food-beverage' THEN ARRAY['food-and-beverage','food-beverage','restaurant']
      WHEN 'room-service' THEN ARRAY['food-and-beverage','restaurant']
      WHEN 'transport' THEN ARRAY['transport','front-office']
      ELSE ARRAY['front-office','reception']
    END;
    SELECT d.id INTO NEW.department_id FROM public.departments d
     WHERE d.organization_id=NEW.organization_id AND (d.branch_id=NEW.branch_id OR d.branch_id IS NULL)
       AND d.active
       AND (d.catalogue_key=ANY(keys)
         OR regexp_replace(lower(replace(btrim(d.name),'&','and')),'[^a-z0-9]+','-','g')=ANY(keys))
     ORDER BY (d.branch_id=NEW.branch_id) DESC NULLS LAST,
       coalesce(array_position(keys,d.catalogue_key),
         array_position(keys,regexp_replace(lower(replace(btrim(d.name),'&','and')),'[^a-z0-9]+','-','g'))),
       d.id LIMIT 1;
  END IF;
  IF NEW.assignee_id IS NULL THEN
    NEW.assignee_id := public.neo_guest_request_manager(NEW.organization_id,NEW.branch_id,NEW.department_id);
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_route_new_guest_request() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS neo_route_new_guest_request ON public.guest_requests;
CREATE TRIGGER neo_route_new_guest_request BEFORE INSERT ON public.guest_requests
  FOR EACH ROW EXECUTE FUNCTION public.neo_route_new_guest_request();

CREATE OR REPLACE FUNCTION public.pms_request_assign(_request uuid,_assignee uuid,_department uuid,_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  item public.guest_requests;
  department uuid;
  assignee uuid;
BEGIN
  SELECT * INTO item FROM public.guest_requests
    WHERE id=_request AND organization_id=public.current_org_id() FOR UPDATE;
  IF auth.uid() IS NULL OR item.id IS NULL OR public.neo_branch_in_scope(item.branch_id) IS NOT TRUE
     OR item.status IN ('completed','cancelled') THEN
    RAISE EXCEPTION 'Request unavailable in your property scope' USING ERRCODE='42501';
  END IF;
  IF public.has_permission('front-office','requests','edit') IS NOT TRUE
     AND (_assignee=auth.uid() AND item.assignee_id IS NULL AND _department IS NULL) IS NOT TRUE THEN
    RAISE EXCEPTION 'Not permitted to reassign this request' USING ERRCODE='42501';
  END IF;
  department := coalesce(_department,item.department_id);
  IF department IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.departments d WHERE d.id=department AND d.organization_id=item.organization_id
      AND d.active AND (d.branch_id=item.branch_id OR d.branch_id IS NULL)
  ) THEN RAISE EXCEPTION 'Department is unavailable at this property'; END IF;
  assignee := coalesce(_assignee,CASE WHEN _department IS DISTINCT FROM item.department_id AND _department IS NOT NULL
      THEN public.neo_guest_request_manager(item.organization_id,item.branch_id,department)
      ELSE coalesce(item.assignee_id,public.neo_guest_request_manager(item.organization_id,item.branch_id,department))
    END);
  IF _assignee IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id=_assignee AND p.organization_id=item.organization_id
      AND p.account_type='staff' AND p.account_status='active'
      AND (p.branch_id=item.branch_id OR p.branch_id IS NULL)
      AND (department IS NULL OR p.department_id=department OR
        p.id=public.neo_guest_request_manager(item.organization_id,item.branch_id,department))
  ) THEN RAISE EXCEPTION 'Choose an active worker in this department and property'; END IF;
  UPDATE public.guest_requests
     SET assignee_id=assignee, department_id=department,
         status=CASE WHEN status='open' AND assignee IS NOT NULL THEN 'assigned' ELSE status END,
         notes=concat_ws(E'\n',nullif(notes,''),nullif(btrim(_reason),'')),updated_at=now()
   WHERE id=item.id;
  RETURN jsonb_build_object('ok',true,'assignee_id',assignee,'department_id',department);
END;
$function$;
REVOKE ALL ON FUNCTION public.pms_request_assign(uuid,uuid,uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_request_assign(uuid,uuid,uuid,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.pms_request_complete(_request uuid,_resolution text,_evidence text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE item public.guest_requests;
BEGIN
  IF nullif(btrim(_resolution),'') IS NULL THEN RAISE EXCEPTION 'Describe how the request was resolved'; END IF;
  SELECT * INTO item FROM public.guest_requests
    WHERE id=_request AND organization_id=public.current_org_id() FOR UPDATE;
  IF auth.uid() IS NULL OR item.id IS NULL OR public.neo_branch_in_scope(item.branch_id) IS NOT TRUE
     OR (public.has_permission('front-office','requests','edit') OR item.assignee_id=auth.uid()) IS NOT TRUE THEN
    RAISE EXCEPTION 'Not permitted to complete this request' USING ERRCODE='42501';
  END IF;
  IF item.status='completed' THEN RETURN jsonb_build_object('ok',true,'idempotent',true); END IF;
  IF item.status='cancelled' THEN RAISE EXCEPTION 'This request was cancelled'; END IF;
  UPDATE public.guest_requests SET status='completed', completed_at=now(), resolution_notes=btrim(_resolution),
    evidence_url=nullif(btrim(_evidence),''),updated_at=now() WHERE id=item.id;
  RETURN jsonb_build_object('ok',true);
END;
$function$;
REVOKE ALL ON FUNCTION public.pms_request_complete(uuid,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_request_complete(uuid,text,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.pms_escalate_overdue_requests(_org uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE item public.guest_requests; entries int := 0; manager uuid; scoped_org uuid := _org;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    scoped_org := public.current_org_id();
    IF scoped_org IS NULL OR (_org IS NOT NULL AND _org<>scoped_org)
       OR public.has_permission('front-office','requests','edit') IS NOT TRUE THEN
      RAISE EXCEPTION 'Request escalation permission required' USING ERRCODE='42501';
    END IF;
  END IF;
  FOR item IN SELECT * FROM public.guest_requests
    WHERE status NOT IN ('completed','cancelled') AND due_at < now()
      AND (escalated_at IS NULL OR escalated_at < now() - interval '30 minutes')
      AND escalation_level < 3 AND (scoped_org IS NULL OR organization_id=scoped_org)
      AND (auth.uid() IS NULL OR public.neo_branch_in_scope(branch_id) IS TRUE)
    FOR UPDATE SKIP LOCKED
  LOOP
    manager := public.neo_guest_request_manager(item.organization_id,item.branch_id,item.department_id,item.assignee_id);
    UPDATE public.guest_requests SET escalation_level=escalation_level+1, escalated_at=now(),
      escalated_to=coalesce(manager,item.assignee_id), priority='urgent', updated_at=now()
      WHERE id=item.id;
    INSERT INTO public.guest_request_events(organization_id,guest_request_id,event_type,reason,actor_id,correlation_id)
    VALUES(item.organization_id,item.id,'request.escalated','Overdue past '||item.due_at::text,auth.uid(),item.correlation_id);
    IF coalesce(manager,item.assignee_id) IS NOT NULL THEN
      PERFORM public.neo_notify(item.organization_id,coalesce(manager,item.assignee_id),item.branch_id,
        'action-required','Guest request overdue',coalesce(item.description,''),
        '/pms/requests?request='||item.id::text,'urgent',true,'pms',item.id,'pms.guest_request.escalated',
        'gr-esc:'||item.id::text||':'||(item.escalation_level+1)::text);
    END IF;
    entries := entries+1;
  END LOOP;
  RETURN jsonb_build_object('escalated',entries,'ran_at',now());
END;
$function$;
REVOKE ALL ON FUNCTION public.pms_escalate_overdue_requests(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_escalate_overdue_requests(uuid) TO authenticated, service_role;
