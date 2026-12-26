// @vitest-environment jsdom
import React from "react";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  reorderQuantityFor,
  useInventoryMetrics,
  useReorderSuggestions,
} from "@/lib/inventory-data";
const { rpc, scope } = vi.hoisted(() => ({
  rpc: vi.fn(),
  scope: { branchId: "property-a" as string | null },
}));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: rpc }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({
    organizationId: "org",
    profile: { branch_id: "home" },
    user: { id: "actor" },
  }),
}));
vi.mock("@/lib/branch-filter", () => ({
  useActivePropertyFilter: () => ({ branchId: scope.branchId }),
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
afterEach(() => {
  cleanup();
  rpc.mockReset();
  scope.branchId = "property-a";
});
function wrapper({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
describe("inventory dashboard property queries", () => {
  it.each([
    [useInventoryMetrics, "inventory_metrics"],
    [useReorderSuggestions, "neo_property_reorder_suggestions"],
  ] as const)(
    "sends the selected property and refetches after a property switch (%s)",
    async (hook, name) => {
      rpc.mockResolvedValue({ data: [], error: null });
      const result = renderHook(() => hook(), { wrapper });
      await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
      expect(rpc.mock.calls[0]![1]).toBe(name);
      expect(rpc.mock.calls[0]![2]).toEqual({ _branch: "property-a" });
      scope.branchId = "property-b";
      result.rerender();
      await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
      expect(rpc.mock.calls[1]![2]).toEqual({ _branch: "property-b" });
    },
  );
  it("waits for an explicit property instead of quietly substituting the home property", async () => {
    scope.branchId = null;
    rpc.mockResolvedValue({ data: [], error: null });
    const result = renderHook(() => useReorderSuggestions(), { wrapper });
    expect(result.result.current.fetchStatus).toBe("idle");
    expect(result.result.current.data).toBeUndefined();
    expect(rpc).not.toHaveBeenCalled();
    scope.branchId = "property-a";
    result.rerender();
    await waitFor(() => expect(result.result.current.isSuccess).toBe(true));
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0]![2]).toEqual({ _branch: "property-a" });
  });
  it("uses the engine's confirmed quantity, including a fixed quantity or maximum cap", () => {
    expect(
      reorderQuantityFor({ on_hand: 2, par_level: 15, suggested_quantity: 18 }),
    ).toBe(18);
    expect(
      reorderQuantityFor({ on_hand: 2, par_level: 15, suggested_quantity: 0 }),
    ).toBe(0);
    expect(reorderQuantityFor({ on_hand: 2, par_level: 15 })).toBe(13);
  });
});
