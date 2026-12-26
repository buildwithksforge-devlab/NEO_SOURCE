BEGIN;

DO $routing$
DECLARE
  routine regprocedure := 'public.neo_department_menu_stock(uuid,uuid,text,uuid,numeric)'::regprocedure;
  definition text := pg_get_functiondef(routine);
  previous text := $old$coalesce(menu.station_id,recipe.station_id,
      (public.neo_kitchen_resolve_station(org,_branch,menu.id,menu.category_id,_channel,NULL)->>'station_id')::uuid)$old$;
  routed text := $new$coalesce(
      (public.neo_kitchen_resolve_station(org,_branch,menu.id,menu.category_id,_channel,NULL)->>'station_id')::uuid,
      recipe.station_id)$new$;
BEGIN
  IF strpos(definition,routed)>0 THEN RETURN; END IF;
  IF cardinality(string_to_array(definition,previous))<>2 THEN
    RAISE EXCEPTION 'The departmental menu stock routine differs from the reviewed definition';
  END IF;
  EXECUTE replace(definition,previous,routed);
END;
$routing$;

-- Use the order channel for both physical stock and existing commitments.
-- Keep the branch-only commitment reader available for older clients.
CREATE OR REPLACE FUNCTION public.neo_pos_department_menu_availability(_branch uuid, _channel text)
RETURNS TABLE(menu_item_id uuid, available boolean, reason text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp
AS $stock$
DECLARE
  org uuid := public.current_org_id();
  menu record;
  routed_station uuid;
  shortage record;
  stock_store text;
BEGIN
  IF auth.uid() IS NULL OR org IS NULL OR NOT coalesce(public.neo_branch_in_scope(_branch),false)
   OR NOT EXISTS(SELECT 1 FROM public.branches b WHERE b.id=_branch AND b.organization_id=org)
   OR NOT (coalesce(public.has_permission('pos','orders.create'),false)
       OR coalesce(public.has_permission('pos','orders.view'),false) OR coalesce(public.is_org_admin(),false)) THEN
    RAISE EXCEPTION 'Menu stock is outside your property or POS access' USING ERRCODE='42501';
  END IF;

  IF NOT public.neo_inventory_allows_negative(org,_branch) THEN
    FOR menu IN SELECT m.id, m.category_id FROM public.menu_items m
      WHERE m.organization_id=org AND (m.branch_id IS NULL OR m.branch_id=_branch)
        AND m.publish_status='published' AND m.availability IN ('available','out-of-stock')
        AND (coalesce(cardinality(m.consumption_channels),0)=0
          OR replace(lower(coalesce(_channel,'')),'_','-')=ANY(m.consumption_channels))
    LOOP
      routed_station := (public.neo_kitchen_resolve_station(
        org,_branch,menu.id,menu.category_id,_channel,NULL)->>'station_id')::uuid;
      -- The departmental check reports any missing route or stock configuration.
      IF routed_station IS NULL THEN CONTINUE; END IF;
      menu_item_id := menu.id;
      available := false;
      BEGIN
        SELECT s.* INTO shortage
        FROM public.neo_pos_stock_shortfalls(org,_branch,menu.id,routed_station,1,NULL,'[]'::jsonb) s
        LIMIT 1;
        IF FOUND THEN
          SELECT l.name INTO stock_store FROM public.stock_locations l
           WHERE l.id=shortage.location_id AND l.organization_id=org AND l.branch_id=_branch;
          reason := CASE WHEN stock_store IS NULL THEN 'Check the production station and its stock source.'
            ELSE format('Out of stock: %s in %s. %s %s available after existing orders.',
              shortage.item_name,stock_store,
              greatest(coalesce(shortage.on_hand,0)-coalesce(shortage.committed,0),0),
              coalesce(shortage.unit,'')) END;
          RETURN NEXT;
        END IF;
      EXCEPTION WHEN data_exception OR check_violation THEN
        reason := 'Stock cannot be verified. Check the item, recipe quantities and unit conversions.';
        RETURN NEXT;
      END;
    END LOOP;
  END IF;

  RETURN QUERY SELECT s.menu_item_id,s.available,s.reason
  FROM public.neo_department_menu_stock(org,_branch,_channel) s;
END;
$stock$;

COMMIT;
