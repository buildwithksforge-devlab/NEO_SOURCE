BEGIN;

-- The anchor station validates the display PIN. The station list determines
-- whether the device is a shared display and what its generated title says.
DO $install$
DECLARE
  routine regprocedure := 'public.neo_staff_pin_sign_in(text,text)'::regprocedure;
  definition text := pg_get_functiondef(routine);
  old_values text := $old$public.neo_station_entry_station_ids(device.organization_id,device.branch_id,entry_pin.user_id,entry_pin.station_id),
    left(station_name,80)$old$;
  old_declaration text := '  station_name text;';
  new_values text := $new$entry_stations,
    CASE WHEN cardinality(entry_stations) > 1 THEN
      left(concat_ws(' · ', 'Combined display', (SELECT nullif(btrim(b.name),'') FROM public.branches b
        WHERE b.id=device.branch_id AND b.organization_id=device.organization_id)),80)
      ELSE left(station_name,80) END$new$;
  old_check text := $old$  IF public.neo_station_entry_station_ids(device.organization_id,device.branch_id,
       entry_pin.user_id,entry_pin.station_id) IS NULL THEN$old$;
  new_check text := $new$  entry_stations := public.neo_station_entry_station_ids(device.organization_id,device.branch_id,
    entry_pin.user_id,entry_pin.station_id);
  IF entry_stations IS NULL THEN$new$;
BEGIN
  IF strpos(definition,new_values) > 0 AND strpos(definition,new_check) > 0 THEN RETURN; END IF;
  IF cardinality(string_to_array(definition,old_values)) <> 2
     OR cardinality(string_to_array(definition,old_declaration)) <> 2
     OR cardinality(string_to_array(definition,old_check)) <> 2 THEN
    RAISE EXCEPTION 'Display PIN session creation differs from the reviewed combined-display definition';
  END IF;
  EXECUTE replace(replace(replace(definition,old_values,new_values),old_check,new_check),
    old_declaration,old_declaration || E'\n  entry_stations uuid[];');
END;
$install$;

-- These sessions have a server-generated label. Supervisor-paired displays
-- may have a custom name and keep it. Existing tokens and PINs stay valid.
UPDATE public.neo_production_display_sessions s
SET label = left(concat_ws(' · ', 'Combined display', nullif(btrim(b.name),'')),80)
FROM public.branches b
WHERE b.id = s.branch_id AND b.organization_id = s.organization_id
  AND s.staff_login_device_id IS NOT NULL AND cardinality(s.station_ids) > 1
  AND s.closed_at IS NULL AND s.expires_at > now()
  AND s.label IS DISTINCT FROM left(concat_ws(' · ', 'Combined display', nullif(btrim(b.name),'')),80);

NOTIFY pgrst, 'reload schema';
COMMIT;
