BEGIN;

-- Count a coverage gap when the property has no active staff member holding
-- the named role and all of its required launch permissions.
CREATE FUNCTION public.neo_platform_staff_access_gap(_org uuid, _branch uuid, _role_key text)
RETURNS integer LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
  WITH required(role_key,module,feature,action) AS (VALUES
    ('waiter','restaurant','orders','view'),
    ('waiter','restaurant','orders','create'),
    ('storekeeper','stores','requisitions','approve'),
    ('storekeeper','stores','issues','create'),
    ('cashier','finance','collections','collect_payment'),
    ('cashier','finance','collections','issue_receipt'),
    ('cashier','finance','till','close')
  )
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM public.roles r
    JOIN public.user_roles ur ON ur.role_id=r.id AND ur.organization_id=r.organization_id
    JOIN public.profiles p ON p.id=ur.user_id AND p.organization_id=ur.organization_id
    WHERE r.organization_id=_org AND r.normalized_role_key=_role_key AND r.active AND r.role_status='active'
      AND p.account_type='staff' AND p.account_status='active' AND p.invitation_status='active'
      AND (p.branch_id=_branch OR EXISTS (
        SELECT 1 FROM public.user_branches b WHERE b.organization_id=_org AND b.user_id=p.id AND b.branch_id=_branch
      ))
      AND NOT EXISTS (
        SELECT 1 FROM required w WHERE w.role_key=_role_key AND NOT EXISTS (
          SELECT 1 FROM public.role_permissions rp JOIN public.permissions x ON x.id=rp.permission_id
          WHERE rp.organization_id=_org AND rp.role_id=r.id AND (x.module,x.feature,x.action)=(w.module,w.feature,w.action)
        )
      )
  ) THEN 0 ELSE 1 END;
$$;
REVOKE ALL ON FUNCTION public.neo_platform_staff_access_gap(uuid,uuid,text) FROM PUBLIC,anon,authenticated;

DO $install$
DECLARE
  checks text := pg_get_functiondef('public.neo_platform_checks_internal(uuid,uuid)'::regprocedure);
  writer text := pg_get_functiondef('public.neo_platform_check_result(uuid,uuid,uuid,text,text,text,text)'::regprocedure);
  checks_anchor text := ') AS checks(key,label,sql_text) LOOP';
  checks_addition text := $checks$,
  ('staff_waiter','No ready Waiter assignment with restaurant order access at this property',
   'SELECT public.neo_platform_staff_access_gap($1,$2,''waiter'')'),
  ('staff_storekeeper','No ready Storekeeper assignment with requisition approval and issue access at this property',
   'SELECT public.neo_platform_staff_access_gap($1,$2,''storekeeper'')'),
  ('staff_cashier','No ready Cashier assignment with collection, receipts and till close access at this property',
   'SELECT public.neo_platform_staff_access_gap($1,$2,''cashier'')')
 ) AS checks(key,label,sql_text) LOOP$checks$;
  writer_anchor text := 'UPDATE public.defects SET retest_status=''passed'',evidence_reference=_run::text,updated_at=now()';
  writer_replacement text := $writer$UPDATE public.defects
   SET retest_status='passed',evidence_reference=_run::text,updated_at=now(),
       resolved_at=CASE WHEN status IN ('accepted','rejected') THEN resolved_at ELSE coalesce(resolved_at,now()) END,
       status=CASE WHEN status IN ('accepted','rejected') THEN status ELSE 'closed' END$writer$;
BEGIN
  IF (SELECT count(*) FROM regexp_matches(checks, '\) AS checks\(key,label,sql_text\) LOOP', 'g')) <> 1
    OR strpos(checks,'staff_waiter')>0 OR strpos(writer,writer_anchor)=0 THEN
    RAISE EXCEPTION 'The installed automatic checks differ from the reviewed writer or check inventory';
  END IF;
  -- Expire pre-upgrade cached results by requiring the three new cases.
  IF strpos(checks,'AND finished_at>now()-interval ''15 minutes''')=0 THEN
    RAISE EXCEPTION 'The installed property check cache differs from the reviewed definition';
  END IF;
  checks := replace(checks, 'AND finished_at>now()-interval ''15 minutes''',
    'AND finished_at>now()-interval ''15 minutes'' AND passed+failed+blocked >= 7');
  EXECUTE replace(checks,checks_anchor,checks_addition);
  EXECUTE replace(writer,writer_anchor,writer_replacement);
END;
$install$;

-- Only the exact passing case from a finished run can close its own defect.
-- An interrupted run, skipped case, warning, or newer recorded failure cannot.
CREATE FUNCTION public.neo_close_simulation_retested_defects()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.finished_at IS NOT NULL AND NEW.status IN ('passed','warning','failed','critical') THEN
    UPDATE public.defects d
    SET status='closed',resolved_at=clock_timestamp(),updated_at=clock_timestamp()
    FROM public.neo_test_results r
    WHERE r.run_id=NEW.id AND r.control_org_id=NEW.control_org_id AND r.status='pass'
      AND d.organization_id=NEW.control_org_id AND d.automation_key='simulation:'||r.suite||':'||r.case_key
      AND d.evidence_reference=r.id::text AND d.retest_status='passed'
      AND d.status NOT IN ('closed','accepted','rejected');
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.neo_close_simulation_retested_defects() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER neo_close_simulation_retested_defects
  AFTER UPDATE OF status,finished_at ON public.neo_test_runs
  FOR EACH ROW EXECUTE FUNCTION public.neo_close_simulation_retested_defects();

COMMIT;
