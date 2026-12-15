// Read-only parity check for the two published NEØ application surfaces.
// No sign-in, database credentials, provider payloads, or user data are used.
import { readFileSync } from "node:fs";
const origins = [
  "https://neo-preview.neo-hospitality.workers.dev",
  "https://horizon-prime-os.lovable.app",
];
const expectedBuild = process.env.NEO_EXPECTED_PUBLIC_BUILD_ID?.trim() || null;

const results = await Promise.all(origins.map(check));
for (const result of results) console.log(JSON.stringify(result));

const builds = results.map((result) => result.build).filter(Boolean);
const routesHealthy = results.every((result) => result.status === 200 && result.build);
const deploymentsMatch = builds.length === origins.length && new Set(builds).size === 1;
const expectedMatches = !expectedBuild || results.every((result) => result.build === expectedBuild);
console.log(JSON.stringify({
  check: "published-build-parity",
  deployments_match: deploymentsMatch,
  expected_build: expectedBuild,
  expected_build_matches: expectedMatches,
}));

if (!routesHealthy || !deploymentsMatch || !expectedMatches) process.exitCode = 1;

// Preserve the existing optional zero-row Supabase preflight. Credentials are
// sent only to the reviewed project origin and are never printed.
const base = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const publicKey = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (base && publicKey && serviceKey) {
  const expectedProject = readProjectRef();
  if (new URL(base).origin !== `https://${expectedProject}.supabase.co`) {
    throw new Error("Project URL differs from the reviewed checkout; stop before sending credentials");
  }
  const started = performance.now();
  try {
    const response = await fetch(`${new URL(base).origin}/rest/v1/provider_connections?select=id&limit=0`, {
      headers: { apikey: publicKey, authorization: `Bearer ${serviceKey}` },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    let code = null;
    try {
      const result = await response.json();
      code = typeof result.code === "string" ? result.code : null;
    } catch {}
    console.log(JSON.stringify({
      check: "local-privileged-runtime-read-zero-rows",
      status: response.status,
      elapsed_ms: Math.round(performance.now() - started),
      code,
    }));
  } catch {
    console.log(JSON.stringify({ check: "local-privileged-runtime-read-zero-rows", result: "unreachable" }));
    process.exitCode = 2;
  }
} else {
  console.log(JSON.stringify({ check: "local-privileged-runtime-read-zero-rows", result: "credentials-unavailable" }));
}

async function check(origin) {
  const started = performance.now();
  try {
    const response = await fetch(`${origin}/auth`, {
      redirect: "manual",
      signal: AbortSignal.timeout(12_000),
      headers: { accept: "text/html" },
    });
    const html = await response.text();
    const build = html.match(/name="neo-build-id"\s+content="([a-f0-9]{16})"/)?.[1] ?? null;
    return {
      check: "published-auth-page",
      origin,
      status: response.status,
      elapsed_ms: Math.round(performance.now() - started),
      build,
    };
  } catch {
    return {
      check: "published-auth-page",
      origin,
      result: "unreachable",
      elapsed_ms: Math.round(performance.now() - started),
      build: null,
    };
  }
}

function readProjectRef() {
  return readFileSync("supabase/config.toml", "utf8").match(/^project_id\s*=\s*"([a-z0-9]+)"/m)?.[1] ?? "";
}
