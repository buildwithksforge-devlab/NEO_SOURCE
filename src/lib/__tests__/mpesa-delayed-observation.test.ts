import { describe, expect, it } from "vitest";
import { mpesaObservationInterval, mpesaResultApplied, mpesaSupportsTotal, shouldCheckDelayedMpesa } from "@/lib/mpesa-application-result";

describe("delayed M-Pesa evidence", () => {
  it("requires a supported whole KES amount without silently rounding the bill", () => {
    expect(mpesaSupportsTotal(51, "KES")).toBe(true);
    expect(mpesaSupportsTotal("51", "KES")).toBe(true);
    for (const amount of [51.5, 0, -1, NaN, Infinity, null, true, "", Number.MAX_SAFE_INTEGER + 1]) {
      expect(mpesaSupportsTotal(amount, "KES")).toBe(false);
    }
    expect(mpesaSupportsTotal(51, "USD")).toBe(false);
  });
  it.each([undefined, "initiated", "pending", "unknown", "timeout", "cancelled", "failed"])(
    "keeps observing %s without treating it as collected money", (status) => {
      expect(mpesaObservationInterval(status, null)).toBe(4000);
      expect(mpesaResultApplied({ status, applied: true }, 0)).toBe(false);
    },
  );
  it("stops only after the saved success and requires matching atomic application", () => {
    expect(mpesaObservationInterval("success", null)).toBe(4000);
    expect(mpesaObservationInterval("success", "2026-12-10T08:00:00Z")).toBe(false);
    expect(mpesaResultApplied({ status: "success" }, 0)).toBe(false);
    expect(mpesaResultApplied({ status: "success", applied: true }, 0)).toBe(true);
  });

  it("queries Safaricom after a delayed callback only when a saved checkout can still be checked", () => {
    const now = Date.parse("2026-12-10T08:01:00Z");
    const attempt = {
      status: "pending",
      applied_at: null,
      checkout_request_id: "saved-checkout",
      created_at: "2026-12-10T08:00:30Z",
      last_query_at: null,
    };
    expect(shouldCheckDelayedMpesa(attempt, now - 1)).toBe(false);
    expect(shouldCheckDelayedMpesa(attempt, now)).toBe(true);
    expect(shouldCheckDelayedMpesa({ ...attempt, status: "unknown" }, now)).toBe(true);
    expect(shouldCheckDelayedMpesa({ ...attempt, checkout_request_id: null }, now)).toBe(false);
    expect(shouldCheckDelayedMpesa({ ...attempt, last_query_at: "2026-12-10T08:00:01Z" }, now)).toBe(false);
    expect(shouldCheckDelayedMpesa({ ...attempt, status: "success" }, now)).toBe(false);
    expect(shouldCheckDelayedMpesa({ ...attempt, applied_at: "2026-12-10T08:00:59Z" }, now)).toBe(false);
  });
});
