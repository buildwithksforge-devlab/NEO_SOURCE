-- Read-only reconciliation for the two Mawimbi opening-stock imports.
-- Run in the managed SQL editor with the normal read-only inspection access.
-- No live stock, import rows, or journal records are changed.

WITH requested(reference) AS (
  VALUES ('IMP-261215-3UUF'::text), ('IMP-261215-3PFQ'::text)
)
SELECT
  b.reference,
  b.id AS batch_id,
  b.data_type,
  b.stage,
  b.row_count,
  b.imported_rows,
  b.failed_rows,
  count(r.id) AS rows_found,
  count(r.id) FILTER (WHERE r.imported_at IS NOT NULL) AS rows_posted,
  count(r.id) FILTER (WHERE r.status = 'failed' AND r.imported_at IS NULL) AS rows_failed,
  count(r.id) FILTER (WHERE r.imported_at IS NULL AND r.action = 'create'
                       AND coalesce(r.status, '') <> 'failed') AS rows_still_pending
FROM requested q
LEFT JOIN public.data_migration_batches b ON b.reference = q.reference
LEFT JOIN public.data_migration_rows r ON r.batch_id = b.id AND r.organization_id = b.organization_id
GROUP BY b.reference, b.id, b.data_type, b.stage, b.row_count, b.imported_rows, b.failed_rows
ORDER BY b.reference;

-- Original row IDs, submitted and normalized values, plus the exact recorded
-- rejection. Do not rebuild the workbook until this result is reconciled.
SELECT
  b.reference,
  r.id AS original_row_id,
  r.row_number,
  r.status,
  r.severity,
  r.action,
  r.imported_at,
  r.imported_record_id,
  r.error_message,
  r.errors,
  r.raw_values,
  r.normalized_values
FROM public.data_migration_batches b
JOIN public.data_migration_rows r
  ON r.batch_id = b.id AND r.organization_id = b.organization_id
WHERE b.reference IN ('IMP-261215-3UUF', 'IMP-261215-3PFQ')
ORDER BY b.reference, r.row_number;

-- Compare imported movement IDs and current store balances. Movements are
-- grouped by the exact source batch reference, not by item name or guesswork.
SELECT
  b.reference,
  m.id AS movement_id,
  m.branch_id,
  m.stock_item_id,
  i.sku,
  i.name AS item_name,
  m.location_id AS store_id,
  l.name AS store_name,
  m.quantity AS ledger_quantity,
  m.unit AS ledger_unit,
  m.unit_cost,
  m.value AS ledger_value,
  m.batch_id,
  m.reference_type,
  m.reference_id,
  m.idempotency_key,
  sl.quantity_on_hand AS current_store_balance,
  i.base_unit
FROM public.data_migration_batches b
JOIN public.stock_movements m
  ON m.organization_id = b.organization_id
 AND m.reference_type = 'onboarding-opening-stock'
 AND m.reference_id = b.id
LEFT JOIN public.stock_items i ON i.id = m.stock_item_id AND i.organization_id = m.organization_id
LEFT JOIN public.stock_locations l ON l.id = m.location_id AND l.organization_id = m.organization_id
LEFT JOIN public.stock_levels sl
  ON sl.organization_id = m.organization_id
 AND sl.stock_item_id = m.stock_item_id
 AND sl.location_id = m.location_id
WHERE b.reference IN ('IMP-261215-3UUF', 'IMP-261215-3PFQ')
ORDER BY b.reference, l.name, i.name, m.created_at, m.id;
