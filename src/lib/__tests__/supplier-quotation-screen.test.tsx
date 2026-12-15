// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SupplierRfqs } from "@/components/partner/SupplierRfqs";
const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: rpc }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/components/partner/SupplierAvailabilityForm", () => ({
  SupplierAvailabilityForm: () => null,
}));
vi.mock("@/components/partner/SupplierRfqMessages", () => ({
  SupplierRfqMessages: () => null,
}));
const id = "00000000-0000-4000-8000-000000000001";
const quote = (name: string, state = "accepting-quotations") => ({
  id: name,
  rfq_number: name,
  title: null,
  notes: null,
  closes_at: null,
  currency: "KES",
  response: null,
  response_state: state,
  lines: [
    {
      id: `line-${name}`,
      description: `Item ${name}`,
      quantity: 2,
      unit: "kg",
    },
  ],
});
function show() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SupplierRfqs branchId="branch" relationshipId="relationship" userId="supplier-user" />
    </QueryClientProvider>,
  );
}
afterEach(() => {
  cleanup();
  rpc.mockReset();
});
describe("supplier quotations use server eligibility and durable attempt identities", () => {
  it.each(["ordered", "request-unavailable", "selected", "closed"])(
    "does not offer submission for %s",
    async (state) => {
      rpc.mockResolvedValue({ data: [quote("RFQ-A", state)], error: null });
      show();
      await screen.findByRole("heading", { name: /RFQ-A/ });
      expect(
        screen.queryByRole("button", { name: /Submit quotation/ }),
      ).toBeNull();
      expect(
        (screen.getByLabelText("Item RFQ-A unit price") as HTMLInputElement)
          .disabled,
      ).toBe(true);
      expect(rpc).toHaveBeenCalledTimes(1);
    },
  );
  it("keeps a failed RFQ attempt when another supplier invitation succeeds", async () => {
    let aCalls = 0;
    rpc.mockImplementation(async (_db, name, args) => {
      if (name === "neo_partner_supplier_rfqs")
        return { data: [quote("RFQ-A"), quote("RFQ-B")], error: null };
      if (args._rfq === "RFQ-A" && ++aCalls === 1)
        return { data: {}, error: null };
      return {
        data: {
          quotation_id: id,
          quotation_number: `SQ-${args._rfq}`,
          total_amount: 200,
        },
        error: null,
      };
    });
    show();
    await screen.findByRole("heading", { name: /RFQ-A/ });
    const a = screen.getByRole("region", { name: "RFQ RFQ-A" });
    const b = screen.getByRole("region", { name: "RFQ RFQ-B" });
    fireEvent.change(within(a).getByLabelText("Item RFQ-A unit price"), {
      target: { value: "100" },
    });
    fireEvent.click(
      within(a).getByRole("button", { name: "Submit quotation" }),
    );
    await within(a).findByText(/did not confirm the quotation/);
    fireEvent.change(within(b).getByLabelText("Item RFQ-B unit price"), {
      target: { value: "100" },
    });
    fireEvent.click(
      within(b).getByRole("button", { name: "Submit quotation" }),
    );
    await within(b).findByText(/Quotation SQ-RFQ-B submitted/);
    fireEvent.click(
      within(a).getByRole("button", { name: "Submit quotation" }),
    );
    await within(a).findByText(/Quotation SQ-RFQ-A submitted/);
    const submissions = rpc.mock.calls.filter(
      (call) =>
        call[1] === "neo_partner_supplier_quote_submit" &&
        call[2]._rfq === "RFQ-A",
    );
    expect(submissions).toHaveLength(2);
    expect(submissions[0]![2]._attempt).toBe(submissions[1]![2]._attempt);
    expect(submissions[0]![2]._lines).toEqual(submissions[1]![2]._lines);
    await waitFor(() =>
      expect(
        within(a).getByRole("button", { name: "Submit quotation" }),
      ).toBeTruthy(),
    );
  });
});
