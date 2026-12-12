// @vitest-environment jsdom
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route } from "@/routes/_shell.inventory.index";
const { state } = vi.hoisted(() => ({
  state: {
    receive: false,
    receiveOrder: false,
    branchId: "property" as string | null,
    metricsError: null as Error | null,
  },
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ children, to, ...props }: React.ComponentProps<"a"> & { to?: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));
vi.mock("@/components/operations/OpsShared", () => ({
  OpsGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/inventory/ReceiveStockDialog", () => ({
  ReceiveStockDialog: () => null,
}));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({
    can: (module: string, action: string) =>
      (module === "inventory" && action === "stock.manage" && state.receive) ||
      (module === "procurement" &&
        action === "receiving.manage" &&
        state.receiveOrder),
  }),
}));
vi.mock("@/lib/tenant", () => ({
  useTenant: () => ({ tenant: { regional: { currencySymbol: "KES" } } }),
}));
vi.mock("@/lib/branch-filter", () => ({ useActivePropertyFilter: () => ({ branchId: state.branchId }) }));
vi.mock("@/components/pms/PmsShared", async () => ({
  QueryState: (await import("@/components/common/StateSystem")).QueryState,
}));
vi.mock("@/components/common/DataDisplay", () => ({
  PageHeader: ({
    title,
    actions,
  }: {
    title: string;
    actions: React.ReactNode;
  }) => (
    <header>
      <h1>{title}</h1>
      {actions}
    </header>
  ),
  SectionCard: ({
    title,
    children,
  }: {
    title: string;
    children: React.ReactNode;
  }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
  StatCard: ({ label, value }: { label: string; value: string }) => (
    <div data-testid="metric">
      {label}: {value}
    </div>
  ),
  StatusPill: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
}));
vi.mock("@/lib/inventory-data", () => {
  const empty = () => ({ data: [], isLoading: false, error: null });
  return {
    useInventoryMetrics: () => ({
      data: state.metricsError
        ? undefined
        : { stock_value: 200, item_count: 1 },
      isLoading: false,
      error: state.metricsError,
    }),
    useStockItems: empty,
    useReorderSuggestions: empty,
    useReplenishmentRecommendations: empty,
    useExpiringBatches: empty,
    useStockMovements: empty,
    useRaiseReorderRequest: () => ({ isPending: false }),
    reorderQuantityFor: () => 0,
  };
});
afterEach(() => {
  cleanup();
  state.receive = false;
  state.receiveOrder = false;
  state.branchId = "property";
  state.metricsError = null;
});
function show() {
  const Page = Route.options.component as React.ComponentType;
  return render(<Page />);
}
describe("inventory action visibility after the operating workflows", () => {
  it("does not offer direct receipt or PO receiving to a dashboard viewer", () => {
    show();
    expect(screen.queryByRole("button", { name: "Receive stock" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Receive against PO" }),
    ).toBeNull();
  });
  it("offers each receiving path only with its own capability", () => {
    state.receiveOrder = true;
    show();
    expect(
      screen.getByRole("link", { name: "Receive against PO" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Receive stock" })).toBeNull();
    cleanup();
    state.receive = true;
    state.receiveOrder = false;
    show();
    expect(screen.getByRole("button", { name: "Receive stock" })).toBeTruthy();
    expect(
      screen.queryByRole("link", { name: "Receive against PO" }),
    ).toBeNull();
  });
  it("shows a property/load error instead of inventing zero-value inventory cards", () => {
    state.metricsError = new Error(
      "Select a single property to view inventory metrics.",
    );
    show();
    expect(screen.queryAllByTestId("metric")).toHaveLength(0);
    expect(
      screen.getByText(/Select a single property to view inventory metrics/),
    ).toBeTruthy();
  });
  it("asks for a property instead of reporting that replenishment is clear across all properties", () => {
    state.branchId = null;
    show();
    expect(screen.getByText("Select one property to see its reorder suggestions.")).toBeTruthy();
    expect(screen.getByText("Select one property to see its open recommendations.")).toBeTruthy();
  });
});
