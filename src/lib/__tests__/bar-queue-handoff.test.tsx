// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextBarStatus, useAcceptBarTicket, useAdvanceBarTicket, useBarQueue, useReassignBarTicket } from "@/lib/bar";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), realtime: vi.fn(), success: vi.fn() }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ organizationId: "hotel", user: { id: "attendant" } }) }));
vi.mock("@/lib/branch-filter", () => ({ useActivePropertyFilter: () => ({ branchId: "property" }) }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: mocks.rpc }));
vi.mock("@/lib/realtime-scope", () => ({ useScopedRealtime: mocks.realtime }));
vi.mock("@/lib/scoped-options", () => ({ useScopedWorkerOptions: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: vi.fn() } }));

function makeClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}

beforeEach(() => vi.clearAllMocks());

describe("Bar queue handoff", () => {
  it("refreshes the signed-in attendant's property queue when a station ticket changes", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: [], error: null }).mockResolvedValueOnce({ data: [{ ticket_id: "drink" }], error: null });
    const { wrapper, client } = makeClient();
    const { result, unmount } = renderHook(() => useBarQueue("live", "mine"), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual([]));
    expect(mocks.rpc).toHaveBeenCalledWith({}, "neo_bar_queue", { _branch: "property", _view: "live", _scope: "mine" });
    const [name, [binding], enabled] = mocks.realtime.mock.lastCall!;
    expect(name).toBe("bar-queue-live");
    expect(enabled).toBe(true);
    expect(binding).toMatchObject({ table: "station_tickets", filter: "branch_id=eq.property" });
    act(() => binding.onChange());
    await waitFor(() => expect(result.current.data).toEqual([{ ticket_id: "drink" }]));
    expect(client.getQueryData(["bar", "queue", "hotel", "property", "attendant", "live", "mine"])).toEqual([{ ticket_id: "drink" }]);
    unmount();
    client.clear();
  });

  it("lets an attendant finish preparing a partially ready ticket", () => {
    expect(nextBarStatus("partially-ready")).toBe("ready");
  });

  it("refuses missing or mismatched confirmations and accepts the saved status", async () => {
    const { wrapper } = makeClient();
    const { result } = renderHook(() => ({ accept: useAcceptBarTicket(), move: useAdvanceBarTicket(), reassign: useReassignBarTicket() }), { wrapper });
    mocks.rpc.mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: { ticket_status: "partially-ready" }, error: null })
      .mockResolvedValueOnce({ data: { ticket_id: "drink", assigned_to: "other" }, error: null })
      .mockResolvedValueOnce({ data: { ticket_status: "ready" }, error: null });
    await expect(result.current.accept.mutateAsync("drink")).rejects.toThrow("did not confirm");
    await expect(result.current.move.mutateAsync({ ticketId: "drink", to: "ready" })).rejects.toThrow("did not confirm");
    await expect(result.current.reassign.mutateAsync({ ticketId: "drink", toUser: "attendant", reason: "handover" })).rejects.toThrow("did not confirm");
    expect(mocks.success).not.toHaveBeenCalled();
    await expect(result.current.move.mutateAsync({ ticketId: "drink", to: "ready" })).resolves.toEqual({ ticket_status: "ready" });
    expect(mocks.success).toHaveBeenCalledOnce();
  });
});
