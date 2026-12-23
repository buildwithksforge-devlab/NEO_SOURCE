import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
const migration = await readFile(
  new URL(
    "../supabase/migrations/20261222140000_front_office_corporate_credit_approval_integrity.sql",
    import.meta.url,
  ),
  "utf8",
);

await db.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
  CREATE TABLE public.corporate_accounts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL,
    legal_name text NOT NULL DEFAULT 'Example Hotel',
    account_status text NOT NULL DEFAULT 'active', created_by uuid
  );
  CREATE TABLE public.corporate_credit_settings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL,
    corporate_account_id uuid NOT NULL UNIQUE REFERENCES public.corporate_accounts(id),
    credit_status text NOT NULL DEFAULT 'active', credit_limit numeric NOT NULL DEFAULT 0,
    payment_terms_days integer NOT NULL DEFAULT 30, approved_by uuid, approved_at timestamptz,
    created_by uuid,
    last_approval_request_id uuid, suspension_reason text NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE public.approval_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL,
    branch_id uuid, approval_type text NOT NULL, source_module text, source_record_id uuid, requester_id uuid,
    approver_id uuid, amount numeric, reason text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'pending_approval',
    execution_status text NOT NULL DEFAULT 'not_started', execution_error text NOT NULL DEFAULT '',
    executed_at timestamptz, completed_at timestamptz
  );
  CREATE TABLE public.purchase_requests (
    approval_request_id uuid, status text, approved_by uuid, approved_at timestamptz
  );
  CREATE TABLE public.pos_orders (id uuid PRIMARY KEY, status text);
  CREATE TABLE public.approval_execution_failures (
    organization_id uuid, request_id uuid, source_module text, source_record_id uuid, error_message text
  );
  CREATE TABLE public.refunds (
    id uuid PRIMARY KEY, approval_request_id uuid, status text, approved_by uuid,
    processed_at timestamptz, updated_at timestamptz
  );
  CREATE TABLE public.pos_refund_requests(id uuid PRIMARY KEY, status text);
  CREATE TABLE public.pos_shifts (
    review_approval_request_id uuid, organization_id uuid, branch_id uuid, cashier_id uuid,
    status text, variance numeric, variance_reason text, reviewed_by uuid,
    reviewed_at timestamptz, updated_at timestamptz
  );
  CREATE TABLE public.approval_side_effects(action text, record_id uuid);
  CREATE FUNCTION public.neo_mpesa_receipt_review_execute(uuid) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO public.approval_side_effects VALUES ('mpesa-review', $1); END $$;
  CREATE FUNCTION public.neo_finance_post_refund(text, uuid, boolean) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO public.approval_side_effects VALUES ('folio-refund-post', $2); END $$;
  CREATE FUNCTION public.neo_pos_refund_decide(uuid, boolean, text) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO public.approval_side_effects VALUES ('pos-refund-decision', $1); END $$;
  CREATE FUNCTION public.current_org_id() RETURNS uuid LANGUAGE sql AS
    $$ SELECT '00000000-0000-0000-0000-000000000001'::uuid $$;
  CREATE FUNCTION public.corp_credit_check(uuid,uuid,uuid,numeric) RETURNS jsonb
    LANGUAGE sql STABLE AS $$ SELECT '{"allowed":true,"reasons":[]}'::jsonb $$;
  INSERT INTO public.corporate_accounts(organization_id)
    VALUES ('00000000-0000-0000-0000-000000000001');
`);

try {
  await db.exec(migration);
  await db.exec(migration);
} catch (error) {
  console.error("Migration failed:", error?.message ?? String(error));
  console.error("Database detail:", error?.cause?.message ?? error?.details ?? "unavailable");
  await db.close();
  process.exitCode = 1;
  process.exit();
}

const legacy = await db.query(`
  SELECT s.credit_status, s.credit_limit
  FROM public.corporate_credit_settings s
  JOIN public.corporate_accounts a ON a.id = s.corporate_account_id
  LIMIT 1
