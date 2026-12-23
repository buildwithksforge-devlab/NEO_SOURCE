import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261223170000_guest_laundry_walkin_folio_identity.sql",
  "utf8",
).replace(/\r\n/g, "\n");
const guestHook = readFileSync("src/lib/guest-laundry.ts", "utf8");
const guestPage = readFileSync("src/routes/guest.$hotelSlug.laundry.tsx", "utf8");
const operations = readFileSync("src/lib/operations-data.ts", "utf8");

describe("guest Laundry identity and billing contract", () => {
  it("uses an authenticated, stable request identity and rejects changed retries", () => {
    expect(migration).toContain("_intent_key text");
    expect(migration).toContain("intake_request_hash IS DISTINCT FROM v_hash");
    expect(migration).toContain("pg_advisory_xact_lock");
    expect(migration).toContain("intake_idempotency_key");
    expect(guestHook).toContain("_intent_key: input.intentKey");
    expect(guestPage).toContain("sessionStorage.getItem(intentStorageKey)");
  });

  it("requires the authenticated guest's active in-house stay and exact guest folio", () => {
    expect(migration).toContain("auth.uid()");
    expect(migration).toContain("s.checked_out_at IS NULL");
    expect(migration).toContain("s.status IN ('in-house', 'checked-in')");
    expect(migration).toContain("f.reservation_id = _reservation AND f.stay_id = v_stay.id");
    expect(migration).toContain("f.folio_type = 'guest' AND f.status = 'open'");
    expect(migration).toContain("f.corporate_account_id IS NULL AND f.group_booking_id IS NULL");
    expect(migration).toContain("Laundry will not select a group or corporate folio");
    expect(migration).toContain("f.branch_id = o.branch_id");
  });

  it("gives walk-in orders a property-currency service folio for later cashier settlement", () => {
    expect(migration).toContain("laundry_public");
    expect(migration).toContain("pay_on_collection");
    expect(migration).toContain("next_document_number('invoice')");
    expect(migration).toContain("organization_id, branch_id, laundry_number, customer_id");
    expect(migration).toContain("'guest', v_customer");
    expect(migration).toContain("public.neo_fact_currency(_org, _branch)");
    expect(migration).toContain("folio_number");
    expect(migration).toContain("f.balance AS folio_balance");
  });

  it("returns only the signed-in guest's own orders and linked service folio", () => {
    expect(migration).toContain("o.organization_id = _org AND o.customer_id = v_customer");
    expect(migration).toContain("GRANT EXECUTE ON FUNCTION public.neo_guest_my_laundry(uuid) TO authenticated, service_role");
    expect(migration).toContain("REVOKE ALL ON FUNCTION public.neo_guest_my_laundry(uuid) FROM PUBLIC, anon");
    expect(guestHook).toContain("queryKey: [\"guest-laundry-mine\", organizationId, customerId]");
    expect(guestPage).toContain("Stay folio");
    expect(guestPage).toContain("Service folio");
  });

  it("records a guest-visible, append-only order and posting timeline", () => {
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS public.guest_laundry_order_events");
    expect(migration).toContain("AFTER INSERT OR UPDATE OF status, posting_status");
    expect(migration).toContain("'history_snapshot'");
    expect(migration).toContain("ORDER BY e.event_sequence");
    expect(migration).toContain("o.organization_id = _org AND o.customer_id = v_customer");
    expect(guestPage).toContain("Progress for");
    expect(guestPage).toContain("Service charge added to folio");
    expect(guestHook).toContain("return active ? 15_000 : 60_000");
  });

  it("keeps the operational Laundry batch list on the selected property", () => {
    expect(operations).toContain('queryKey: ["ops", "laundry-batches", organizationId, filterKey]');
    expect(operations).toMatch(/applyTo\(\s*db\s*\.from\("laundry_batches"\)[\s\S]*?\n\s*"laundry_batches",\s*\)/);
  });
});
