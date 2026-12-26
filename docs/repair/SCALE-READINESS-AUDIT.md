# NEØ scale-readiness audit — 14 December 2026

## Scope and verdict

This is a source and isolated-test audit, not a production capacity certificate. It covers the requested footprint of 1,000 hospitality businesses, 100 staff and 1,500 guests per business, and a target of two million HTTP actions per minute. No dedicated staging deployment or isolated load database was supplied for this pass, so no network load was sent to Cloudflare, Lovable, or the production backend.

**Current verdict: the repository has useful tenant, workflow, admission-control and local regression evidence, but 2 million actions/minute is not verified.** The workflow register contains 34 end-to-end chains and marks all 34 `OPEN`. Passing component tests do not close those chains or prove deployed capacity.

## Workload arithmetic

| Measure | Derived value | What it means |
| --- | ---: | --- |
| Business accounts | 1,000 | Tenant/property isolation, configuration and routing must scale across this count. |
| Staff accounts | 100,000 | 100 staff × 1,000 businesses; not the same as concurrent signed-in sessions. |
| Guest accounts | 1,500,000 | 1,500 guests × 1,000 businesses; not the same as simultaneous active users. |
| Total possible accounts | 1,600,000 | User footprint only. Activity distribution and session duration still need measurement. |
| Target HTTP actions | 2,000,000/min = **33,333.3/s** | Sustained aggregate throughput, before accounting for retries, fan-out and websocket traffic. |
| Even per-business share | 2,000/min = **33.3/s/business** | A planning average, not a safe per-tenant limit or peak. |
| DB work at 1 / 3 / 6 operations per action | **33k / 100k / 200k operations/s** | Sensitivity illustration only. Actual DB work per route must be measured; cache hits and edge responses change the ratio. |

If all 1.6 million accounts were active, two million actions/minute averages 1.25 actions per account per minute. A smaller active population produces a much higher per-active-user rate. The benchmark must therefore declare active-user percentage, workflow mix, arrival distribution, session length and retry model; “1.6 million accounts” alone is not a load profile.

## Code paths and load multipliers

- Staff startup resolves a profile and access/workspace context, then the shell may schedule idle dashboard, approval, alert, workload and branch prefetches. The source de-duplicates the initial same-user context and avoids a duplicate notification prefetch, but a cold sign-in still has several calls before the first useful screen. Measure time-to-interactive and call count by role and workspace.
- Operational queries default to 60-second visible refresh and stop polling in the background. Many screens explicitly request shorter intervals. Kitchen tickets use a 20-second read plus tenant-scoped realtime invalidation. The Kitchen display also had a redundant 15-second timer invalidating the same queue; this pass removes that duplicate timer while preserving the 20-second query, realtime delivery and manual refresh.
- Dedicated station screens poll display entry every 5/15 seconds and queue snapshots every 5 seconds, with jitter. At scale, these are persistent per-device requests and realtime subscriptions. They require a station-device benchmark including reconnect storms and missed-update resync.
- POS stock reads use a short browser cache, but authoritative order-time stock checks remain server-side. Browser caching reduces repeat reads from one session; it does not eliminate write contention on a final portion. The critical test is competing database sessions for the last available quantity, followed by replay and ledger reconciliation.
- `useScopedRealtime` makes tenant-filtered subscriptions and resyncs after reconnect. Its current implementation creates a channel per hook identity and organization. Subscription count, server fan-out, reconnect bursts and organization isolation need measurement on the deployed Realtime service.
- The existing `scripts/load-test.ts` was unsuitable as a safe scale harness: it loaded a saved session by default and wrote `profiles.last_login_at`. This pass removes that behavior. It now requires an explicit isolated URL, explicit host allowlist, dedicated test-user token, refuses published application hosts and configured application database URLs, is read-only, bounds concurrency/iterations, and aborts slow reads. It exercises eight list reads only; it is **not** a 34-chain simulator or a 33k-RPS generator.

## Evidence in this repository

