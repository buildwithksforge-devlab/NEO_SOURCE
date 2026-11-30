# Phase 01 release checklist

Starting checkpoint `5a638be`. Local working tree includes pre-existing tracked and untracked changes.

## Expanded implementation handover received 30 November

The new handover expands the remaining implementation to A1.2–A4.6. It
supersedes any inference that a passing Phase 01 production suite completes
hotel migration and departmental replenishment.

| Requirement | Current implementation and remaining acceptance |
| --- | --- |
| A1.2 canonical replenishment | Shared property/store calculation added. Explicit zero, configuration validation, negative-stock exceptions, authorized property scope, automatic recommendation parity and historical recommendation lifecycle have local execution tests. |
| A1.3 connected screens | Selected-property dashboard RPC and maintained typings registered. Organization/property cache keys added. Inventory levels and procurement dashboard consume canonical quantities. All Properties requires selecting one property before requesting stock. Current request guards validate live property, stock item, unit and recommendation quantity. |
| A1.4 commitments | Reservations, approved/partially received POs, and proposed purchase requests are included. Requests already converted to POs are excluded from proposed supply. In-transit transfers, operational requisitions, expiry availability and refresh coverage still need completion. |
| A2.1–A2.2 store thresholds | Separate location settings with property fallback and configurable pack/minimum quantities added through an additive migration. Existing import engine extended with store, base unit, lead time, MOQ and pack size. Volume execution check is in progress. |
| A2.3–A2.5 departmental restocking | Store suggestions identify internal requisition versus purchase request. Store dashboard displays canonical quantities. End-to-end request creation, approval, partial fulfilment, transit, reconciliation and complete alert/history surfaces still require completion. |
| A3.1–A3.3 opening stock | Explicit Main Store/department location attribution and guards against existing ledger stock retained. Large lot import/retry verification is in progress. Approved historical cutover date, currency/source templates and controlled existing-workspace adjustment flow still require completion. |
| A3.4–A3.7 cutover | Existing open-container, prepared-output and accounting engines must be extended for migration evidence, approval, correction and go-live control. These requirements remain open. |
| A4.1–A4.4 migration recovery | Existing Migration Centre retained. Failed-row correction, history, raw/posted evidence protection, eligible-row retry/resume and exception CSV download added. Operational import corrections remain validated by the canonical executor before posting. Original binary-file retention and generic-domain concurrency recovery remain open. |
| A4.5 volume | Prior planner coverage includes 10,000 rows. New database execution cases cover 5,000 stock/store settings and 1,001 opening lots. Final outcomes are pending the active run. |
| A4.6 domain coverage | Existing declared adapters remain supported within their actual implementation. Reservations, financial openings, open-container openings, prepared-stock openings and outstanding commitments need explicit operational adapters and execution evidence. |

Latest inspection on 30 November found saved checkpoint `eedd907`.
The recorded broad offline run passed 6,738 tests with 155 skipped across
539 passing and 12 skipped files. Its production build, TypeScript,
device-capability, print-agent and build-smoke gates were recorded as passed.
The earlier temporary TypeScript failure log predates the corrected checkpoint.

A subsequent local single-worker command passed all 292 tests across 23 files:
`node node_modules/vitest/vitest.mjs run --maxWorkers=1 inventory-reorder-quantity-integrity waiter-pos-front-door blind-receiving guest-laundry laundry housekeeping department-access-parity`.
Evidence is in `$env:TEMP/neo-launch-department-check.log`.
This verifies the newer reorder helper and selected staff regressions.
`git diff --check` also passed, with line-ending notices.

Launch acceptance still requires the matching installed database and application,
signed-in staff identities and operational walkthroughs for waiter, Main Store,
departmental stores, receiving, procurement, Finance, coffee, front office,
housekeeping and laundry. No PG connection variables were available during this
inspection. Source and disposable-database tests do not establish installed
station/store mappings, real-role permissions, physical output or payment-provider
outcomes. Existing migration source-drift prerequisites also need installed
definition reconciliation. No live migrations or deployment were performed.

