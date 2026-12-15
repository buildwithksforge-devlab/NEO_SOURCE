BEGIN;

-- The previous reader walked every published item, issued a per-item shortfall
-- query, then ran the complete departmental stock projection a second time.
-- The canonical projection already performs station, recipe, store, commitment,
-- unit-conversion and negative-stock checks. Return that one result set directly.
CREATE OR REPLACE FUNCTION public.neo_pos_department_menu_availability(_branch uuid, _channel text)
RETURNS TABLE(menu_item_id uuid, available boolean, reason text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp
AS $stock$
DECLARE
  org uuid := public.current_org_id();
BEGIN
  IF auth.uid() IS NULL OR org IS NULL OR NOT coalesce(public.neo_branch_in_scope(_branch),false)
   OR NOT EXISTS(SELECT 1 FROM public.branches b WHERE b.id=_branch AND b.organization_id=org)
   OR NOT (coalesce(public.has_permission('pos','orders.create'),false)
       OR coalesce(public.has_permission('pos','orders.view'),false) OR coalesce(public.is_org_admin(),false)) THEN
    RAISE EXCEPTION 'Menu stock is outside your property or POS access' USING ERRCODE='42501';
  END IF;

  RETURN QUERY SELECT s.menu_item_id,s.available,s.reason
  FROM public.neo_department_menu_stock(org,_branch,_channel) s;
END;
$stock$;

COMMIT;
