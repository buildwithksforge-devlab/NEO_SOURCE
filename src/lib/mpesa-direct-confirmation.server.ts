import { trustedRpc } from "@/lib/rpc-guard";
import { darajaTransactionDate } from "@/lib/mpesa.server";

const MAX_BODY_BYTES = 8192;
const encoder = new TextEncoder();

async function readNotice(request: Request): Promise<Record<string, unknown> | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    const value: unknown = JSON.parse(body + decoder.decode());
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function receiveDirectMpesaConfirmation(request: Request, token: string): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!/^[a-zA-Z0-9_-]{43,128}$/.test(token)) return new Response("Unauthorized", { status: 401 });
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return new Response("Expected JSON", { status: 415 });
  }
  const payload = await readNotice(request);
  if (!payload) return new Response("Invalid confirmation", { status: 400 });
  const shortcode = String(payload["BusinessShortCode"] ?? "").trim();
  const receipt = String(payload["TransID"] ?? "").trim().toUpperCase();
  const amount = String(payload["TransAmount"] ?? "").trim();
  const billReference = String(payload["BillRefNumber"] ?? "").trim().toUpperCase();
  const payerName = ["FirstName", "MiddleName", "LastName"]
    .map((field) => payload[field])
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map((value) => value.trim())
    .join(" ");
  if (!/^[0-9]{5,12}$/.test(shortcode) || !/^[A-Z0-9]{8,16}$/.test(receipt) ||
      !/^\d{1,9}(\.\d{1,2})?$/.test(amount) || billReference.length > 80) {
    return new Response("Invalid confirmation", { status: 422 });
  }
  try {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(token));
    const tokenDigest = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2,"0")).join("");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await trustedRpc(supabaseAdmin, "neo_mpesa_record_direct_notice_v2", {
      _token_digest: tokenDigest, _shortcode: shortcode, _receipt: receipt,
      _amount: amount, _bill_reference: billReference || null,
      _transaction_at: darajaTransactionDate(payload["TransTime"]),
      _payer_name: payerName.length > 0 && payerName.length <= 100 ? payerName : null,
    });
    if (error) return new Response("Confirmation intake unavailable", { status: 503 });
    if (data === "denied") return new Response("Unauthorized", { status: 401 });
    if (data === "conflict") return new Response("Receipt details conflict", { status: 409 });
    if (data === "invalid") return new Response("Invalid confirmation", { status: 422 });
    if (data === "stored") return Response.json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch {
    return new Response("Confirmation intake unavailable", { status: 503 });
  }
  return new Response("Confirmation intake unavailable", { status: 503 });
}
