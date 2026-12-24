# Enzua GTM execution brief

**Updated:** 24 December 2026  
**Purpose:** turn the supplied Strategic GTM Dossier, Strategy and Execution Register, Source Directory, and pasted investigation notes into one practical sequence. This is a linked execution brief; it does not replace the 19 December master execution register.

## Decision in one page

Lead with Enzua as hospitality operations technology that can demonstrate a controlled, connected workflow inside one property. Do not lead with a marketplace, a global scale claim, or a promise that every module is operationally accepted. The first commercial wedge should be selected after equal, structured discovery across food and beverage, independent lodging, and integrated properties. The supplied research favours an established F&B property as a candidate, but it does not prove that this is the best buyer segment.

The sequence is:

1. Establish exactly which source revision and deployment a prospect will see.
2. Select a narrow, independently verifiable workflow for the demonstration.
3. Learn from recent operating incidents and actual buyer alternatives.
4. Agree a bounded paid pilot only when the workflow, implementation capacity, cost, data handling and contract are clear.
5. Record customer acceptance, outcome, support effort and cash collection.
6. Request a reference only after accepted value and explicit customer permission.
7. Expand to another department or property only when the first scope is stable.

This protects the useful breadth of the research while making every public claim traceable to evidence.

## What the supplied research establishes

The three supplied documents form a substantial desk-research package: 60 theory lenses, 24 capability areas, 30 gaps/opportunities, 20 proposed experiments, 26 measures and a source directory reported as containing 92 public references. These are research coverage counts. They are not customer interviews, market validation, current technical certification, approved prices or proof that the proposed experiments have run.

The dossier’s most useful strategic choices are:

- Make stand-alone property value the beachhead; earn guest, supplier and workforce participation through useful, optional interactions.
- Use founder-led named-account sales and useful hospitality education, then add partner or product-led routes only after their value is measured.
- Sell accepted outcomes and dependable implementation, not feature breadth.
- Keep customer choice, tenant boundaries, consent, access controls, export and honest claims as product and GTM requirements.
- Treat network effects, marketplace, outcome-based fees and cross-property data as later hypotheses with explicit evidence and governance gates.

The pasted “Strategic Intelligence Investigation” repeats the research package and recommends eight growth engines. This brief treats that paste as source material; it does not override its stated limits or grant authority for external outreach, publication, contracts, spend, pricing, or product changes.

## Current evidence reconciliation

The research dossier was written against an older snapshot where repository access was unavailable. This workspace now contains the current working repository, so that historical limitation must not be copied forward as if still current. Equally, the recovered code and recent release evidence do not close the commercial and operational gates below.

| Evidence | Current reading | What it does not establish |
|---|---|---|
| Source | Working branch `work/neo-integrated-20261123-140657`; current head at this brief’s creation is `6861fa2`. | A separate Enzua production deployment or parity with the existing NEØ deployment. |
| Latest release evidence | The NEØ Cloudflare preview was reported deployed at version `084ba916-3c76-4e7e-b9a2-a7f0885c282e`; homepage and auth returned HTTP 200. | Signed-in role workflows, customer acceptance, payment settlement, or a separate Enzua URL. |
| Housekeeping/Laundry regression | Six focused test files passed, 81 tests total. The release build, migration-version checks, server smoke, secret scan and selected focused suites passed. | A full signed-in hotel workflow or user experience across devices. |
| Broad offline suite | Vitest reported 7,250 assertions passed and 155 skipped. The process still exited non-zero on a worker `onTaskUpdate` RPC timeout after assertions. | A green CI/release gate. The runner failure is still an engineering issue to isolate. |
| Commercial evidence | The supplied package has proposed interviews, metrics and experiments. | Completed buyer interviews, current comparable quotes, a filled qualified pipeline, paid customers, actual retention, customer references or willingness to pay. |
| Capacity | Local fixtures and synthetic tests exist in the code history. | Hosted capacity for 10,000 users, 2 million requests/minute or 500 million requests/day. |

**This brief’s local check:** after the identity/cache correction, the default production build and explicit Enzua production build both exited successfully; TypeScript completed with no errors; focused identity/splash tests passed 5/5; and the built Enzua server smoke passed the four public routes plus wordmark, touch-icon and versioned install-manifest checks. These are local build/runtime checks only. Commit `f605cac` saves this brief and the icon correction locally; it has not been pushed or deployed, and device icons have not been checked on iOS/Android hardware.

Use this table as a claim-control baseline. Update it only when a dated result, source revision, test command, denominator and evidence artefact are saved.

