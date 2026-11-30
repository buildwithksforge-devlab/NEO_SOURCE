// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { FailedImportRowCorrection } from "@/components/onboarding/FailedImportRowCorrection";
import { domainByKey } from "@/lib/onboarding/domains";
const { save } = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("@/lib/onboarding/data", () => ({
  useCorrectOnboardingRow: () => ({ mutateAsync: save, isPending: false }),
  useOnboardingMasters: () => ({
    data: {
      stock_item: [{ id: "item", label: "Ingredient" }],
      store: [{ id: "store", label: "Kitchen Store" }],
    },
    isLoading: false,
    error: null,
  }),
}));
const row = {
  id: "failed-row",
  row_number: 3,
  status: "failed",
  normalized_values: {
    stock_item: "Ingredient",
    store: "Kitchen Store",
    quantity: "1",
    unit: "kg",
    unit_cost: "100",
    _resolved: { stock_item: "item", store: "store" },
  },
};
afterEach(() => {
  cleanup();
  save.mockReset();
});
describe("failed operational row correction inside onboarding", () => {
  it("edits a failed quantity, retains selected existing records and saves no stock itself", async () => {
    save.mockResolvedValue({ corrected: true });
    render(
      <FailedImportRowCorrection
        row={row}
        domain={domainByKey("opening_stock")}
        allowed
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Correct row 3" }));
    fireEvent.change(screen.getByLabelText("Opening quantity"), {
      target: { value: "5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toMatchObject({
      rowId: "failed-row",
      values: {
        quantity: "5",
        _resolved: { stock_item: "item", store: "store" },
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
  it("shows a failed save and retains entered corrections for retry", async () => {
    save.mockRejectedValue(new Error("Property permission denied"));
    render(
      <FailedImportRowCorrection
        row={row}
        domain={domainByKey("opening_stock")}
        allowed
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Correct row 3" }));
    fireEvent.change(screen.getByLabelText("Opening quantity"), {
      target: { value: "5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toBe(
      "Property permission denied",
    );
    expect(
      (screen.getByLabelText("Opening quantity") as HTMLInputElement).value,
    ).toBe("5");
  });
  it("does not offer correction without the domain capability", () => {
    render(
      <FailedImportRowCorrection
        row={row}
        domain={domainByKey("opening_stock")}
        allowed={false}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });
});
