import { afterEach, describe, expect, it, vi } from "vitest";
import {
  darajaToken,
  darajaResultCode,
  darajaTransactionDate,
  loadMpesaCredentials,
  verifyMpesaServerAccess,
  normaliseMsisdn,
  stkPush,
  stkQuery,
  type MpesaCredentials,
} from "@/lib/mpesa.server";

describe("Daraja transaction clock normalization", () => {
  it("converts compact Kenyan time to a valid UTC timestamp", () => {
    expect(darajaTransactionDate(20261113162136)).toBe("2026-11-13T13:21:36.000Z");
    expect(darajaTransactionDate("20261113010000")).toBe("2026-11-12T22:00:00.000Z");
    expect(darajaTransactionDate("20240229000000")).toBe("2024-02-28T21:00:00.000Z");
  });
  it.each([null,undefined,"",20261113,"20260230000000","20260229000000","20261301000000","20261113240000","20261113126000","20261113120060",{},Infinity])("does not silently roll an invalid clock into another date: %s", value => {
    expect(darajaTransactionDate(value)).toBeNull();
  });
});

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        limit: async () => ({ data: null, error: { message: "Invalid API key" } }),
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: { message: "Invalid API key" } }),
        }),
      }),
    }),
  },
}));

const credentials: MpesaCredentials = {
  organizationId: "synthetic-org",
  environment: "production",
  shortCode: "123456",
  partyB: "123456",
  transactionType: "CustomerPayBillOnline",
  accountReference: "NEO",
  consumerKey: "synthetic-consumer-key",
  consumerSecret: "synthetic-consumer-secret",
  passkey: "synthetic-passkey",
  callbackToken: "synthetic-callback-token",
  callbackBaseUrl: "https://example.invalid",
  enabled: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("server-side Daraja requests", () => {
  it("does not treat a failed HTTP status check as evidence of settlement", async () => {
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "synthetic-token" }))
      .mockResolvedValueOnce(Response.json({ ResultCode: "0", CheckoutRequestID: "checkout" }, { status: 502 }));
    vi.stubGlobal("fetch", upstream);
    expect(await stkQuery(credentials, "checkout")).toMatchObject({ ok: false, status: "http-502" });
    expect(upstream.mock.calls).toHaveLength(2);
    expect(upstream.mock.calls.every(([, options]) => options?.redirect === "error")).toBe(true);
  });

  it("rejects a guest-payment preflight when the database gateway rejects the configured key", async () => {
    await expect(verifyMpesaServerAccess()).rejects.toThrow("No guest payment was started");
  });
  it.each([null, undefined, "", " "])(
    "keeps an accepted STK response without checkout reference %s uncertain",
    async (CheckoutRequestID) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ access_token: "synthetic-token" }))
        .mockResolvedValueOnce(Response.json({ ResponseCode: "0", CheckoutRequestID }));
      vi.stubGlobal("fetch", fetchMock);
      const result = await stkPush(credentials, {
        msisdn: "254712345678",
        amount: 25,
        accountReference: "TEST",
        description: "Test",
        callbackUrl: "https://example.invalid/callback",
      });
      expect(result).toMatchObject({ ok: false, status: "ambiguous" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
  it.each([500, 502, 504])(
    "keeps STK HTTP %s uncertain instead of allowing a fresh collection",
    async (status) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "synthetic-token" })))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: "Provider failure" }), { status }),
        );
      vi.stubGlobal("fetch", fetchMock);
      expect(
        await stkPush(credentials, {
          msisdn: "254712345678",
          amount: 25,
          accountReference: "TEST",
          description: "Test",
          callbackUrl: "https://example.invalid/callback",
        }),
      ).toMatchObject({ ok: false, status: "ambiguous" });
    },
  );
  it.each([null, undefined, "", " ", "0.0", "success", NaN, Infinity, -1])(
    "does not interpret provider result %s as success",
    (value) => {
      expect(darajaResultCode(value)).toBeNull();
    },
  );
  it("accepts explicit integer provider results", () => {
    expect(darajaResultCode("0")).toBe(0);
    expect(darajaResultCode(0)).toBe(0);
    expect(darajaResultCode("1032")).toBe(1032);
  });
  it("rejects unsupported phone numbers instead of accepting incomplete 254 prefixes", () => {
    expect(normaliseMsisdn("+254 712 345 678")).toBe("254712345678");
    expect(normaliseMsisdn("0112345678")).toBe("254112345678");
    expect(normaliseMsisdn("2547")).toBeNull();
    expect(normaliseMsisdn("25471234567899")).toBeNull();
    expect(normaliseMsisdn("0201234567")).toBeNull();
  });
  it.each([0, -1, 25.5, NaN, Infinity])(
    "rejects amount %s without contacting the provider",
    async (amount) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      expect(
        await stkPush(credentials, {
          msisdn: "254712345678",
          amount,
          accountReference: "TEST",
          description: "Test",
          callbackUrl: "https://example.invalid/callback",
        }),
      ).toMatchObject({ ok: false, status: "invalid-amount" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
  it("identifies a rejected database key separately from Daraja authentication", async () => {
    await expect(loadMpesaCredentials("synthetic-org")).rejects.toThrow(
      "The Lovable-managed payment backend must execute saved-credential operations",
    );
  });
  it("uses production OAuth with Basic Auth and does not echo provider error bodies", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ message: credentials.consumerSecret }), { status: 401 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await darajaToken(credentials);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials");
    expect(init?.headers).toMatchObject({
      Authorization: `Basic ${btoa(`${credentials.consumerKey}:${credentials.consumerSecret}`)}`,
    });
    expect(result).toMatchObject({
      ok: false,
      status: "http-401",
    });
    expect(JSON.stringify(result)).not.toContain(credentials.consumerSecret);
  });

  it("uses the configured Till destination separately from its business short code", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ access_token: "synthetic-access-token" }))
      .mockResolvedValueOnce(Response.json({ ResponseCode: "0", CheckoutRequestID: "till-checkout" }));
    vi.stubGlobal("fetch", fetchMock);
    const input = {
      msisdn: "254712345678", amount: 125, accountReference: "POS-42",
      description: "Test", callbackUrl: "https://example.invalid/callback/test",
    };
    const till = { ...credentials, transactionType: "CustomerBuyGoodsOnline", partyB: "678901" };
    expect(await stkPush(till, input)).toMatchObject({ ok: true });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
      BusinessShortCode: credentials.shortCode, PartyB: "678901", TransactionType: "CustomerBuyGoodsOnline",
    });
    fetchMock.mockClear();
    expect(await stkPush({ ...till, partyB: "" }, input)).toMatchObject({ ok: false, status: "configuration" });
    expect(await stkPush({ ...credentials, partyB: "678901" }, input)).toMatchObject({ ok: false, status: "configuration" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the Daraja STK password but redacts password and callback bearer URL from stored request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "synthetic-access-token" })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ResponseCode: "0",
            MerchantRequestID: "synthetic-merchant",
            CheckoutRequestID: "synthetic-checkout",
          }),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await stkPush(credentials, {
      msisdn: "254712345678",
      amount: 125,
      accountReference: "RES-TEST",
      description: "Synthetic payment",
      callbackUrl: `https://example.invalid/callback/${credentials.callbackToken}`,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [, init] = fetchMock.mock.calls[1]!;
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest",
    );
    expect(init?.redirect).toBe("error");
    expect(body).toMatchObject({
      BusinessShortCode: credentials.shortCode,
      TransactionType: "CustomerPayBillOnline",
      Amount: 125,
      PartyA: "254712345678",
      PartyB: credentials.shortCode,
      PhoneNumber: "254712345678",
      CallBackURL: `https://example.invalid/callback/${credentials.callbackToken}`,
      AccountReference: "RES-TEST",
      TransactionDesc: "Synthetic pay",
    });
    expect(body["Timestamp"]).toMatch(/^\d{14}$/);
    expect(body["TransactionDesc"]!.length).toBeLessThanOrEqual(13);
    expect(body["Password"]).toBe(
      btoa(`${credentials.shortCode}${credentials.passkey}${body["Timestamp"]}`),
    );
    expect(init?.headers).toMatchObject({ Authorization: "Bearer synthetic-access-token" });
    expect(result.data.request).toMatchObject({
      Password: "[redacted]",
      CallBackURL: "[redacted]",
    });
    expect(JSON.stringify(result.data.request)).not.toContain(credentials.passkey);
    expect(JSON.stringify(result.data.request)).not.toContain(credentials.callbackToken);
  });

  it("distinguishes an ambiguous lost STK response from a safe provider rejection", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "synthetic-access-token" })),
      )
      .mockRejectedValueOnce(new Error("network detail with synthetic secret"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await stkPush(credentials, {
      msisdn: "254712345678",
      amount: 125,
      accountReference: "RES-TEST",
      description: "Synthetic payment",
      callbackUrl: "https://example.invalid/callback/synthetic-token",
    });

    expect(result).toMatchObject({
      ok: false,
      status: "ambiguous",
      detail: expect.stringContaining("connection ended"),
    });
    expect(JSON.stringify(result)).not.toContain("synthetic secret");
  });

  it("treats an unreadable successful STK response as ambiguous", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "synthetic-access-token" })),
      )
      .mockResolvedValueOnce(new Response("unreadable", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await stkPush(credentials, {
      msisdn: "254712345678",
      amount: 125,
      accountReference: "RES-TEST",
      description: "Synthetic payment",
      callbackUrl: "https://example.invalid/callback/synthetic-token",
    });

    expect(result).toMatchObject({
      ok: false,
      status: "ambiguous",
      detail: expect.stringContaining("unreadable response"),
    });
  });
});
