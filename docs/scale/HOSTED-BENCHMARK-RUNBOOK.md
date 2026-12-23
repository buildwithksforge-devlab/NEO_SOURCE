# Hosted capacity benchmark runbook

## Purpose and current status

This runbook provides the next safe hosted benchmark step for Enzua/NEØ. It does **not** assert that the system supports 500 million requests/day. The repository currently has no isolated Supabase project, isolated app Worker, test-user token, or hosted load-generator fleet configured. Do not run this profile until the target is an isolated project with synthetic data and production-like schema/RLS/indexes.

500 million requests/day is 5,787 requests/second averaged across 24 hours. The proposed 5× and 10× peak stages are 28,935 and 57,870 requests/second. Set `NEO_SCALE_TARGET_RPS` per load generator; sum generator rates to get the intended aggregate. A completed ramp needs a sustained hold, not merely a one-second spike. A separate concurrent-session/realtime test is required for one million simultaneous users.

## Required isolated environment

Provision these independently of the live NEØ/Enzua project:

- A dedicated Supabase project with synthetic tenants and representative data, the same schema/migrations/RLS/indexes, and its own isolated Auth users.
- A dedicated test user whose RLS scope is limited to that test data.
- A dedicated Enzua/NEØ test Worker that uses only this test project's browser-safe key and server secrets. Do not reuse production Worker bindings or the shared live database.
- Monitoring access to the test project’s database CPU/I/O, connection and pool saturation, query timings/locks, Auth/PostgREST, Realtime, Worker requests/CPU/errors, and edge cache metrics.
- Distributed generators in at least two regions for mobile-like latency and shared hotel-NAT scenarios. Each generator receives only its assigned RPS share.
- A synthetic-data reset/reconciliation procedure and an approved test window/cost ceiling.

## Safe read profile

`scripts/scale/k6-isolated-read-profile.js` sends bounded, read-only PostgREST queries against eight list surfaces. It does not exercise writes, operational workflow chains, full app login, public image delivery, or Realtime. It must never be treated as the final 34-workflow benchmark.

Configure the following on each isolated generator. Store the test token in the runner’s secret store; never put it in command history, output, repository files, or screenshots.

| Variable | Requirement |
| --- | --- |
| `NEO_SCALE_MODE` | Exactly `isolated` |
| `NEO_SCALE_TARGET_ORIGIN` | HTTPS origin of the dedicated test Supabase project |
| `NEO_SCALE_ALLOWED_HOST` | Exact host of that test project |
| `NEO_SCALE_PRODUCTION_SUPABASE_ORIGIN` | Current production Supabase origin, used only for mismatch protection |
| `NEO_SCALE_PRODUCTION_SITE_ORIGINS` | Comma-separated current production site origins |
| `NEO_SCALE_PUBLISHABLE_KEY` | Test project publishable key |
| `NEO_SCALE_TEST_USER_ACCESS_TOKEN` | Short-lived token for the isolated synthetic test user |
| `NEO_SCALE_TARGET_RPS` | This generator’s maximum target rate; sum across generators |
| `NEO_SCALE_MAX_VUS` | Optional per-generator VU ceiling (default 20,000) |
| `NEO_SCALE_RAMP_DURATION` | Optional ramp duration for each stage (default 5m) |
| `NEO_SCALE_HOLD_DURATION` | Optional hold at each stage (default 5m) |
| `NEO_SCALE_SLO_P95_MS` / `NEO_SCALE_SLO_P99_MS` | Optional read-latency thresholds (defaults 500ms / 1,500ms) |

Run with k6 from the isolated runner image: `k6 run scripts/scale/k6-isolated-read-profile.js`. The script refuses production site/database origins, public app hosts, missing explicit isolation flags, and an unlisted target host. It contains only GETs and has no service-role credential path.

## Ramp and stop conditions

Start with a 10-minute low-rate smoke. Then run the ramp stages at 1%, 5%, 10%, 25%, 50%, 75%, and 100% of the chosen target, holding each stage for at least 5 minutes. Run separate 100% holds for the daily average (5,787 aggregate RPS), 5× peak (28,935 aggregate RPS), and 10× peak (57,870 aggregate RPS). Do not jump directly to the highest stage. Respect the cost ceiling and provider quotas.

The default k6 thresholds stop a run when HTTP failures reach 0.1%, any scheduled iteration is dropped, p95 exceeds 500 ms, or p99 exceeds 1,500 ms. Change these only before a run and document the rationale; never loosen them to hide failures. Also stop externally on database CPU/I/O saturation, connection-pool queues, lock waits, rising timeouts, Realtime quota/errors, unexpected cost, or any data-integrity mismatch.

## What must be measured next

This read-only profile is only Stage 0. Before a capacity conclusion, add and run separate isolated profiles for:

1. Public app startup and static/image delivery, plus authenticated cold/warm workspace loads by role.
2. Tenant-scoped Realtime connection/fan-out, reconnect storms, polling fallback, and one million-session planning independent of request/day rate.
3. Transactional workflows using synthetic records only: POS → station → stock → cashier → journal; purchase → receiving → stock → AP settlement; reservation → folio → collection → checkout → housekeeping. Verify idempotency and reconcile all records after each ramp.
4. Sandbox-only callback tests with test provider credentials and explicit payment gates; never use live payment rails in a load run.

Capture aggregate and per-route completed RPS, p50/p95/p99, HTTP errors, dropped iterations, bytes, cache hit/miss, Worker CPU/subrequests, Auth/PostgREST saturation, database CPU/I/O/connections/locks, Realtime sessions/messages, queue lag, and cost. Preserve raw runner and provider metrics with revision, build ID, schema version, data seed, region, instance size and run timestamps.

## Platform sizing evidence

Before buying or changing compute, benchmark staged traffic and inspect resource metrics. Supabase documents compute-size-dependent connection limits and Realtime quotas; current limits must be checked in the actual project plan before the run. Cloudflare Worker request throughput does not remove database, Auth, PostgREST, storage, or Realtime limits. A fast edge cache can absorb public reads only when every cache key includes tenant/property, publication version, locale, and currency; authenticated data and authoritative stock/payment/permissions must not be publicly cached.

## Deployment verification

After a successful code release, verify the actual Enzua test Worker over HTTPS and confirm its build ID, server-backed read paths, project identity, and client bundle secret scan. A successful Wrangler upload alone is not a public reachability check. Keep the production NEØ Worker and payment rollout flags untouched during test deployment.