- `docs/repair/SYSTEM-WORKFLOW-QUEUE.json`: 34 defined workflows; every workflow status is `OPEN` under its own evidence rule.
- `scripts/load-test.ts`: bounded, read-only API read smoke after the safety changes above. It has no isolated target configured in this workspace and was not run against any remote service.
- `src/lib/kitchen-tickets.ts`: canonical kitchen queue polls every 20 seconds and is invalidated by scoped realtime; the removed display timer was duplicate demand.
- Existing workflow, stock, admission and tenant-isolation fixtures prove their named code contracts in isolated/local environments. They do not establish live provider behavior, managed database capacity, production latency or system-wide simultaneous-user limits.
- Current local verification: the offline Vitest suite passed **7,200 tests across 617 files, with 155 skipped and zero failed assertions**. TypeScript passed; the production Vite/Nitro build passed; built-server SSR smoke passed for `/`, `/auth`, `/privacy` and `/terms`; migration version check found 1,358 unique versions; client-secret boundary scan passed using a synthetic sentinel. The protected release **prepare-only** step passed with payment intake and drain disabled. It did not deploy.
- Previous repository notes record single-connection local batches and historical admission fixtures. These are not current cloud benchmarks and must not be presented as deployed capacity.
- The user-shared Lovable-side summary reports commit `8db46c65`, 70 focused tests, a **1,147.72 req/s local-fixture soak**, 79 unrelated existing test failures, and no deployment. That commit is absent from this checkout, the sibling `NEO_SOURCE` checkout and the connected GitHub repository lookup, so its diff and 79 failure details could not be verified or merged. The local 7,200-test pass above does not establish that the 79 Lovable-side failures were fixed because it ran on a different revision. Treat the soak as fixture-only and those failures as untriaged until the actual commit or report is synced to the connected branch.

## Required benchmark before any capacity claim

Run only on a dedicated isolated environment with production-like schema, indexes, policies, functions, Realtime settings and representative synthetic data. Set a budget and stop conditions before starting. Gradually ramp and then sustain traffic; do not jump straight to the target.

1. **Identity/startup:** cold and warm sign-in, workspace/property resolution, role permissions and first usable screen for Owner, Reception, Waiter, Kitchen, Barista, Cashier, Storekeeper, Supplier, Rider and Guest.
2. **Read-heavy use:** menu browse/search/image metadata, room availability, stock-by-store, order lists, task queues, dashboard and reports. Measure cache-hit ratios and backend calls per user action.
3. **Transactional chains:** POS submit → station routing → stock reservation/consumption → cashier receipt → Finance journal; requisition → quote → LPO → GRN → inventory → invoice/payment; reservation → folio → receipt → checkout → housekeeping release. Use isolated records and verify idempotency and tenant boundaries.
4. **Payment/provider callbacks:** only provider sandbox and test credentials. Exercise duplicates, delay, timeout, invalid signature, retry and reconciliation. Never load-test live collection endpoints.
5. **Realtime and burst behavior:** 5/15/20/60-second polling screens, websocket fan-out, reconnect storms, shared hotel Wi-Fi NAT and multi-device same-account duties. Verify events are not multiplied by duplicate subscribers and reconnect performs one bounded resync.
6. **Ramp profile:** 1%, 5%, 10%, 25%, 50%, 75%, then 100% of target with hold periods and automatic abort on error/latency/saturation thresholds. Use distributed generators; one laptop or one database connection is not a capacity test.
7. **Report:** completed actions/s, p50/p95/p99 by route and tenant, errors/timeouts/retries, queue wait, DB CPU/I/O, active and queued connections, slow queries, lock waits, pool saturation, Realtime connections/messages, edge cache hit/miss, worker CPU/subrequests, and cost per successful workflow.
8. **Integrity after each stage:** reconcile receipts, payment register, stock movements, folios, AP/AR, journals, shifts and provider callbacks; replay idempotency keys and verify balances do not change twice. Check cross-tenant access is denied.

## Specific risks to close before calling it ready

1. **No capacity evidence at target:** the 2M/min requirement is 33.3k requests/s. Current local fixtures and the read-smoke script are nowhere near that proof.
2. **Database and Realtime sizing unknown:** this checkout does not provide current managed compute, pooler, PostgREST, Realtime or storage telemetry. Do not infer the required tier or headroom from old snapshots.
3. **Polling and fan-out:** short polling on station displays and operational queues compounds with every open screen. A 10× reconnect burst can amplify traffic unless clients use jitter, backoff and deduplication.
4. **Shared-IP admission policy:** rate limits protect endpoints but shared hotel NAT can group many workers into one client bucket. Confirm every limit is keyed and budgeted for real hotel network topology; do not weaken auth/PIN protections as a capacity workaround.
5. **Transactional hotspots:** stock, sequential document numbers, till close and payment reconciliation can serialize. Use database-session contention tests and inspect lock waits; a mocked or single-connection run cannot expose this.
6. **Cold-start concentration:** property, roles, permissions and dashboard prefetch happen together after sign-in. Measure staggered shift start and mass reconnects, not only steady state.
7. **Application behavior:** caching must never replace authoritative stock, price, permission, payment or folio checks. Keep retries idempotent and surface stale/reconnecting state.

## Changes in this pass

- Removed the Kitchen display's redundant 15-second query invalidation interval; the existing 20-second canonical query, realtime subscription, reconnect resync and manual refresh remain.
- Reworked the local read-load smoke to remove saved-session fallback and profile writes, require an explicitly isolated target, compare it with configured app database URLs, bound inputs and abort slow HTTP reads.
- Added a test-only environment template section with blank values; no credentials are included.

