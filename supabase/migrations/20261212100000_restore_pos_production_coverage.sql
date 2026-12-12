BEGIN;

-- Restore a scoped, read-only projection where the production coverage RPC
-- is absent. Some installations predate captured multi-station requirements.
DO $restore$
BEGIN
  IF to_regprocedure('public.neo_order_production_coverage(uuid)') IS NOT NULL THEN
    RETURN;
  END IF;

  EXECUTE $definition$
    CREATE FUNCTION public.neo_order_production_coverage(_order uuid)
    RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog,public
    AS $function$
    DECLARE
      organization uuid := public.current_org_id();
      bill public.pos_orders;
      captured jsonb := '{}'::jsonb;
    BEGIN
      IF auth.uid() IS NULL OR organization IS NULL
         OR public.current_access_scope() IS NULL OR public.current_access_scope() = 'technical' THEN
        RAISE EXCEPTION 'Production coverage is outside authorised access' USING ERRCODE = '42501';
      END IF;

      SELECT * INTO bill FROM public.pos_orders WHERE id = _order AND organization_id = organization;
      IF NOT FOUND OR bill.branch_id IS NULL OR public.neo_branch_in_scope(bill.branch_id) IS NOT TRUE
         OR NOT coalesce(public.in_my_scope(bill.organization_id,bill.branch_id,bill.department_id,
              bill.station_id,bill.waiter_id,bill.created_by) OR public.is_shared_with_me('pos_order',bill.id),false) THEN
        RAISE EXCEPTION 'Order is outside authorised access' USING ERRCODE = '42501';
      END IF;

      IF to_regclass('public.neo_pos_production_requirements') IS NOT NULL THEN
        EXECUTE $requirements$
          SELECT coalesce(jsonb_object_agg(order_item_id,station_ids),'{}'::jsonb)
          FROM (
            SELECT order_item_id,jsonb_agg(DISTINCT station_id) AS station_ids
            FROM public.neo_pos_production_requirements
            WHERE organization_id = $1 AND branch_id = $2 AND order_id = $3
            GROUP BY order_item_id
          ) assignments
        $requirements$ INTO captured USING organization,bill.branch_id,bill.id;
      END IF;

      RETURN jsonb_build_object('ok',true,'order_id',bill.id,'items',coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'order_item_id', item.id,
          'item_name',item.item_name,
          'commercial_status',CASE WHEN item.held THEN 'held' ELSE item.status END,
          'primary_station_id',item.station_id,
          'required_station_ids',coalesce(captured->item.id::text,
              CASE WHEN item.station_id IS NOT NULL THEN jsonb_build_array(item.station_id) ELSE '[]'::jsonb END),
          'cancellation_pending',EXISTS (
            SELECT 1 FROM public.pos_void_requests request
            WHERE request.organization_id = organization AND request.order_id = bill.id
              AND request.order_item_id = item.id AND request.status = 'pending'
          ),
          'production_tasks',coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'ticket_id',ticket.id,'ticket_item_id',line.id,'station_id',ticket.station_id,
              'station_name',station.name,'status',line.status,'remake_of_id',line.remake_of_id,
              'accepted_at',line.accepted_at,'started_at',line.started_at,'ready_at',line.ready_at,
              'collected_at',line.collected_at,'served_at',line.served_at
            ) ORDER BY line.id)
            FROM public.station_ticket_items line
            JOIN public.station_tickets ticket ON ticket.id = line.ticket_id
              AND ticket.organization_id = organization AND ticket.order_id = bill.id AND ticket.branch_id = bill.branch_id
            LEFT JOIN public.operational_stations station ON station.id = ticket.station_id
              AND station.organization_id = organization AND station.branch_id = bill.branch_id
            WHERE line.organization_id = organization AND line.order_item_id = item.id
              AND coalesce(ticket.status,'') NOT IN ('cancelled','voided')
          ),'[]'::jsonb)
        ) ORDER BY item.created_at,item.id)
        FROM public.pos_order_items item
        WHERE item.organization_id = organization AND item.order_id = bill.id
      ),'[]'::jsonb));
    END;
    $function$;
  $definition$;

  REVOKE ALL ON FUNCTION public.neo_order_production_coverage(uuid) FROM PUBLIC,anon,authenticated,service_role;
  GRANT EXECUTE ON FUNCTION public.neo_order_production_coverage(uuid) TO authenticated;
END;
$restore$;

NOTIFY pgrst,'reload schema';
COMMIT;
