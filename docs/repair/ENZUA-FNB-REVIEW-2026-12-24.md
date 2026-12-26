# Enzua Food & Beverage review — 24 December 2026

## Verdict

**F&B is not operationally certified end to end.** The repository contains meaningful controls and local regression coverage for POS, station routing, stock, payment, Finance, procurement and customer ordering. This review found and repaired misleading or potentially incomplete F&B reads. Code and fixture evidence does not establish a signed-in hotel workflow, current managed-database definition parity, provider settlement, or live capacity.

## System boundaries inspected

The review followed these paths and their source-of-truth boundaries:

| Chain | Source and destination | Controls found in code | Remaining evidence |
| --- | --- | --- | --- |
| Catalogue → waiter → bill | `useMenus`, `useMenuCategories`, `useMenuItems`, modifier groups, `usePosStockAvailability`, order creation and `neo_pos_send_to_kitchen` | Property-aware reads; stock availability is advisory and cached for 25 seconds; the database remains authoritative when sending; dispatch is idempotent and rejects unresolved production routing. | Signed-in waiter test for property, outlet, price, modifiers, availability and a saved mixed order. Verify exact live item/store mappings. |
| Order → Kitchen / Bar / Coffee / Pastry | `neo_pos_send_to_kitchen`, station tickets, order-item links and station action commands | One ticket per resolved station/course; retries reuse linked tickets; unresolved stations stop the send. Station-specific permissions and shared-display tests exist. | One deployed mixed bill with actual worker accounts, station notifications, ticket action ownership, Realtime reconnect and served state. |
| Sale → stock and COGS | Recipe expansion, unit conversion, inventory posting events, stock movements and consumption finance routines | Unit conversion, prepared production, duplicate protection, sale consumption and COGS have local fixture/database-oriented coverage. Receipt costing and common volume aliases have specific regression coverage. | Two independent database sessions competing for the last portion; verify accepted quantity, exact source store, movement, cost snapshot, inventory balance and COGS journal together. No concurrency test in this pass proved that scenario. |
| Cashier → receipt → Finance | `pos_record_payment_attempt`, manual confirmation, reconciliation, receipt and posting routines | Input guards, balance ceiling, payment idempotency and the order lock appear in SQL fixtures and concurrency contract tests. Pending attempts reserve balance. | A live cashier shift with one mixed bill, receipts, actual account mapping, revenue and COGS journals, and end-of-shift reconciliation. |
| M-Pesa / card provider → payment | STK, direct Paybill/Till matching, callback identity and payment register paths | Separate local checks cover callback binding, duplicate/replayed confirmations, delayed results and provider verification controls. | Genuine provider acceptance and settlement for each configured rail, tied to one receipt and journal. Card payout and fees need the acquiring provider’s actual batch evidence. No provider was contacted during this review. |
| Requisition → supplier → receiving → AP | Stores shortage, approved RFQ/quotation, LPO, receiving, AP matching and supplier settlement | Focused local tests cover these commands, property scope and retry controls. | One signed-in linked purchase through supplier response, accepted GRN, stock movement, invoice, payable and settlement journal. |
| Guest / delivery / events → F&B | Public menu and guest basket, delivery intake/dispatch, event/banquet readiness and payments | Focused local and database-oriented checks exist for property binding, dispatch, payment boundaries and event flows. | One deployed Guest or Delivery purchase through staff production, payment, stock and Finance; an event with independent department readiness and final reconciliation. |

## Repairs made in this review

1. **POS Home no longer calls a recent-order estimate “Posted revenue today.”** It had summed only the latest capped order list and did not prove Finance posting or use the property business date. The misleading metric and redundant all-orders fetch were removed. The remaining dashboard count is labelled as a recent preview, with a link to paginated Orders & Bills.
2. **Restaurant Floor no longer uses the capped recent-order list as its occupancy source.** It requests open bills for the currently visible table IDs, checks the reported total and pages results. If a page is missing or the reported count changes, the query errors and the floor’s existing error state is shown; it does not silently treat missing rows as free tables.
3. **Core F&B collections now use complete-or-error paging.** Production stations, restaurant tables, table reservations, menus, categories, menu items, modifier groups, active station tickets and table-scoped open bills use stable ordering, 500-row pages and exact-count checks. More than 50,000 matching records fails with a visible message rather than silently truncating.

4. **Stock-policy exception is now described accurately.** The canonical inventory movement routine blocks an overdraw by default, but an explicitly enabled property or workspace `allow_negative_stock` policy permits it. The Kitchen reconciliation screen previously described negative balances as the normal outcome without stating that policy condition. Its copy now distinguishes the default refusal from the configured exception and directs permitted shortfalls to a count or adjustment. This pass does not inspect or change any live property's stock policy or balance.

The paging repair uses the existing client and RLS/property scope. It requires no schema migration. A normal collection of up to 500 rows remains one request. Larger collections use additional sequential page requests. Exact counts and offset paging do not provide a single transaction snapshot; if rows are added/removed so the total changes, the read fails visibly. Simultaneous changes that preserve the same total can still change page membership. A future high-churn, high-volume queue should use a cursor or a database command that returns one transaction-consistent snapshot.

