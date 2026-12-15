-- Read-only reconciliation for the known 4 L vanilla ice cream opening movement.
-- Confirms whether later stock actions or a Finance journal must also be corrected.
WITH target AS (
  SELECT
    'c10e5d20-dc04-4959-9db4-4c2afb9d2f8c'::uuid AS organization_id,
    'c6169bc5-2123-4f2e-a660-c2aa81b83df2'::uuid AS branch_id,
    'dc5b9b41-4ffe-4552-a714-234bbc198305'::uuid AS stock_item_id,
    '01e477b5-cf4c-4854-b3ce-1bf36fb55498'::uuid AS opening_movement_id,
    '82b2b8ab-620d-4927-bc1a-96702c6d14a9'::uuid AS batch_id
), movements AS (
  SELECT m.* FROM public.stock_movements m JOIN target t
    ON m.organization_id=t.organization_id AND m.stock_item_id=t.stock_item_id
)
SELECT jsonb_build_object(
  'movements', COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.created_at) FROM movements m), '[]'::jsonb),
  'batches', COALESCE((SELECT jsonb_agg(to_jsonb(b) ORDER BY b.created_at) FROM public.stock_batches b
    JOIN target t ON b.id=t.batch_id AND b.organization_id=t.organization_id), '[]'::jsonb),
  'source_journals', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'journal', to_jsonb(j),
      'lines', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'account_code', coa.code, 'account_name', coa.name, 'debit', l.debit, 'credit', l.credit,
        'description', l.description
      ) ORDER BY l.line_number) FROM public.journal_entry_lines l
        JOIN public.chart_of_accounts coa ON coa.id=l.account_id
        WHERE l.journal_id=j.id), '[]'::jsonb)
    ) ORDER BY j.created_at)
    FROM public.journal_entries j JOIN target t
      ON j.organization_id=t.organization_id
     AND j.source_document_id=t.opening_movement_id
     AND j.source_document_type='stock_movement:accrual'), '[]'::jsonb),
  'item', (SELECT to_jsonb(i) FROM public.stock_items i JOIN target t
    ON i.id=t.stock_item_id AND i.organization_id=t.organization_id),
  'levels', COALESCE((SELECT jsonb_agg(to_jsonb(sl) ORDER BY sl.location_id) FROM public.stock_levels sl JOIN target t
    ON sl.stock_item_id=t.stock_item_id AND sl.organization_id=t.organization_id), '[]'::jsonb)
) AS reconciliation_evidence;
