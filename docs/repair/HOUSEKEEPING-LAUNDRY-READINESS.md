# Housekeeping and Laundry readiness review — 23 December 2026

## Operating standard and evidence boundary

This review uses a practical hospitality control standard: identify the guest, room, property, item, responsible employee and source record; preserve the chain of custody; keep money and stock changes idempotent; and require independent release when a control protects safety, cleanliness or room availability. “Code evidence” means local implementation or fixture coverage. It does not mean a live property workflow has been completed.

## Housekeeping daily path

1. A checkout or room-status event creates or updates one property-scoped cleaning task. Occupied rooms, Do Not Disturb and an open maintenance hold must not be treated as vacant, clean or sellable.
2. A supervisor assigns work to an eligible Housekeeping worker for the same property. The worker sees the room, safe task instructions, checklist and required linen/amenities, then starts and completes the assigned task.
3. A room that requires inspection remains unavailable until a different authorized inspector records the inspection. A failed inspection returns it for rework; successful inspection releases the room only if no maintenance hold or other blocking state remains.
4. The handoff updates Reception availability, the Housekeeping board and task history from the same room/job state. Notifications identify the relevant recipient and record delivery separately from task completion.
5. Guest requests, lost property, damage and maintenance reports retain the room/stay/property link, owner, timestamps and escalation trail. A maintenance completion must not itself bypass independent verification or required cleaning.

The repository has focused tests for cleaning standards, inspection authority, duplicate/superseded jobs, tenant isolation and the execution chain. The open evidence is one linked deployed checkout → assigned clean → independent inspection → sellable-room run, plus a maintenance-held room refusal and rework case under the actual staff roles.

## Laundry as department and revenue service

Laundry needs two related but separate ledgers: guest service orders/charges and hotel linen custody/stock. Guest garments follow request → identified customer/stay → count and condition → intake/custody → wash/dry/iron → quality check → ready → handover/delivery → dispute, loss or damage handling. Hotel linen follows owned item/store → issue to Housekeeping or Laundry → batch/process → clean return, rewash or incident → reconciled balance and valuation. Guest garment orders must not silently change hotel linen stock.

For revenue, a resident order must use exactly one open individual guest folio for the same active stay, property and currency. A corporate/group-linked folio is not selected implicitly. A walk-in order gets a dedicated guest service folio, so delivery can post the configured Laundry revenue and tax to a source-linked folio for cashier collection. Posting uses the existing `laundry:<order id>` idempotency key; order retries return the same order and cannot create a second charge. The property’s configured rate and tax remain authoritative.

The current local change adds request identity and changed-payload retry rejection, requires an active verified stay for room charging, links walk-in orders to a service folio, returns the folio reference in guest history, scopes Laundry batches to the selected property, and separates cached guest histories by customer identity. The new SQL was exercised against an isolated PGlite fixture, including a walk-in order through delivery to its own Laundry revenue folio exactly once. The expanded focused Housekeeping/Laundry set passed **191 tests across 20 files**, including isolated SQL-backed intake, timeline, posting, batch, role-surface and room-handoff checks. Migration-version validation passed with 1,366 unique versions. A production build and server smoke passed, and a client-secret sentinel scan found no leakage across 943 public files. A full TypeScript check did not complete (the process was stopped after sustained high memory/CPU use), so typecheck is not certified. The SQL migration has **not** been installed or tested against the managed database; the linked cashier receipt and paid balance, signed-in roles, and deployed garment handover remain unverified.

## Known coverage limits to close

- Current Housekeeping job, guest Laundry order, Laundry batch and guest history queries cap displayed rows (300, 200, 150 and 40 respectively). Property scoping exists for Housekeeping jobs and guest orders; Laundry batches now use the active-property filter. The guest history currently returns only the latest 40 records; the newly added timeline improves detail per returned record but does not yet add history paging. These caps can omit older/open work, so explicit page navigation or a server-side queue contract is needed before claiming complete queue visibility.
- Room inspection, open maintenance holds, linen stock/incident reconciliation, and guest laundry service revenue must be verified together against the same room, batch and folio references.
- A Laundry order marked `pay_on_collection` posts through the existing delivery lifecycle. A walk-in folio is now created for that posting, but this review does not prove an immediate pre-release card/M-Pesa collection path or a provider settlement.
- New workspace provisioning must create the Housekeeping/Laundry departments, stations, catalogues, staff scopes and applicable role grants. This review has not inspected or installed a new workspace baseline migration.
- Signed-in role visibility, buttons, links, mobile loading, external notification delivery and physical Laundry/room output still need deployment evidence.

