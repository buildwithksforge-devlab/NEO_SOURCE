import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it, vi } from "vitest";
import { Recorder } from "@/lib/simulation/harness.server";
import { suiteFinanceControls } from "@/lib/simulation/suites-extended.server";
import { suiteRestaurantKitchen, type SuiteContext } from "@/lib/simulation/suites.server";
import { runWorkflowBurst, workflowBurstEnabled, workflowBurstTimeoutMs } from "./fixtures/workflow-burst";

const receiptIds = {
  linkedCollectionShiftId: "till",
  linkedPosReceiptId: "pos",
  routedPaymentId: "folio",
  linkedEventReceiptId: "event",
};

describe("Simulation mixed bill settlement", () => {
  it.each(["complete", "duplicate stock", "hidden journal", "missing cost journal"])("checks %s evidence on the same bill", async (scenario) => {
    const recorder = new Recorder();
    const run = recorder.run.bind(recorder);
    vi.spyOn(recorder, "run").mockImplementation(async (...args) =>
      args[2] === "order.cash_reconciled" ? run(...args) : undefined as never);

    let paid = false;
    const receipt = { status: "confirmed", request_id: "request", payment_id: "payment", receipt_number: "receipt" };
    const journal = { id: "journal", journal_number: "J-01", source_document_id: "bill", source_document_type: "pos_order:revenue", total_debit: 1750, total_credit: 1750 };
    const stock = [
      { id: "k-movement", reference_id: "food", stock_item_id: "chicken", location_id: "k-store", quantity: -0.25 },
      { id: "b-movement", reference_id: "beer", stock_item_id: "bottle", location_id: "b-store", quantity: -1 },
      { id: "c-movement", reference_id: "coffee", stock_item_id: "brew", location_id: "c-store", quantity: -1 },
    ];
    if (scenario === "duplicate stock") stock.push({ ...stock[1]!, id: "unexpected" });
    const events = ["food", "beer", "coffee"].map((line) => ({ id: `cost-${line}`, order_item_id: line, cost_snapshot: 50 }));
    const costJournals = events.map((event) => ({
      id: `journal-${event.id}`, source_document_id: event.id,
      source_document_type: "inventory_posting_event:consumption_cogs", total_debit: 50, total_credit: 50,
    }));
    if (scenario === "missing cost journal") costJournals.pop();

    const waiter = { rpc: vi.fn(async () => ({ data: { status: "pending", request_id: "request", assigned_cashier_id: "cashier" } })) };
    const cashier = {
      rpc: vi.fn(async (name: string) => {
        if (name === "neo_cash_confirm_receipt") {
          paid = true;
          return { data: receipt };
        }
        if (name === "neo_cash_shift_reconciliation") return { data: {
          expected_cash: paid ? 1850 : 100,
          pos_receipts: paid ? [{ order_id: "bill", payment_id: "payment", receipt_number: "receipt", amount: 1750 }] : [],
        } };
        throw new Error(`Unexpected cashier RPC: ${name}`);
      }),
      from: (table: string) => {
        const row = table === "cash_payment_requests"
          ? { id: "request", source_record_id: "bill", assigned_shift_id: "till", amount: 1750 }
          : { grand_total: 1750, paid_total: paid ? 1750 : 0, payment_status: paid ? "paid" : "unpaid", status: "served" };
        const query = { select: () => query, eq: () => query, single: async () => ({ data: row }) };
        return query;
      },
    };
    const accountant = { rpc: vi.fn(async () => ({ data: scenario === "hidden journal" ? [] : [journal, ...costJournals] })) };
    const ctx = {
      rec: recorder, runRef: "case-run",
      a: { orgId: "qa", branchId: "property", accounts: [{ key: "cashier", userId: "cashier" }], seed: {
        stockItemId: "chicken", storeLocationId: "k-store", barMenuItemId: "beer-menu", barStockItemId: "bottle", barStoreId: "b-store",
        coffeeMenuItemId: "coffee-menu", coffeeStockItemId: "brew", coffeeStoreId: "c-store",
      } },
      clientsA: new Map<string, unknown>([["waiter", waiter], ["chef", {}], ["cashier", cashier], ["accountant", accountant]]),
      state: { posOrderId: "bill", kitchenServiceCompleted: "true", mixedServiceCompleted: "true",
        ticketIdOrderLineId: "food", barTicketIdOrderLineId: "beer", coffeeTicketIdOrderLineId: "coffee",
        stockAfterSale: "39.75", barStockAfterSale: "39", coffeeStockAfterSale: "39" },
      admin: { from: (table: string) => {
        const filters = new Map<string, string>();
        const query = {
          select: () => query, eq: (column: string, value: string) => { filters.set(column, value); return query; },
          maybeSingle: async () => ({ data: table === "pos_shifts" ? { id: "till" }
            : { quantity_on_hand: filters.get("stock_item_id") === "chicken" ? 39.75 : 39 } }),
          in: async () => ({ data: table === "journal_entries" ? costJournals : stock }),
          then: (resolve: (value: unknown) => void) => resolve({ data: table === "inventory_posting_events" ? events : [journal] }),
        };
        return query;
      } },
    } as unknown as SuiteContext;

    await suiteRestaurantKitchen(ctx);
    expect(waiter.rpc).toHaveBeenCalledTimes(2);
    expect(waiter.rpc).toHaveBeenCalledWith("neo_cash_request_pos_payment", expect.objectContaining({ _order: "bill" }));
    expect(cashier.rpc.mock.calls.filter(([name]) => name === "neo_cash_confirm_receipt" )).toHaveLength(2);
    expect(accountant.rpc).toHaveBeenCalledWith("neo_journal_register", { _branch: "property", _status: "posted" });
    expect(recorder.cases[0]?.status, recorder.cases[0]?.detail ?? undefined).toBe(scenario === "complete" ? "pass" : "fail");
    expect(ctx.state["linkedPosReceiptId"]).toBe(scenario === "complete" ? "payment" : undefined);
  });

  it("reports missing beverage fixtures before requesting cash", async () => {
    const recorder = new Recorder();
    const run = recorder.run.bind(recorder);
    vi.spyOn(recorder, "run").mockImplementation(async (...args) =>
      args[2] === "order.cash_reconciled" ? run(...args) : undefined as never);
    const waiter = { rpc: vi.fn() };
    const ctx = {
      rec: recorder, a: { seed: {} },
      clientsA: new Map([["waiter", waiter], ["chef", { rpc: vi.fn() }]]),
      state: { posOrderId: "food-only", kitchenServiceCompleted: "true" },
    } as unknown as SuiteContext;

    await suiteRestaurantKitchen(ctx);
    expect(recorder.cases[0]).toMatchObject({ status: "warn", detail: expect.stringContaining("Bar and Coffee") });
    expect(waiter.rpc).not.toHaveBeenCalled();
    expect(ctx.state["linkedPosReceiptId"]).toBeUndefined();
  });
});

