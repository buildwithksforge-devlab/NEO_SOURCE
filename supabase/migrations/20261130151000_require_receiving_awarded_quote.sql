-- Require the quotation that backed the purchase order before receiving stock.
-- Quotation validity is checked when the order is raised. Delivery can happen later.
CREATE FUNCTION public.neo_receiving_order_has_awarded_quote(
  _order uuid, _organization uuid, _branch uuid
)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.purchase_orders po
    JOIN public.supplier_quotations q ON q.id = po.quotation_id
      AND q.organization_id = po.organization_id
      AND q.branch_id = po.branch_id
      AND q.request_id = po.request_id
      AND q.supplier_id = po.supplier_id
      AND q.currency = po.currency
    WHERE po.id = _order AND po.organization_id = _organization AND po.branch_id = _branch
      AND q.selected IS TRUE AND q.status = 'selected'
      AND EXISTS (
        SELECT 1 FROM public.supplier_quotation_lines ql
        WHERE ql.quotation_id = q.id AND ql.organization_id = q.organization_id
      )
  );
$$;

CREATE FUNCTION public.neo_require_receiving_awarded_quote()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_order uuid;
BEGIN
  IF TG_TABLE_NAME = 'neo_blind_receiving_counts' THEN
    v_order := NEW.purchase_order_id;
  ELSE
    IF TG_OP = 'UPDATE' THEN
      IF NEW.order_id IS NOT DISTINCT FROM OLD.order_id
        AND NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id
        AND NEW.branch_id IS NOT DISTINCT FROM OLD.branch_id
        AND (NEW.status IS DISTINCT FROM 'posted' OR OLD.status IS NOT DISTINCT FROM 'posted') THEN
        RETURN NEW;
      END IF;
    END IF;
    v_order := NEW.order_id;
  END IF;

  IF NOT public.neo_receiving_order_has_awarded_quote(v_order, NEW.organization_id, NEW.branch_id) THEN
    RAISE EXCEPTION 'Goods receiving requires a purchase order backed by a selected supplier quotation'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.neo_receiving_order_has_awarded_quote(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.neo_require_receiving_awarded_quote()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER neo_blind_receiving_awarded_quote
  BEFORE INSERT OR UPDATE OF purchase_order_id, organization_id, branch_id
  ON public.neo_blind_receiving_counts
  FOR EACH ROW EXECUTE FUNCTION public.neo_require_receiving_awarded_quote();

CREATE TRIGGER neo_goods_receipt_awarded_quote
  BEFORE INSERT OR UPDATE OF order_id, organization_id, branch_id, status
  ON public.goods_receipts
  FOR EACH ROW EXECUTE FUNCTION public.neo_require_receiving_awarded_quote();

CREATE OR REPLACE FUNCTION public.neo_blind_receiving_orders()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_org uuid;
    v_result jsonb;
BEGIN
    -- Identify the authenticated user's organization.
    v_org := public.current_org_id();

    IF auth.uid() IS NULL OR v_org IS NULL THEN
        RAISE EXCEPTION 'Authentication and organization required'
            USING ERRCODE = '42501';
    END IF;

    -- Only authorized receiving personnel may access this endpoint.
    IF NOT (
        public.has_permission('procurement', 'receiving.create')
        OR public.has_permission('procurement', 'receiving.manage')
        OR public.is_org_admin()
    ) THEN
        RAISE EXCEPTION 'Not authorized to access blind receiving'
            USING ERRCODE = '42501';
    END IF;

    -- Return only information needed to identify and count a delivery.
    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', po.id,
                'order_number', po.order_number,
                'supplier_name', s.name,
                'branch_id', po.branch_id,
                'deliver_to_location_id', po.deliver_to_location_id,
                'has_selected_quotation', public.neo_receiving_order_has_awarded_quote(
                    po.id, po.organization_id, po.branch_id
                ),
                'items', (
                    SELECT COALESCE(
                        jsonb_agg(
                            jsonb_build_object(
                                'id', pol.id,
                                'stock_item_id', pol.stock_item_id,
                                'name', COALESCE(
                                    si.name,
                                    pol.description,
                                    'Unidentified item'
                                ),
                                'unit', pol.unit
                            )
                            ORDER BY pol.id
                        ),
                        '[]'::jsonb
                    )
                    FROM public.purchase_order_lines pol
                    LEFT JOIN public.stock_items si
                        ON si.id = pol.stock_item_id
                       AND si.organization_id = v_org
                    WHERE pol.order_id = po.id
                )
            )
            ORDER BY po.created_at DESC
        ),
        '[]'::jsonb
    )
    INTO v_result
    FROM public.purchase_orders po
    LEFT JOIN public.suppliers s
        ON s.id = po.supplier_id
       AND s.organization_id = v_org
    WHERE po.organization_id = v_org
      AND public.neo_branch_in_scope(po.branch_id)
      AND po.status IN (
          'approved',
          'pending-delivery',
          'sent',
          'partially-received',
          'partially_received'
      )
      AND EXISTS (
          SELECT 1
          FROM public.purchase_order_lines pol
          WHERE pol.order_id = po.id
            AND COALESCE(pol.quantity, 0)
                - COALESCE(pol.cancelled_quantity, 0)
                - COALESCE(pol.received_quantity, 0) > 0
      );

    RETURN v_result;
END;
$function$;
