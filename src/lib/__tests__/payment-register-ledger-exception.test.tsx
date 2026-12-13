// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Route } from "@/routes/_shell.finance.payments";

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ can: () => false }) }));
vi.mock("@/lib/finance-data", () => ({
  useFinanceFactScope: () => ({ branchId: "property", from: "2026-12-01", to: "2026-12-13" }),
}));
const journal = vi.hoisted(() => ({ loading: false }));
vi.mock("@/lib/payment-lifecycle", () => ({
  usePaymentLifecycle: () => ({
    error: journal.loading ? null : new Error("Ledger unavailable"),
    isLoading: journal.loading,
    data: undefined,
  }),
}));
vi.mock("@/components/finance/DeliveryTillVerification", () => ({ DeliveryTillVerification: () => null }));
vi.mock("@/lib/payment-register", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/payment-register")>();
  return {
    ...actual,
    useVerifyManualTender: () => ({ mutate: vi.fn(), isPending: false }),
    usePaymentRegister: () => ({
      isLoading: false, error: null, data: [{
        id: "attempt", payment_id: "receipt", branch_id: "property", payment_table: "pos_payments",
        source_module: "pos", source_record_id: "sale", state: "confirmed", method: "card",
        amount: 75, currency: "USD", manual_tender: true, verified_at: null,
        requested_at: "2026-12-13T10:00:00Z", reference: "CARD-RECEIPT-7",
      }],
    }),
  };
});
vi.mock("@/components/finance/FinanceShared", () => ({
  financeHead: () => ({}),
  FinanceGuard: ({ children }: { children: ReactNode }) => children,
  FinanceEmpty: () => null,
  FinanceQueryState: ({ children, error }: { children: ReactNode; error?: Error | null }) =>
    error ? <p role="alert">{error.message}</p> : children,
  DataTable: ({ children }: { children: ReactNode }) => <table><tbody>{children}</tbody></table>,
  FinStatus: ({ value }: { value: string }) => <span>{value}</span>,
}));

afterEach(() => {
  cleanup();
  journal.loading = false;
});

it("shows the confirmed collection and its currency when the ledger lookup fails", () => {
  const PaymentRegisterPage = Route.options.component as ComponentType;
  render(<PaymentRegisterPage />);

  expect(screen.getByText("CARD-RECEIPT-7")).toBeTruthy();
  expect(screen.getByText("Collection confirmed")).toBeTruthy();
  expect(screen.getAllByText("USD 75.00")).toHaveLength(2);
  expect(screen.queryByText("KES 75.00")).toBeNull();
  expect(screen.getByText(/Ledger details could not be loaded/)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps a confirmed receipt visible while journal details load", () => {
  journal.loading = true;
  const PaymentRegisterPage = Route.options.component as ComponentType;
  render(<PaymentRegisterPage />);

  expect(screen.getByText("CARD-RECEIPT-7")).toBeTruthy();
  expect(screen.getByText("Collection confirmed")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("Loading journal details");
  expect(screen.queryByText(/Ledger details could not be loaded/)).toBeNull();
});