function fixture(expected: unknown = 150, eventReceiptCount = 1, hasEvent = true) {
  const shift = {
    id: "till", organization_id: "qa", branch_id: "property", opened_by: "cashier",
    status: "open", opening_float: 100, counted_cash: null as number | null,
    variance: null as number | null, closed_at: null as string | null,
  };
  const reconciliation = () => ({
    shift_id: shift.id, status: shift.status, variance: shift.variance,
    pos_receipts: [{ payment_id: "pos" }],
    folio_receipts: [{ payment_id: "folio" }, ...Array.from({ length: eventReceiptCount }, () => ({ payment_id: "event" }))],
  });
  const rpc = vi.fn(async (name: string, args: { _counted?: number }) => {
    switch (name) {
      case "cash_open_shift": return { data: shift.id, error: null };
      case "cash_shift_expected": return { data: expected, error: null };
      case "neo_cash_shift_reconciliation": return { data: reconciliation(), error: null };
      case "cash_close_shift":
        if (shift.status === "closed") return { data: null, error: { message: "Shift is already closed" } };
        Object.assign(shift, { status: "closed", counted_cash: args._counted, variance: 0, closed_at: "closed-at" });
        return { data: { status: "closed" }, error: null };
      default: throw new Error(`Unexpected RPC: ${name}`);
    }
  });
  const query = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn(async () => ({ data: { ...shift }, error: null })),
  };
  const recorder = new Recorder();
  const run = recorder.run.bind(recorder);
  vi.spyOn(recorder, "run").mockImplementation(async (...args) => {
    const key = args[2];
    if (key.startsWith("till.") && key !== "till.movement") return run(...args);
    return undefined as never;
  });
  const ctx = {
    admin: { from: () => query }, a: { orgId: "qa", branchId: "property", accounts: [{ key: "cashier", userId: "cashier" }] },
    clientsA: new Map(["cashier", "waiter", "owner", "accountant"].map((role) => [role, { rpc }])),
    rec: recorder, state: { ...receiptIds, linkedEventReceiptId: hasEvent ? "event" : "" },
  } as unknown as SuiteContext;
  const status = (key: string) => recorder.cases.find((entry) => entry.caseKey === key)?.status;
  return { ctx, rpc, status };
}

