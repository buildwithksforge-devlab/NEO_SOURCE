CREATE OR REPLACE FUNCTION public.neo_request_charge_post(
  _request uuid, _description text, _quantity numeric, _unit_price numeric,
  _tax_rate numeric DEFAULT 0, _reason text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  r public.guest_requests;
  f public.folios;
  line public.folio_lines;
  org uuid := public.current_org_id();
  net numeric;
  tax numeric;
  line_id uuid;
  charge_key text := 'guest-request:'||_request::text;
  replayed boolean;
BEGIN
  IF auth.uid() IS NULL THEN RETURN jsonb_build_object('ok',false,'reason','not_signed_in'); END IF;
  IF public.has_permission('pms','folios.post_charge') IS NOT TRUE THEN
    RETURN jsonb_build_object('ok',false,'reason','not_permitted');
  END IF;
  SELECT * INTO r FROM public.guest_requests WHERE id=_request AND organization_id=org FOR UPDATE;
  IF r.id IS NULL OR r.branch_id IS NULL OR public.neo_branch_in_scope(r.branch_id) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok',false,'reason','unknown_request');
  END IF;
  IF r.status='cancelled' THEN RETURN jsonb_build_object('ok',false,'reason','cancelled'); END IF;
  IF _quantity IS NULL OR NOT (_quantity > 0 AND _quantity <= 1000000)
     OR _unit_price IS NULL OR NOT (_unit_price > 0 AND _unit_price <= 100000000)
     OR NOT (coalesce(_tax_rate,0) BETWEEN 0 AND 100) THEN
    RETURN jsonb_build_object('ok',false,'reason','no_amount');
  END IF;
  IF nullif(btrim(_description),'') IS NULL THEN RETURN jsonb_build_object('ok',false,'reason','no_description'); END IF;
  IF r.reservation_id IS NULL THEN RETURN jsonb_build_object('ok',false,'reason','no_stay'); END IF;
  net := round(_quantity * _unit_price, 2);
  tax := round(net * coalesce(_tax_rate,0) / 100, 2);
  IF net <= 0 OR net + tax > 100000000 THEN
    RETURN jsonb_build_object('ok',false,'reason','no_amount');
  END IF;

  SELECT * INTO line FROM public.folio_lines WHERE organization_id=org AND idempotency_key=charge_key;
  replayed := line.id IS NOT NULL;
  IF replayed THEN
    SELECT * INTO f FROM public.folios WHERE id=line.folio_id AND organization_id=org
      AND branch_id=r.branch_id AND reservation_id=r.reservation_id;
    IF f.id IS NULL OR line.branch_id IS DISTINCT FROM r.branch_id
       OR line.source_module IS DISTINCT FROM 'guest_requests' OR line.source_record_uuid IS DISTINCT FROM r.id
       OR line.description IS DISTINCT FROM btrim(_description) OR line.quantity IS DISTINCT FROM _quantity
       OR line.unit_price IS DISTINCT FROM _unit_price OR line.tax_amount IS DISTINCT FROM tax
       OR line.net_amount IS DISTINCT FROM net + tax THEN
      RETURN jsonb_build_object('ok',false,'reason','existing_charge_conflict');
    END IF;
  ELSE
    BEGIN
      SELECT a.* INTO STRICT f FROM public.folios a
        JOIN public.stays s ON s.id=a.stay_id AND s.organization_id=a.organization_id
          AND s.branch_id=a.branch_id AND s.reservation_id=a.reservation_id
        JOIN public.reservations b ON b.id=s.reservation_id AND b.organization_id=s.organization_id
          AND b.branch_id=s.branch_id AND b.customer_id=a.customer_id
       WHERE a.organization_id=org AND a.branch_id=r.branch_id AND a.reservation_id=r.reservation_id
         AND (r.stay_id IS NULL OR a.stay_id=r.stay_id)
         AND s.status IN ('in-house','checked-in','in_house','checked_in')
         AND a.folio_type='guest' AND a.corporate_account_id IS NULL AND a.status='open'
       FOR UPDATE OF a;
    EXCEPTION WHEN no_data_found THEN
      RETURN jsonb_build_object('ok',false,'reason','no_open_folio');
    WHEN too_many_rows THEN
      RETURN jsonb_build_object('ok',false,'reason','ambiguous_folio');
    END;
    line_id := public.folio_post_charge(f.id,'service',btrim(_description),_quantity,_unit_price,
      tax,0,0,'guest_requests',r.id,'guest_services',charge_key,r.correlation_id);
    SELECT * INTO STRICT line FROM public.folio_lines WHERE id=line_id AND organization_id=org
      AND folio_id=f.id AND branch_id=r.branch_id AND source_module='guest_requests'
      AND source_record_uuid=r.id AND net_amount=net+tax;
    INSERT INTO public.audit_logs(organization_id,branch_id,user_id,user_name,action,module,record_id,new_value,reason)
    VALUES(org,r.branch_id,auth.uid(),'','guest.request.charged','pms',r.id::text,
      jsonb_build_object('folio_id',f.id,'line_id',line.id,'net',net,'tax',tax,'total',line.net_amount),
      nullif(btrim(_reason),''));
  END IF;
  RETURN jsonb_build_object('ok',true,'folio_id',f.id,'folio_number',f.folio_number,
    'line_id',line.id,'net',net,'tax',tax,'total',line.net_amount,'idempotent',replayed);
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_request_charge_post(uuid,text,numeric,numeric,numeric,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.neo_request_charge_post(uuid,text,numeric,numeric,numeric,text) TO authenticated;
NOTIFY pgrst, 'reload schema';
