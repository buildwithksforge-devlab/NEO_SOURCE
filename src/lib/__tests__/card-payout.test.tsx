// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CardPayoutCheck } from "@/components/finance/CardPayoutCheck";
import { compareCardPayout } from "@/lib/card-payout";

vi.mock("@tanstack/react-router", () => ({ Link: "a" }));

const payout = {
  gross: "1000", fees: "30", refunds: "", chargebacks: "", adjustments: "", bankCredit: "970",
};

it("shows the expected net and flags a changed bank variance", () => {
  render(<CardPayoutCheck currency="KES" credit="970" />);
  fireEvent.change(screen.getByLabelText("Captured total"), { target: { value: "1000" } });
  fireEvent.change(screen.getByLabelText("Fees deducted"), { target: { value: "30" } });
  expect(screen.getByText(/Amount matches the imported line/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Chargebacks deducted"), { target: { value: "0.15" } });
  expect(screen.getByText(/KES 0\.15/)).toBeTruthy();
});

it("keeps fees, refunds, disputes and signed adjustments separate in decimal arithmetic", () => {
  expect(compareCardPayout("KES", {
    ...payout, refunds: "10.05", chargebacks: "15.10", adjustments: "-2.01", bankCredit: "942.84",
  })).toEqual({ matches: true, expected: "942.84", difference: "0.00" });
  expect(compareCardPayout("KES", { ...payout, fees: "30.001" })).toHaveProperty("error");
  expect(compareCardPayout("KES", { ...payout, fees: "-30" })).toHaveProperty("error");
  expect(compareCardPayout("JPY", { ...payout, fees: "30.5" })).toHaveProperty("error");
  expect(compareCardPayout("", payout)).toHaveProperty("error");
});
