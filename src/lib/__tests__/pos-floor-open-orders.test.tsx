// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { usePosTableOpenOrders, useStationTickets } from "@/lib/pos-data";

const state = vi.hoisted(() => ({
  from: vi.fn(),
  scoped: vi.fn((query: unknown) => query),
  activeScoped: vi.fn((query: unknown) => query),
  ranges: [] as Array<[number, number]>,
  page: vi.fn<(range: [number, number]) => { data: unknown[]; count: number; error: null }>(),
}));

vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: state.from } }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ organizationId: "org-1" }) }));
vi.mock("@/lib/data-scope", () => ({
  useDataScope: () => ({ applyScope: state.scoped, scopeKey: "scoped" }),
}));
vi.mock("@/lib/branch-filter", () => ({
  useActivePropertyFilter: () => ({ applyTo: state.activeScoped, filterKey: "scoped", branchId: "property-a" }),
}));

function createOrder(id: number) {
  return {
    id: `order-${id}`,
    order_number: `POS-${id}`,
    table_id: "table-a",
    guest_count: 2,
    status: "sent",
    grand_total: 120,
    paid_total: 0,
    currency: "KES",
    created_at: new Date(1_800_000_000_000 - id).toISOString(),
    profiles: { full_name: "Waiter" },
  };
}

function mockPagedQueries() {
  state.ranges = [];
  state.from.mockImplementation((table: string) => {
    if (table !== "pos_orders" && table !== "station_tickets") {
      throw new Error(`Unexpected table ${table}`);
    }
    let range: [number, number] = [0, 0];
    const query: Record<string, unknown> = {};
    for (const method of ["select", "in", "or", "order", "not", "eq"]) {
      query[method] = vi.fn(() => query);
    }
    query["range"] = vi.fn((from: number, to: number) => {
      range = [from, to];
      state.ranges.push(range);
      return query;
    });
    query["then"] = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(state.page(range)).then(resolve, reject);
    return query;
  });
}

function renderFloorQuery(tableIds: string[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(() => usePosTableOpenOrders(tableIds), { wrapper });
  return { ...hook, client };
}

beforeEach(() => {
  state.from.mockReset();
  state.scoped.mockClear();
  state.activeScoped.mockClear();
  state.ranges = [];
  state.page.mockReset();
});

it("pages the complete open bills for only the visible table IDs", async () => {
  state.page.mockImplementation(([from]) => ({
    data: from === 0 ? Array.from({ length: 500 }, (_, id) => createOrder(id)) : [createOrder(500)],
    count: 501,
    error: null,
  }));
  mockPagedQueries();

  const { result, unmount, client } = renderFloorQuery(["table-b", "table-a", "table-a"]);
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  expect(result.current.data).toHaveLength(501);
  expect(state.ranges).toEqual([[0, 499], [500, 999]]);
  expect(state.from).toHaveBeenCalledTimes(2);
  expect(state.scoped).toHaveBeenCalledTimes(2);

  unmount();
  client.clear();
});

it("fails closed when a page is incomplete instead of marking the table free", async () => {
  state.page.mockReturnValue({ data: [createOrder(1)], count: 3, error: null });
  mockPagedQueries();

  const { result, unmount, client } = renderFloorQuery(["table-a"]);
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect((result.current.error as Error).message).toContain("Open restaurant bills returned an incomplete page");
  expect(state.ranges).toEqual([[0, 499]]);

  unmount();
  client.clear();
});

it("loads all active station tickets when the first page reaches the backend row cap", async () => {
  state.page.mockImplementation(([from]) => ({
    data: from === 0 ? Array.from({ length: 500 }, (_, id) => createOrder(id)) : [createOrder(500)],
    count: 501,
    error: null,
  }));
  mockPagedQueries();

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result, unmount } = renderHook(() => useStationTickets("all"), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  expect(result.current.data).toHaveLength(501);
  expect(state.ranges).toEqual([[0, 499], [500, 999]]);
  expect(state.activeScoped).toHaveBeenCalledTimes(2);

  unmount();
  client.clear();
});

it("fails visibly if the active ticket count changes between pages", async () => {
  state.page.mockImplementation(([from]) => ({
    data: from === 0 ? Array.from({ length: 500 }, (_, id) => createOrder(id)) : [createOrder(500)],
    count: from === 0 ? 501 : 500,
    error: null,
  }));
  mockPagedQueries();

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result, unmount } = renderHook(() => useStationTickets("all"), { wrapper });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect((result.current.error as Error).message).toContain("changed while loading");

  unmount();
  client.clear();
});
