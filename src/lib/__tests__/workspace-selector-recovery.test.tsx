// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WorkspaceSelector } from "@/components/layout/WorkspaceSelector";

const state = vi.hoisted(() => ({
  refetch: vi.fn(),
  fetching: false,
}));

vi.mock("@/lib/auth", () => ({ useAuth: () => ({ organizationId: "current" }) }));
vi.mock("@/lib/workspaces", () => ({
  useMyWorkspaces: () => ({
    isError: true,
    isFetching: state.fetching,
    refetch: state.refetch,
  }),
  useSwitchWorkspace: () => ({ isPending: false }),
}));

it("offers a retry when the workspace list fails and disables it while fetching", () => {
  const view = render(<WorkspaceSelector />);
  const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Retry loading workspaces" });
  fireEvent.click(retry);
  expect(state.refetch).toHaveBeenCalledOnce();
  state.fetching = true;
  view.rerender(<WorkspaceSelector />);
  expect(retry.disabled).toBe(true);
  fireEvent.click(retry);
  expect(state.refetch).toHaveBeenCalledOnce();
});