## Read and load findings

Supabase documents a default maximum of 1,000 rows per response, configurable per project. The prior unbounded selects did not request additional pages, so they could silently return an incomplete collection when the project cap was reached. The new 500-row page size stays below that ceiling and explicitly detects incomplete or changing page totals.

The previous stock-read baseline in the execution queue reports 234–423 ms for a light catalogue read from this machine and 1.76–2.00 seconds for sequential stock-aware channel reads. Concurrent channel reads timed out with PostgreSQL `57014`. This pass did not repeat live timings, use real accounts, or perform a production load test. The 25-second browser cache reduces repeated availability reads in one browser; the send command still checks stock in the database. Neither proves concurrent capacity.

No load test used the managed production backend. No evidence here certifies 10,000 simultaneous users, 500 million requests, or any equivalent hosted throughput. Use an isolated deployment and test database for that proof.

## People and permission model

The code/test catalogue includes station isolation, shared display PIN, worker action, property scope, assignment and payment-role checks. It does not prove that every real Mawimbi staff member has the right current assignment or that the latest managed routine definitions match this branch. Display credentials must not substitute for the personal PIN/authorization used to perform a ticket action. A signed-in role-by-role walkthrough remains required.

## International standards applicability

These references guide controls; they do not certify this software or replace a hotel’s local operating procedures and legal review.

