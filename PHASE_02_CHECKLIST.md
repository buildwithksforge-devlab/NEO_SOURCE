# Phase 02A — Stock master acceptance

This supplements Phase 01. It records source and disposable database evidence, not live deployment. Existing creation, import preview, matching and item-save engines are reused. The transactional stock-master command commits an item and its staging receipt together.

| Reference | Acceptance criterion | Evidence / remaining boundary |
| --- | --- | --- |
| 02A.01 | Create one permitted, scoped stock item with canonical validation/audit | Existing `neo_stock_item_save` executed by new PostgreSQL suite. |
| 02A.02 | Import through the shared Migration Centre and canonical save | Adapter now dispatches the transactional stock-master command. |
| 02A.03 | Update a selected existing ID, preserving omitted values | Shared and property items supported; invalid/foreign target rejected. |
| 02A.04 | Match a stock code exactly; retain significant zeros/punctuation | Existing exact-key rules retained; paginated identity hook tested. No fuzzy code substitution. |
| 02A.05 | Reject duplicate SKU/barcode; avoid arbitrary dirty-history targets | Existing canonical duplicate checks retained; conflicting identity entries excluded from automatic target selection. |
| 02A.06 | Resolve an existing category and verify its parent group | Server validates category organization, active flag and selected group. |
| 02A.07 | Resolve purchase unit by existing code or label | Canonical unit code stored; unknown units fail the row. |
| 02A.08 | Require a base unit for creation; protect used units | New rows require a catalogue unit. Bulk changes to base unit with movements rejected. |
| 02A.09 | Require finite positive purchase conversion | NaN, infinity, zero, negative, inconsistent identity conversion and missing factors for different/changed units are rejected. Receiving-engine conversion acceptance remains covered separately by Phase 01 stock tests. |
| 02A.10 | Bulk assign an existing active scoped supplier | Uses the canonical preferred-supplier field; foreign/inactive supplier rejected. |
| 02A.11 | Bulk assign a Main/departmental default store in the owning property | Uses existing default-location field; foreign store rejected. This assigns a default, not stock or a multi-store entitlement. |
| 02A.12 | Bulk configure tax through the established tax engine | **Open**: supplied stock-item domain and canonical save have no tax field. The intended stock/purchase tax relationship must be established from the complete current schema/UI before adding a mapping; no guessed tax column or flat-rate bypass added. |
| 02A.13 | Preview validation/resolution before posting | Existing shared planner retained; additional server checks report failed rows. Signed-in wizard acceptance remains open. |
| 02A.14 | Keep a useful error on each rejected row | Per-row subtransactions retain error_message and preserve successful rows. |
| 02A.15 | Correct failed create/update rows without touching posted evidence | Existing correction command/UI extended to stock items; raw source preserved. |
| 02A.16 | Repeating a batch cannot repeat item writes/audits | Atomic item+receipt transaction; completed retry skips imported rows. A separate upload with duplicate code fails canonical validation. |
| 02A.17 | Handle at least 1,001 stock items | Disposable test posts 1,001 distinct codes in 100-row pages, then retries without duplicates. Identity reads page beyond 1,000 entries. |
| 02A.18 | Preserve historical codes and shared-item identity | Bulk update rejects replacing an existing SKU and does not convert a shared item into a property item. Legacy codes remain verbatim. Deliberate renaming/alias migration is outside bulk maintenance. |

All rows require final verification against the exact Windows checkout after applying the guarded patch. Full historical migration replay, signed-in new/existing workspace acceptance and live permission checks remain distinct gates. No push, deployment or live migration was performed.

## Recovered-copy verification — 30 November 2026

- Workflow regressions: **819 tests passed in 63 files**, including 23 stock-master PostgreSQL cases, three identity-read cases and two rendered import-wizard reference-failure cases.
- Production build: passed, including a second build with a random non-production server-secret sentinel; client-secret scan passed across 926 public files.
- Migration version validation: passed for the **1,230 files available here**; this is not the complete current Windows migration history.
- Whitespace: all 41 changed files passed. Installer review/apply/reapply/conflict-preservation checks passed.
- Device catalogue passed. Local print-agent suite: 15 passed, one skipped, zero failed; the earlier exact Windows baseline was 16 passed.
- TypeScript: failed in the supplementary older `src/routes/_shell.pms.index.tsx:189`, where a string is passed to the current `usePostAccommodation` signature requiring `{branch, operationalDate}`. This dashboard was not supplied in the authoritative snapshot, so it is not substituted into the Windows patch. The guarded continuation runs TypeScript on the actual checkout.
- Build smoke: blocked at HTTP 500 by missing `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` in this environment. No credentials were fabricated. Signed-in and live database security acceptance remain unverified.

The continuation applies local source changes only. Its checks use one Vitest worker, retain detailed logs and capture actual exit codes. It neither pushes nor deploys nor applies database migrations.
