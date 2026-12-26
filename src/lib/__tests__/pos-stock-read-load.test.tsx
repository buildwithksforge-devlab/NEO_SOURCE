// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { usePosStockAvailability } from "@/lib/pos-data";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: rpc }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ organizationId: "hotel", user: { id: "waiter" } }) }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

function makeClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}

beforeEach(() => rpc.mockReset());

it("coalesces 10,001 same-session menu checks and reuses the snapshot through 25 seconds", async () => {
  const { client, wrapper } = makeClient();
  const key = ["pos", "stock-availability", "hotel", "waiter", "property-a", "dine-in"];
  rpc.mockResolvedValue({ data: [{ menu_item_id: "dish", available: false, reason: "Out of stock" }], error: null });
  const { result, unmount } = renderHook(() => usePosStockAvailability("property-a", "dine-in"), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  const outcomes = await Promise.all(Array.from({ length: 10_001 }, () => result.current.checkItem("dish")));
  expect(outcomes.every((value) => value === "Out of stock")).toBe(true);
  expect(rpc).toHaveBeenCalledTimes(1);

  client.setQueryData(key, client.getQueryData(key), { updatedAt: Date.now() - 24_000 });
  await expect(result.current.checkItem("dish")).resolves.toBe("Out of stock");
  expect(rpc).toHaveBeenCalledTimes(1);

  client.setQueryData(key, client.getQueryData(key), { updatedAt: Date.now() - 26_000 });
  rpc.mockResolvedValueOnce({ data: [], error: null });
  await expect(result.current.checkItem("dish")).resolves.toBeNull();
  expect(rpc).toHaveBeenCalledTimes(2);
  unmount();
  client.clear();
});

it("separates branches and does not read stock when order editing is unavailable", async () => {
  const { client, wrapper } = makeClient();
  rpc.mockResolvedValue({ data: [], error: null });
  const { result, rerender, unmount } = renderHook(({ branch, allowed }) => usePosStockAvailability(branch, "dine-in", allowed), {
    wrapper, initialProps: { branch: "property-a", allowed: false },
  });
  await expect(result.current.checkItem("dish")).rejects.toThrow("Stock is unavailable");
  expect(rpc).not.toHaveBeenCalled();
  rerender({ branch: "property-a", allowed: true });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  rerender({ branch: "property-b", allowed: true });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(rpc.mock.calls.map((call) => call[2])).toEqual([
    { _branch: "property-a", _channel: "dine-in" },
    { _branch: "property-b", _channel: "dine-in" },
  ]);
  unmount();
  client.clear();
});
