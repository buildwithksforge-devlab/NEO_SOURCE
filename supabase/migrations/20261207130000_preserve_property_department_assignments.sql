BEGIN;

-- Legacy Bar alignment used the first Food and Beverage department in the
-- organization. Keep staff and role assignments within their property.
DO $property_alignment$
DECLARE
  _definition text := pg_get_functiondef(to_regprocedure('public.neo_align_departments(uuid)'));
  _profile_lookup text := $sql$UPDATE profiles SET department_id = (SELECT id FROM departments WHERE organization_id = _org AND catalogue_key = 'food-and-beverage' LIMIT 1)
     WHERE organization_id = _org AND department_id = _id;$sql$;
  _role_lookup text := $sql$UPDATE roles SET department_id = (SELECT id FROM departments WHERE organization_id = _org AND catalogue_key = 'food-and-beverage' LIMIT 1)
     WHERE organization_id = _org AND department_id = _id;$sql$;
BEGIN
  IF _definition IS NULL THEN
    RAISE EXCEPTION 'The existing department alignment function is missing';
  END IF;
  IF position('property_food_beverage' IN _definition) > 0 THEN RETURN; END IF;
  IF position(_profile_lookup IN _definition) = 0 OR position(_role_lookup IN _definition) = 0 THEN
    RAISE EXCEPTION 'The existing department alignment no longer matches the reviewed repair';
  END IF;

  _definition := replace(_definition, _profile_lookup, $sql$
    UPDATE public.profiles p
       SET department_id = coalesce((
         SELECT d.id FROM public.departments d
          WHERE d.organization_id = _org AND d.catalogue_key = 'food-and-beverage'
            AND coalesce(d.active,true) AND d.department_status = 'active'
            AND (d.branch_id IS NULL OR d.branch_id = p.branch_id)
          ORDER BY (d.branch_id IS NOT NULL) DESC, d.created_at, d.id LIMIT 1
       ), p.department_id)
     WHERE p.organization_id = _org AND p.department_id = _id;
  $sql$);
  _definition := replace(_definition, _role_lookup, $sql$
    UPDATE public.roles r
       SET department_id = coalesce((
         SELECT property_food_beverage.id
           FROM public.departments property_food_beverage
          WHERE property_food_beverage.organization_id = _org
            AND property_food_beverage.catalogue_key = 'food-and-beverage'
            AND coalesce(property_food_beverage.active,true)
            AND property_food_beverage.department_status = 'active'
            AND (property_food_beverage.branch_id IS NULL OR property_food_beverage.branch_id = current_department.branch_id)
          ORDER BY (property_food_beverage.branch_id IS NOT NULL) DESC,
                   property_food_beverage.created_at, property_food_beverage.id LIMIT 1
       ), r.department_id)
      FROM public.departments current_department
     WHERE r.organization_id = _org AND r.department_id = _id
       AND current_department.id = r.department_id;
  $sql$);
  EXECUTE _definition;
END;
$property_alignment$;

COMMIT;
