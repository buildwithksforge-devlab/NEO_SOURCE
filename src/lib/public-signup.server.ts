import { managedRequestDeadline } from "./managed-request-deadline";
import { NEO_PREVIEW_HOST, SIGNUP_READINESS_PATH } from "./public-signup-path";

type RateLimit = { limit(input: { key: string }): Promise<{ success: boolean }> };
type Runtime = Record<string, unknown>;
const MAX_SIGNUP_BYTES = 16_384;
const MAX_SIGNUPS_IN_FLIGHT = 12;
const SIGNUP_DEADLINE_MS = 8_000;

function failure(status: number, code: string, message: string, retryAfter?: number) {
  return Response.json({ code, message }, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...(retryAfter ? { "Retry-After": String(retryAfter) } : {}),
    },
  });
}

function provider(env: Runtime) {
  const url = env["SUPABASE_URL"] ?? process.env["SUPABASE_URL"] ?? import.meta.env["VITE_SUPABASE_URL"];
  const key = env["SUPABASE_PUBLISHABLE_KEY"] ?? process.env["SUPABASE_PUBLISHABLE_KEY"] ?? import.meta.env["VITE_SUPABASE_PUBLISHABLE_KEY"];
  if (typeof url !== "string" || typeof key !== "string" || !key || key.startsWith("sb_secret_")) return null;
  const origin = new URL(url);
  if (origin.protocol !== "https:" || origin.username || origin.password) return null;
  return { origin, headers: { apikey: key } };
}

function secondsToRetry(response: Response, fallback: number) {
  const seconds = Number(response.headers.get("Retry-After"));
  return Number.isInteger(seconds) && seconds > 0 ? seconds : fallback;
}