## First segment discovery

Keep three archetypes in the first discovery round, four conversations each, as proposed in E01. The sample is exploratory and not representative.

| Archetype | Workflow hypothesis to investigate | Buyer and users to hear from |
|---|---|---|
| Established independent F&B | Sale-to-station routing, stock and cost control, shift close and finance reconciliation. | Owner/GM, operations or F&B lead, cashier/bookkeeper, chef/storekeeper. |
| Independent lodging | Booking, deposit, guest folio, checkout, room readiness and reconciliation. | Owner/GM, reception, housekeeping, cashier/finance. |
| Integrated property | Handoffs between rooms, dining, events, stores and finance. | Owner/GM, finance, front office and F&B leads. |

Ask about the last real event, not a hypothetical feature wish list. Record date/context, current steps, people involved, delay/rework, money or stock impact if they know it, workaround, decision authority, existing tools and evidence they can share. Do not collect guest, worker or payment details unless explicitly needed and lawfully authorised.

**Beachhead decision gate:** a candidate segment needs a repeated material problem in at least three independent accounts, identifiable authority to buy, a workflow that can be proved in the current product, plausible implementation capacity, and buyer evidence of willingness to pay. If no candidate meets all five, continue discovery rather than manufacture a segment win.

### Interview guide

1. Tell me about the last time this process went wrong or took longer than expected.
2. What happened immediately before and after it? Which roles and departments were involved?
3. How was the issue discovered, and what did it cost in time, money, stock, guest experience or rework?
4. What systems, paper, spreadsheets, calls or messages were used? Which record was authoritative?
5. What workaround do staff use on a busy shift or weak connection?
6. What happens when the responsible person is absent, a payment is pending, stock is short, or the guest changes the request?
7. Who can approve a change or purchase? What evidence would they require?
8. What does the current solution cost, including staff time, hardware, support and integrations?
9. What has the property already tried, and why did it stop or stay?
10. Which outcome would be valuable enough to change the process? How would you measure it?
11. What could make a pilot unsafe or unacceptable? What must remain under the property’s control?
12. If the issue were solved, what would a buyer need to see before paying and renewing?

Use a separate note for direct observations, buyer-reported statements, analyst interpretation and unresolved questions. Do not convert a single account’s statement into a market statistic.

## Claim-to-proof register for demonstrations and marketing

Before a demo, proposal or post, fill one row for each claim:

| Claim field | Required content |
|---|---|
| Exact wording | The sentence a buyer will hear/read. |
| User and scope | Property, role, module, device and provider assumptions. |
| Proof | Revision, test/workflow ID, date, source record or customer-approved evidence. |
| Limit | What was not tested: e.g. live provider, real staff, larger load, offline or another property. |
| Acceptance | Observable saved result, reconciliation and owner of sign-off. |
| Status | Verified / conditional / not verified / failed. |
| Expiry | Recheck date or trigger such as new release, schema, provider or policy change. |

Use “tested in isolated fixtures” for fixture results. Use “deployed” only for the named URL and revision actually served. Use “customer accepted” only for a recorded customer acceptance. Never describe an open or blocked test as passing.

### Demonstration run sheet

1. Identify the exact property, environment, source revision, roles and test data.
2. State what the demonstration covers and its exclusions before starting.
3. Show a single linked workflow from its initiating action through the saved downstream result.
4. Include one negative case: wrong scope, denied role, pending payment, short stock, retry or provider failure as relevant.
5. Reconcile the source record to its receipt, stock movement, journal, room state or other final ledger.
6. Show recovery and explain which part requires a provider or human approval.
7. Save an evidence summary and unresolved issues. Never use live guest/payment information in a synthetic demo.

## Commercial execution sequence