`);
assert.deepEqual(legacy.rows[0], { credit_status: "pending", credit_limit: "0" });

const accountResult = await db.query(
  "INSERT INTO public.corporate_accounts(organization_id) VALUES ($1) RETURNING id",
  ["00000000-0000-0000-0000-000000000001"],
);
const accountId = accountResult.rows[0].id;
const requestResult = await db.query(
  `INSERT INTO public.approval_requests
    (organization_id, approval_type, source_module, source_record_id, requester_id,
     approver_id, amount, reason, notes, status, execution_payload)
   VALUES ($1, 'credit-account', 'credit-account', $2, $3, $4, 75000,
     'Credit limit request for Example Hotel',
     'Requested limit 75000, payment terms 45 days.',
     'approved_pending_execution', '{"payment_terms_days":45}'::jsonb)
   RETURNING id`,
  [
    "00000000-0000-0000-0000-000000000001",
    accountId,
    "00000000-0000-0000-0000-000000000002",
    "00000000-0000-0000-0000-000000000003",
  ],
);
const requestId = requestResult.rows[0].id;
const executed = await db.query("SELECT public.neo_approval_execute($1) AS result", [requestId]);
assert.equal(executed.rows[0].result.ok, true);
assert.equal(executed.rows[0].result.executed, true);

const approved = await db.query(
  `SELECT credit_status, credit_limit, payment_terms_days, approved_by, last_approval_request_id
   FROM public.corporate_credit_settings WHERE corporate_account_id = $1`,
  [accountId],
);
assert.deepEqual(approved.rows[0], {
  credit_status: "approved",
  credit_limit: "75000",
  payment_terms_days: 45,
  approved_by: "00000000-0000-0000-0000-000000000003",
  last_approval_request_id: requestId,
});

const finalized = await db.query(
  "SELECT status, execution_status FROM public.approval_requests WHERE id = $1",
  [requestId],
);
assert.deepEqual(finalized.rows[0], { status: "completed", execution_status: "succeeded" });
const replay = await db.query("SELECT public.neo_approval_execute($1) AS result", [requestId]);
assert.equal(replay.rows[0].result.idempotent, true);
await db.query("SELECT public.corp_assert_credit($1, NULL, NULL, 1)", [accountId]);

const manualAccount = await db.query(
  "INSERT INTO public.corporate_accounts(organization_id) VALUES ($1) RETURNING id",
  ["00000000-0000-0000-0000-000000000001"],
);
await assert.rejects(
  db.query(
    "UPDATE public.corporate_credit_settings SET credit_status = 'approved' WHERE corporate_account_id = $1",
    [manualAccount.rows[0].id],
  ),
  /only be activated by the authorised approval workflow/,
);

const selfApproval = await db.query(
  "INSERT INTO public.corporate_accounts(organization_id) VALUES ($1) RETURNING id",
  ["00000000-0000-0000-0000-000000000001"],
);
const selfApprovalRequest = await db.query(
  `INSERT INTO public.approval_requests
    (organization_id, approval_type, source_module, source_record_id, requester_id,
     approver_id, amount, status)
   VALUES ($1, 'credit-account', 'credit-account', $2, $3, $3, 75000,
     'approved_pending_execution')
   RETURNING id`,
  [
    "00000000-0000-0000-0000-000000000001",
    selfApproval.rows[0].id,
    "00000000-0000-0000-0000-000000000004",
  ],
);
const refusedSelfApproval = await db.query("SELECT public.neo_approval_execute($1) AS result", [
  selfApprovalRequest.rows[0].id,
]);
assert.equal(refusedSelfApproval.rows[0].result.ok, false);
const stillPending = await db.query(
  "SELECT credit_status FROM public.corporate_credit_settings WHERE corporate_account_id = $1",
  [selfApproval.rows[0].id],
);
assert.equal(stillPending.rows[0].credit_status, "pending");

// The new credit branch must not replace existing approval execution paths.
const mpesaRequest = await db.query(`
  INSERT INTO public.approval_requests
    (organization_id, approval_type, approver_id, status)
  VALUES ('00000000-0000-0000-0000-000000000001', 'mpesa-receipt-review',
    '00000000-0000-0000-0000-000000000003', 'approved_pending_execution') RETURNING id
`);
const mpesaExecution = await db.query("SELECT public.neo_approval_execute($1) AS result", [
  mpesaRequest.rows[0].id,
]);
assert.equal(mpesaExecution.rows[0].result.executed, true);

const folioRefundRequest = await db.query(`
  INSERT INTO public.approval_requests
    (organization_id, approval_type, approver_id, status)
  VALUES ('00000000-0000-0000-0000-000000000001', 'refund',
    '00000000-0000-0000-0000-000000000003', 'approved_pending_execution') RETURNING id
`);
const folioRefundId = "00000000-0000-0000-0000-000000000010";
await db.query(
  `INSERT INTO public.refunds(id, approval_request_id, status) VALUES ($1, $2, 'pending')`,
  [folioRefundId, folioRefundRequest.rows[0].id],
);
const folioRefundExecution = await db.query("SELECT public.neo_approval_execute($1) AS result", [
  folioRefundRequest.rows[0].id,
]);
assert.equal(folioRefundExecution.rows[0].result.executed, true);

const posRefundId = "00000000-0000-0000-0000-000000000011";
const posRefundRequest = await db.query(
  `
  INSERT INTO public.approval_requests
    (organization_id, approval_type, source_module, source_record_id, approver_id, status)
  VALUES ('00000000-0000-0000-0000-000000000001', 'refund', 'pos', $1,
    '00000000-0000-0000-0000-000000000003', 'approved_pending_execution') RETURNING id
`,
  [posRefundId],
);
await db.query("INSERT INTO public.pos_refund_requests(id, status) VALUES ($1, 'pending')", [
  posRefundId,
]);
const posRefundExecution = await db.query("SELECT public.neo_approval_execute($1) AS result", [
  posRefundRequest.rows[0].id,
]);
assert.equal(posRefundExecution.rows[0].result.executed, true);

const varianceRequest = await db.query(`
  INSERT INTO public.approval_requests
    (organization_id, branch_id, approval_type, requester_id, approver_id, amount, status)
  VALUES ('00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000020', 'cash-variance',
    '00000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000003', 10, 'approved_pending_execution') RETURNING id
`);
await db.query(
  `
  INSERT INTO public.pos_shifts
    (review_approval_request_id, organization_id, branch_id, cashier_id, status, variance, variance_reason)
  VALUES ($1, '00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000020', '00000000-0000-0000-0000-000000000002',
    'variance-review', 10, 'Counted cash differs')
`,
  [varianceRequest.rows[0].id],
);
const varianceExecution = await db.query("SELECT public.neo_approval_execute($1) AS result", [
  varianceRequest.rows[0].id,
]);
assert.equal(varianceExecution.rows[0].result.executed, true);
const varianceClosed = await db.query(
  "SELECT status FROM public.pos_shifts WHERE review_approval_request_id = $1",
  [varianceRequest.rows[0].id],
);
assert.equal(varianceClosed.rows[0].status, "closed");

await db.close();
console.log(
  "Front Office corporate credit migration passed: pending defaults, final approval execution, self-approval refusal, direct-activation guard, replay safety, M-Pesa, folio/POS refunds and independent cashier variance.",
);