| State | Area | Acceptance evidence |
| --- | --- | --- |
| Fixed | Reopen production measurements and recover from failed saves | The template returns actual issue and waste in stock units. The dialog reloads saved quantities and displays submission errors. Disposable PostgreSQL coverage checks unrecorded and recorded rows, including g to kg conversion. |
| Implemented, UI verification pending | Preparation and use-by time entry | The dialog uses the batch property's time zone with the application's organization and Nairobi fallbacks. Verify with a browser in another time zone and with All Properties selected. |
| Implemented, local execution verified | Prepared-output cancellation | Actual void-trigger tests cover original-lot and production-counter restoration, repeated terminal changes, KDS evidence, prior preparation state, pours, altered evidence, multiple allocations and zero-cost ml stock. Full installed-live migration replay remains open. |
| Implemented, local execution verified | Consumption and restoration finance | Execution tests cover unresolved original COGS with coordinated compensating recovery, original costs and finance retry. Live reconciliation remains open. |
| Implemented, local execution verified | Prepared-sale recipe and modifier boundaries | Finished production rejects active stock-affecting modifiers. Tests cover older prepared batches after recipe activation and frozen standard recipe identity. |
| Investigation pending | Production posting and UI | Verify locking, evidence immutability, lot expiry, departmental routing, journal replay, status, permissions and printing. |
| Verification pending | Accommodation lifecycle | Exercise check-in, checkout, refund settlement and guest folio integration in new and existing workspaces. |
| Implemented, local execution verified | Inventory onboarding | Migration Centre supports explicit Main Store and departmental-store opening rows, ledger/accounting reconciliation and scoped min/max/PAR/reorder imports. Tests include both store types, chunked 1,001-item settings and a 10,000-row import planner. Signed-in installed workspace verification remains open. |
| Verification pending | Operational and financial reconciliation | Exercise procurement, payment and financial reconciliation across new and existing workspaces and resolve confirmed gaps. |
| Verification pending | Release gates | Verify fresh install, upgrade against captured live definitions, role behavior, broad offline regressions, production build and available live security checks separately. |


## PowerShell verification 2026-11-29T12:55:04.115Z

This run records local checks only; it does not close unverified live or migration-replay requirements.

| Check | Result | Evidence |
| --- | --- | --- |
| migration-versions | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-verify-Ucltcj\migration-versions.log |
| typecheck | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-verify-Ucltcj\typecheck.log |
| targeted-tests | Failed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-verify-Ucltcj\targeted-tests.log |


## Resumed PowerShell verification 2026-11-29T13:11:40.285Z

Recorded-movement valuation contract updated. Earlier migration-version and TypeScript passes are recorded in the preceding verification run.

| Check | Result | Evidence |
| --- | --- | --- |
| corrected-contract | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-resume-cUQK1Z\corrected-contract.log |
| production-build | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-resume-cUQK1Z\production-build.log |
| offline-regression | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-resume-cUQK1Z\offline-regression.log |
| device-capability-tests | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-resume-cUQK1Z\device-capability-tests.log |
| print-agent-tests | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-resume-cUQK1Z\print-agent-tests.log |
| build-smoke | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-resume-cUQK1Z\build-smoke.log |
| git-diff-check | Passed | git diff --check |


## Bundle 3 ? Live accommodation financial integrity

Reference: BUNDLE_3_LIVE_ACCOMMODATION_INCIDENTS_20261130

Status: Critical ? installed operational correction required.

### Incident A: RES-2611-622E4

- Property: Savanna Crown Mombasa.
- Two nights at KES 17,000.
- Booking obligation: KES 34,000.
- Confirmed deposits: KES 11,900.
- Posted accommodation: KES 17,000.
- Posted balance: KES 5,100.
- Full booking outstanding: KES 22,100.
- Pending M-Pesa: KES 11,100.
- Available for further collection: KES 11,000.
- Checkout must resolve unposted contractual obligations.
- Pending M-Pesa must not be treated as received.

### Incident B: RES-2611-F806A

- Five booked nights at KES 19,500.
- Booking obligation: KES 97,500.
- Confirmed deposits: KES 58,500.
- Posted accommodation: KES 19,500.
- Displayed posted folio credit: KES 39,000.
- Four additional booked nights require stay and posting reconciliation.
- Potential missing accommodation: KES 78,000.
- Expected outstanding if all five nights consumed: KES 39,000.
- Refund eligibility must remain blocked until reconciliation.

### Consolidated acceptance

- Preserve original payment receipts.
- Recover genuinely missing accommodation charges once only.
- Reconcile scheduler enablement and business dates.
- Preserve legacy deposit policies and progressive policy snapshots.
- Resolve accommodation obligations before final checkout.
- Prevent premature refund eligibility.
- Reconcile confirmed electronic payments with canonical journals.
- Do not release occupied rooms before authorised settlement.
- Verify Full Board and Half Board financial allocation.
- Apply functionality across every authorized property.
- Preserve existing migration work.

No live payment, refund or journal mutation has been authorized.


## phase01-commercial-recovery-20261129-v1

Source: verified 150-file snapshot from checkpoint eedd907. This section supersedes the earlier open-defect labels; it does not certify the live hotel workspace.