| Gate | Work product | Exit rule | Existing research link |
|---|---|---|---|
| G01/G20 source, release and trust | Claim-to-proof register; release ID; tenant, role, recovery and data-exit evidence for the chosen scope. | No critical unknown in the demo path; unresolved conditions are disclosed. | E04; F04/F09/F10; J121–123. |
| G03/G08 discovery | 12 structured interviews across three archetypes, coded by recent incident and decision authority. | Apply the segment gate above; do not use raw interview count as demand proof. | E01/E05; F07/J033. |
| G04/G05 alternatives and positioning | Buyer’s real alternative map, comparable cost components, two positioning statements tested in interviews. | Buyer recognizes the problem and relevant proof; no unsubstantiated “best/only/all-in-one” claim. | E03; J063/J082. |
| G06/G10 safe demo and role success | Role-specific run sheet and independently completed task observations on agreed devices. | Every in-scope money, access and stock control passes; record weak-network/accessibility issues. | E04/E09; J112. |
| G15/G16 economics and capacity | Time/cost ledger for setup, support, integrations, provider fees and service hours. | A bounded delivery can be supported without unapproved hiring or negative unmeasured contribution. | E07/E08; J062/J063/J111/J113. |
| G08 paid pilot | Signed scope, approved price, funding, data terms, acceptance criteria, service limits and exit plan. | Cleared payment and customer acceptance of the defined workflow. | E08; W05–08. |
| G11/E10 retention and proof | 30-day review by buyer and role cohort, support hours, repeat accepted cycles, paid renewal status. | Customer value is repeatable; reference requires separate explicit permission. | E10/E15; W06/W11/W15. |
| G17 expansion | Evidence-backed adjacent workflow or property scope and current delivery capacity. | Existing core service stays healthy and new scope is approved and funded. | E16. |
| G19 marketplace/network option | Repeated permissioned transactions and measured participant benefit beyond standalone use. | Trust, dispute, legal, unit-economic and contribution gates pass. | E17; W19/W20. |

### A small operating funnel

Keep a manually maintained, deduplicated account register. Required fields: account ID/name, archetype, public source, date checked, serviceable location, operational trigger, buyer role, contact route, permission status, actual alternative, discovery date, stage, next action/date, objection/loss reason, potential implementation hours, source attribution and suppression/opt-out status.

Stages: researched → qualified → discovery held → proof needed → scoped proposal → approved contract → funded → first accepted workflow → 30-day value review → retained / closed lost. Separate “contacted” from “qualified,” “signed” from “paid,” and “registered” from “competent.” Do not scrape private contact details or bulk-message employees/guests.

Use a simple weekly review: accounts reached, meaningful replies, qualified meetings, proposals, signed scopes, cleared payments, first accepted workflows, time-to-value, support hours, loss reasons and next capacity. Report counts and denominators; do not forecast from a small convenience sample.

## WhatsApp Business Platform: Enzua’s sales and service opportunity

Treat WhatsApp as a customer communication channel and an optional Enzua capability, not a substitute for operational source records. The strongest initial value is to help each property confirm, coordinate and recover service, then offer relevant, consented follow-up that drives guests back into the property’s own booking, dining, event or delivery flow.

### High-value use cases

1. **Service and transaction utility:** booking confirmations, arrival information, order updates, delivery progress, laundry status, service recovery and receipts where the provider and workflow allow them.
2. **Lead conversion:** a guest can ask a question, view a property-specific booking/menu link and continue checkout without being forced into a new app or marketing consent.
3. **Relevant repeat sales:** an opted-in guest can receive a timely dining, event, transfer, late checkout or return-stay offer tied to the specific property and a live landing page.
4. **Team inbox:** route inbound questions to the responsible property team with clear assignment, response, escalation and audit; avoid exposing unrelated guest or staff data.
5. **Measured campaigns:** tie message delivery/read/click to a booking, order, completed service and contribution margin using an explicit campaign reference and deduplication.

### Safe implementation shape once Meta access is available

- Each hotel owns or controls its own WhatsApp Business Account/number and business identity. Enzua uses an approved onboarding/embedded-signup model if acting as a provider; do not funnel several hotels through one shared number or token.
- Store access tokens only in server-side secret storage. Scope credentials to the tenant/WABA, rotate/revoke them, redact logs, and separate development/test from production.
- Keep consent records separate for service messages and marketing. Record source, wording, timestamp, purpose, language, property and withdrawal. A booking or service request must not silently enrol a guest into promotions.
- Use approved, correctly categorised templates when required. Handle inbound messages and delivery/status webhooks idempotently; verify webhook authenticity, process retries, record provider message IDs, and keep the application’s booking/payment/order record authoritative.
- Support STOP/opt-out, quiet-hour preferences, frequency controls, suppression lists, escalation to a person, template rejection and provider outage. Never retry in a way that duplicates a payment or sale.
- Track provider charges and campaign contribution separately from hotel funds and Enzua software revenue. Do not set a messaging markup or promise revenue until actual fees, contract terms and economics are reviewed.

Meta documents WhatsApp Cloud API for sending/receiving business messages and an onboarding path for providers and their clients. Its template API identifies Utility, Marketing and Authentication categories. Verify current account eligibility, policies, pricing, template rules and local privacy/marketing requirements when the Meta account is available; these change over time. Sources: [WhatsApp Business Platform overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview), [WhatsApp template API](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/message_templates/), [Embedded Signup overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/overview).