## Current result

**Code checks are green except for the unfinished full typecheck.** Focused tests, production build, build/server smoke, migration-version validation and the public-bundle secret scan passed. This is not operational certification: the migration remains uninstalled, the signed-in deployed staff and guest flows remain unverified, and paging limits plus linen reconciliation are open. The changes are local and uncommitted; no shared database or deployment was changed.

## Laundry as a guest-tracked service

Laundry has two related but separate ledgers: guest service orders/charges and hotel linen custody/stock. Guest garments follow request â†’ identified customer/stay â†’ item count and condition â†’ intake/custody â†’ wash/dry/iron â†’ quality check â†’ ready â†’ handover/delivery â†’ dispute, loss or damage handling. Hotel linen follows owned item/store â†’ issue/transfer â†’ batch/process â†’ clean return, rewash or incident â†’ reconciled balance and valuation. Guest garment orders must not silently change hotel linen stock.

The latest local changes add a stable guest request identity, exact active-stay folio selection, a dedicated service folio for walk-ins, an ordered customer-safe progress history, item lines and folio reference in the guest history, and foreground refresh every 15 seconds while an order remains active. The guest timeline reports order progress and “posted to folio” separately from a confirmed payment; this prevents a charge posting from being presented as settled money. Existing staff-side work ties Laundry batches and incidents back to the same order and property. Hotel linen remains a distinct stock/custody flow.

### Required Laundry acceptance path

1. Guest signs in and chooses a published service, quantity, standard/express rate and handover method. Property settings and server-side price/tax are authoritative.
2. The request is saved once with a stable request identity and named Laundry number. An active individual stay may charge only its exact open guest folio. Corporate/group folios are never selected silently. A walk-in receives its own service folio and remains payable at the hotel.
3. Laundry staff receive the property-scoped queue, record collection/receipt and garment counts, assign batches, and progress through washing, drying, ironing and quality checks. Rewash, discrepancy, loss and damage retain an incident trail and cannot silently complete the order.
4. Guest history shows the same Laundry number, selected items, progress timestamps, handover and folio reference. It says a service charge was posted only when that posting exists; it does not imply payment until cashier/provider evidence confirms it.
5. Confirmed delivery or guest collection posts the configured Laundry revenue/tax to that same folio with the existing idempotency key. Cashier receipt, payment register and journal must reconcile to that order; retries cannot create a second line.
6. Hotel linen follows a separate opening count â†’ issue/transfer â†’ soiled/clean batch â†’ return, rewash or incident â†’ count/valuation reconciliation. Guest garment sales do not decrement hotel linen stock.

## Migration and verification status

- `20261214080000_scope_laundry_assignment_and_handback.sql`: the local repair queue says “rehearse and install”; this checkout contains no evidence that it was installed in the managed database.
- `20261223170000_guest_laundry_walkin_folio_identity.sql`: newly authored in this local checkout. It is not installed. Its SQL-backed timeline test now passes in isolated PGlite.
- Other older Laundry migrations: their managed installation status cannot be established from repository files alone. Verify against the connected database migration registry before calling any installed or missing.

The expanded focused Housekeeping/Laundry suite passed **191 tests across 20 files**, including the isolated SQL-backed intake, timeline, posting, batch, role-surface and room-handoff checks. Use `vitest --configLoader runner` in this checkout; the default config loader hits the local esbuild access error, while `npx` is blocked by the NVM trust guard. Migration-version validation passed with 1,366 unique versions and `git diff --check` passed. A full TypeScript check did not finish and was stopped after sustained high resource use. The production build and server smoke subsequently passed. The shared DB, live cashier settlement, signed-in role walkthrough and deployed Laundry operation remain unverified. Guest history, staff orders and batch lists cap at 40, 200 and 150 rows, so older history or open work can be hidden until paging is added.
