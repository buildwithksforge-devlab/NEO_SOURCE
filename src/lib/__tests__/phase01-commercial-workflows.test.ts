import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  assertQuotationSubmitted,
  assertRfqCreated,
  quotationBlockReason,
} from "../supplier-quotation-workflow";
import { allAdapters, adapterFor } from "../onboarding/adapters";
import { domainByKey } from "../onboarding/domains";

const id = "00000000-0000-4000-8000-000000000001";
describe("supplier quotation submission boundaries", () => {
  for (const state of [
    "ordered",
    "request-unavailable",
    "selected",
    "closed",
    "unknown",
  ]) {
    it(`blocks ${state} invitations`, () => {
      assert.ok(quotationBlockReason({ response_state: state }));
    });
  }
  it("accepts an open invitation and supports older inbox responses", () => {
    assert.equal(
      quotationBlockReason({ response_state: "accepting-quotations" }),
      null,
    );
    assert.equal(
      quotationBlockReason({ closes_at: "2030-01-01T00:00:00Z" }, 0),
      null,
    );
  });
  it("blocks selected older responses, invalid dates and elapsed deadlines", () => {
    assert.ok(quotationBlockReason({ response: { status: "selected" } }));
    assert.ok(quotationBlockReason({ closes_at: "invalid" }));
    assert.ok(quotationBlockReason({ closes_at: "2020-01-01T00:00:00Z" }));
  });
  it("requires a saved RFQ identity and number before reporting success", () => {
    for (const value of [
      null,
      [],
      {},
      { id },
      { id: "wrong", rfq_number: "RFQ" },
    ])
      assert.throws(() => assertRfqCreated(value));
    assert.deepEqual(assertRfqCreated({ id, rfq_number: "RFQ-001" }), {
      id,
      rfq_number: "RFQ-001",
    });
  });
  it("accepts a verified zero-value quote and rejects missing or non-finite evidence", () => {
    assert.deepEqual(
      assertQuotationSubmitted({
        quotation_id: id,
        quotation_number: "SQ-001",
        total_amount: "0",
      }),
      { quotation_id: id, quotation_number: "SQ-001", total_amount: 0 },
    );
    for (const total of [null, undefined, "", "NaN", Infinity, -1, false, {}])
      assert.throws(() =>
        assertQuotationSubmitted({
          quotation_id: id,
          quotation_number: "SQ",
          total_amount: total,
        }),
      );
    assert.throws(() =>
      assertQuotationSubmitted({ quotation_number: "SQ", total_amount: 10 }),
    );
  });
});

describe("commercial imports extend the existing onboarding catalogue", () => {
  for (const key of ["reservations", "opening_balances"]) {
    it(`${key} has a command adapter and complete field mappings`, () => {
      const domain = domainByKey(key)!;
      const adapter = adapterFor(key)!;
      assert.equal(domain.supported, true);
      assert.equal(adapter.operational, true);
      assert.equal(adapter.operationalRpc, "neo_run_commercial_onboarding");
      assert.equal(adapter.branchRequired, true);
      assert.ok(domain.fields.length);
      assert.equal(allAdapters().filter((row) => row.key === key).length, 1);
      for (const field of domain.fields)
        assert.ok(adapter.write.some((rule) => rule.from === field.key));
      for (const rule of adapter.write)
        assert.ok(domain.fields.some((field) => field.key === rule.from));
      for (const field of domain.fields.filter((field) => field.relationship))
        assert.equal(
          adapter.write.find((rule) => rule.from === field.key)?.kind,
          "relation",
        );
      assert.ok(domain.example?.length);
    });
  }
  it("requires existing reservation references, guest, room and rate plan", () => {
    const domain = domainByKey("reservations")!;
    for (const key of [
      "confirmation_number",
      "customer",
      "room",
      "rate_plan",
      "arrival_date",
      "departure_date",
      "adults",
      "nightly_rate",
      "total_amount",
    ])
      assert.equal(
        domain.fields.find((field) => field.key === key)?.requirement,
        "required",
      );
    assert.equal(
      domain.fields.some((field) => field.key === "deposit_paid"),
      false,
    );
  });
  it("preserves separate accounting lines instead of treating repeated accounts as duplicates", () => {
    assert.deepEqual(domainByKey("opening_balances")!.duplicateKeys, []);
    for (const key of [
      "account",
      "journal_reference",
      "accounting_date",
      "currency",
      "debit",
      "credit",
    ])
      assert.equal(
        domainByKey("opening_balances")!.fields.find(
          (field) => field.key === key,
        )?.requirement,
        "required",
      );
  });
});
