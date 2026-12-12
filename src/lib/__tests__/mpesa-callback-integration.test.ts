/**
 * M-Pesa callback integration contract.
 *
 * Simulates Safaricom posting an STK result to the tenant callback URL and
 * proves the whole chain: the tenant token is resolved, the matching
 * transaction is found, the apply routine is dispatched on the trusted
 * service-role client (never blocked by the browser session guard) with the
 * values the provider sent, and the provider is only acknowledged when the
 * payment was actually applied to its folio/order transaction.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "@/routes/api/public/mpesa.callback.$token";

const queryState = vi.hoisted(() => ({
  resultCode: "0",
  unavailable: false,
}));

type Insert = Record<string, unknown>;

const inserts: { table: string; row: Insert }[] = [];
const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];
let transactionOwnerOrg = "org-1";
let appliedTimeout = false;
let applyResult: { data: unknown; error: { message: string } | null } = {
  data: { applied: true, status: "success" },
  error: null,
};

function makeAdmin() {
  const builder = (table: string) => {
    const state: Record<string, unknown> = {};
    const api: Record<string, unknown> = {
      select: () => api,
      eq: (col: string, val: unknown) => {
        state[col] = val;
        return api;
      },
      insert: async (row: Insert) => {
        inserts.push({ table, row });
        return { data: null, error: null };
      },
      maybeSingle: async () => {
        if (table === "mpesa_settings") {
          return state["callback_token"] === "tenant-token-1234567890"
            ? { data: { organization_id: "org-1" }, error: null }
            : { data: null, error: null };
        }
        if (table === "mpesa_transactions") {
          return state["organization_id"] === transactionOwnerOrg &&
            state["checkout_request_id"] === "ws_CO_1"
            ? {
                data: {
                  id: "txn-1",
                  status: appliedTimeout ? "timeout" : "pending",
                  applied_at: appliedTimeout ? "2026-08-30T09:40:00Z" : null,
                  amount: 2500,
                  merchant_request_id: "mr-1",
                },
                error: null,
              }
            : { data: null, error: null };
        }
        return { data: null, error: null };
      },
    };
    return api;
  };
  return {
    from: (table: string) => builder(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return applyResult;
    },
  };
}

vi.mock("@/integrations/supabase/client.server", () => ({
  get supabaseAdmin() {
    return makeAdmin();
  },
}));

vi.mock("@/lib/mpesa.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mpesa.server")>();
  return {
    ...actual,
    loadMpesaCredentials: vi.fn(async () => ({ organizationId: "org-1" })),
    stkQuery: vi.fn(async () =>
      queryState.unavailable
        ? { ok: false as const, status: "network", detail: "unavailable" }
        : {
            ok: true as const,
            data: {
              ResultCode: queryState.resultCode,
              ResultDesc: "Daraja verified result",
              CheckoutRequestID: "ws_CO_1",
              MerchantRequestID: "mr-1",
            },
          },
    ),
  };
});

const payload = (resultCode: number) => ({
  Body: {
    stkCallback: {
      MerchantRequestID: "mr-1",
      CheckoutRequestID: "ws_CO_1",
      ResultCode: resultCode,
      ResultDesc:
        resultCode === 0
          ? "The service request is processed successfully."
          : "Request cancelled by user",
      CallbackMetadata: {
        Item: [
          { Name: "Amount", Value: 2500 },
          { Name: "MpesaReceiptNumber", Value: "SFG1A2B3C4" },
          { Name: "TransactionDate", Value: 20260830124500 },
          { Name: "PhoneNumber", Value: 254712345678 },
        ],
      },
    },
  },
});

async function post(token: string, body: unknown) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handler = (Route.options as any).server.handlers.POST;
  return (await handler({
    request: new Request("https://example.test/api/public/mpesa/callback/x", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    params: { token },
  })) as Response;
}

describe("M-Pesa STK callback", () => {
  beforeEach(() => {
    inserts.length = 0;
    rpcCalls.length = 0;
    transactionOwnerOrg = "org-1";
    appliedTimeout = false;
    queryState.resultCode = "0";
    queryState.unavailable = false;
    applyResult = { data: { applied: true, status: "success" }, error: null };
  });

  it("rejects an unknown tenant token before reading anything", async () => {
    const res = await post("not-a-real-token-xx", payload(0));
    expect(res.status).toBe(401);
    expect(rpcCalls).toHaveLength(0);
  });

  it("does not acknowledge or settle a direct Paybill notification on the STK endpoint", async () => {
    const directPayment = { TransID: "QWERTY1234", BillRefNumber: "POS-42", TransAmount: "2500.00" };
    const res = await post("tenant-token-1234567890", directPayment as unknown as ReturnType<typeof payload>);
    expect(res.status).toBe(422);
    expect(rpcCalls).toHaveLength(0);
    expect(inserts.at(-1)?.row).toMatchObject({ accepted: false });
  });

  it("does not resolve another tenant's transaction through a valid callback token", async () => {
    transactionOwnerOrg = "org-2";
    const res = await post("tenant-token-1234567890", payload(0));

    expect(res.status).toBe(503);
    expect(rpcCalls).toHaveLength(0);
    expect(inserts.find((i) => i.table === "mpesa_callback_events")?.row).toMatchObject({
      organization_id: "org-1",
      accepted: false,
      retryable: true,
    });
  });

  it("applies a successful payment to its transaction and acknowledges the provider", async () => {
    const res = await post("tenant-token-1234567890", payload(0));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ResultCode: 0 });

    expect(rpcCalls).toHaveLength(1);
    const call = rpcCalls[0]!;
    expect(call.name).toBe("neo_mpesa_apply_result");
    expect(call.args["_transaction"]).toBe("txn-1");
    expect(call.args["_result_code"]).toBe(0);
    expect(call.args["_receipt"]).toBe("SFG1A2B3C4");
    expect(call.args["_transaction_date"]).toBe("2026-08-30T09:45:00.000Z");
    expect(call.args["_source"]).toBe("callback");
  });

  it("applies a cancelled result rather than dropping it", async () => {
    queryState.resultCode = "1032";
    await post("tenant-token-1234567890", payload(1032));
    expect(rpcCalls[0]!.args["_result_code"]).toBe(1032);
  });

  it("verifies a late successful callback after an earlier applied timeout", async () => {
    appliedTimeout = true;
    const res = await post("tenant-token-1234567890", payload(0));
    expect(res.status).toBe(200);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]?.args).toMatchObject({ _result_code: 0, _receipt: "SFG1A2B3C4" });
  });

  it("rejects a successful callback whose amount only matches after rounding", async () => {
    const body = payload(0);
    body.Body.stkCallback.CallbackMetadata.Item[0]!.Value = 2500.4;
    await post("tenant-token-1234567890", body);
    expect(rpcCalls).toHaveLength(0);
    expect(inserts.find((i) => i.table === "mpesa_callback_events")?.row).toMatchObject({
      accepted: false,
      retryable: false,
    });
  });

  it("does not apply an unverified callback result", async () => {
    queryState.resultCode = "1032";
    const res = await post("tenant-token-1234567890", payload(0));

    expect(res.status).toBe(200);
    expect(rpcCalls).toHaveLength(0);
    expect(inserts.find((i) => i.table === "mpesa_callback_events")?.row).toMatchObject({
      accepted: false,
      retryable: false,
    });
  });

  it("requests a provider retry when Daraja status verification is unavailable", async () => {
    queryState.unavailable = true;
    const res = await post("tenant-token-1234567890", payload(0));

    expect(res.status).toBe(503);
    expect(rpcCalls).toHaveLength(0);
    expect(inserts.find((i) => i.table === "mpesa_callback_events")?.row).toMatchObject({
      accepted: false,
      retryable: true,
    });
  });

  it("does not post a payment when Daraja returns an empty result code", async () => {
    queryState.resultCode = "";
    const res = await post("tenant-token-1234567890", payload(0));
    expect(res.status).toBe(503);
    expect(rpcCalls).toHaveLength(0);
    expect(inserts.find((i) => i.table === "mpesa_callback_events")?.row).toMatchObject({
      retryable: true,
    });
  });

  it("records a retryable audit entry and asks the provider to retry when applying fails", async () => {
    applyResult = { data: null, error: { message: "deadlock detected" } };
    const res = await post("tenant-token-1234567890", payload(0));

    expect(res.status).toBe(500);
    const event = inserts.find((i) => i.table === "mpesa_callback_events");
    expect(event).toBeTruthy();
    expect(event!.row["accepted"]).toBe(false);
    expect(event!.row["retryable"]).toBe(true);
    expect(event!.row["transaction_id"]).toBe("txn-1");
    expect(String(event!.row["detail"])).toContain("deadlock detected");
  });

  it("retains an unmatched confirmation for provider-verified recovery and requests provider retry", async () => {
    const body = payload(0);
    body.Body.stkCallback.CheckoutRequestID = "ws_CO_unknown";
    const res = await post("tenant-token-1234567890", body);

    expect(res.status).toBe(503);
    const event = inserts.find((i) => i.table === "mpesa_callback_events");
    expect(event!.row["retryable"]).toBe(true);
    expect(rpcCalls).toHaveLength(0);
  });
  it("applies an early callback only after its transaction tracking becomes available", async () => {
    transactionOwnerOrg = "not-yet-matched";
    expect((await post("tenant-token-1234567890", payload(0))).status).toBe(503);
    expect(rpcCalls).toHaveLength(0);
    transactionOwnerOrg = "org-1";
    expect((await post("tenant-token-1234567890", payload(0))).status).toBe(200);
    expect(rpcCalls).toHaveLength(1);
  });
  it.each([null,{}, {applied:false,reason:"Transaction not found"}, {applied:true,status:"failed"}, {ok:false,applied:true,status:"success"}])("does not acknowledge an unconfirmed database application %j",async(data)=>{applyResult={data,error:null};expect((await post("tenant-token-1234567890",payload(0))).status).toBe(500);expect(inserts.at(-1)?.row["retryable"]).toBe(true)});
  it("acknowledges a matching atomic duplicate without creating another receipt",async()=>{applyResult={data:{applied:false,duplicate:true,status:"success"},error:null};expect((await post("tenant-token-1234567890",payload(0))).status).toBe(200);expect(rpcCalls).toHaveLength(1)});

});
