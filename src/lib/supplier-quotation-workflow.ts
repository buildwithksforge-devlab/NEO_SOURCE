/** Shared client interpretation of the existing supplier RFQ command. */
export function quotationBlockReason(
  rfq: {
    closes_at?: string | null;
    response_state?: string;
    response?: { status: string } | null;
  },
  now = Date.now(),
): string | null {
  if (rfq.response?.status === "selected" || rfq.response_state === "selected")
    return "This quotation has been selected and is locked.";
  if (rfq.response_state === "ordered")
    return "This request already has a purchase order.";
  if (rfq.response_state === "request-unavailable")
    return "This purchase request is no longer available for quotations.";
  const closing = rfq.closes_at ? Date.parse(rfq.closes_at) : null;
  if (
    rfq.response_state === "closed" ||
    (closing !== null && Number.isFinite(closing) && now > closing)
  )
    return "This invitation has closed.";
  if (closing !== null && !Number.isFinite(closing))
    return "The invitation closing date could not be verified. Refresh the invitations.";
  if (rfq.response_state && rfq.response_state !== "accepting-quotations")
    return "This invitation is not currently accepting quotations.";
  return null;
}

function receipt(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(
      "The server did not confirm the saved record. Retry without changing the submission.",
    );
  return value as Record<string, unknown>;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function assertRfqCreated(value: unknown): {
  id: string;
  rfq_number: string;
} {
  const row = receipt(value);
  if (
    typeof row["id"] !== "string" ||
    !uuid.test(row["id"]) ||
    typeof row["rfq_number"] !== "string" ||
    !row["rfq_number"].trim()
  )
    throw new Error(
      "The server did not confirm the RFQ and its number. Retry without changing the invitation.",
    );
  return { id: row["id"], rfq_number: row["rfq_number"] };
}
export function assertQuotationSubmitted(value: unknown): {
  quotation_id: string;
  quotation_number: string;
  total_amount: number;
} {
  const row = receipt(value);
  if (
    typeof row["quotation_id"] !== "string" ||
    !uuid.test(row["quotation_id"]) ||
    typeof row["quotation_number"] !== "string" ||
    !row["quotation_number"].trim() ||
    row["total_amount"] === null ||
    row["total_amount"] === undefined ||
    row["total_amount"] === "" ||
    !["number", "string"].includes(typeof row["total_amount"]) ||
    !Number.isFinite(Number(row["total_amount"])) ||
    Number(row["total_amount"]) < 0
  )
    throw new Error(
      "The server did not confirm the quotation and its value. Retry without changing the prices.",
    );
  return {
    quotation_id: row["quotation_id"],
    quotation_number: row["quotation_number"],
    total_amount: Number(row["total_amount"]),
  };
}
