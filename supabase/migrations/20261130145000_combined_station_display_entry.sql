BEGIN;

ALTER TABLE public.neo_station_account_entry ADD COLUMN station_ids uuid[];

CREATE FUNCTION public.neo_station_entry_station_ids(_org uuid,_branch uuid,_user uuid,_primary uuid)
RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public
AS $function$
  WITH chosen AS (
    SELECT coalesce((SELECT e.station_ids FROM public.neo_station_account_entry e
      WHERE e.organization_id=_org AND e.branch_id=_branch AND e.user_id=_user
        AND e.station_id=_primary),ARRAY[_primary]) ids
  )
  SELECT ids FROM chosen
  WHERE cardinality(ids) BETWEEN 1 AND 16 AND _primary=ANY(ids)
    AND NOT EXISTS (
      SELECT 1 FROM unnest(ids) requested(id)
      WHERE NOT EXISTS (
        SELECT 1 FROM public.operational_stations s
        JOIN public.user_stations a ON a.organization_id=s.organization_id AND a.station_id=s.id
        JOIN public.profiles p ON p.id=a.user_id AND p.organization_id=a.organization_id
        WHERE s.id=requested.id AND s.organization_id=_org AND s.branch_id=_branch
          AND s.active IS TRUE AND a.user_id=_user
          AND coalesce(p.account_type,'staff')='staff' AND coalesce(p.account_status,'active')='active'
      )
    );