| Area | Current evidence and acceptance boundary |
| --- | --- |
| Prepared output cancellation | Trigger execution covers original lot/counters, finished output only, KDS/prior-status/pour evidence, remake separation, rollback, multiple allocations, ml/L, zero cost, altered evidence and unresolved COGS recovery. Full installed prerequisite replay remains separate. |
| Opening stock | Shared and property-specific items use the private purpose-bound mover. Main Store and departmental imports, required lot/expiry evidence, zero value, failed-row correction, rollback and retry are covered. A 1,001-lot execution posted 1,001 balanced journals with no retry duplicates. |
| RFQ and quotations | Reproduced missing operational eligibility helper, wrong inbox anchor indentation, patch sequencing and mixed-line-ending failures. Seven complete RFQ migrations replay in checked-in and CRLF forms. Internal capture, supplier response, recommendation, idempotency and access rejection execute successfully. Existing installed eligibility definitions and fingerprint guards are preserved. |
| Missing imports | Future Reservations and Opening Balances now use the shared catalogue, staging and dispatcher. Reservations call canonical creation/assignment, require a resolved guest/room/rate and preserve agreed money. Payments/deposits are not fabricated by this import. Opening journals group all lines atomically, require Finance creation/approval, validate source/account/currency/date/amounts and freeze posted evidence. |
| Failed-row recovery | Existing Migration Centre offers corrections and retry for failed operational rows without replacing posted rows. The correction command retains the original upload, audits changes and requires the owning property/capabilities. Completed operational retries can confirm a lost completion response. |
| Replenishment and valuation scope | One private calculation now serves automation and dashboard. Property stock/settings, fixed reorder quantity and maximum caps agree. Inventory metrics honor the existing property argument and property-local day; valuation retains the existing weighted-average method. |
| PMS and supplier accounting | The broader disposable workflow run passed 674 tests in 46 files, including check-in/deposit/folio/checkout and supplier payable/settlement tests. This is execution evidence, not signed-in new/existing hotel acceptance. |
| Visibility | Reviewed after workflows: 612 tests passed, five environment-dependent checks skipped. A stale certification fixture used a nonexistent audit route; the actual /audit-logs route is retained. No role grant was broadened. |
| Release gates | Windows baseline before this patch: TypeScript, 1,297 migration versions, production build, smoke, 6,738 offline tests, device checks, 16 print tests and whitespace passed; 155 offline tests were skipped. The patch runner records fresh exact-checkout outcomes below. |

External/transfer boundaries: this upload is a scoped snapshot, not the complete current checkout or migration history. The assistant's supplementary older copy cannot certify the exact Windows TypeScript/build/full replay gates. No connected signed-in NEO browser tab was available. The supplied Windows logs show no psql, database/API connection settings or running Docker daemon. No live security sweep, full Supabase fresh/upgrade replay, push, deployment or live migration is claimed.


## Phase 02A and recovered-copy verification — 30 November 2026

Stock master imports now commit canonical item saves and source receipts atomically. Bulk updates preserve shared identity and existing SKU, validate selected suppliers/stores/categories and known units, reject invalid or inconsistent conversions, protect used base units and support failed-row correction. Duplicate preview now includes shared stock, pages all identities and reports failed reads; posting is locked until reference reads finish.

Fresh workflow regression: 819 tests passed in 63 files. This includes 23 stock-master PostgreSQL execution tests, three identity-read tests, two rendered wizard failure/retry tests and the original 87-test finished-stock/finance suite. The final recovered-copy production build passed. The migration version checker passed for the 1,230 versions present in this scoped/supplemented copy; this does not cover the complete current Windows history. TypeScript failed solely in the supplementary older PMS dashboard: src/routes/_shell.pms.index.tsx:189 still passes a string to usePostAccommodation, whose current hook requires {branch, operationalDate}. That dashboard was not in the authoritative upload, so it was not substituted into the Windows patch. Build smoke reached HTTP 500 because SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY are absent here; no credentials were invented. A separate production build with a random non-production server-secret sentinel passed, and its client-secret scan passed across 926 public files. Device catalogue passed; print tests passed 15 with one skipped. Whitespace passed for all 41 changed files, and installer review/apply/reapply/conflict preservation passed. Exact Windows TypeScript/build/offline outcomes are recorded by the continuation runner.

Phase 02A.12 remains open: no purchase tax mapping exists in the supplied stock master service. Clarification requested: purchase-tax defaults, linked-menu sales tax, or both. No silent tax assignment was added. PHASE_02_CHECKLIST.md records each of the 18 acceptance criteria and distinguishes implementation from signed-in acceptance.


## Exact-checkout verification 2026-11-30T05:20:53.982Z

| Check | Result | Log |
| --- | --- | --- |
| migration-versions | Failed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\migration-versions.log |
| typecheck | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\typecheck.log |
| workflow-execution | Failed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\workflow-execution.log |
| production-build | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\production-build.log |
| offline-regression | Failed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\offline-regression.log |
| device-capability | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\device-capability.log |
| print-agent | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\print-agent.log |
| build-smoke | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\build-smoke.log |
| client-secret-scan | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\client-secret-scan.log |
| whitespace | Passed | C:\Users\Kelvin\AppData\Local\Temp\neo-phase01-continued-3pYWt4\whitespace.log |

Full Supabase fresh/upgrade replay and signed-in/live security acceptance are separate gates. No live migrations, push or deployment performed.
