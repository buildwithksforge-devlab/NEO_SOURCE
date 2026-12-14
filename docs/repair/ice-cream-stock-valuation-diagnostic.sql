-- Read-only diagnosis: do not change stock values from this query alone.
-- Run in the managed SQL editor. It reports every matching ice-cream item,
-- its unit setup, current valuation, store balances and its latest receipt/opening movements.
WITH candidates AS (
  SELECT
    i.id AS stock_item_id,
    i.organization_id,
    i.branch_id,
    i.name,
    i.sku,
    i.base_unit,
    i.purchase_unit,
    i.purchase_to_base,
    i.average_cost,
    i.last_cost,
    COALESCE(SUM(GREATEST(l.quantity_on_hand, 0)), 0) AS on_hand_base_units,
    COALESCE(SUM(GREATEST(l.quantity_on_hand, 0) * COALESCE(i.average_cost, 0)), 0) AS current_stock_value,
    CASE WHEN i.purchase_to_base > 0 THEN i.average_cost / i.purchase_to_base END AS candidate_cost_if_current_cost_is_per_purchase_unit,
    CASE WHEN i.purchase_to_base > 0 THEN
      COALESCE(SUM(GREATEST(l.quantity_on_hand, 0)), 0) * (i.average_cost / i.purchase_to_base)
    END AS candidate_value_if_cost_is_per_purchase_unit
  FROM public.stock_items i
  LEFT JOIN public.stock_levels l ON l.stock_item_id = i.id AND l.organization_id = i.organization_id
  WHERE i.name ILIKE '%ice cream%' OR COALESCE(i.sku, '') ILIKE '%ice cream%'
  GROUP BY i.id
)
SELECT
  c.*,
  COALESCE((
    SELECT jsonb_agg(to_jsonb(m) ORDER BY m.created_at DESC)
    FROM (
      SELECT sm.* FROM public.stock_movements sm
      WHERE sm.stock_item_id = c.stock_item_id
        AND sm.organization_id = c.organization_id
        AND sm.movement_type IN ('receipt', 'opening')
      ORDER BY sm.created_at DESC
      LIMIT 20
    ) m
  ), '[]'::jsonb) AS latest_receipt_and_opening_movements,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'location_id', sl.location_id,
      'location', to_jsonb(loc)->>'name',
      'quantity_on_hand', sl.quantity_on_hand,
      'opening_balance', sl.opening_balance,
      'stock_value', sl.quantity_on_hand * COALESCE(c.average_cost, 0)
    ) ORDER BY sl.location_id)
    FROM public.stock_levels sl
    LEFT JOIN public.stock_locations loc ON loc.id = sl.location_id
    WHERE sl.stock_item_id = c.stock_item_id AND sl.organization_id = c.organization_id
  ), '[]'::jsonb) AS store_balances
FROM candidates c
ORDER BY c.name, c.organization_id, c.branch_id;
