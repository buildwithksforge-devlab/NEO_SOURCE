// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { usePosOrderHistory } from "@/lib/pos-data";

const db = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock("@/integrations/supabase/client", () => ({ supabase: db }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({ organizationId: "hotel", user: { id: "waiter" } }),
}));
vi.mock("@/lib/data-scope", () => ({
  useDataScope: () => ({ applyScope: <T,>(query: T) => query, scopeKey: "test-scope" }),
}));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: vi.fn() }));

function makeQuery(result: unknown, calls: unknown[][]) {
  const query: Record<string, unknown> = {};
  for (const method of ["select", "order", "or", "in", "ilike", "eq", "gte", "lt", "range", "limit"]) {
    query[method] = (...args: unknown[]) => {
      calls.push([method, ...args]);
      return query;
    };
  }
  query["then"] = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return query;
}

beforeEach(() => db.from.mockReset());

it("finds orders by menu item while retaining the scoped order query", async () => {
  const itemCalls: unknown[][] = [];
  const orderCalls: unknown[][] = [];
  db.from.mockImplementation((table: string) => table === "pos_order_items"
    ? makeQuery({ data: [{ order_id: "order-guinness" }], error: null }, itemCalls)
    : makeQuery({ data: [{ id: "order-guinness", order_number: "POS-123" }], count: 1, error: null }, orderCalls));

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result, unmount } = renderHook(() => usePosOrderHistory("all", 0, 50, {
    ownership: "mine", search: "Guinness", searchBy: "menu-item",
  }), { wrapper });

  await waitFor(() => expect(result.current.isSuccess || result.current.isError).toBe(true));
  if (result.current.isError) throw result.current.error;
  expect(db.from).toHaveBeenNthCalledWith(1, "pos_orders");
  expect(db.from).toHaveBeenNthCalledWith(2, "pos_order_items");
  expect(itemCalls).toContainEqual(["eq", "organization_id", "hotel"]);
  expect(itemCalls).toContainEqual(["ilike", "item_name", "%Guinness%"]);
  expect(orderCalls).toContainEqual(["in", "id", ["order-guinness"]]);
  expect(result.current.data?.rows).toHaveLength(1);

  unmount();
  client.clear();
});
