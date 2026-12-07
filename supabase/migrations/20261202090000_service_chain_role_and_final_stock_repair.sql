-- Close the operational chain that every workspace must inherit:
-- waiter order/requisition, Storekeeper receiving custody, Cashier collection
-- visibility.

BEGIN;

-- Feature templates are catalogue data, so this repairs existing roles and is
-- also inherited by every later workspace baseline installation.
WITH wanted(role_key,module,feature,action) AS (
  VALUES
    ('waiter','restaurant','orders','view'),
    ('waiter','restaurant','orders','create'),
    ('waiter','restaurant','orders','edit'),
    ('waiter','restaurant','requisitions','view'),
    ('waiter','restaurant','requisitions','create'),
    ('waiter','restaurant','requisitions','edit'),
    ('cashier','restaurant','orders','view'),
    ('cashier','events','billing','view'),
    ('cashier','finance','collections','view'),
    ('cashier','finance','collections','collect_payment'),
    ('cashier','finance','collections','issue_receipt'),
    ('cashier','finance','collections','query_bill'),
    ('cashier','finance','collections','reprint_receipt'),
    ('cashier','finance','collections','settle_bill'),
    ('cashier','finance','collections','verify_bill'),
    ('cashier','finance','till','view'),
    ('cashier','finance','till','create'),
    ('cashier','finance','till','edit'),
    ('cashier','finance','till','close'),
    ('cashier','finance','till','confirm_cash'),
    ('cashier','finance','till','declare_cash'),
    ('storekeeper','procurement','receiving','view'),
    ('storekeeper','procurement','receiving','create'),
    ('storekeeper','procurement','receiving','edit'),
    ('storekeeper','stores','requisitions','view'),
    ('storekeeper','stores','requisitions','edit'),
    ('storekeeper','stores','requisitions','approve'),
    ('storekeeper','stores','issues','view'),
    ('storekeeper','stores','issues','create'),
    ('storekeeper','stores','issues','edit')
), matched AS (
  SELECT w.*, p.id AS permission_id
    FROM wanted w
    JOIN public.permissions p
      ON (p.module,p.feature,p.action) = (w.module,w.feature,w.action)
), seeded AS (
  INSERT INTO public.role_feature_templates(role_key,module,feature,action)
  SELECT role_key,module,feature,action FROM matched
  ON CONFLICT (role_key,module,feature,action) DO NOTHING
)
-- Apply only the named grants. Full template reconciliation also revokes old
-- grants and is outside the scope of this repair.
INSERT INTO public.role_permissions(organization_id,role_id,permission_id,source)
SELECT DISTINCT r.organization_id,r.id,m.permission_id,'template'
FROM public.roles r
JOIN matched m
  ON m.role_key = public.neo_resolve_role_template_key(r.normalized_role_key,r.name)
WHERE coalesce(r.active,true)
  AND coalesce(r.role_status,'active') = 'active'
ON CONFLICT DO NOTHING;

COMMIT;
