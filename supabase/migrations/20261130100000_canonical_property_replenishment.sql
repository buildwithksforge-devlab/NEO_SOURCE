BEGIN;

-- PHASE_01J_CANONICAL_PROPERTY_REPLENISHMENT_V1

CREATE FUNCTION public.neo_replenishment_commitments(_org uuid,_branch uuid,_item uuid,_location uuid)
RETURNS TABLE(reserved numeric,confirmed_incoming numeric,proposed_incoming numeric)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO pg_catalog,public
AS $function$
DECLARE
  base text;
  entry record;
  pending numeric;
BEGIN
  reserved:=0; confirmed_incoming:=0; proposed_incoming:=0;
  SELECT base_unit INTO STRICT base FROM public.stock_items WHERE id=_item AND organization_id=_org;
  SELECT coalesce(sum(l.quantity_reserved),0) INTO reserved FROM public.stock_levels l
  JOIN public.stock_locations s ON s.id=l.location_id AND s.organization_id=_org
    AND s.branch_id=_branch AND s.active IS TRUE
  WHERE l.organization_id=_org AND l.stock_item_id=_item AND (_location IS NULL OR s.id=_location);
  IF reserved < 0 OR reserved::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Reserved stock needs reconciliation';
  END IF;
  FOR entry IN
    SELECT l.quantity,l.received_quantity,coalesce((to_jsonb(l)->>'cancelled_quantity')::numeric,0) cancelled,
           l.unit
    FROM public.purchase_order_lines l JOIN public.purchase_orders o ON o.id=l.order_id
      AND o.organization_id=_org AND o.branch_id=_branch
    WHERE l.organization_id=_org AND l.stock_item_id=_item
      AND o.status IN ('approved','sent','acknowledged','partially-received','partially_received')
      AND (_location IS NULL OR o.deliver_to_location_id=_location)
  LOOP
    IF entry.quantity IS NULL OR entry.received_quantity IS NULL
       OR entry.quantity < 0 OR entry.received_quantity < 0 OR entry.cancelled < 0
       OR EXISTS (SELECT 1 FROM unnest(ARRAY[entry.quantity,entry.received_quantity,entry.cancelled]) n
                  WHERE n::text IN ('NaN','Infinity','-Infinity'))
    THEN RAISE EXCEPTION 'Incoming purchase order quantity needs reconciliation'; END IF;
    pending:=greatest(entry.quantity-entry.received_quantity-entry.cancelled,0);
    confirmed_incoming:=confirmed_incoming+public.inventory_convert_strict(pending,entry.unit,base);
  END LOOP;
  -- A request becomes confirmed supply through its PO. Count it once.
  FOR entry IN
    SELECT l.quantity,l.unit
    FROM public.purchase_request_lines l JOIN public.purchase_requests r ON r.id=l.request_id
      AND r.organization_id=_org AND r.branch_id=_branch
    WHERE l.organization_id=_org AND l.stock_item_id=_item
      AND r.status IN ('draft','submitted','pending','pending-approval','approved')
      AND _location IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.purchase_orders o
        WHERE o.organization_id=_org AND o.branch_id=_branch AND o.request_id=r.id
          AND o.status NOT IN ('cancelled','rejected','voided'))
  LOOP
    IF entry.quantity IS NULL OR entry.quantity < 0
       OR entry.quantity::text IN ('NaN','Infinity','-Infinity')
    THEN RAISE EXCEPTION 'Proposed purchase request quantity needs reconciliation'; END IF;
    proposed_incoming:=proposed_incoming+public.inventory_convert_strict(entry.quantity,entry.unit,base);
  END LOOP;
  RETURN NEXT;
