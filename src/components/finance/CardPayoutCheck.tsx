import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { compareCardPayout } from "@/lib/card-payout";

const fields = [
  ["gross", "Captured total"],
  ["fees", "Fees deducted"],
  ["refunds", "Refunds deducted"],
  ["chargebacks", "Chargebacks deducted"],
  ["adjustments", "Other adjustments (signed)"],
] as const;

export function CardPayoutCheck({ credit, currency }: { credit: string; currency: string }) {
  const [amounts, setAmounts] = useState({
    gross: "", fees: "", refunds: "", chargebacks: "", adjustments: "",
  });
  const check = amounts.gross.trim()
    ? compareCardPayout(currency, { ...amounts, bankCredit: credit })
    : null;

  return (
    <div className="space-y-3 rounded-md border p-4">
      <h3 className="text-sm font-semibold">Check card payout</h3>
      <p className="text-sm text-muted-foreground">
        Enter amounts from the provider batch in {currency || "the bank account currency"}.
        Imported bank credit {currency} {credit}. This check compares amounts only.
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {fields.map(([key, label]) => (
          <label key={key} className="space-y-1 text-sm">
            <span>{label}</span>
            <Input
              inputMode="decimal"
              value={amounts[key]}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setAmounts((previous) => ({ ...previous, [key]: value }));
              }}
            />
          </label>
        ))}
      </div>
      <div aria-live="polite" className="text-sm">
        {check && ("error" in check
          ? check.error
          : `Expected payout ${currency} ${check.expected}. ${check.matches
            ? "Amount matches the imported line. Verify the batch reference and journal."
            : `Bank credit less expected payout differs by ${currency} ${check.difference}.`}`)}
      </div>
      <Button variant="outline" size="sm" asChild>
        <Link to="/finance/journals">Open journals</Link>
      </Button>
    </div>
  );
}
