-- NEØ PMS nightly accommodation scheduler.
--
-- Installs the scheduler only when pg_cron already exists.
-- Does NOT enable any property.
-- Does NOT alter activation dates.
-- Does NOT backfill historical accommodation.
-- Does NOT grant scheduler execution to API roles.
--
-- pg_cron is intentionally invoked hourly. The wrapper itself executes
-- accommodation posting only during the 02:00 Africa/Nairobi hour, avoiding
-- any dependency on the database server's cron timezone.

BEGIN;

DO $guard$
BEGIN
    IF to_regprocedure(
        'public.neo_pms_post_accommodation_scheduled(boolean)'
    ) IS NULL THEN
        RAISE EXCEPTION
            'neo_pms_post_accommodation_scheduled(boolean) is required before installing the cron trigger';
    END IF;
END
$guard$;


CREATE OR REPLACE FUNCTION
public.neo_pms_accommodation_cron_tick()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    local_now timestamp :=
        now() AT TIME ZONE 'Africa/Nairobi';

    result jsonb;
BEGIN
    /*
     * pg_cron itself may run in UTC or another configured timezone.
     * Therefore the job fires once per hour and this owner-only wrapper
     * decides whether it is the hotel's nightly execution window.
     */
    IF extract(hour FROM local_now)::integer <> 2 THEN
        RETURN jsonb_build_object(
            'status', 'outside_nightly_window',
            'local_time', local_now
        );
    END IF;

    result :=
        public.neo_pms_post_accommodation_scheduled(true);

    RETURN jsonb_build_object(
        'status', 'nightly_scheduler_executed',
        'local_time', local_now,
        'result', result
    );
END;
$function$;


REVOKE ALL ON FUNCTION
public.neo_pms_accommodation_cron_tick()
FROM PUBLIC, anon, authenticated, service_role;


/*
 * Do not install pg_cron here.
 * Environments without pg_cron remain unchanged.
 *
 * If pg_cron exists, replace only NEØ's accommodation scheduler job.
 */
DO $cron$
DECLARE
    existing_job bigint;
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_extension
        WHERE extname = 'pg_cron'
    ) THEN

        SELECT jobid
        INTO existing_job
        FROM cron.job
        WHERE jobname = 'neo-pms-nightly-accommodation'
        ORDER BY jobid
        LIMIT 1;

        IF existing_job IS NOT NULL THEN
            PERFORM cron.unschedule(existing_job);
        END IF;

        /*
         * Run at minute 10 every hour.
         *
         * Exactly one of those hourly executions falls inside the
         * 02:00 Africa/Nairobi window and is allowed to call the
         * financial scheduler.
         */
        PERFORM cron.schedule(
            'neo-pms-nightly-accommodation',
            '10 * * * *',
            $job$
                SELECT public.neo_pms_accommodation_cron_tick();
            $job$
        );

    END IF;
END
$cron$;


/*
 * Security assertion: API/service roles must still be unable to execute
 * either the cross-property financial scheduler or its cron wrapper.
 */
DO $security$
BEGIN
    IF has_function_privilege(
        'service_role',
        'public.neo_pms_post_accommodation_scheduled(boolean)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'service_role must not execute automatic accommodation posting';
    END IF;

    IF has_function_privilege(
        'service_role',
        'public.neo_pms_accommodation_cron_tick()',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'service_role must not execute the accommodation cron wrapper';
    END IF;
END
$security$;


/*
 * Critical activation invariant:
 *
 * This migration intentionally contains no INSERT or UPDATE against
 * neo_pms_accommodation_automation_settings.
 *
 * Properties remain disabled until explicitly activated elsewhere.
 */

NOTIFY pgrst, 'reload schema';

COMMIT;
