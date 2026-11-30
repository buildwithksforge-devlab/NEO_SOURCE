// @vitest-environment jsdom
import React from "react";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, it, expect, vi } from "vitest";
import { useExistingIdentities } from "@/lib/onboarding/data";
import { domainByKey } from "@/lib/onboarding/domains";
const { fetchPage, filters } = vi.hoisted(() => ({
  fetchPage: vi.fn(),
  filters: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ organizationId: "org" }) }));
vi.mock("@/lib/branch-filter", () => ({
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
      select: () => ({
        order: () => ({
          range: (start: number, end: number) => ({
            or: (filter: string) => {
              filters(filter);
              return fetchPage(start, end);
            },
          }),
        }),
      }),
    }),
  },
}));

afterEach(() => {
  cleanup();
  fetchPage.mockReset();
  filters.mockReset();
});
function show() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderHook(() => useExistingIdentities(domainByKey("stock_items")), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}
it("loads every page, includes shared items and matches codes exactly without fuzzy substitution", async () => {
  fetchPage.mockImplementation((start: number) =>
    Promise.resolve({
      data:
        start < 1000
          ? Array.from({ length: 500 }, (_, i) => ({
              id: `id${start + i}`,
              name: `Item ${start + i}`,
              sku: `OLD-${start + i}`,
              base_unit: "kg",
            }))
          : [{ id: "last", sku: "LEGACY-0001", name: "Last", base_unit: "kg" }],
      error: null,
    }),
  );
  const hook = show();
  await waitFor(() => expect(hook.result.current.isSuccess).toBe(true));
  expect(fetchPage).toHaveBeenCalledTimes(3);
  expect(filters).toHaveBeenCalledWith("branch_id.eq.branch,branch_id.is.null");
  expect(hook.result.current.data?.get("sku::legacy-0001")).toBe("last");
  expect(hook.result.current.data?.has("sku::legacy-1")).toBe(false);
});
it("does not pick an arbitrary target when historical identities conflict", async () => {
  fetchPage.mockResolvedValue({
    data: [
      { id: "a", sku: "DUP", name: "Same", base_unit: "kg" },
      { id: "b", sku: "DUP", name: "Same", base_unit: "kg" },
    ],
    error: null,
  });
  const hook = show();
  await waitFor(() => expect(hook.result.current.isSuccess).toBe(true));
  expect(hook.result.current.data?.has("sku::dup")).toBe(false);
});
it("reports a failed identity read instead of treating the catalogue as empty", async () => {
  fetchPage.mockResolvedValue({
    data: null,
    error: new Error("Identity read denied"),
  });
  const hook = show();
  await waitFor(() => expect(hook.result.current.isError).toBe(true));
  expect(hook.result.current.error?.message).toBe("Identity read denied");
});
