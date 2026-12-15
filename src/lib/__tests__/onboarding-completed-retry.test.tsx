// @vitest-environment jsdom
import React from "react";
import { act, renderHook, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRunImport } from "@/lib/onboarding/data";
const { rpc, readBatch } = vi.hoisted(() => ({
  rpc: vi.fn(),
  readBatch: vi.fn(),
}));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: rpc }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({ organizationId: "org", user: { id: "actor" } }),
}));
vi.mock("@/lib/branch-filter", () => ({
  useWriteBranchId: () => "branch",
  useActivePropertyFilter: () => ({ branchId: "branch" }),
}));
vi.mock("@/lib/scoped-options", () => ({
  useScopedDepartments: () => ({ data: [] }),
  useScopedWorkers: () => ({ data: [] }),
}));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: readBatch }) }),
    }),
  },
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
afterEach(() => {
  cleanup();
  rpc.mockReset();
  readBatch.mockReset();
});
describe("operational import recovery after a lost completion response", () => {
  it.each([
    ["opening_stock", "neo_run_inventory_onboarding"],
    ["stock_thresholds", "neo_run_inventory_onboarding"],
    ["stock_items", "neo_run_stock_master_onboarding"],
    ["reservations", "neo_run_commercial_onboarding"],
    ["opening_balances", "neo_run_commercial_onboarding"],
  ])(
    "rechecks a completed %s batch with its existing command",
    async (domain, command) => {
      readBatch.mockResolvedValue({
        data: {
          id: "batch",
          branch_id: "branch",
          data_type: domain,
          stage: "completed",
        },
        error: null,
      });
      rpc.mockResolvedValue({
        data: {
          imported: 2,
          failed: 0,
          remaining: 0,
          next_row: 0,
          more: false,
        },
        error: null,
      });
      if (domain === "opening_stock") {
        rpc.mockImplementation(async (_client, routine) => {
          if (routine === "neo_inventory_import_preflight") {
            return {
              data: { ok: true, checked: 0, blocker_count: 0, blockers: [], read_only: true },
              error: null,
            };
          }
          return {
            data: { imported: 2, failed: 0, remaining: 0, next_row: 0, more: false },
            error: null,
          };
        });
      }
      const client = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
      });
      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
      const hook = renderHook(() => useRunImport(), { wrapper });
      await act(async () => {
        expect(
          await hook.result.current.mutateAsync({
            batchId: "batch",
            generateIdentifiers: false,
          }),
        ).toMatchObject({ imported: 2, failed: 0 });
      });
      if (domain === "opening_stock") {
        expect(rpc).toHaveBeenNthCalledWith(1, expect.anything(), "neo_inventory_import_preflight", {
          _batch: "batch",
        });
        expect(rpc).toHaveBeenNthCalledWith(2, expect.anything(), command, {
          _batch: "batch",
          _after: 0,
        });
      } else {
        expect(rpc).toHaveBeenCalledTimes(1);
        expect(rpc.mock.calls[0]![1]).toBe(command);
        expect(rpc.mock.calls[0]![2]).toEqual({ _batch: "batch", _after: 0 });
      }
    },
  );
});
