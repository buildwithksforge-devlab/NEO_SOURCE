# Phase 01 release checklist

Starting checkpoint `5a638be`. Local working tree includes pre-existing tracked and untracked changes.

| State | Area | Acceptance evidence |
| --- | --- | --- |
| Fixed | Reopen production measurements and recover from failed saves | The template returns actual issue and waste in stock units. The dialog reloads saved quantities and displays submission errors. Disposable PostgreSQL coverage checks unrecorded and recorded rows, including g to kg conversion. |
| Implemented, UI verification pending | Preparation and use-by time entry | The dialog uses the batch property's time zone with the application's organization and Nairobi fallbacks. Verify with a browser in another time zone and with All Properties selected. |
| Open defect | Prepared-output cancellation | Restore the original physical lot and production counters atomically. Verify eligibility, KDS/pour evidence, original sale versus remake, prior reversals, and retries through the real void trigger. |
| Investigation pending | Consumption and restoration finance | Verify unresolved COGS recovery, original journal identities, accounting dates, currency, cumulative rounding, weighted-average valuation, and failure recovery. |
| Investigation pending | Prepared-sale recipe and modifier boundaries | Verify frozen identity and components, older prepared batches, stock-affecting modifiers, snapshots, and remake isolation. |
| Investigation pending | Production posting and UI | Verify locking, evidence immutability, lot expiry, departmental routing, journal replay, status, permissions and printing. |
| Verification pending | Accommodation lifecycle | Exercise check-in, checkout, refund settlement and guest folio integration in new and existing workspaces. |
| Implementation and verification pending | Inventory onboarding | Audit existing import entry points and complete bulk opening stock, bulk min/max/PAR/reorder settings, automated recommendations and the Migration Centre. Verify retries, tenant isolation, Main Store and departmental store routing, and thousands of records. |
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
