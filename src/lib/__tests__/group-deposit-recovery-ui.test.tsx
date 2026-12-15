// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GroupDepositTab } from "@/routes/_shell.pms.groups";

const { mutate, useMaster } = vi.hoisted(() => ({ mutate: vi.fn(), useMaster: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => () => ({}),
  Link: ({ children }: { children: React.ReactNode }) => <a href="/pms/folios/master">{children}</a>,
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ can: () => true, isAdmin: false }) }));
vi.mock("@/lib/branches", () => ({ useBranchScope: () => ({ branches: [] }) }));
vi.mock("@/lib/frontdesk-ops", () => ({
  useGroupBooking: () => ({ data: { branch_id: "property", master_folio_id: "master", status: "closed" } }),
  useRoomingList: () => ({ data: [], isLoading: false }),
  useGroupMasterFolio: useMaster,
  useRecordGroupDeposit: () => ({ mutate, isPending: false }),
  useEnsureGroupMasterFolio: () => ({ mutate: vi.fn(), isPending: false }),
  useConsolidateGroupFolios: () => ({ mutate: vi.fn(), isPending: false }),
}));

afterEach(() => {
  cleanup();
  mutate.mockReset();
  useMaster.mockReset();
});

function enterDeposit() {
  fireEvent.change(screen.getByLabelText(/Amount/), { target: { value: "125.50" } });
  fireEvent.change(screen.getByLabelText("Receipt or payment reference"), { target: { value: "BANK-REF-1" } });
}

it("lets staff recover an exact deposit after the master folio closes", () => {
  useMaster.mockReturnValue({ data: { id: "master", folio_number: "F-21", status: "closed", currency: "KES", balance: 0 } });
  render(<GroupDepositTab groupId="group" />);
  enterDeposit();
  fireEvent.click(screen.getByRole("button", { name: "Find deposit" }));
  expect(mutate).toHaveBeenCalledWith(
    { group: "group", amount: 125.5, method: "bank-transfer", reference: "BANK-REF-1" },
    expect.objectContaining({ onSuccess: expect.any(Function) }),
  );
});

it("does not submit a deposit when the linked master folio cannot be verified", () => {
  useMaster.mockReturnValue({ data: null, refetch: vi.fn() });
  render(<GroupDepositTab groupId="group" />);
  enterDeposit();
  const submit = screen.getByRole("button", { name: "Find deposit" }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  expect(mutate).not.toHaveBeenCalled();
});
