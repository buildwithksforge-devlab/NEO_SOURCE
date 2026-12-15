// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { useGuestProfile, useGuestProfileRecord } from "@/lib/guest-app";
import { useGuestMenu } from "@/lib/guest-ordering";
import { guestSavedDishes } from "@/lib/guest-presentation";
import { publicMenuQueryOptions, useMyPublicCustomer, usePublicMenu, usePublicMenuCatalogue } from "@/lib/public-delivery";

const { rpc, customerRead } = vi.hoisted(() => ({ rpc: vi.fn(), customerRead: vi.fn() }));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: rpc }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select() { return this; },
      eq() { return this; },
      maybeSingle: customerRead,
    }),
  },
}));
vi.mock("@/lib/public-apps.functions", () => ({ resolvePublicWorkspace: vi.fn() }));

beforeEach(() => {
  rpc.mockReset();
  customerRead.mockReset();
});

it("keeps pickup-only and room-service favourites and prefers a verified in-stock listing", () => {
  const shared = { id: "shared", availability: "available", stock_checked: true, image_url: "/verified" };
  const pickup = { id: "collection-only", image_url: "/pickup" };
  const room = { id: "room-only", image_url: "/room" };
  const dishes = guestSavedDishes(new Set(["shared", "collection-only", "room-only"]), [
    [{ ...shared, stock_checked: false, image_url: "/unchecked" }],
    [shared, pickup, { id: "unsaved" }],
    [room],
  ]);
  expect(dishes).toEqual([shared, pickup, room]);
});

function queryWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}

it("shares the same property and channel menu across guest ordering and Delivery", async () => {
  rpc.mockResolvedValue({ data: [{ id: "dish", category_name: "Mains" }], error: null });
  const { wrapper } = queryWrapper();
  const { result } = renderHook(() => [
    useGuestMenu("hotel", "property", "pickup"),
    usePublicMenu("hotel", "property", "pickup"),
    usePublicMenu("hotel", "property", "delivery", false, false),
  ] as const, { wrapper });

  await waitFor(() => expect(result.current[0].data?.[0]?.id).toBe("dish"));
  expect(result.current[1].data?.[0]?.["menu_categories"]).toEqual({ name: "Mains" });
  expect(result.current[2].data).toBeUndefined();
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(publicMenuQueryOptions("hotel", null, "pickup").enabled).toBe(false);
  expect(publicMenuQueryOptions("hotel", "property", "pickup", true, false).refetchInterval).toBe(false);
  expect(publicMenuQueryOptions("hotel", "property", "pickup").queryKey)
    .not.toEqual(publicMenuQueryOptions("hotel", "another-property", "pickup").queryKey);
});

it("opens discovery without requesting stock and still verifies stock on the same property's ordering screen", async () => {
  rpc.mockImplementation(async (_client, name) => ({
    data: [{ id: "dish", availability: name === "neo_public_menu_catalogue" ? "available" : "out-of-stock" }],
    error: null,
  }));
  const { wrapper } = queryWrapper();
  const { result, rerender } = renderHook(({ order }) => [
    usePublicMenuCatalogue("hotel", "property", "pickup", true),
    usePublicMenu("hotel", "property", "pickup", order),
  ] as const, { wrapper, initialProps: { order: false } });

  await waitFor(() => expect(result.current[0].data?.[0]).toMatchObject({ stock_checked: false }));
  expect(rpc.mock.calls.map(([, name]) => name)).toEqual(["neo_public_menu_catalogue"]);
  rerender({ order: true });
  await waitFor(() => expect(result.current[1].data?.[0]).toMatchObject({ availability: "out-of-stock", stock_checked: true }));
  expect(rpc.mock.calls.map(([, name]) => name)).toEqual(["neo_public_menu_catalogue", "neo_public_menu_with_stock"]);
});

it("loads the fulfilment catalogues before checking stock for only the active Guest menu", async () => {
  rpc.mockImplementation(async (_client, name, input) => ({
    data: [{ id: input._fulfilment, availability: name === "neo_public_menu_catalogue" ? "available" : "out-of-stock" }],
    error: null,
  }));
  const { wrapper } = queryWrapper();
  const { result, rerender } = renderHook(({ selected }) => ({
    delivery: useGuestMenu("hotel", "property", "delivery", true, false),
    pickup: useGuestMenu("hotel", "property", "pickup", true, false),
    room: useGuestMenu("hotel", "property", "room-service", true, false),
    stock: useGuestMenu("hotel", "property", selected ?? "pickup", Boolean(selected)),
  }), { wrapper, initialProps: { selected: undefined as "pickup" | undefined } });

  await waitFor(() => expect(result.current.room.data?.[0]).toMatchObject({ stock_checked: false }));
  expect(rpc.mock.calls.filter(([, name]) => name === "neo_public_menu_with_stock")).toHaveLength(0);
  rerender({ selected: "pickup" });
  await waitFor(() => expect(result.current.stock.data?.[0]).toMatchObject({ availability: "out-of-stock", stock_checked: true }));
  const checks = rpc.mock.calls.filter(([, name]) => name === "neo_public_menu_with_stock");
  expect(checks).toHaveLength(1);
  expect(checks[0]?.[2]).toMatchObject({ _fulfilment: "pickup" });
});

it("refreshes the name in both apps from the same scoped customer record", async () => {
  customerRead.mockResolvedValueOnce({ data: { id: "guest", full_name: "Old Name" }, error: null })
    .mockResolvedValueOnce({ data: { id: "guest", full_name: "Updated Name" }, error: null });
  const { client, wrapper } = queryWrapper();
  const { result } = renderHook(() => [
    useGuestProfileRecord("hotel", "account"),
    useMyPublicCustomer("hotel", "account"),
  ] as const, { wrapper });

  await waitFor(() => expect(result.current[1].data?.["full_name"]).toBe("Old Name"));
  expect(customerRead).toHaveBeenCalledTimes(1);
  await client.invalidateQueries({ queryKey: ["guest-profile", "hotel"] });
  await waitFor(() => expect(result.current.map((query) => query.data?.["full_name"])).toEqual(["Updated Name", "Updated Name"]));
  expect(customerRead).toHaveBeenCalledTimes(2);
});

it("links a signed-in first-time guest only after ordering intent and shares the record across apps", async () => {
  customerRead.mockResolvedValueOnce({ data: null, error: null })
    .mockResolvedValueOnce({ data: { id: "linked-guest", full_name: "Guest Name" }, error: null });
  rpc.mockImplementation(async (_client, name) => ({ data: name === "neo_guest_claim_invitation" ? { linked: false } : { customer_id: "linked-guest" }, error: null }));
  const { wrapper } = queryWrapper();
  const { result, rerender } = renderHook(({ ordering }) => [
    useGuestProfile("hotel", "account", "property", ordering),
    useGuestProfile("hotel", "account", "property", ordering),
    useMyPublicCustomer("hotel", "account"),
  ] as const, { wrapper, initialProps: { ordering: false } });

  await waitFor(() => expect(result.current[0].isSuccess).toBe(true));
  expect(rpc).not.toHaveBeenCalled();
  rerender({ ordering: true });
  await waitFor(() => expect(result.current[2].data?.["id"]).toBe("linked-guest"));
  expect(rpc.mock.calls.map(([, name]) => name)).toEqual(["neo_guest_claim_invitation", "customer_register_self"]);
  expect(rpc).toHaveBeenCalledWith(expect.anything(), "customer_register_self", expect.objectContaining({ _org: "hotel", _branch: "property" }));
  expect(customerRead).toHaveBeenCalledTimes(2);
});