$function$;
REVOKE ALL ON FUNCTION public.neo_station_entry_station_ids(uuid,uuid,uuid,uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $single_entry$
DECLARE
  definition text:=pg_get_functiondef('public.neo_station_login_admin(uuid,uuid,uuid,boolean)'::regprocedure);
  anchor text:='SET branch_id = excluded.branch_id, station_id = excluded.station_id';
BEGIN
  IF length(definition)-length(replace(definition,anchor,'')) <> length(anchor) THEN
    RAISE EXCEPTION 'Single station account entry source changed';
  END IF;
  EXECUTE replace(definition,anchor,anchor||', station_ids = NULL');
END;
$single_entry$;

CREATE FUNCTION public.neo_station_group_login_admin(
  _branch uuid,_stations uuid[],_user uuid DEFAULT NULL,_remove boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,public
AS $function$
DECLARE
  org uuid:=public.current_org_id();
  accounts jsonb;
BEGIN
  IF public.neo_device_admin_allowed() IS NOT TRUE OR org IS NULL OR _branch IS NULL
     OR public.neo_branch_in_scope(_branch) IS NOT TRUE
     OR cardinality(_stations) IS NULL OR cardinality(_stations) NOT BETWEEN 1 AND 16
     OR (SELECT count(DISTINCT id) FROM unnest(_stations) id) <> cardinality(_stations)
     OR EXISTS (
       SELECT 1 FROM unnest(_stations) requested(id) WHERE NOT EXISTS (
         SELECT 1 FROM public.operational_stations s WHERE s.id=requested.id
           AND s.organization_id=org AND s.branch_id=_branch AND s.active IS TRUE
           AND lower(coalesce(s.station_type,'')) NOT IN ('service','support')
       )
     )
  THEN
    RAISE EXCEPTION 'Choose active production stations in your authorized property' USING ERRCODE='42501';
  END IF;
  accounts:=public.neo_station_display_pin_admin(_branch,_stations[1]);
  IF _user IS NULL THEN
    RETURN coalesce((
      SELECT jsonb_agg(a||jsonb_build_object('opens_station',EXISTS (
        SELECT 1 FROM public.neo_station_account_entry e
        WHERE e.organization_id=org AND e.branch_id=_branch AND e.user_id=(a->>'id')::uuid
          AND coalesce(e.station_ids,ARRAY[e.station_id]) @> _stations
          AND coalesce(e.station_ids,ARRAY[e.station_id]) <@ _stations
      )))
      FROM jsonb_array_elements(accounts) a
      WHERE NOT EXISTS (
        SELECT 1 FROM unnest(_stations) requested(id) WHERE NOT EXISTS (
          SELECT 1 FROM public.user_stations assignment WHERE assignment.organization_id=org
            AND assignment.station_id=requested.id AND assignment.user_id=(a->>'id')::uuid
        )
      )
    ),'[]'::jsonb);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(accounts) a WHERE a->>'id'=_user::text)
     OR EXISTS (
       SELECT 1 FROM unnest(_stations) requested(id) WHERE NOT EXISTS (
         SELECT 1 FROM public.user_stations a WHERE a.organization_id=org
           AND a.station_id=requested.id AND a.user_id=_user
       )
     )
  THEN RAISE EXCEPTION 'Assign this staff account to every selected station first' USING ERRCODE='42501'; END IF;
  PERFORM public.neo_station_login_admin(_branch,_stations[1],_user,_remove);
  IF NOT _remove THEN
    UPDATE public.neo_station_account_entry SET station_ids=_stations
    WHERE organization_id=org AND branch_id=_branch AND user_id=_user AND station_id=_stations[1];
  END IF;
  UPDATE public.neo_production_display_sessions
  SET entry_actor=NULL,
      closed_at=CASE WHEN staff_login_device_id IS NOT NULL THEN coalesce(closed_at,now()) ELSE closed_at END
  WHERE organization_id=org AND branch_id=_branch AND entry_actor=_user;
  RETURN jsonb_build_object('ok',true);
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_station_group_login_admin(uuid,uuid[],uuid,boolean)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.neo_station_group_login_admin(uuid,uuid[],uuid,boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.neo_station_login_destination(_branch uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public,pg_temp
AS $function$
  SELECT jsonb_build_object('id',s.id,'branch_id',s.branch_id,'name',s.name,'code',s.code,
    'station_type',s.station_type,'department_key',d.catalogue_key,'station_ids',chosen.ids)
  FROM public.neo_station_account_entry e
  JOIN public.operational_stations s ON s.id=e.station_id AND s.organization_id=e.organization_id
    AND s.branch_id=e.branch_id AND s.active IS TRUE
  LEFT JOIN public.departments d ON d.id=s.department_id AND d.organization_id=s.organization_id
  CROSS JOIN LATERAL (
    SELECT public.neo_station_entry_station_ids(e.organization_id,e.branch_id,e.user_id,e.station_id) ids
  ) chosen
  WHERE e.organization_id=public.current_org_id() AND e.user_id=auth.uid()
    AND (_branch IS NULL OR e.branch_id=_branch) AND public.neo_branch_in_scope(e.branch_id) IS TRUE
    AND chosen.ids IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM unnest(chosen.ids) id
      WHERE (id=ANY(public.neo_kitchen_visible_station_ids())) IS NOT TRUE);
$function$;

CREATE OR REPLACE FUNCTION public.neo_production_display_entry_ready(s public.neo_production_display_sessions)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO public,pg_temp
AS $function$
  SELECT NOT EXISTS (
    SELECT 1 FROM unnest(s.station_ids) requested(id) WHERE NOT EXISTS (
      SELECT 1 FROM public.operational_stations st WHERE st.id=requested.id
        AND st.organization_id=s.organization_id AND st.branch_id=s.branch_id AND st.active IS TRUE
    )
  ) AND (
    (s.staff_login_device_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM public.neo_station_entry_pins p WHERE p.organization_id=s.organization_id
        AND p.branch_id=s.branch_id AND p.station_id=ANY(s.station_ids)
    )) OR (
      s.entry_actor IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.profiles p WHERE p.id=s.entry_actor AND p.organization_id=s.organization_id
          AND coalesce(p.account_status,'active')='active' AND coalesce(p.account_type,'staff')='staff'
      ) AND EXISTS (
        SELECT 1 FROM public.neo_station_entry_pins p WHERE p.organization_id=s.organization_id
          AND p.branch_id=s.branch_id AND p.station_id=ANY(s.station_ids) AND p.user_id=s.entry_actor
      ) AND NOT EXISTS (
        SELECT 1 FROM unnest(s.station_ids) requested(id) WHERE NOT EXISTS (
          SELECT 1 FROM public.user_stations a WHERE a.organization_id=s.organization_id
            AND a.station_id=requested.id AND a.user_id=s.entry_actor
        )
      )
    )
  );
$function$;

DO $display_pin$
DECLARE
  definition text:=pg_get_functiondef('public.neo_staff_pin_sign_in(text,text)'::regprocedure);
  anchor text:='display_token := encode(extensions.gen_random_bytes(32),''hex'');';
  stations_anchor text:='device.organization_id, device.branch_id, ARRAY[entry_pin.station_id], left(station_name,80)';
BEGIN
  IF length(definition)-length(replace(definition,anchor,'')) <> length(anchor)
     OR length(definition)-length(replace(definition,stations_anchor,'')) <> length(stations_anchor)
  THEN RAISE EXCEPTION 'Display PIN sign-in source changed'; END IF;
  definition:=replace(definition,anchor,$replacement$
  IF public.neo_station_entry_station_ids(device.organization_id,device.branch_id,
       entry_pin.user_id,entry_pin.station_id) IS NULL THEN
    RETURN public.neo_staff_login_device_resolve(_token_hash,NULL);
  END IF;
  display_token := encode(extensions.gen_random_bytes(32),'hex');
$replacement$);
  definition:=replace(definition,stations_anchor,$replacement$
    device.organization_id,device.branch_id,
    public.neo_station_entry_station_ids(device.organization_id,device.branch_id,entry_pin.user_id,entry_pin.station_id),
    left(station_name,80)
$replacement$);
  EXECUTE definition;
END;
$display_pin$;

COMMIT;
