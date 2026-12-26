BEGIN;

-- Shared display entry allows viewing the configured queue. Personal PIN
-- checks still authorize each station's ticket actions independently.

CREATE OR REPLACE FUNCTION public.neo_station_entry_station_ids(_org uuid,_branch uuid,_user uuid,_primary uuid)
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
    AND EXISTS (
      SELECT 1 FROM public.user_stations a
      JOIN public.profiles p ON p.id=a.user_id AND p.organization_id=a.organization_id
      WHERE a.organization_id=_org AND a.station_id=_primary AND a.user_id=_user
        AND coalesce(p.account_type,'staff')='staff' AND coalesce(p.account_status,'active')='active'
    )
    AND NOT EXISTS (
      SELECT 1 FROM unnest(ids) requested(id)
      WHERE NOT EXISTS (
        SELECT 1 FROM public.operational_stations s
        WHERE s.id=requested.id AND s.organization_id=_org AND s.branch_id=_branch
          AND s.active IS TRUE
      )
    );
$function$;

CREATE OR REPLACE FUNCTION public.neo_station_group_login_admin(
  _branch uuid,_stations uuid[],_user uuid DEFAULT NULL,_remove boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,public
AS $function$
DECLARE
  org uuid:=public.current_org_id();
  accounts jsonb;
  entry_station uuid;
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
  IF _user IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(20261030, hashtext(org::text));
  END IF;
  -- Each candidate only needs their own assignment. The persisted anchor
  -- stays stable when the same stations are selected in a different order.
  SELECT coalesce(jsonb_agg(account ORDER BY account->>'name', account->>'id'),'[]'::jsonb)
  INTO accounts
  FROM (
    SELECT DISTINCT ON (staff.value->>'id')
      staff.value || jsonb_build_object(
        'entry_station_id',requested.id,
        'opens_station',coalesce(e.station_id=requested.id AND e.station_ids @> _stations AND e.station_ids <@ _stations,false)
      ) account
    FROM unnest(_stations) WITH ORDINALITY requested(id,position)
    CROSS JOIN LATERAL jsonb_array_elements(public.neo_station_display_pin_admin(_branch,requested.id)) staff
    LEFT JOIN public.neo_station_account_entry e ON e.organization_id=org AND e.branch_id=_branch
      AND e.user_id=(staff.value->>'id')::uuid
    ORDER BY staff.value->>'id', (e.station_id=requested.id) DESC NULLS LAST, requested.position
  ) candidates;

  IF _user IS NULL THEN RETURN accounts; END IF;
  SELECT (a->>'entry_station_id')::uuid INTO entry_station
  FROM jsonb_array_elements(accounts) a WHERE a->>'id'=_user::text;
  IF entry_station IS NULL THEN
    RAISE EXCEPTION 'Assign this active staff account to one of the selected stations first' USING ERRCODE='42501';
  END IF;

  IF _remove AND NOT EXISTS (
    SELECT 1 FROM public.neo_station_account_entry e
    WHERE e.organization_id=org AND e.branch_id=_branch AND e.user_id=_user
      AND e.station_id=entry_station AND e.station_ids @> _stations AND e.station_ids <@ _stations
  ) THEN RETURN jsonb_build_object('ok',true); END IF;

  PERFORM public.neo_station_login_admin(_branch,entry_station,_user,_remove);
  IF NOT _remove THEN
    UPDATE public.neo_station_account_entry SET station_ids=_stations
    WHERE organization_id=org AND branch_id=_branch AND user_id=_user AND station_id=entry_station;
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
        SELECT 1 FROM public.neo_station_entry_pins p
        JOIN public.user_stations a ON a.organization_id=p.organization_id
          AND a.station_id=p.station_id AND a.user_id=p.user_id
        WHERE p.organization_id=s.organization_id AND p.branch_id=s.branch_id
          AND p.station_id=ANY(s.station_ids) AND p.user_id=s.entry_actor
          AND (s.staff_login_device_id IS NULL OR cardinality(s.station_ids)=1 OR EXISTS (
            SELECT 1 FROM public.neo_station_account_entry e
            WHERE e.organization_id=p.organization_id AND e.branch_id=p.branch_id
              AND e.user_id=p.user_id AND e.station_id=p.station_id
              AND coalesce(e.station_ids,ARRAY[e.station_id]) @> s.station_ids
              AND coalesce(e.station_ids,ARRAY[e.station_id]) <@ s.station_ids
          ))
      )
    )
  );
