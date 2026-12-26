// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { defaultTenantState } from "@/lib/tenant-defaults";
import { TenantProvider, useTenant } from "@/lib/tenant";

const mocks = vi.hoisted(() => ({
  scope: { user: { id: "staff-member" }, organizationId: null as string | null },
  load: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ useAuth: () => mocks.scope }));
vi.mock("@/lib/tenant-store", () => ({ loadTenant: mocks.load, saveTenant: vi.fn() }));

function WorkspaceName() {
  const { tenant, hydrated } = useTenant();
  return <div>{hydrated ? tenant.organization.name : "Loading workspace"}</div>;
}

it("hydrates only the resolved workspace and discards a previous workspace's late settings", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({
    matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })));
  const first = defaultTenantState();
  first.organization = { ...first.organization, id: "original", name: "Original Hotel" };
  const second = defaultTenantState();
  second.organization = { ...second.organization, id: "selected", name: "Selected Hotel" };
  let finishOriginal!: (value: typeof first) => void;
  mocks.load.mockReturnValueOnce(new Promise((resolve) => { finishOriginal = resolve; }));
  mocks.load.mockResolvedValueOnce(second);
  const queryClient = new QueryClient();
  const app = () => (
    <QueryClientProvider client={queryClient}>
      <TenantProvider><WorkspaceName /></TenantProvider>
    </QueryClientProvider>
  );
  try {
    const view = render(app());
    expect(mocks.load).not.toHaveBeenCalled();
    mocks.scope.organizationId = "original";
    view.rerender(app());
    expect(mocks.load).toHaveBeenCalledWith("original", expect.any(Function));

    mocks.scope.organizationId = "selected";
    view.rerender(app());
    await waitFor(() => expect(screen.getByText("Selected Hotel")).toBeTruthy());
    await act(async () => { finishOriginal(first); });
    view.rerender(app());
    expect(screen.getByText("Selected Hotel")).toBeTruthy();
    expect(screen.queryByText("Original Hotel")).toBeNull();
    expect(mocks.load).toHaveBeenCalledTimes(2);
    view.unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});
