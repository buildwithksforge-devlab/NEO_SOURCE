// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { CollectionStage } from "@/components/finance/CollectionStage";

const actions = vi.hoisted(() => ({ settle: vi.fn(), mpesa: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({ Link: ({children}: { children: ReactNode }) => <a>{children}</a> }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ can: () => true }) }));
vi.mock("@/lib/pos-data", () => ({ useMyOpenShift: () => ({ data: null }) }));
vi.mock("@/lib/finance-controls", () => ({
  COLLECTION_SOURCES: { restaurant: "Restaurant" },
  usePendingCollections: () => ({ data: [{
    source: "restaurant", source_id: "saved-order", balance: 250, reference: "POS-TEST",
  }] }),
  useSettleCollection: () => ({ mutate: actions.settle, isPending: false }),
}));
vi.mock("@/components/payments/PaymentMethodPicker", () => ({
  methodsFor: (methods: string[]) => methods,
  PaymentMethodPicker: ({ methods, value, onChange }: {
    methods: string[]; value: string; onChange: (value: string) => void;
  }) => <select aria-label="Payment method" value={value} onChange={e => onChange(e.target.value)}>
    {methods.map(method => <option key={method}>{method}</option>)}
  </select>,
}));
vi.mock("@/components/payments/MpesaPromptDialog", () => ({
  MpesaPromptDialog: (props: unknown) => { actions.mpesa(props); return <p>M-Pesa collection view</p>; },
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("opens the provider flow for the exact restaurant bill without a manual receipt", () => {
  render(<CollectionStage />);
  fireEvent.click(screen.getByRole("button", { name: "Verify & collect" }));
  fireEvent.change(screen.getByLabelText("Payment method"), { target: {value: "mpesa"} });
  expect(screen.queryByRole("button", { name: "Collect and issue receipt" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open M-Pesa collection" }));
  expect(actions.mpesa).toHaveBeenCalledWith(expect.objectContaining({ sourceModule: "pos_order", sourceRecordId: "saved-order", balance: 250, recoveryOnly: false }));
  expect(actions.settle).not.toHaveBeenCalled();
});

it("opens provider recovery without collecting again", () => {
  render(<CollectionStage />);
  fireEvent.click(screen.getByRole("button", { name: "Verify & collect" }));
  fireEvent.click(screen.getByRole("button", { name: "Check existing M-Pesa payment" }));
  expect(actions.mpesa).toHaveBeenCalledWith(expect.objectContaining({ sourceRecordId: "saved-order", recoveryOnly: true }));
  expect(actions.settle).not.toHaveBeenCalled();
});