export function createPublicSignupHandler(upstream: typeof fetch = fetch) {
  let inFlight = 0;
  let alertAt = 0;
  function reportFailure(kind: string) {
    const now = Date.now();
    if (now < alertAt) return;
    alertAt = now + 60_000;
    console.error(JSON.stringify({ event: "neo_signup_dependency_failure", kind }));
  }

  return async (request: Request, env: Runtime) => {
    const url = new URL(request.url);
    const readiness = url.pathname === SIGNUP_READINESS_PATH;
    if (url.hostname !== NEO_PREVIEW_HOST) return failure(404, "not_found", "Not found.");
    if (request.method !== (readiness ? "GET" : "POST")) {
      return failure(405, "method_not_allowed", "Method not allowed.");
    }
    if (!readiness && request.headers.get("origin") !== url.origin) {
      return failure(403, "signup_origin", "Open NEØ to continue signing up.");
    }
    const clientIp = request.headers.get("CF-Connecting-IP");
    const limiter = env["NEO_PUBLIC_SIGNUP_LIMIT"] as RateLimit | undefined;
    if (!limiter || !clientIp) {
      reportFailure("limiter_unavailable");
      return failure(503, "signup_unavailable", "Sign-up is temporarily unavailable.", 30);
    }
    if (!readiness) {
      if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        return failure(415, "signup_content_type", "Send a JSON signup request.");
      }
      if (Number(request.headers.get("Content-Length")) > MAX_SIGNUP_BYTES) {
        return failure(413, "signup_too_large", "The signup details are too large.");
      }
    }

    const unavailable = () => failure(503, "signup_unavailable", "Sign-up is temporarily unavailable. Try again shortly.", 30);
    try {
      if (!(await limiter.limit({ key: `${readiness ? "readiness" : "signup"}:${clientIp}` })).success) {
        return failure(429, "over_request_rate_limit", "Too many attempts. Try again in one minute.", 60);
      }
      const auth = provider(env);
      if (!auth) {
        reportFailure("provider_configuration_missing");
        return unavailable();
      }
      if (inFlight >= MAX_SIGNUPS_IN_FLIGHT) {
        return failure(429, "over_request_rate_limit", "Sign-up is busy. Try again in 10 seconds.", 10);
      }
      inFlight++;
      const deadline = managedRequestDeadline(request.signal, SIGNUP_DEADLINE_MS);
      try {
        const target = new URL(readiness ? "/auth/v1/health" : "/auth/v1/signup", auth.origin);
        let body: string | undefined;
        if (!readiness) {
          const redirect = url.searchParams.get("redirect_to");
          if (redirect) {
            let redirectUrl: URL;
            try { redirectUrl = new URL(redirect); } catch {
              return failure(400, "signup_redirect", "Invalid signup return address.");
            }
            if (redirectUrl.origin !== url.origin || redirectUrl.username || redirectUrl.password) {
              return failure(400, "signup_redirect", "Invalid signup return address.");
            }
            target.searchParams.set("redirect_to", redirectUrl.href);
          }
          const reader = request.body?.getReader();
          const decoder = new TextDecoder();
          let bytes = 0;
          body = "";
          const cancelRead = () => { void reader?.cancel().catch(() => {}); };
          if (deadline.signal.aborted) cancelRead();
          else deadline.signal.addEventListener("abort", cancelRead, { once: true });
          try {
            while (reader) {
              const chunk = await reader.read();
              if (chunk.done) break;
              bytes += chunk.value.byteLength;
              if (bytes > MAX_SIGNUP_BYTES) {
                cancelRead();
                return failure(413, "signup_too_large", "The signup details are too large.");
              }
              body += decoder.decode(chunk.value, { stream: true });
            }
            body += decoder.decode();
          } finally {
            deadline.signal.removeEventListener("abort", cancelRead);
            reader?.releaseLock();
          }
          if (deadline.signal.aborted) return failure(408, "signup_timeout", "Sign-up timed out. Try again shortly.");
          try {
            const signup: unknown = JSON.parse(body);
            if (!signup || typeof signup !== "object" || !("email" in signup) || !("password" in signup)
              || typeof signup.email !== "string" || !signup.email.includes("@")
              || typeof signup.password !== "string" || signup.password.length < 8) {
              return failure(400, "signup_details", "Enter a valid email and password.");
            }
          } catch {
            return failure(400, "signup_details", "Enter valid signup details.");
          }
        }
        const response = await upstream.call(globalThis, target, {
          method: request.method, headers: { ...auth.headers, "Content-Type": "application/json" },
          body: body ?? null, redirect: "error", signal: deadline.signal,
        });
        if (!readiness && response.status === 429) {
          void response.body?.cancel().catch(() => {});
          reportFailure("provider_rate_limited");
          return failure(429, "over_request_rate_limit", "The signup provider is busy. Try again shortly.", secondsToRetry(response, 60));
        }
        if (response.status >= 500 || (readiness && !response.ok)) {
          void response.body?.cancel().catch(() => {});
          reportFailure("provider_unhealthy");
          return unavailable();
        }
        if (readiness) {
          void response.body?.cancel().catch(() => {});
          return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
        }
        if (!response.headers.get("Content-Type")?.toLowerCase().includes("application/json")) {
          reportFailure("provider_bad_response");
          return unavailable();
        }
        return Response.json(await response.json(), { status: response.status, headers: { "Cache-Control": "no-store" } });
      } finally {
        deadline.dispose();
        inFlight--;
      }
    } catch {
      if (!request.signal.aborted) reportFailure("dependency_request_failed");
      return unavailable();
    }
  };
}

export const handlePublicSignup = createPublicSignupHandler();

export async function limitInteractiveRequests(request: Request, env: Runtime) {
  const { hostname, pathname } = new URL(request.url);
  const ip = request.headers.get("CF-Connecting-IP");
  const pinSignIn = pathname === "/api/public/staff-pin-login";
  // Do not make every worker at a hotel compete for the small PIN-attempt
  // budget. Ordinary authenticated server actions have a separate, higher
  // network ceiling; the backend still authorizes each action independently.
  const limiter = env[pinSignIn ? "NEO_PIN_LIMIT" : "NEO_INTERACTIVE_LIMIT"] as RateLimit | undefined;
  if (hostname !== NEO_PREVIEW_HOST || !limiter || !ip || request.method !== "POST"
    || !(pathname.startsWith("/_serverFn/") || pinSignIn)) return null;
  try {
    if ((await limiter.limit({ key: ip })).success) return null;
    if (pinSignIn) {
      return failure(429, "over_request_rate_limit", "PIN sign-in is busy on this network. Try again in one minute.", 60);
    }
    // TanStack consumes plain-text non-2xx responses as errors.
    return new Response("Too many requests. Try again in one minute.", {
      status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" },
    });
  } catch {
    // Preserve staff access during a transient limiter outage. Signup fails closed separately.
    return null;
  }
}
