// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProductionMeasurementDialog } from "@/components/kitchen/ProductionMeasurementDialog";

const save = vi.hoisted(() => vi.fn());

vi.mock("@/lib/branches", () => ({
  useBranchScope: () => ({ branches: [{ id: "property", timezone: "America/New_York" }] }),
}));
vi.mock("@/lib/tenant", () => ({
  useTenant: () => ({ tenant: { regional: { timezone: "Africa/Nairobi" } } }),
}));
vi.mock("@/lib/kitchen-data", () => ({
  useProductionMeasurementTemplate: () => ({
    isFetching: false,
    data: [{
      stock_item_id: "fruit", stock_item_name: "Fruit", unit: "kg",
      expected_quantity: 10, issued_quantity: 8.5, input_waste_quantity: 2,
    }],
  }),
  useSaveProductionMeasurements: () => ({ mutateAsync: save, isPending: false }),
}));

describe("production measurement dialog", () => {
  afterEach(() => {
    cleanup();
    save.mockReset();
  });

  it("loads saved inputs and submits edited times in the batch property's timezone", async () => {
    save.mockResolvedValueOnce({});
    render(<ProductionMeasurementDialog batch={{
      id: "batch", branch_id: "property", actual_quantity: 8, waste_quantity: 0.5,
      unit: "l", prepared_at: "2026-11-27T13:00:25Z", use_by: "2026-11-28T13:00:00Z",
    }} />);
    fireEvent.click(screen.getByRole("button", { name: "Record actual production" }));
    expect((screen.getByLabelText("Actually issued") as HTMLInputElement).value).toBe("8.5");
    expect((screen.getByLabelText("Input waste") as HTMLInputElement).value).toBe("2");
    expect((screen.getByLabelText("Prepared at") as HTMLInputElement).value).toBe("2026-11-27T08:00");
    fireEvent.change(screen.getByLabelText("Use by"), { target: { value: "2026-11-28T09:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save measurements" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      preparedAt: "2026-11-27T13:00:25Z",
      useBy: "2026-11-28T14:30:00.000Z",
      inputs: [{ stock_item_id: "fruit", issued_quantity: 8.5, input_waste_quantity: 2, unit: "kg" }],
    })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps edited values after a rejected save and lets staff retry", async () => {
    save.mockRejectedValueOnce(new Error("Batch changed. Refresh and try again.")).mockResolvedValueOnce({});
    render(<ProductionMeasurementDialog batch={{ id: "batch", actual_quantity: 8, unit: "l" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Record actual production" }));
    fireEvent.change(screen.getByLabelText("Actually issued"), { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "Save measurements" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Batch changed");
    expect((screen.getByLabelText("Actually issued") as HTMLInputElement).value).toBe("9");
    fireEvent.click(screen.getByRole("button", { name: "Save measurements" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(save).toHaveBeenCalledTimes(2);
  });
});
