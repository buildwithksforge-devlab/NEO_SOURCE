BEGIN;

-- The menu catalogue can route a dish through a category or station rule even
-- without an explicit menu or recipe station. Check that routed store as well.
DO $patch$
DECLARE
  routine regprocedure := 'public.neo_department_menu_stock(uuid,uuid,text,uuid,numeric)'::regprocedure;
  definition text := pg_get_functiondef(routine);
  previous_expr text := 'coalesce(menu.station_id,recipe.station_id)';
  routed_expr text := $expr$coalesce(menu.station_id,recipe.station_id,
      (public.neo_kitchen_resolve_station(org,_branch,menu.id,menu.category_id,_channel,NULL)->>'station_id')::uuid)$expr$;
BEGIN
  IF strpos(definition,routed_expr)>0 THEN RETURN; END IF;
  IF cardinality(string_to_array(definition,previous_expr))<>2 THEN
    RAISE EXCEPTION 'The departmental menu routing rule differs from the reviewed definition';
  END IF;
  EXECUTE replace(definition,previous_expr,routed_expr);
END;
$patch$;

COMMIT;