### First WhatsApp experiment after access and approval

Run one low-risk, property-specific service flow first (for example a booking or order update), not a promotional blast. Verify consent/legitimate messaging basis, correct tenant, approved template, deliverability, webhook status, staff handoff and guest opt-out. Then, only for separately opted-in recipients, test one contextual offer against a holdout or a comparable cohort. Count delivered → clicked → completed booking/order → settled amount → contribution after provider cost and refunds. Stop if complaints, opt-outs, duplicates, wrong-property messages or untraceable outcomes exceed the agreed guardrail.

## Measures and stop rules

Use the register’s K metrics, with the following minimum weekly/monthly view:

- **Demand:** distinct qualified accounts, attended qualified discoveries, proposal rate, signed scopes and cleared payment (with cohort and denominator).
- **Value:** accepted workflow completion, baseline versus after time/rework/errors, reconciliation exceptions and customer-confirmed outcome.
- **Adoption:** independent task success by role/device, time to first value, support/rework hours and accessibility barriers.
- **Economics:** direct delivery hours, provider fees, support, implementation and contribution per paid account. Leave unknown fields blank.
- **Retention:** paid account cohort retention and renewal, not logins or compulsory staff usage.
- **WhatsApp:** opt-in eligible count, delivery status, unique clicks, completed attributed bookings/orders, net contribution and opt-out/complaint rate.
- **Trust:** wrong-scope exposure, duplicate transactions/messages, refund/chargeback, unresolved incident, data export/exit completion.

Stop or narrow an offer when the core workflow fails, money/stock cannot reconcile, permissions cross property/role boundaries, an external participant cannot opt out, costs exceed plausible approved revenue, or delivery support is beyond capacity. A high open rate or a large user count never overrides these stops.

## Brand and installed app icon follow-up

The code review found that the HTML touch icon was hard-coded to the Enzua asset even for the NEØ build, and the Enzua manifest pointed to an unversioned PNG. This brief’s companion code change makes the touch icon brand-specific, adds a version to the Enzua manifest icon URL and applies revalidation headers to manifest and identity assets. Browser favicon and installed home-screen icons are distinct caches; an installed app may take a manifest refresh or a user’s remove/reinstall before the operating system shows a new icon. Verification must cover both browser tab/favicon and installed PWA on at least one iOS and one Android device after deployment. This code fix is not proof that remote devices have already refreshed.

## Decisions and permissions still required

The documents and this brief prepare the work; they do not authorize external action. Before real-world activity, the founder must provide/approve the scope for:

- contacting a prospect, professional association, partner, customer or reference;
- publishing a campaign, customer story, public claim or brand asset;
- prices, discounts, commissions, paid media, creator payments or provider spend;
- a customer pilot, data-processing terms, production deployment, real provider activation or actual guest messaging;
- selection of the first beachhead and serviceable geography after discovery.

No one has been contacted, no campaign was sent, no price was approved, no contract signed, and no WhatsApp or other provider was activated as part of this brief.

## Work queue to carry forward

1. Engineering: resolve the broad Vitest worker `onTaskUpdate` timeout so the test command returns zero after the reported assertions; retain the 81 passing Housekeeping/Laundry tests and repeat after changes.
2. Product/release: verify the exact Enzua Worker URL, source revision, branding, PWA icon update, Auth redirects and representative signed-in routes; keep NEØ deployment separate.
3. Acceptance: capture scoped, linked operational runs for the specific workflows sold in the first pilot. Keep genuine M-Pesa/card provider settlement and signed-in user acceptance separate from local fixtures.
4. GTM: complete the 12 discovery conversations, current alternative/cost comparisons, beachhead decision, bounded demo and capacity ledger before issuing an offer.
5. WhatsApp: obtain Meta business/API access and confirm account role, WABA/number, template eligibility, billing and legal basis before building or activating the integration.
6. Scale: prove the actual intended hosted workload on an isolated environment with a workload mix, database headroom, p95 latency, error budget, retry behaviour, reconnects and reconciliation. The current local evidence does not establish a 500-million-request capacity target.

**Current conclusion:** the research package is a strong strategy baseline and this brief makes its next steps executable. Enzua has not yet earned a claim of validated product-market fit, a proven paid sales engine, a live WhatsApp channel, a separate Enzua production deployment, or extreme-scale capacity. The right next move is evidence collection and a narrow accepted pilot, not a broad launch claim.
