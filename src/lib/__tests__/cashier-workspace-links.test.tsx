// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { CashierOperationalWorkspace } from "@/components/finance/CashierOperationalWorkspace";

const auth = vi.hoisted(() => ({
  permissionsLoaded: true,
  can: (module: string, feature: string, action: string) =>
    module === "finance" && feature === "collections" && action === "view",
}));

vi.mock("@/lib/auth", () => ({ useAuth: () => auth }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

afterEach(cleanup);

it("shows shortcuts only when their destination's capability is loaded and granted", () => {
  const view = render(<CashierOperationalWorkspace />);
  expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
    "/finance/collections",
  ]);

  auth.permissionsLoaded = false;
  view.rerender(<CashierOperationalWorkspace />);
  expect(screen.queryAllByRole("link")).toHaveLength(0);
});