| Reference | Scope for this review | Current status checked |
| --- | --- | --- |
| [Codex CXC 1-1969, General Principles of Food Hygiene](https://www.fao.org/fao-who-codexalimentarius/codex-texts/all-standards/en/) | Hygiene and HACCP principles that hotel food operations may implement in their food-safety management system. Software can record tasks, lots, expiry and traceability but cannot itself establish safe temperatures, competent handling or a compliant HACCP plan. | Codex’s official list shows the 2022 text. |
| [ISO 22000:2018](https://www.iso.org/standard/22000?hsDebug=true) and [Amendment 1:2024](https://www.iso.org/standard/88410.html) | Food-safety management-system requirements for organizations in the food chain. Enzua can support records and workflow controls; only an organization’s complete system and the appropriate certification process can establish certification. | Checked 26 Dec: ISO says the 2018 edition remains current, last reviewed/confirmed in 2023, with the 2024 climate-action amendment; ISO/DIS 22000 remains a draft. |
| [PCI DSS v4.0.1](https://www.pcisecuritystandards.org/document_library/?document=pci-dss-v4-0) | Applies according to the actual cardholder-data environment, acquirer arrangement and provider responsibilities. Enzua’s terminal metadata path avoids PAN/CVV/PIN collection, but that alone does not establish the system’s PCI scope or compliance. | PCI SSC document library lists v4.0.1. Confirm scope with the acquiring/payment provider or QSA. |
| [OWASP ASVS 5.0.0](https://asvs.owasp.org/) | Technical security verification basis for web application and service controls, including input validation, access control, session and API protections. | OWASP lists 5.0.0 as stable. |
| [WCAG 2.2](https://www.w3.org/TR/WCAG22/) / [ISO/IEC 40500:2025](https://www.w3.org/press-releases/2025/wcag22-iso-pas/) | Accessibility review for staff, guest and supplier interfaces. This code pass did not audit every UI against every success criterion. | W3C Recommendation; W3C reports ISO/IEC recognition in 2025. |

Tax, tipping, invoice, alcohol-service, allergen, food-temperature, privacy, consumer-rights and payment rules differ by jurisdiction. They require explicit property/country configuration and local validation; this pass does not establish legal compliance in every market.

## Test and release evidence

- F&B-focused run before the second pagination repair: **240 passed, 26 skipped** across the selected suite. The 26 skips require a PostgreSQL test connection and are not passes.
- The new POS collection paging hook tests pass for 501 rows, incomplete results and a changing active-ticket count. A separate source-contract test checks each critical collection uses the paging helper.
- TypeScript, Enzua production build, server smoke, migration-version check and artifact guard passed before the first correction was deployed as `d4151e7`.
- The first correction was deployed to `https://enzua.enzuaio.workers.dev`, Worker `enzua`, version `214becdf-29cd-48fc-9b03-4a8b31d475f7`. Live public home and sign-in returned 200; Enzua manifest and branding passed.
- At the time of the first deployment (`d4151e7`), the later paging changes were not included. That status is superseded by the 26 December release recorded below: the paging changes are included in `986b21e` and deployed to Worker `enzua`.

## Acceptance still required

1. Run the final local focused suite with the new paging changes; report every skip by name and reason.
2. Re-run the Enzua prepare gate and deploy only if typecheck, tests, build, smoke and artifact verification pass.
3. In a fresh isolated deployed workspace, place one mixed Kitchen/Bar/Coffee/Pastry bill; trace every item, station action, notification, source-store movement, receipt, paid balance, revenue journal and COGS journal using one bill identity.
4. On an isolated database, run two independent sessions against the final available portion and reconcile the winner, rejection, stock ledger and Finance result.
5. Complete one requisition-to-supplier settlement and one Guest/Delivery-to-Finance path using linked references.
6. Verify real worker assignments and permission boundaries by property, role and station. Keep provider settlement separate for STK, Paybill, Till, card/QR and cash shift close.
7. Measure mobile and weak-network interactions and run a mixed workload against an isolated deployment, including errors, p95/p99, database waits, queue age, Realtime reconnect and ledger reconciliation.

## Evidence sources

- Local repository tests listed under `src/lib/__tests__/` for POS, menu availability, routing, Kitchen/Bar station isolation, stock, payment and Finance.
- Prior measurement and backend limitations in [ACTIVE-EXECUTION-QUEUE.md](ACTIVE-EXECUTION-QUEUE.md) and [SCALE-READINESS-AUDIT.md](SCALE-READINESS-AUDIT.md).
- This review did not query or mutate hotel production records.

## Verification update — 26 December 2026

- Re-ran the POS, menu, station, kitchen, recipe, Bar, waiter, production, settlement and Finance-oriented local suites through Vitest's runner config loader: **1,330 passed, 43 skipped, 0 failed; 117 test files passed and 3 files were fully skipped**. The selected run included the new POS complete-or-error paging regressions (501-row pagination, incomplete page, changing totals), scoped floor open-bill tests, and dashboard metric contract.
- Skipped cases are not counted as passes. They include managed-Postgres/station-store and some Bar lifecycle/isolation checks that need their configured database context. The run did not connect to the managed hotel database or a provider.
- `node node_modules/typescript/bin/tsc --noEmit` completed successfully.
- `node scripts/build-enzua.mjs` completed successfully for client, SSR and Cloudflare module output. Build output still reports existing `inputValidator()` deprecations, a client chunk above 500 kB, and a payment-callback dynamic-import warning. These warnings did not fail the build; the size warning is a performance follow-up, not proof of hosted latency.
- `node scripts/build-smoke.mjs` passed against the Enzua production output, including server smoke-loading and public `/`, `/auth`, `/privacy` and `/terms` responses.
- The protected Enzua release gate then passed, and commit `986b21e` was deployed to Worker `enzua` at `https://enzua.enzuaio.workers.dev` (Worker version `506719d4-3801-4dea-a659-b4823bbca412`). The deployed public-runtime check returned home 200, auth 200, and an Enzua install manifest with Enzua branding. Payment queue intake and drain remain `false`.
- Commits `ee5fd87` and `986b21e` are pushed to `work/neo-integrated-20261123-140657`. The deploy script verified the required Supabase Worker secret names without printing their values.
- The code, typecheck, build and public-runtime checks passed for the deployed revision. Public HTTP checks do not prove successful staff authentication or property assignment. A fresh mixed bill, last-portion race on two independent DB sessions, real store/role mappings and signed-in notification/reconnect evidence remain open.

## POS interface cleanup — 26 December 2026

- Source audit found that the Orders & Bills page repeated each channel's summary in category bands after already presenting channel summary/filter chips. Removed the duplicate bands while retaining the channel chips, table type and bill values.
- Replaced nested personal-performance metric cards with a compact definition list, changed the filter row to a two-column mobile layout, and stopped loading personal closed-order history while the closed-order section is hidden.
- The focused order-history search test passed (1 test). The protected release preparation also passed the migration-version check (1,366 unique versions), TypeScript, Enzua build, smoke and artifact verification. The prepared release deployed to Worker `enzua` at `https://enzua.enzuaio.workers.dev`, version `e7e6b3b5-6c53-4863-9a83-930d00d9c1ea`; public home/auth returned 200 and manifest/branding checks passed. Commit `d8eba5d` is pushed.
- This is a source-level UI pass, not visual certification. The computer-use helper could not start, and no authenticated app session was available here. Before/after screenshots at 1440, 1280, 1024, 768 and 390 px, plus live loading/empty/error/disabled interaction inspection, remain open. No visual verification is claimed.
- This pass covered Orders & Bills only. Menu Management, the service terminal, Restaurant Floor, Kitchen, Bar, Coffee and Pastry still need the same page-by-page UI audit. Functional actions and data semantics were preserved; the audit did not test a live bill or authorize a major redesign.

## Kitchen, Bar and Pastry queue cleanup — 26 December 2026

- Replaced implementation-heavy queue header copy with direct staff language and made Kitchen station/view selectors full-width on small screens. Ticket lifecycle, property/station filtering and assignment behavior did not change.
- Focused run: **35 passed, 13 skipped, 0 failed**. The eight bar lifecycle checks and five database-backed bar station checks skipped because `PGHOST` is unavailable; source-only access/handoff and Kitchen visibility/routing tests passed.
- Protected Enzua release preparation passed migration-version check, typecheck, build, smoke and artifact guard. Commit `046a7b8` was deployed to Worker `enzua` at `https://enzua.enzuaio.workers.dev`, version `300421ac-6f8f-440a-a83c-5993f38822ed`. Home/auth/manifest branding checks passed.
- The UI remains source-reviewed, not visually certified: no authenticated app session or screenshots were available. The remaining F&B route-by-route visual review, responsive captures and loading/empty/error/disabled-state inspection remain open. The earlier Orders & Bills screen cleanup is documented above.
