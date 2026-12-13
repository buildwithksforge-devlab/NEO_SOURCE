import { beforeEach, describe, expect, it, vi } from "vitest";
import { serveOrderProductionItem } from "@/lib/order-production-coverage";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: rpc }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/auth", () => ({ useAuth: vi.fn() }));
vi.mock("@/lib/branch-filter", () => ({ useActivePropertyFilter: vi.fn() }));

function coverage(barStatus = "ready", coffeeStatus = "collected") {
  return {
    ok: true,
    order_id: "bill",
    items: [{
      order_item_id: "drink",
      commercial_status: "ready",
      primary_station_id: "bar",
      required_station_ids: ["bar", "coffee"],
      cancellation_pending: false,
      production_tasks: [
        { ticket_id: "bar-ticket", ticket_item_id: "bar-line", station_id: "bar", status: barStatus, remake_of_id: null },
        { ticket_id: "coffee-ticket", ticket_item_id: "coffee-line", station_id: "coffee", status: coffeeStatus, remake_of_id: null },
      ],
    }],
  };
}

beforeEach(() => {
  rpc.mockReset();
});

describe("Serving a POS bill line", () => {
  it("serves the linked station lines through the guarded transition", async () => {
    rpc.mockResolvedValueOnce({ data: coverage() })
      .mockResolvedValue({ data: { item_status: "served" } });
    await serveOrderProductionItem("bill", "drink");
    expect(rpc.mock.calls.map(([, rpcName, args]) => [rpcName, args])).toEqual([
      ["neo_order_production_coverage", { _order: "bill" }],
      ["neo_kitchen_item_transition", { _item: "bar-line", _to: "served" }],
      ["neo_kitchen_item_transition", { _item: "coffee-line", _to: "served" }],
    ]);
  });

  it("makes no change when a required station is still preparing", async () => {
    rpc.mockResolvedValueOnce({ data: coverage("ready", "preparing") });
    await expect(serveOrderProductionItem("bill", "drink")).rejects.toThrow(/required station/);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("makes no change when a required station link is missing or duplicated", async () => {
    const evidence = coverage();
    const tasks = evidence.items[0]!.production_tasks;
    tasks[1] = { ...tasks[0]!, ticket_item_id: "second-bar-line" };
    rpc.mockResolvedValueOnce({ data: evidence });
    await expect(serveOrderProductionItem("bill", "drink")).rejects.toThrow(/required station/);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("resumes service at the remaining station and surfaces a refusal", async () => {
    rpc.mockResolvedValueOnce({ data: coverage("served") })
      .mockResolvedValueOnce({ error: { message: "Active quality hold" } });
    await expect(serveOrderProductionItem("bill", "drink")).rejects.toThrow("Active quality hold");
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenLastCalledWith({}, "neo_kitchen_item_transition", { _item: "coffee-line", _to: "served" });
  });
});
