BEGIN;

CREATE OR REPLACE FUNCTION public.neo_simulation_recover_interrupted()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
BEGIN
  IF auth.uid() IS NULL OR public.current_org_id() IS NULL
     OR public.is_org_admin_for(public.current_org_id()) IS NOT TRUE THEN
    RAISE EXCEPTION 'Simulation recovery requires workspace administration' USING ERRCODE='42501';
  END IF;

  -- Use the existing scoped recovery logic with its established cutoff.
  RETURN public.neo_test_run_recover_stale(interval '15 minutes');
END;
$function$;

REVOKE ALL ON FUNCTION public.neo_simulation_recover_interrupted() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.neo_simulation_recover_interrupted() TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