These are source changes only. No migration, live configuration, provider credential, production record, deployment or load against a managed service was changed by this audit.

## User's 23 December 2026 scale and mobile UX target

The latest request describes one million active users, each generating 100–500 HTTP requests per day. If all one million users are included in that daily rate, this is **100–500 million requests/day**, an arithmetic 24-hour average of **1,157–5,787 requests/second** or **69,444–347,222 requests/minute**. A daily average does not define a peak. It also differs from the older 2-million-actions/minute scenario: that older target is 33,333 requests/second, or 2.88 billion/day if sustained. Both need separate workload profiles and acceptance targets.

One million concurrently signed-in users is a distinct target from one million users making requests simultaneously. Specify how many sessions are connected, how many issue HTTP actions each second, how many hold realtime connections, and how requests split across public reads, authentication, screen loads, operational reads, mutations, reports and payment callbacks. Do not turn the daily request average into a claim of concurrent capacity.

### Mobile interaction contract

- Keep public menu/catalogue reads cacheable at the edge only when property, publication version, locale and currency are in the cache key. Invalidate by version on publish; never cache authenticated guest folios, staff permissions, payment state or stock authority as public data.
- Use responsive, compressible images (AVIF/WebP where supported), explicit dimensions, lazy loading below the fold, and preload only the actual first-screen logo/hero. Keep the first useful menu screen small and avoid loading full-resolution photos for cards that are not visible.
- Use bottom tabs for the small set of frequent top-level actions in a purpose-built phone app; keep the role and property context visible. Use bottom sheets for short contextual choices and quick filters, with a full page for long or irreversible workflows. Existing code has a Rider tab bar, responsive staff menu sheet, skeleton primitives and pull-to-refresh on the main, guest and rider shells.
- Use carousels for a few curated guest-facing featured picks, with visible controls and a non-carousel list fallback. Do not put operational queues, dense menus or required choices behind horizontal swipes.
- Use skeletons that match the content layout while requests are pending, and short success/error toasts after a confirmed result. An optimistic update is safe only for reversible local presentation state and must roll back on error. Never optimistically mark a bill paid, a receipt confirmed, inventory received, stock available or a destructive workflow complete.
- Avoid swipe-to-submit for payment, stock, checkout, approval, deletion and other consequential actions. If a low-risk item action gains a swipe affordance, keep an equivalent visible button, keyboard access and undo where possible. A quantity stepper must clamp client values for usability while the server independently validates available stock and limits.

### What would establish the requested capacity

The current local evidence does not establish either target. This repository documents a 10,001 menu-read fixture that drained through one local PGlite connection in 65.6 seconds (p95 61.8 seconds), and 100,001 local stock movements in 113.9 seconds (about 878/second). The full offline suite also has a synthetic 10,000-callback queue fixture; it validates queue/replay behavior, not the hosted request path. None exercises one million independent phone sessions or the managed Cloudflare, Auth, PostgREST, connection pool, database and Realtime services end to end.

Before a capacity statement: provision an isolated deployment and database sized like the planned production tier; load realistic but synthetic tenants/items/folios; run a distributed ramp through 1%, 5%, 10%, 25%, 50%, 75% and 100% of a declared peak; include cold sign-ins, hotel Wi-Fi shared-IP traffic, weak/mobile networks, reconnect storms, property skew, cache misses, last-unit stock contention and report bursts. Define p95/p99 and error-rate SLOs in advance. Record edge/cache, Worker, Auth, API, pool, DB CPU/I/O, locks, Realtime, queue lag and costs. Reconcile balances, receipts, journals and stock after every stage. Stop automatically when latency, errors, pool saturation or data integrity breaches its threshold.

**Capacity verdict remains unverified.** The 500-million/day average is technically achievable by a properly provisioned and horizontally scaled architecture, but this codebase and its current managed backend have not demonstrated it. The exact required tier, peak throughput, operating cost and safe headroom cannot be derived from a local fixture; they need the isolated hosted test above.

## Hosted benchmark preparation · 23 December 2026

