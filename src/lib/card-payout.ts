type PayoutAmounts = {
  gross: string;
  fees: string;
  refunds: string;
  chargebacks: string;
  adjustments: string;
  bankCredit: string;
};

function minorUnits(value: string, digits: number): bigint | null {
  const match = /^(-?)(\d{1,15})(?:\.(\d+))?$/.exec(value.trim());
  if (!match || (match[3]?.length ?? 0) > digits) return null;
  const amount = BigInt(match[2] + (match[3] ?? "").padEnd(digits, "0"));
  return match[1] ? -amount : amount;
}

function decimal(value: bigint, digits: number): string {
  const absolute = value < 0n ? -value : value;
  const amount = absolute.toString().padStart(digits + 1, "0");
  const sign = value < 0n ? "-" : "";
  return digits ? sign + amount.slice(0, -digits) + "." + amount.slice(-digits) : sign + amount;
}

export function compareCardPayout(currency: string, values: PayoutAmounts) {
  if (!/^[A-Z]{3}$/.test(currency) || currency === "XXX" || currency === "XTS") {
    return { error: "Select a bank account with a configured settlement currency." } as const;
  }
  const digits = new Intl.NumberFormat("en", { style: "currency", currency })
    .resolvedOptions().maximumFractionDigits ?? 2;
  const gross = minorUnits(values.gross, digits);
  const fees = minorUnits(values.fees || "0", digits);
  const refunds = minorUnits(values.refunds || "0", digits);
  const chargebacks = minorUnits(values.chargebacks || "0", digits);
  const adjustments = minorUnits(values.adjustments || "0", digits);
  const bankCredit = minorUnits(values.bankCredit, digits);
  if (gross === null || fees === null || refunds === null || chargebacks === null ||
      adjustments === null || bankCredit === null) {
    return { error: "Enter amounts at the precision of the settlement currency." } as const;
  }
  if (gross <= 0n || fees < 0n || refunds < 0n || chargebacks < 0n || bankCredit <= 0n) {
    return { error: "Use a positive gross and bank credit, and enter deductions as positive amounts." } as const;
  }
  const expected = gross - fees - refunds - chargebacks + adjustments;
  const difference = bankCredit - expected;
  return {
    expected: decimal(expected, digits),
    difference: decimal(difference, digits),
    matches: difference === 0n,
  };
}
