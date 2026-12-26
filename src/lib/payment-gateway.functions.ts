/**
 * Card terminal / QR gateway hand-off.
 *
 * NEØ speaks one contract to any processor, so a terminal supplier or QR app can
 * be plugged in with a URL and a key rather than a code change:
 *
 *   POST <endpoint_url>
 *   Authorization: Bearer <secret>            (only when a secret name is configured)
 *   {
 *     "intent_id":    "<uuid>",               our reference for this request
 *     "amount":       1500.00,
 *     "currency":     "KES",
 *     "reference":    "REQ-8A21C4F0",
 *     "method":       "card-terminal" | "qr",
 *     "terminal_id":  "<from configuration, optional>",
 *     "merchant_id":  "<from configuration, optional>",
 *     "callback_url": "https://<this site>/api/public/payments/callback/<token>",
 *     "environment":  "sandbox" | "production"
 *   }
 *
 * The processor may answer straight away:
 *   { "status": "approved" | "declined" | "cancelled" | "pending",
 *     "reference": "<their own reference>", "message": "..." }
 * For card, the adapter sends "approved" only after capture. An authorization
 * alone stays pending. The processor can also answer later by calling
 * callback_url with the same shape. Either way the
 * money is only ever settled by the processor's own answer — never by NEØ
 * assuming the request succeeded.
 *
 * Nothing here invents a processor. With no connected, enabled integration the
 * request is refused with the exact reason, and the checkout says so.
 */
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { managedRequestDeadline } from "@/lib/managed-request-deadline";

export type GatewayDispatch = {
  ok: boolean;
  reason?: string;
  detail?: string;
  state?: string;
  providerReference?: string | null;
  /** What the guest scans, when a QR provider answered with a code to show. */
  qrPayload?: string | null;
  qrImageUrl?: string | null;
};

type AttemptRow = {
  id: string;
  organization_id: string;
  branch_id: string | null;
  method: string;
  provider_code: string | null;
  amount: number;
  currency: string | null;
  reference: string | null;
  state: string;
  environment: string | null;
};

type ConnectionRow = {
  enabled: boolean;
  status: string;
  environment: string | null;
  configuration: Record<string, unknown> | null;
  secret_names: unknown;
};

const TERMINAL_OUTCOMES = new Set([
  "approved",
  "declined",
  "cancelled",
  "timeout",
  "reversed",
  "refunded",
]);

function callbackBase(): string | null {
  const configured = process.env["PUBLIC_SITE_URL"];
  if (configured) return configured.replace(/\/$/, "");
  const request = getRequest();
  return request ? new URL(request.url).origin : null;
}

type RpcClient = {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{
    data: { ok?: boolean; state?: string; attempt_id?: string } | null;
    error: unknown;
  }>;
};

/** Records "sent to the processor" or "could not be sent", never an outcome. */
async function markSent(
  client: unknown,
  intentId: string,
  opts: { reference?: string | undefined; detail?: string | undefined; failed: boolean },
): Promise<boolean> {
  try {
    const { data, error } = await (client as RpcClient).rpc("neo_payment_intent_mark_sent", {
      _intent: intentId,
      ...(opts.reference ? { _provider_reference: opts.reference } : {}),
      ...(opts.detail ? { _detail: opts.detail } : {}),
      _failed: opts.failed,
    });
    return !error && data?.ok === true && data.state === (opts.failed ? "failed" : "pending");
  } catch {
    return false;
  }
}

const unrecordedDispatch: GatewayDispatch = {
  ok: false,
  reason: "dispatch_state_unrecorded",
  detail:
    "The processor was contacted, but NEØ could not save its response. Check this payment before starting another request.",
  state: "pending",
};

