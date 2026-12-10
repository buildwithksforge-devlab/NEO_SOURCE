import { managedRequestDeadline, managedTransportFailure } from "./managed-request-deadline";

const MANAGED_ORIGIN = "https://horizon-prime-os.lovable.app";

export function gatewayCallbackMode(request: Request | null | undefined): "managed" | "disabled" | "local" {
  if (!request || new URL(request.url).origin === MANAGED_ORIGIN ||
      process.env["NEO_LOVABLE_BRIDGE_ENABLED"] !== "true") return "local";
  return process.env["NEO_LOVABLE_BRIDGE_CALLBACKS_ENABLED"] === "true" ? "managed" : "disabled";
}

export function managedGatewayCallbackUrl(token: string): string {
  return `${MANAGED_ORIGIN}/api/public/payments/callback/${encodeURIComponent(token)}`;
}

export async function forwardGatewayOutcome(token: string, payload: {
  outcome: string;
  reference: string | null;
  detail: string | null;
}, signal: AbortSignal): Promise<Response> {
  const deadline = managedRequestDeadline(signal, 15_000);
  try {
    const response = await fetch.call(globalThis, managedGatewayCallbackUrl(token), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: deadline.signal,
    });
    const value: unknown = await response.json().catch(() => null);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const result = value as Record<string, unknown>;
      if (response.ok && result["ok"] === true && typeof result["state"] === "string") {
        return Response.json({
          ok: true, state: result["state"],
          ...(result["refund_reconciliation_required"] === true ? { refund_reconciliation_required: true } : {}),
        }, { headers: { "Cache-Control": "private, no-store" } });
      }
      if (response.status === 401 && result["reason"] === "unknown_token") {
        return Response.json({ ok: false, reason: "unknown_token" }, { status: 401 });
      }
      if (response.status === 409) {
        if (result["refund_reconciliation_required"] === true || result["reason"] === "refund_reconciliation_required") {
          return Response.json({ ok: false, refund_reconciliation_required: true }, { status: 409 });
        }
        return Response.json({ ok: false, reason: "outcome_conflict" }, { status: 409 });
      }
    }
  } catch (error) {
    // The managed backend may have applied the result. Never resend the payment request.
    console.error("Managed processor callback transport failed", managedTransportFailure(error));
  } finally {
    deadline.dispose();
  }
  return Response.json({ ok: false, reason: "outcome_unavailable" }, { status: 503 });
}