$function$;

CREATE OR REPLACE FUNCTION public.neo_production_display_entry(_token text, _pin text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public','pg_temp'
AS $function$
DECLARE s public.neo_production_display_sessions := public.neo_production_paired_session(_token);
  candidates uuid[];
BEGIN
  SELECT * INTO s FROM public.neo_production_display_sessions WHERE id=s.id FOR UPDATE;
  IF s.closed_at IS NOT NULL OR s.expires_at<=now() THEN RAISE EXCEPTION 'Display session is unavailable' USING ERRCODE='42501'; END IF;
  IF public.neo_production_display_entry_ready(s) THEN RETURN jsonb_build_object('ready',true); END IF;
  IF _pin IS NULL THEN RETURN jsonb_build_object('ready',false); END IF;
  IF s.blocked_until>now() THEN RETURN jsonb_build_object('ready',false,'message','Too many attempts. Try again later.'); END IF;
  IF _pin ~ '^[0-9]{6}$' AND NOT EXISTS(SELECT 1 FROM public.neo_production_staff_codes c
    WHERE c.organization_id=s.organization_id AND c.enabled AND extensions.crypt(_pin,c.pin_hash)=c.pin_hash) THEN
    SELECT array_agg(DISTINCT k.user_id) INTO candidates
    FROM public.neo_station_entry_pins k JOIN public.profiles p ON p.id=k.user_id AND p.organization_id=k.organization_id
    WHERE k.organization_id=s.organization_id AND k.branch_id=s.branch_id AND k.station_id=ANY(s.station_ids)
      AND coalesce(p.account_status,'active')='active' AND coalesce(p.account_type,'staff')='staff'
      AND extensions.crypt(_pin,k.pin_hash)=k.pin_hash
      AND EXISTS (
        SELECT 1 FROM public.user_stations a
        WHERE a.organization_id=k.organization_id AND a.station_id=k.station_id AND a.user_id=k.user_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM unnest(s.station_ids) requested(id)
        WHERE NOT EXISTS (
          SELECT 1 FROM public.operational_stations st WHERE st.id=requested.id
            AND st.organization_id=s.organization_id AND st.branch_id=s.branch_id AND st.active IS TRUE
        )
      );
  END IF;
  IF cardinality(candidates)=1 THEN
    s.entry_actor:=candidates[1];
  END IF;
  IF cardinality(candidates)=1 AND public.neo_production_display_entry_ready(s) THEN
    UPDATE public.neo_production_display_sessions SET entry_actor=candidates[1], failed_attempts=0, blocked_until=NULL, attempt_window=now() WHERE id=s.id;
    RETURN jsonb_build_object('ready',true);
  END IF;
  IF s.attempt_window<=now()-interval '15 minutes' THEN s.failed_attempts:=0; s.attempt_window:=now(); END IF;
  UPDATE public.neo_production_display_sessions SET failed_attempts=s.failed_attempts+1, attempt_window=s.attempt_window,
    blocked_until=CASE WHEN s.failed_attempts+1>=5 THEN now()+interval '15 minutes' ELSE NULL END WHERE id=s.id;
  RETURN jsonb_build_object('ready',false,'message','Display PIN not accepted for these stations.');
END;
$function$;

NOTIFY pgrst, 'reload schema';
COMMIT;