describe("Simulation three-bill cashier close", () => {
  it.each([
    { hasEvent: true, count: 1, linkedStatus: "pass" },
    { hasEvent: false, count: 0, linkedStatus: "skip" },
    { hasEvent: true, count: 2, linkedStatus: "fail" },
  ])("reports $linkedStatus for linked receipts when event is present: $hasEvent, count: $count", async ({ hasEvent, count, linkedStatus }) => {
    const { ctx, status } = fixture(150, count, hasEvent);
    await suiteFinanceControls(ctx);
    expect(status("till.close")).toBe("pass");
    expect(status("till.close.linked_receipts")).toBe(linkedStatus);
  });

  it("never sends a close or replay when the expected cash is unknown", async () => {
    const { ctx, rpc, status } = fixture(null);
    await suiteFinanceControls(ctx);
    expect(status("till.expected")).toBe("fail");
    expect(status("till.close")).toBe("skip");
    expect(status("till.close.repeat")).toBe("skip");
    expect(rpc.mock.calls.some(([name]) => name === "cash_close_shift")).toBe(false);
  });
});

it("uses the migration SQL to close a shift with POS, folio and event cash", async () => {
  function definition(file: string, name: string) {
    const sql = readFileSync(`supabase/migrations/${file}.sql`, "utf8");
    const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
    const end = sql.indexOf("$function$;", start);
    if (start < 0 || end < 0) throw new Error(`Missing definition for ${name}`);
    return sql.slice(start, end + "$function$;".length);
  }
  const db = new PGlite();
  const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
  const [org, property, cashier, shift, pos, folio, event, pending] = Array.from({ length: 8 }, (_, i) => id(i + 1));
  try {
    await db.exec(`
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${cashier}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION has_permission(text,text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT ($1,$2,$3) = ('finance','till','close') $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1 = '${property}'::uuid $$;
      CREATE TABLE pos_shifts (
        id uuid PRIMARY KEY, organization_id uuid, branch_id uuid, cashier_id uuid, shift_number text,
        status text, opened_at timestamptz DEFAULT now(), opening_float numeric, total_drops numeric, total_paid_outs numeric,
        expected_cash numeric, counted_cash numeric, variance numeric, variance_reason text, posted_journal_id uuid,
        review_approval_request_id uuid, closed_at timestamptz, closed_by uuid, updated_at timestamptz
      );
      CREATE TABLE payments (
        id uuid, organization_id uuid, shift_id uuid, method text, status text, amount numeric, receipt_number text,
        paid_at timestamptz, created_at timestamptz DEFAULT now(), folio_id uuid, source_module text, posted_journal_id uuid
      );
      CREATE TABLE pos_payments (LIKE payments, order_id uuid);
      CREATE TABLE journal_entries (id uuid, journal_number text);
      CREATE TABLE finance_posting_receipts (source_id uuid, journal_id uuid, status text);
      CREATE TABLE cash_movements (
        id uuid DEFAULT gen_random_uuid(), organization_id uuid, shift_id uuid, movement_type text,
        amount numeric, reason text, reference text, created_by uuid, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE cash_transfers (
        id uuid, transfer_number text, from_shift_id uuid, to_shift_id uuid, organization_id uuid, amount numeric,
        status text, to_destination text, sent_at timestamptz, received_at timestamptz
      );
      CREATE TABLE cash_refund_requests (
        id uuid, organization_id uuid, shift_id uuid, amount numeric, original_receipt_number text,
        refund_receipt_number text, reason text, settled_at timestamptz, status text
      );
      CREATE TABLE audit_logs (
        organization_id uuid, user_id uuid, user_name text, action text, module text, record_id text, new_value jsonb, reason text
      );
      INSERT INTO pos_shifts (id, organization_id, branch_id, cashier_id, shift_number, status, opening_float, total_drops, total_paid_outs)
      VALUES ('${shift}','${org}','${property}','${cashier}','QA-01','open',100,20,10);
      INSERT INTO pos_payments (id,organization_id,shift_id,method,status,amount,receipt_number) VALUES
        ('${pos}','${org}','${shift}','cash','confirmed',60,'POS-1');
      INSERT INTO payments (id,organization_id,shift_id,method,status,amount,receipt_number,source_module) VALUES
        ('${folio}','${org}','${shift}','cash','confirmed',70,'FOLIO-1','front-office'),
        ('${event}','${org}','${shift}','cash','confirmed',80,'EVENT-1','events'),
        ('${pending}','${org}','${shift}','mpesa','pending',1000,'CLAIM-1','events');
    `);
    for (const [file, name] of [
      ["20260915082728_8fc44214-157e-47e7-8d77-b19a69484878", "cash_shift_expected"],
      ["20260830144212_0dbfd583-6164-436d-99f4-b793fe30c3bb", "neo_cash_shift_reconciliation"],
      ["20260924090000_finish_controlled_finance_flows", "cash_close_shift"],
    ] as const) await db.exec(definition(file, name));

    const close = (count: number) => db.query("SELECT cash_close_shift($1,$2) AS result", [shift, count]);
    await expect(close(279)).rejects.toThrow("A variance reason is required");
    expect((await close(280)).rows).toMatchObject([{ result: { status: "closed", expected: 280, counted: 280, variance: 0 } }]);
    const reconcile = () => db.query<{ result: unknown }>("SELECT neo_cash_shift_reconciliation($1) AS result", [shift]);
    const { rows } = await reconcile();
    expect(rows).toMatchObject([{ result: {
      shift_id: shift, status: "closed", expected_cash: 280, counted_cash: 280, variance: 0,
      pos_receipts: [{ payment_id: pos, receipt_number: "POS-1" }],
      folio_receipts: expect.arrayContaining([
        expect.objectContaining({ payment_id: folio, receipt_number: "FOLIO-1" }),
        expect.objectContaining({ payment_id: event, receipt_number: "EVENT-1" }),
      ]),
      movements: [{ type: "count", amount: 280 }],
    } }]);
    expect(rows[0]?.result).toHaveProperty("folio_receipts.length", 2);
    await expect(close(999)).rejects.toThrow("Shift is already closed");
    expect((await reconcile()).rows).toEqual(rows);
    if (workflowBurstEnabled) {
      await runWorkflowBurst("cashier shift reconciliation read", async () => {
        expect((await reconcile()).rows).toEqual(rows);
      });
    }
  } finally {
    await db.close();
  }
}, workflowBurstEnabled ? workflowBurstTimeoutMs : 30_000);