- Added [`HOSTED-BENCHMARK-RUNBOOK.md`](../scale/HOSTED-BENCHMARK-RUNBOOK.md) and `scripts/scale/k6-isolated-read-profile.js`. The k6 profile ramps a read-only, synthetic-user RLS workload through 1%, 5%, 10%, 25%, 50%, 75% and 100% of a per-generator RPS target, with explicit production-origin guards and default thresholds of 0.1% HTTP failures, zero dropped iterations, 500 ms p95 and 1,500 ms p99.
- The script is not run: this checkout has no configured isolated target, test-user access token, distributed generator fleet, or test-project telemetry. It has no write endpoints. Full workflow and realtime profiles are not implemented by this read-only Stage 0 harness.
- The latest local built asset inventory contained 907 public assets totalling 9,758,074 bytes (the exact build was Enzua revision `b19dbf4`; the route-level network waterfall was unavailable). The root client entry `index-Bj5SPnSM.js` was 766,822 bytes, 195,301 bytes gzip and 159,331 bytes Brotli. Large spreadsheet and chart chunks were emitted separately. These are artifact sizes, not mobile transfer or time-to-interactive measurements; no before/after mobile trace exists.
- The protected release script reported successful deployment to the existing `neo-preview` Worker, version `895f29e8-d75d-4a71-a0ba-3950c87c4f4b`. Post-deploy HTTP checks could not connect from this environment, so public reachability and sign-in remain unverified. This is the existing Worker URL, not a separate Enzua Worker.
- **Capacity status is unchanged: unverified.** No remote load was run. No current managed backend plan/compute, connection, Auth, PostgREST, disk, or Realtime metrics were available to justify a capacity tier or a 500-million/day claim.

## 10,000 active-user readiness and package changes Â· 23 December 2026

**Current conclusion: 10,000 active users are not proven to operate ideally on the current setup.** This checkout has not run 10,000 independent signed-in sessions against an isolated hosted stack. The passing 10,001-action fixtures test only mocked admission behavior; they do not test Auth, screens, PostgREST, database, Realtime or devices together.

### Known limits that matter at 10,000

- **Realtime headroom:** Supabase currently documents 10,000 concurrent Realtime connections on Pro and Team. One WebSocket connection can join multiple channels, so count connected client instances, not channel count or user accounts. If all 10,000 active users each keep one connection, the project is already at that documented ceiling, leaving no room for a second device, public/guest clients or reconnect overlap. Channel joins and message throughput are separate quotas. The actual project settings and peak usage are unknown here.
- **Reconnect behavior:** the app keeps the normal Supabase session in browser storage and uses the Supabase client token refresh. A backend/package change must keep the same project URL and project; users should not need to sign in again merely because capacity was increased. A compute resize can still cause a short service interruption. The scoped Realtime hook resyncs its screen after reconnect. This pass adds a randomized 250 msâ€“10 s first retry window to spread a mass disconnect, then keeps the existing exponential retries. That reduces a thundering herd; it does not guarantee a reconnect deadline or remove the capacity ceiling.
- **Shared hotel network:** the Worker currently admits 12,000 ordinary server actions/minute per public IP and allows 300 staff PIN attempts/minute per public IP. The local fixture admits 10,001 ordinary actions against a mock limiter; it is not a 10,001-user login test. A 10,000-person PIN sign-in burst behind one hotel NAT would exceed the 300/minute PIN budget. Do not raise the PIN limit to the ordinary-action budget: that would materially weaken guessing protection. Use the existing account/password route for planned mass sign-in, or design and security-test a separate identity-aware PIN limiter before changing that guard.
- **Compute and database connections:** upgrading Supabase compute does not change the Worker's independent per-IP rate-limit bindings. Supabase lists size-dependent database and pool-client limits; the project's current size and observed utilization are not available in this checkout. Higher compute is not a substitute for query, lock and pool measurements.

### Upgrade path that preserves sessions

Keep the project identity and Supabase URL stable. Before changing compute, record current Auth, PostgREST, database CPU/I/O, direct and pooled connections, Realtime concurrent connections, joins/sec, messages/sec, and errors. Upgrade only the same project, monitor its expected restart window, and verify a representative signed-in user retains the session, the screen displays reconnecting during any outage, and the screen resyncs when Realtime returns. Do not invalidate tokens or change the public origin as part of a compute resize. Then tune Realtime connection, join-rate and authorization-pool settings within the actual compute connection budget; request higher quotas from Supabase when the measured workload requires them. Adjust Worker limits separately, preserving the PIN abuse guard.

For 10,000 active users, set a test objective above 10,000 connections (for example 12,500â€“15,000 if the provider approves and cost/usage supports it) rather than planning at 100% of the documented 10,000 Pro/Team limit. This is a headroom target, not an assertion that the project has that quota. Run staged reconnect and normal-workflow tests in the isolated hosted environment before applying the same settings to production.

Supabase documents that compute-size changes cause downtime, usually under two minutes but sometimes longer. Its current Realtime documentation lists 10,000 Pro/Team concurrent connections, 2,500 messages/sec and 2,500 channel joins/sec, with paid-plan limits configurable and increases available through support. Verify the actual project plan and settings in its dashboard before using these figures for purchasing or a release decision.