export const dispatchPaymentIntent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { intentId: string }) => {
    if (!input?.intentId) throw new Error("An intent is required");
    return input;
  })
  .handler(async ({ data, context }): Promise<GatewayDispatch> => {
    const { supabase } = context;

    const { data: attempt } = await supabase
      .from("payment_attempts")
      .select(
        "id, organization_id, branch_id, method, provider_code, amount, currency, reference, state, environment",
      )
      .eq("payment_table", "payment_intents")
      .eq("payment_id", data.intentId)
      .maybeSingle();

    const row = attempt as AttemptRow | null;
    if (!row) return { ok: false, reason: "intent_not_found" };
    if (row.state !== "requested") {
      return { ok: true, state: row.state, detail: "This request has already been sent." };
    }
    if (!row.provider_code) return { ok: false, reason: "not_provider_backed" };

    const providerConnections = supabase
      .from("integration_connections")
      .select("enabled, status, environment, configuration, secret_names")
      .eq("organization_id", row.organization_id)
      .eq("provider_code", row.provider_code);
    const scopedConnections = row.branch_id
      ? providerConnections.or(`branch_id.eq.${row.branch_id},branch_id.is.null`)
      : providerConnections.is("branch_id", null);
    const { data: conn, error: connectionError } = await scopedConnections
      .order("branch_id", { ascending: true, nullsFirst: false })
      .limit(1)
      .maybeSingle();

    const connection = conn as ConnectionRow | null;
    if (connectionError)
      return {
        ok: false,
        reason: "provider_lookup_failed",
        detail: "The payment connection could not be verified for this property.",
      };
    if (!connection || !connection.enabled || connection.status !== "connected") {
      return {
        ok: false,
        reason: "provider_not_connected",
        detail: "No processor is connected for this method, so nothing can be sent.",
      };
    }
    if (row.environment !== (connection.environment ?? "sandbox")) {
      return {
        ok: false,
        reason: "provider_environment_changed",
        detail: "The processor environment changed after this request was opened.",
      };
    }

    const config = (connection.configuration ?? {}) as Record<string, unknown>;
    const endpoint = String(config["endpoint_url"] ?? "").trim();
    if (!endpoint.startsWith("https://")) {
      return {
        ok: false,
        reason: "endpoint_missing",
        detail: "The processor has no secure request address configured yet.",
      };
    }

    const { forwardGatewayOutcome, gatewayCallbackMode, managedGatewayCallbackUrl } =
      await import("@/lib/managed-gateway-callback.server");
    const request = getRequest();
    const requestSignal = request?.signal ?? new AbortController().signal;
    const callbackMode = gatewayCallbackMode(request);
    const base = callbackMode === "local" ? callbackBase() : null;
    if (callbackMode === "disabled" || (callbackMode === "local" && !base)) {
      return {
        ok: false,
        reason: "callback_unavailable",
        detail: "This request has no answer address.",
      };
    }

    const secretName = String(config["secret_name"] ?? "").trim();
    const { resolveConnectorSecret } = await import("@/lib/connector-secret.server");
    const resolvedSecret = resolveConnectorSecret(secretName);
    if (resolvedSecret.status === "invalid") {
      return {
        ok: false,
        reason: "secret_name_not_allowed",
        detail: "Connector secret names must start with NEO_CONNECTOR_.",
      };
    }
    const secret = resolvedSecret.value;
    if (resolvedSecret.status === "missing") {
      return {
        ok: false,
        reason: "secret_missing",
        detail: `The processor key ${secretName} has not been saved for this workspace.`,
      };
    }

    const callbackToken = `${crypto.randomUUID()}${crypto.randomUUID()}`;
    const { data: claim, error: claimError } = await (
      supabase as unknown as {
        rpc: (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ data: unknown; error: { message: string } | null }>;
      }
    ).rpc("neo_payment_intent_claim_dispatch", {
      _intent: data.intentId,
      _token: callbackToken,
    });
    if (claimError) {
      return {
        ok: false,
        reason: "dispatch_claim_failed",
        detail: "The payment request could not be safely started.",
      };
    }
    const claimResult = (claim ?? {}) as { ok?: boolean; claimed?: boolean; state?: string };
    if (!claimResult.ok) {
      return {
        ok: false,
        reason: "dispatch_claim_failed",
        detail: "The payment request could not be safely started.",
      };
    }
    if (!claimResult.claimed) {
      return {
        ok: true,
        state: claimResult.state ?? "pending",
        detail: "This payment request is already being sent. No second request was made.",
      };
    }

    const payload = {
      intent_id: data.intentId,
      amount: Number(row.amount),
      currency: row.currency ?? "KES",
      reference: row.reference,
      method: row.method,
      terminal_id: config["terminal_id"] ?? null,
      merchant_id: config["merchant_id"] ?? null,
      callback_url: callbackMode === "managed"
        ? managedGatewayCallbackUrl(callbackToken)
        : `${base}/api/public/payments/callback/${callbackToken}`,
      environment: row.environment ?? connection.environment ?? "sandbox",
    };

    let answer: {
      status?: string;
      reference?: string;
      message?: string;
      qr_payload?: string;
      qr_string?: string;
      qr_image_url?: string;
    } = {};
    const deadline = managedRequestDeadline(requestSignal, 20_000);
    try {
      const res = await fetch.call(globalThis, endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: deadline.signal,
      });
      const text = await res.text();
      try {
        const value: unknown = text ? JSON.parse(text) : null;
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const fields = value as Record<string, unknown>;
          answer = Object.fromEntries(
            ["status", "reference", "message", "qr_payload", "qr_string", "qr_image_url"]
              .filter((field) => typeof fields[field] === "string")
              .map((field) => [field, fields[field]]),
          );
        }
      } catch {
        answer = {};
      }
      if (!res.ok) {
        const unresolved = res.status >= 500 || [408, 429].includes(res.status);
        const recorded = await markSent(supabase, data.intentId, {
          reference: answer.reference,
          detail: unresolved ? "The processor did not confirm the outcome. Check the existing payment."
            : `The processor refused the request (${res.status}).`,
          failed: !unresolved,
        });
        if (!recorded) return unrecordedDispatch;
        return {
          ok: false,
          reason: unresolved ? "provider_outcome_unknown" : "provider_rejected",
          detail: unresolved ? "Check the existing payment before starting another request." : `Processor returned ${res.status}.`,
          state: unresolved ? "pending" : "failed",
        };
      }
    } catch {
      const detail =
        "The processor did not confirm receipt of this request. Check its status before starting another payment.";
      if (!(await markSent(supabase, data.intentId, { detail, failed: false }))) {
        return unrecordedDispatch;
      }
      return { ok: false, reason: "provider_outcome_unknown", detail, state: "pending" };
    } finally {
      deadline.dispose();
    }

    const status = String(answer.status ?? "pending").toLowerCase();

    // Some terminals answer on the spot. That answer is the processor's own, so
    // it settles the payment through the same path the webhook uses.
    if (TERMINAL_OUTCOMES.has(status)) {
      let applied: { data: unknown; error: unknown };
      if (callbackMode === "managed") {
        const response = await forwardGatewayOutcome(callbackToken, {
          outcome: status, reference: answer.reference ?? null, detail: answer.message ?? null,
        }, requestSignal);
        applied = { data: await response.json(), error: !response.ok };
      } else {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const admin = supabaseAdmin as unknown as RpcClient;
        applied = await admin.rpc("neo_payment_intent_apply", {
          _token: callbackToken,
          _outcome: status,
          _provider_reference: answer.reference ?? undefined,
          _detail: answer.message ?? null,
          _payload: answer as Record<string, unknown>,
        });
      }
      const result = applied.data as {
        ok?: boolean;
        state?: string;
        refund_reconciliation_required?: boolean;
      } | null;
      if (result?.refund_reconciliation_required === true) {
        return {
          ok: false,
          reason: "refund_reconciliation_required",
          detail: "Finance must reconcile the provider's refund before it can be recorded.",
          ...(typeof result.state === "string" ? { state: result.state } : {}),
          providerReference: answer.reference ?? null,
        };
      }
      if (applied.error || result?.ok !== true) {
        return {
          ok: false,
          reason: "provider_outcome_unrecorded",
          detail:
            "NEØ could not record the processor's answer. Check the existing payment before retrying.",
          state: "pending",
        };
      }
      return { ok: true, state: status, providerReference: answer.reference ?? null };
    }

    if (
      !(await markSent(supabase, data.intentId, {
        reference: answer.reference,
        detail: answer.message,
        failed: false,
      }))
    )
      return unrecordedDispatch;

    // A QR provider answers with the code the guest scans. It is kept on the
    // attempt so the till can show it again after a refresh, and it is never
    // treated as payment — only the webhook confirms money.
    const qrPayload = answer.qr_payload ?? answer.qr_string ?? null;
    const qrImageUrl = answer.qr_image_url ?? null;
    if (qrPayload || qrImageUrl) {
      try {
        const { data: saved, error } = await (supabase as unknown as RpcClient).rpc(
          "neo_payment_intent_set_provider_payload",
          {
            _intent: data.intentId,
            _payload: {
              qr_payload: qrPayload,
              qr_image_url: qrImageUrl,
              reference: answer.reference ?? null,
            },
          },
        );
        if (error || saved?.ok !== true || typeof saved.attempt_id !== "string")
          return {
            ok: false,
            reason: "qr_payload_unrecorded",
            detail:
              "The processor returned a QR code, but NEØ could not save it. Check this payment before retrying.",
            state: "pending",
          };
      } catch {
        return {
          ok: false,
          reason: "qr_payload_unrecorded",
          detail:
            "The processor returned a QR code, but NEØ could not save it. Check this payment before retrying.",
          state: "pending",
        };
      }
    }

    return {
      ok: true,
      state: "pending",
      providerReference: answer.reference ?? null,
      qrPayload,
      qrImageUrl,
    };
  });
