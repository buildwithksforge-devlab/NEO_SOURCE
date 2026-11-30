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
