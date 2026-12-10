import { beforeEach, describe, expect, it, vi } from "vitest";
import { receiveDirectMpesaConfirmation } from "@/lib/mpesa-direct-confirmation.server";

const mocked = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: mocked }));

const token = "fixture-callback-token-with-at-least-43-characters";
const payload = {
  BusinessShortCode: "123456",
  TransID: "qwerty1234",
  TransAmount: "2500.00",
  BillRefNumber: " pos-42 ",
  TransTime: "20261210131501",
  FirstName: "Test",
  LastName: "Payer",
  MSISDN: "fixture-private-phone",
};

function request(body: unknown = payload) {
  return new Request("https://neo.test/c2b", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

describe("direct M-Pesa confirmation transport", () => {
  beforeEach(() => mocked.rpc.mockReset());

  it("acknowledges durable intake and passes no raw token or phone number to storage", async () => {
    mocked.rpc.mockResolvedValue({ data: "stored", error: null });
    const response = await receiveDirectMpesaConfirmation(request(), token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ResultCode: 0 });
    expect(mocked.rpc).toHaveBeenCalledExactlyOnceWith("neo_mpesa_record_direct_notice_v2", {
      _token_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      _receipt: "QWERTY1234",
      _amount: "2500.00",
      _shortcode: "123456",
      _bill_reference: "POS-42",
      _transaction_at: "2026-12-10T10:15:01.000Z",
      _payer_name: "Test Payer",
    });
  });

  it.each([["denied", 401], ["conflict", 409], [null, 503]])(
    "refuses to acknowledge an unaccepted outcome %s",
    async (data, status) => {
      mocked.rpc.mockResolvedValue({ data, error: null });
      expect((await receiveDirectMpesaConfirmation(request(), token)).status).toBe(status);
    },
  );

  it("refuses STK payloads and oversized bodies on the direct endpoint", async () => {
    expect((await receiveDirectMpesaConfirmation(request({ Body: {} }), token)).status).toBe(422);
    expect((await receiveDirectMpesaConfirmation(request("x".repeat(9000)), token)).status).toBe(400);
    expect(mocked.rpc).not.toHaveBeenCalled();
  });
});