END;
$function$;
REVOKE ALL ON FUNCTION public.neo_replenishment_commitments(uuid,uuid,uuid,uuid)
FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.neo_property_replenishment_position(
    _org uuid,
    _branch uuid,
    _item uuid,
    _location uuid
)
RETURNS TABLE (
    on_hand numeric,
    min_level numeric,
    reorder_point numeric,
    par_level numeric,
    max_level numeric,
    reorder_quantity numeric,
    suggested_quantity numeric
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO pg_catalog, public
AS $function$
BEGIN
IF EXISTS (
  SELECT 1 FROM public.stock_items i
  LEFT JOIN public.stock_branch_thresholds r ON r.organization_id=i.organization_id
    AND r.stock_item_id=i.id AND r.branch_id=_branch
  LEFT JOIN public.stock_location_thresholds lr ON lr.organization_id=i.organization_id
    AND lr.branch_id=_branch AND lr.location_id=_location AND lr.stock_item_id=i.id
  WHERE i.id=_item AND i.organization_id=_org AND _org=public.current_org_id()
    AND public.neo_branch_in_scope(_branch) IS TRUE
    AND EXISTS (
      SELECT 1 FROM unnest(ARRAY[i.min_level,i.reorder_point,i.par_level,i.max_level,i.reorder_quantity,
        r.min_level,r.reorder_point,r.par_level,r.max_level,r.reorder_quantity,
        lr.min_level,lr.reorder_point,lr.par_level,lr.max_level,lr.reorder_quantity]) v
      WHERE v < 0 OR v::text IN ('NaN','Infinity','-Infinity')
    )
) THEN
  RAISE EXCEPTION 'Invalid replenishment configuration for item % in property %',_item,_branch
    USING ERRCODE='23514';
END IF;
IF EXISTS (
  SELECT 1 FROM public.stock_levels l
  JOIN public.stock_locations s ON s.id=l.location_id AND s.organization_id=_org
    AND s.branch_id=_branch AND s.active IS TRUE
  WHERE l.organization_id=_org AND l.stock_item_id=_item
    AND (_location IS NULL OR s.id=_location)
    AND _org=public.current_org_id() AND public.neo_branch_in_scope(_branch) IS TRUE
    AND (l.quantity_on_hand < 0 OR l.quantity_on_hand::text IN ('NaN','Infinity','-Infinity'))
) THEN
  RAISE EXCEPTION 'Inventory quantity requires reconciliation for item % in property %',_item,_branch
    USING ERRCODE='23514';
END IF;
IF EXISTS (
  SELECT 1
  FROM public.stock_items i
  LEFT JOIN public.stock_branch_thresholds r ON r.organization_id=i.organization_id
    AND r.stock_item_id=i.id AND r.branch_id=_branch
  LEFT JOIN public.stock_location_thresholds lr ON lr.organization_id=i.organization_id
    AND lr.branch_id=_branch AND lr.location_id=_location AND lr.stock_item_id=i.id
  CROSS JOIN LATERAL (
    SELECT coalesce(lr.min_level,r.min_level,i.min_level,0) AS minimum,
      coalesce(lr.reorder_point,lr.min_level,r.reorder_point,r.min_level,i.reorder_point,i.min_level,0) AS threshold,
      coalesce(lr.par_level,lr.max_level,r.par_level,r.max_level,i.par_level,i.max_level) AS target,
      coalesce(lr.max_level,r.max_level,i.max_level) AS maximum
  ) c
  WHERE i.id=_item AND i.organization_id=_org AND _org=public.current_org_id()
    AND public.neo_branch_in_scope(_branch) IS TRUE AND c.threshold > 0
    AND (c.minimum > c.threshold OR c.target < c.threshold OR c.maximum < c.threshold
         OR c.target > c.maximum)
) THEN
  RAISE EXCEPTION 'Replenishment thresholds are inconsistent for item % in property %',_item,_branch
    USING ERRCODE='23514';
END IF;
RETURN QUERY
WITH position AS (
    SELECT
        i.id,
        i.active,
        lr.minimum_order_quantity,
        lr.pack_size,
        commitments.reserved,
        commitments.confirmed_incoming,
        commitments.proposed_incoming,

        coalesce(
            lr.min_level,
            r.min_level,
            i.min_level,
            0
        ) AS minimum,

        coalesce(
            lr.reorder_point,
            lr.min_level,
            r.reorder_point,
            r.min_level,
            i.reorder_point,
            i.min_level,
            0
        ) AS threshold,

        coalesce(
            lr.max_level,
            r.max_level,
            i.max_level
        ) AS maximum,

        coalesce(
            lr.par_level,
            lr.max_level,
            r.par_level,
            r.max_level,
            i.par_level,
            i.max_level
        ) AS configured_target,

        coalesce(
            lr.reorder_quantity,
            r.reorder_quantity,
            i.reorder_quantity,
            0
        ) AS fixed_quantity,

        coalesce((
            SELECT sum(l.quantity_on_hand)
            FROM public.stock_levels l
            JOIN public.stock_locations s
              ON s.id = l.location_id
             AND s.organization_id = _org
             AND s.branch_id = _branch
             AND s.active IS TRUE
            WHERE l.organization_id = _org
              AND l.stock_item_id = i.id
              AND (_location IS NULL OR s.id=_location)
        ),0) AS quantity

    FROM public.stock_items i

    LEFT JOIN public.stock_branch_thresholds r
      ON r.organization_id = _org
     AND r.branch_id = _branch
     AND r.stock_item_id = i.id
    LEFT JOIN public.stock_location_thresholds lr
      ON lr.organization_id=_org AND lr.branch_id=_branch
     AND lr.location_id=_location AND lr.stock_item_id=i.id
    CROSS JOIN LATERAL public.neo_replenishment_commitments(_org,_branch,i.id,_location) commitments

    WHERE i.id = _item
      AND i.organization_id = _org
      AND (i.branch_id IS NULL OR i.branch_id = _branch)
      AND _org = public.current_org_id()
      AND _branch IS NOT NULL
      AND (_location IS NULL OR EXISTS (
        SELECT 1 FROM public.stock_locations s WHERE s.id=_location
          AND s.organization_id=_org AND s.branch_id=_branch AND s.active IS TRUE
      ))
      AND public.neo_branch_in_scope(_branch) IS TRUE
      AND EXISTS (
          SELECT 1
          FROM public.branches b
          WHERE b.id = _branch
            AND b.organization_id = _org
      )
),
targets AS (
    SELECT *,
        CASE
            WHEN maximum IS NOT NULL
            THEN least(
                coalesce(configured_target,threshold*2),
                maximum
            )
            ELSE coalesce(configured_target,threshold*2)
        END AS target
    FROM position
),
calculation AS (
    SELECT *,
        CASE
            WHEN fixed_quantity > 0
            THEN fixed_quantity
            ELSE greatest(target-(quantity-reserved+confirmed_incoming+proposed_incoming),0)
        END AS requested
    FROM targets
)
SELECT
    quantity,
    minimum,
    threshold,
    target,
    maximum,
    fixed_quantity,

    CASE
        WHEN active IS NOT TRUE
          OR threshold <= 0
          OR quantity-reserved+confirmed_incoming+proposed_incoming > threshold
          OR EXISTS (
              SELECT 1
              FROM unnest(ARRAY[
                  quantity,
                  minimum,
                  threshold,
                  target,
                  maximum,
                  fixed_quantity,
                  requested
              ]) value
              WHERE value::text IN (
                  'NaN',
                  'Infinity',
                  '-Infinity'
              )
          )
          OR minimum < 0
          OR target < 0
          OR maximum < 0
          OR fixed_quantity < 0
        THEN 0

        WHEN maximum IS NOT NULL
        THEN greatest(
            least(
              CASE WHEN pack_size IS NOT NULL
                THEN ceil(greatest(requested,coalesce(minimum_order_quantity,0))/pack_size)*pack_size
                ELSE greatest(requested,coalesce(minimum_order_quantity,0)) END,
              maximum-(quantity-reserved+confirmed_incoming+proposed_incoming)),
            0
        )

        ELSE greatest(CASE WHEN pack_size IS NOT NULL
          THEN ceil(greatest(requested,coalesce(minimum_order_quantity,0))/pack_size)*pack_size
          ELSE greatest(requested,coalesce(minimum_order_quantity,0)) END,0)
    END

FROM calculation;
END;

$function$;

REVOKE ALL ON FUNCTION
public.neo_property_replenishment_position(uuid,uuid,uuid,uuid)
FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.neo_property_replenishment_position(_org uuid,_branch uuid,_item uuid)
RETURNS TABLE(on_hand numeric,min_level numeric,reorder_point numeric,par_level numeric,
              max_level numeric,reorder_quantity numeric,suggested_quantity numeric)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO pg_catalog,public
AS $function$
  SELECT * FROM public.neo_property_replenishment_position(_org,_branch,_item,NULL);
$function$;
REVOKE ALL ON FUNCTION public.neo_property_replenishment_position(uuid,uuid,uuid)
FROM PUBLIC,anon,authenticated;


-- Preserve the existing recommendation lifecycle.
-- Replace only its calculation with the shared implementation.

CREATE OR REPLACE FUNCTION public.neo_evaluate_low_stock(
    _org uuid,
    _branch uuid,
    _item uuid,
    _source text,
    _source_record uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $function$
DECLARE
    p record;
    recommendation uuid;
BEGIN

    IF _org IS DISTINCT FROM public.current_org_id()
       OR _branch IS NULL
       OR public.neo_branch_in_scope(_branch) IS NOT TRUE
    THEN
        RETURN NULL;
    END IF;

    SELECT * INTO p
    FROM public.neo_property_replenishment_position(
        _org,_branch,_item
    );

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF coalesce(p.suggested_quantity,0) <= 0
    THEN
        UPDATE public.stock_replenishment_recommendations
        SET status = 'dismissed',
            on_hand = CASE
                WHEN p.on_hand::text IN (
                    'NaN','Infinity','-Infinity'
                )
                THEN 0
                ELSE p.on_hand
            END,
            updated_at = now()
        WHERE organization_id = _org
          AND stock_item_id = _item
          AND branch_id = _branch
          AND status = 'recommended';

        RETURN NULL;
    END IF;

    INSERT INTO public.stock_replenishment_recommendations (
        organization_id,
        branch_id,
        stock_item_id,
        on_hand,
        threshold,
        recommended_quantity,
        source,
        source_record_id
    )
    VALUES (
        _org,
        _branch,
        _item,
        p.on_hand,
        p.reorder_point,
        p.suggested_quantity,
        coalesce(_source,'consumption'),
        _source_record
    )
    ON CONFLICT (
        organization_id,
        stock_item_id,
        (coalesce(
            branch_id,
            '00000000-0000-0000-0000-000000000000'::uuid
        ))
    )
    WHERE status = 'recommended'
    DO UPDATE SET
        on_hand = EXCLUDED.on_hand,
        threshold = EXCLUDED.threshold,
        recommended_quantity = EXCLUDED.recommended_quantity,
        source = EXCLUDED.source,
        source_record_id = EXCLUDED.source_record_id,
        updated_at = now()
    RETURNING id INTO recommendation;

    RETURN recommendation;

END;
$function$;


-- Existing public RPC signature retained.
-- A property is resolved only when the user's authorized
-- property list contains exactly one matching property.
-- Ambiguous multi-property calls fail closed.

CREATE OR REPLACE FUNCTION public.inventory_reorder_suggestions()
RETURNS TABLE(
    id uuid,
    name text,
    base_unit text,
    on_hand numeric,
    min_level numeric,
    suggested_quantity numeric,
    average_cost numeric,
    preferred_supplier_id uuid,
    supplier_name text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $function$

WITH permitted_property AS (
    SELECT b.id
    FROM public.branches b
    WHERE b.organization_id = public.current_org_id()
      AND (public.current_branch_ids() IS NULL OR b.id = ANY(public.current_branch_ids()))
      AND public.neo_branch_in_scope(b.id) IS TRUE
),
single_property AS (
    SELECT id
    FROM permitted_property
    WHERE (SELECT count(*) FROM permitted_property) = 1
)
SELECT
    i.id,
    i.name,
    i.base_unit,
    p.on_hand,
    p.min_level,
    p.suggested_quantity,
    i.average_cost,
    i.preferred_supplier_id,
    s.name

FROM single_property b

JOIN public.stock_items i
  ON i.organization_id = public.current_org_id()

CROSS JOIN LATERAL
    public.neo_property_replenishment_position(
        i.organization_id,b.id,i.id
    ) p

LEFT JOIN public.suppliers s
  ON s.id = i.preferred_supplier_id
 AND s.organization_id = i.organization_id

WHERE public.can_read_stock() IS TRUE
  AND p.suggested_quantity > 0

ORDER BY
    p.on_hand / nullif(p.reorder_point,0),
    i.name;

$function$;

REVOKE ALL ON FUNCTION
public.inventory_reorder_suggestions()
FROM PUBLIC,anon;

GRANT EXECUTE ON FUNCTION
public.inventory_reorder_suggestions()
TO authenticated;


-- Extended property-specific dashboard contract.

CREATE OR REPLACE FUNCTION public.neo_property_reorder_suggestions(
    _branch uuid
)
RETURNS TABLE(
    id uuid,
    branch_id uuid,
    name text,
    base_unit text,
    on_hand numeric,
    min_level numeric,
    reorder_point numeric,
    par_level numeric,
    max_level numeric,
    reorder_quantity numeric,
    suggested_quantity numeric,
    average_cost numeric,
    preferred_supplier_id uuid,
    supplier_name text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $function$

SELECT
    i.id,
    _branch,
    i.name,
    i.base_unit,
    p.on_hand,
    p.min_level,
    p.reorder_point,
    p.par_level,
    p.max_level,
    p.reorder_quantity,
    p.suggested_quantity,
    i.average_cost,
    i.preferred_supplier_id,
    s.name

FROM public.stock_items i

CROSS JOIN LATERAL
    public.neo_property_replenishment_position(
        i.organization_id,_branch,i.id
    ) p

LEFT JOIN public.suppliers s
  ON s.id = i.preferred_supplier_id
 AND s.organization_id = i.organization_id

WHERE i.organization_id = public.current_org_id()
  AND _branch IS NOT NULL
  AND public.neo_branch_in_scope(_branch) IS TRUE
  AND public.can_read_stock()
  AND p.suggested_quantity > 0

ORDER BY
    p.on_hand / nullif(p.reorder_point,0),
    i.name;

$function$;

REVOKE ALL ON FUNCTION
public.neo_property_reorder_suggestions(uuid)
FROM PUBLIC,anon;

GRANT EXECUTE ON FUNCTION
public.neo_property_reorder_suggestions(uuid)
TO authenticated;

CREATE FUNCTION public.neo_location_reorder_suggestions(_branch uuid,_location uuid)
RETURNS TABLE (
  id uuid,branch_id uuid,location_id uuid,name text,base_unit text,on_hand numeric,
  min_level numeric,reorder_point numeric,par_level numeric,max_level numeric,
  reorder_quantity numeric,suggested_quantity numeric,replenishment_policy text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public
AS $function$
  SELECT i.id,_branch,s.id,i.name,i.base_unit,p.on_hand,p.min_level,p.reorder_point,
         p.par_level,p.max_level,p.reorder_quantity,p.suggested_quantity,
         CASE WHEN s.is_main IS TRUE THEN 'purchase-request' ELSE 'internal-requisition' END
  FROM public.stock_locations s
  JOIN public.stock_items i ON i.organization_id=s.organization_id
    AND (i.branch_id IS NULL OR i.branch_id=s.branch_id)
  CROSS JOIN LATERAL public.neo_property_replenishment_position(i.organization_id,s.branch_id,i.id,s.id) p
  WHERE s.id=_location AND s.branch_id=_branch AND s.organization_id=public.current_org_id()
    AND s.active IS TRUE AND public.can_read_stock() IS TRUE
    AND public.neo_branch_in_scope(s.branch_id) IS TRUE
    AND p.suggested_quantity > 0
  ORDER BY i.name;
$function$;
REVOKE ALL ON FUNCTION public.neo_location_reorder_suggestions(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.neo_location_reorder_suggestions(uuid,uuid) TO authenticated;

-- Retain the canonical request writer and its approval lifecycle. Validate
DO $scan_guard$
DECLARE
  definition text;
  start_at integer;
  end_at integer;
  old_query text;
BEGIN
  IF to_regprocedure('public.neo_stores_low_stock_scan(uuid)') IS NULL THEN RETURN; END IF;
  definition:=pg_get_functiondef('public.neo_stores_low_stock_scan(uuid)'::regprocedure);
  start_at:=strpos(definition,'  FOR _row IN');
  end_at:=strpos(substring(definition FROM start_at),'  LOOP');
  IF start_at=0 OR end_at=0 OR strpos(definition,'COALESCE(sum(sl.quantity_on_hand),0)')=0 THEN
    RAISE EXCEPTION 'Low stock scanner baseline changed';
  END IF;
  old_query:=substring(definition FROM start_at FOR end_at-1);
  definition:=replace(definition,old_query,$replacement$
  FOR _row IN
    SELECT s.id,s.name,s.min_level,s.reorder_quantity,s.on_hand,b.id AS branch_id
    FROM public.branches b
    CROSS JOIN LATERAL public.neo_property_reorder_suggestions(b.id) s
    WHERE b.organization_id=_org AND (_branch IS NULL OR b.id=_branch)
      AND public.neo_branch_in_scope(b.id) IS TRUE
$replacement$);
  definition:=replace(definition,'''lowstock:''||_row.id::text',
    '''lowstock:''||_row.branch_id::text||'':''||_row.id::text');
  EXECUTE definition;
END;
$scan_guard$;

-- Retain the canonical request writer and its approval lifecycle. Validate
-- fresh recommendation evidence while holding the stock item lock.
DO $request_guard$
DECLARE
  definition text := pg_get_functiondef(
    'public.neo_purchase_request_from_reorder(uuid,uuid,numeric,text,text,text,numeric,text)'::regprocedure);
  anchor text := 'v_ref := ''reorder:'' || _branch::text || '':'' || _stock_item::text;';
BEGIN
  IF length(definition)-length(replace(definition,anchor,'')) <> length(anchor) THEN
    RAISE EXCEPTION 'Reorder purchase request baseline changed';
  END IF;
  definition := replace(definition,anchor,$replacement$
  IF public.neo_branch_in_scope(_branch) IS NOT TRUE
     OR _quantity IS NULL OR _quantity <= 0
     OR _quantity::text IN ('NaN','Infinity','-Infinity')
     OR _estimated_unit_price IS NULL OR _estimated_unit_price < 0
     OR _estimated_unit_price::text IN ('NaN','Infinity','-Infinity')
  THEN
    RAISE EXCEPTION 'Invalid replenishment property, quantity or price' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM public.stock_items i WHERE i.id=_stock_item
    AND i.organization_id=v_org AND i.active IS TRUE
    AND (i.branch_id IS NULL OR i.branch_id=_branch)
    AND i.base_unit=_unit FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Replenishment item or unit does not belong to this property' USING ERRCODE='23514';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_org::text||':reorder-request:'||_branch::text||':'||_stock_item::text,0));
  IF NOT EXISTS (
    SELECT 1 FROM public.purchase_requests pr
    JOIN public.purchase_request_lines l ON l.request_id=pr.id AND l.organization_id=v_org
    WHERE pr.organization_id=v_org AND pr.branch_id=_branch
      AND l.stock_item_id=_stock_item AND pr.status IN ('draft','submitted','pending','pending-approval')
  ) AND NOT EXISTS (
    SELECT 1 FROM public.neo_property_replenishment_position(v_org,_branch,_stock_item) p
    WHERE p.suggested_quantity > 0 AND _quantity <= p.suggested_quantity
  ) THEN
    RAISE EXCEPTION 'Stock position changed. Refresh the replenishment recommendation' USING ERRCODE='23514';
  END IF;
  v_ref := 'reorder:' || _branch::text || ':' || _stock_item::text;
$replacement$);
  EXECUTE definition;
END;
$request_guard$;

COMMIT;
