BEGIN;

-- Workspace adoption creates every non-optional catalogue role. Receiving
-- needs an eligible role available independently of the Storekeeper.
UPDATE public.role_catalogue
SET optional_role = false, updated_at = now()
WHERE role_key = 'receiving-clerk' AND optional_role AND NOT retired;

-- Offer the catalogue roles in existing workspaces that never got them.
-- A saved alias, custom variant or inactive record is left to the workspace.
INSERT INTO public.roles (
  organization_id, name, description, is_system, active, access_scope,
  normalized_role_key, role_status, catalogue_version, department_id,
  approval_class, managerial_scope, position_level, migration_status,
  template_key, follows_template, template_version, template_state, reports_to_role_id
)
SELECT w.id, c.role_name, c.summary, true, true, c.access_scope,
  c.role_key, 'active', 2, dept.id,
  CASE WHEN c.restricted_authority THEN 'restricted_approver' ELSE 'requester' END,
  c.access_scope,
  CASE WHEN c.reports_to_key IS NULL THEN 1
       WHEN c.access_scope IN ('organisation','organization') THEN 2
       WHEN c.access_scope = 'branch' THEN 3
       WHEN c.access_scope = 'department' THEN 4
       WHEN c.access_scope = 'station' THEN 5 ELSE 6 END,
  'migrated', c.role_key, true, v.version, 'following',
  parent.id
FROM public.organizations w
CROSS JOIN public.role_catalogue c
JOIN public.role_template_versions v ON v.role_key=c.role_key
LEFT JOIN LATERAL (
  SELECT d.id FROM public.departments d
  WHERE d.organization_id=w.id AND d.active AND d.department_status='active'
    AND public.neo_norm_key(d.name)=public.neo_norm_key(c.department)
  ORDER BY d.branch_id IS NOT NULL, d.created_at, d.id
  LIMIT 1
) dept ON true
LEFT JOIN LATERAL (
  SELECT r.id FROM public.roles r
  WHERE r.organization_id=w.id AND r.normalized_role_key=c.reports_to_key
    AND r.active AND r.role_status='active'
  LIMIT 1
) parent ON true
WHERE c.role_key IN ('receiving-clerk','cashier') AND NOT c.retired
  AND EXISTS (SELECT 1 FROM public.branches b WHERE b.organization_id=w.id AND b.active)
  AND NOT EXISTS (SELECT 1 FROM public.neo_test_environments e WHERE e.test_org_id=w.id)
  AND NOT EXISTS (
    SELECT 1 FROM public.roles r WHERE r.organization_id=w.id AND (
      r.normalized_role_key=c.role_key OR r.template_key=c.role_key
      OR public.neo_norm_key(r.name)=public.neo_norm_key(c.role_name)
      OR public.neo_resolve_role_template_key(r.normalized_role_key,r.name)=c.role_key
    )
  )
ON CONFLICT DO NOTHING;

SELECT public.neo_access_cache_bump();

COMMIT;
