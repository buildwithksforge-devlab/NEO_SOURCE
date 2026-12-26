import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createPublicSignupHandler, limitInteractiveRequests } from "../public-signup.server";
import { NEO_PREVIEW_HOST, PUBLIC_SIGNUP_PATH, SIGNUP_READINESS_PATH } from "../public-signup-path";
import { neoPaymentWorkerEvents } from "../../server";

const site = `https://${NEO_PREVIEW_HOST}`;
const signupBody = JSON.stringify({ email: "tester@example.test", password: "fixture-password", data: { full_name: "Fixture" } });

function signup(ip: string, body = signupBody, search = "") {
  return new Request(`${site}${PUBLIC_SIGNUP_PATH}${search}`, {
    method: "POST", body,
    headers: { origin: site, "Content-Type": "application/json", "CF-Connecting-IP": ip },
  });
}

function runtime(limit: number) {
  const counts = new Map<string, number>();
  return {
    SUPABASE_URL: "https://auth.example.test",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_fixture",
    NEO_PUBLIC_SIGNUP_LIMIT: { async limit({ key }: { key: string }) {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { success: next <= limit };
    } },
  };
}

describe("signup admission", () => {
  it("keeps the deployed shared-IP action budget separate from the PIN-guess budget", () => {
    const deploy = readFileSync("scripts/connect-payment-worker.mjs", "utf8");
    expect(deploy).toMatch(/name:\s*"NEO_INTERACTIVE_LIMIT"[^\n]*limit:\s*12_000,\s*period:\s*60/);
    expect(deploy).toMatch(/name:\s*"NEO_PIN_LIMIT"[^\n]*limit:\s*300,\s*period:\s*60/);
  });

  it("uses the binding on the native Cloudflare entry before passing traffic to SSR", async () => {
    const env = runtime(1);
    const first = await neoPaymentWorkerEvents.fetch(signup("192.0.2.1", "{}"), env);
    const second = await neoPaymentWorkerEvents.fetch(signup("192.0.2.1", "{}"), env);
    expect(first?.status).toBe(400);
    expect(second?.status).toBe(429);
  });

  it.each([100, 200, 1000, 10001])("bounds a same-IP batch of %s requests and admits a different network", async (size) => {
    const upstream = vi.fn(async () => Response.json({ id: "fixture" }));
    const handle = createPublicSignupHandler(upstream);
    const env = runtime(6);
    const results = await Promise.all(Array.from({ length: size }, () => handle(signup("192.0.2.1"), env)));
    expect(results.filter((result) => result.status === 429)).toHaveLength(size - 6);
    expect(results.find((result) => result.status === 429)?.headers.get("retry-after")).toBe("60");
    expect(results.filter((result) => result.status === 200)).toHaveLength(6);
    expect(upstream).toHaveBeenCalledTimes(6);
    expect((await handle(signup("192.0.2.2"), env)).status).toBe(200);
  });

  it.each([100, 200, 1000, 10001])("bounds upstream work for %s distinct clients while auth is slow", async (size) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const upstream = vi.fn(async () => { await held; return Response.json({ id: "fixture" }); });
    const handle = createPublicSignupHandler(upstream);
    const env = runtime(6);
    const requests = Array.from({ length: size }, (_, index) => handle(signup(`2001:db8::${(index + 1).toString(16)}`), env));
    try {
      await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(12));
    } finally {
      release();
    }
    const responses = await Promise.all(requests);
    expect(responses.filter((result) => result.status === 200)).toHaveLength(12);
    expect(responses.filter((result) => result.status === 429)).toHaveLength(size - 12);
    expect((await handle(signup("192.0.2.1"), env)).status).toBe(200);
  });

  it("admits 10,001 staff actions behind one hotel IP while keeping PIN attempts separately bounded", async () => {
    const attempts = new Map<string, number>();
    const makeLimiter = (name: string, ceiling: number) => ({ limit: async ({ key }: { key: string }) => {
      const bucket = `${name}:${key}`;
      const count = (attempts.get(bucket) ?? 0) + 1;
      attempts.set(bucket, count);
      return { success: count <= ceiling };
    } });
    const env = {
      NEO_INTERACTIVE_LIMIT: makeLimiter("staff", 12_000),
      NEO_PIN_LIMIT: makeLimiter("pin", 300),
    };
    const options = { method: "POST", headers: { "CF-Connecting-IP": "192.0.2.1" } };
    const post = (path: string) => limitInteractiveRequests(new Request(site + path, options), env);
    const staffBurst = await Promise.all(Array.from({ length: 10_001 }, () => post("/_serverFn/fixture")));
    expect(staffBurst.filter((response) => response === null)).toHaveLength(10_001);
    expect(staffBurst.some((response) => response?.status === 429)).toBe(false);
    const pinBurst = await Promise.all(Array.from({ length: 301 }, () => post("/api/public/staff-pin-login")));
    expect(pinBurst.filter((response) => response === null)).toHaveLength(300);
    expect(pinBurst.filter((response) => response?.status === 429)).toHaveLength(1);
    expect(pinBurst[300]?.headers.get("retry-after")).toBe("60");
    expect(await pinBurst[300]?.json()).toMatchObject({ code: "over_request_rate_limit" });
    expect(await post("/api/public/mpesa/c2b-confirmation/fixture")).toBeNull();
    expect(attempts.get("staff:192.0.2.1")).toBe(10_001);
    expect(attempts.get("pin:192.0.2.1")).toBe(301);
  });

  it("passes the provider's session payload and approved return URL through without forwarding client headers", async () => {
    const session = { access_token: "fixture-token", token_type: "bearer", user: { id: "fixture" } };
    const upstream = vi.fn<typeof fetch>(async () => Response.json(session));
    const request = signup("192.0.2.1", signupBody, `?redirect_to=${encodeURIComponent(`${site}/auth`)}`);
    request.headers.set("Sb-Forwarded-For", "spoofed");
    const response = await createPublicSignupHandler(upstream)(request, runtime(6));
    expect(await response.json()).toEqual(session);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toContain("https://auth.example.test/auth/v1/signup?redirect_to=");
    expect(init?.headers).toEqual({ apikey: "sb_publishable_fixture", "Content-Type": "application/json" });
    expect(init?.body).toBe(signupBody);
  });

  it("rejects oversized, malformed, and cross-site requests before touching auth", async () => {
    const upstream = vi.fn(async () => Response.json({}));
    const handle = createPublicSignupHandler(upstream);
    const env = runtime(6);
    expect((await handle(signup("192.0.2.1", "a".repeat(16_385)), env)).status).toBe(413);
    expect((await handle(signup("192.0.2.1", "{"), env)).status).toBe(400);
    expect((await handle(signup("192.0.2.1", signupBody, "?redirect_to=https://elsewhere.test"), env)).status).toBe(400);
    const crossSite = signup("192.0.2.1");
    crossSite.headers.set("origin", "https://elsewhere.test");
    expect((await handle(crossSite, env)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("reports sanitized provider failures, leaves callbacks alone and keeps expected rejections out of error logs", async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 500 }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const handle = createPublicSignupHandler(upstream);
      const env = runtime(1);
      const readiness = new Request(`${site}${SIGNUP_READINESS_PATH}`, { headers: { "CF-Connecting-IP": "192.0.2.1" } });
      expect((await handle(readiness, env)).status).toBe(503);
      expect((await handle(signup("192.0.2.1"), env)).status).toBe(503);
      expect((await handle(signup("192.0.2.1"), env)).status).toBe(429);
      expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ event: "neo_signup_dependency_failure", kind: "provider_unhealthy" }));
      expect(String(upstream.mock.calls[0]?.[0])).toBe("https://auth.example.test/auth/v1/health");
      const interactiveEnv = { NEO_INTERACTIVE_LIMIT: { limit: async () => ({ success: false }) } };
      const post = { method: "POST", headers: { "CF-Connecting-IP": "192.0.2.1" } };
      expect((await limitInteractiveRequests(new Request(`${site}/_serverFn/id`, post), interactiveEnv))?.status).toBe(429);
      expect(await limitInteractiveRequests(new Request(`${site}/api/public/mpesa/c2b-confirmation/fixture`, post), interactiveEnv)).toBeNull();
    } finally { log.mockRestore(); }
  });

  it("cuts off a stalled auth provider and frees capacity for later requests", async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    try {
      const handle = createPublicSignupHandler(upstream);
      const env = runtime(6);
      const pending = handle(signup("192.0.2.1"), env);
      await vi.advanceTimersByTimeAsync(8_001);
      expect((await pending).status).toBe(503);
      upstream.mockImplementation(async () => Response.json({ id: "fixture" }));
      expect((await handle(signup("192.0.2.1"), env)).status).toBe(200);
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });
});
