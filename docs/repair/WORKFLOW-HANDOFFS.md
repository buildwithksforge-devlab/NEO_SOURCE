# NEØ workflow handoffs

Checkpoint for 12 December 2026. The [active queue](ACTIVE-EXECUTION-QUEUE.md) records the sign-off evidence. The [workflow register](SYSTEM-WORKFLOW-QUEUE.json) tracks all 34 workflows.

## Daily operating chains and capacity · 14 December 2026

| Work | Day-to-day flow and handoff | What to verify under load |
| --- | --- | --- |
| Shift opening and workspace setup · WF01–03 | Sign in → resolve staff profile and approved role → select workspace, property and station → load work queue, open till where applicable and apply the property's business date, tax and pricing. | Measure Auth, profile, effective access, settings, properties and first usable screen separately. Test a cold session, a returning session, a group switch and many staff on one shared network. Verify the destination scope after reports, screens and actions reopen. |
| Rooms and folios · WF13–18 | Guest or Reception checks availability and gets a quote → reservation and deposit → room assignment and check-in → room nights and extra charges → payment, refund or authorized credit → checkout. Corporate and group work adds routing and separate folios. | Race two bookings for the same room and dates. Replay deposit, nightly charge and checkout actions. Match folio debits, credits and receipts. Keep group allocations and live provider settlement independently evidenced. |
| Cleaning, laundry and engineering · WF16, WF19–20 | Checkout creates assigned cleaning → inspection → sellable room. Maintenance can hold a room until repair and independent verification. Guest laundry returns to the correct guest and folio. Hotel linen goes through issue, return and rewash. | Check that simultaneous updates leave one cleaning task and retain a maintenance hold until release. Measure task and notification arrival. Trace issued parts, linen and guest charges against the correct property. |
| Selling, stations and stock · WF09–11, WF24–25 | Published menu, measured recipes and store mapping → order → Kitchen, Bar, Coffee or Pastry queue → prepare and serve → stock movement at the configured stage → cashier receipt, journals, print or reprint. | Measure menu reads apart from order writes, PIN entry and station updates. Run both the last-portion race and many independent items and stores. Verify replay leaves one ticket per required station, one deduction and one linked receipt per successful payment. |
| Supplies and supplier settlement · WF04–08, WF33 | Reorder or requisition → Stores approval, issue or shortage → RFQ and supplier quote → approved LPO → count and review → accepted GRN, lot and valuation → three-way invoice match → approved settlement. | Use independent readers and approvers. Race duplicate receipt and invoice submissions, exercise shortages and reject quantities, and reconcile the accepted stock, supplier balance and posting after retries. |
| Guest, Delivery and Transport · WF12, WF27, WF32, WF34 | Guest opens the property's app → books or orders using published prices and availability → receives confirmation → staff fulfils → pickup, room or rider handoff → proof, remittance, refund or folio as applicable. Transport links vehicle, driver, trip and cost. | Separate browsing from checkout and account creation. Test property isolation, rider assignment, weak connection, proof upload and callback replay. Measure station updates and rider delivery propagation end to end. |
| Sales, Marketing and Events · WF21, WF26, WF31 | Consent and enquiry → offer or event quote → contract and deposit → banquet order → department readiness, stores and catering → delivery → final invoice, payment and follow-up. | Check that consent changes apply before dispatch. Test simultaneous readiness updates by separate teams and a reconnect after submission. Check each team's saved state against the event and final balance. |
| Cashier, Finance and management · WF11, WF23, WF29 | Restaurant, folio, event or delivery bill → confirmed collection → receipt and till → posted journals, AR/AP and cashbook → reconciliation, reports and business-day close. Provider payouts reconcile to clearing and the bank. | Burst one bill with repeated callbacks and many independent bills with distinct references. Require one posting and receipt per confirmed payment, no unpaid bill marked paid, balanced journals and reconciled clearing. Measure finance reports while sales continue. |
| HR, Security, approvals and operations · WF22, WF26, WF28, WF30 | Staffing, attendance and leave → payroll approval, payout and journal. Visitor, lost-property or incident intake → custody, assignment, escalation and handover. Scheduled checks → alert, defect, retest and recovery. | Exercise roles, shift handover, attendance bursts, duplicate approval and alert delay. Keep payroll and incident data scoped. Prove actual notification delivery and restore separately. |

The isolated rerun passed 1,069 workflow assertions, 27 readiness checks and 106 additional POS, stock and Finance assertions. Deployed acceptance stays open where the register calls for a saved linked run. The earlier Mawimbi Guinness sale demonstrated the Bar sale. The mixed Kitchen, Bar and Coffee bill and the linked supplier settlement still need their own deployed evidence.

Group selection is saved on the staff account. Include a second device on the same account when testing a group change. Check the effective access, profile, property list, settings and first usable screen after the access refresh.

| Capacity evidence | Result and remaining measurement |
| --- | --- |
| 10,001 catalogue reads | All returned the expected row on one local PGlite connection. The queue drained in 65.6 seconds, with 61.8 seconds at p95. Deployed menu traffic with independent browser sessions, images and real network latency remains unmeasured. |
| 100,001 stock deductions | A local movement-engine run across 1,000 SKUs took 113.9 seconds, about 878 deductions per second. The ledger and balances matched, 1,000 retries added no movements and the next deduction at zero was refused. The isolated run missed the 60-second target. Separate database sessions competing for the same item and sustained traffic across properties require their own run. |
| 10,001 interactive requests | The isolated admission fixture accepted 300 same-IP interactive requests and rejected the rest with retry responses. Provider callbacks use a separate path. Measure admission and legitimate work completion separately, including a hotel's shared internet connection. |
| 10,000 cold staff sessions | A cold boot requests a staff profile and an access contract even before settings, properties and screen data. The workspace repair removes the settings loader's independent profile lookup and duplicate startup hydration. Throughput for 10,000 genuine staff sessions remains unmeasured. |

For a representative mixed burst, start with 6,000 menu opens, 1,200 staff workspace opens or switches, 1,000 PIN or station actions, 900 POS actions, 400 room or folio operations, 250 payment events, 150 stock or procurement actions and 100 reports. Run separate sustained and same-record contention cases. In an isolated deployment, retain attempted, admitted, successful, rate-limited and timed-out counts, p50/p95/p99 for each action, database pool and lock waits, realtime lag and reconciled balances. Repeat with many properties and with a single busy property.

### Local workflow bursts

The opt-in tests use `NEO_LOCAL_WORKFLOW_BURST=1` with the existing Vitest fixtures. Each scenario offers 10,001 calls together to a queue, dispatches at most 128 calls at a time and uses a single isolated database connection. The p95 figures include waiting in that queue. Several fixture suites ran in parallel on the same workstation. These measurements cover selected database actions, replay and scope safeguards. Full browser journeys, provider callbacks, real login, multi-session contention and deployed throughput require their own evidence.

| Action | Correct results | Queue p95 |
| --- | ---: | ---: |
| Front Office checkout replay with one recorded workflow and audit trail | 10,001 | 35.4 s |
| Supplier settlement replay with the original liability and journal evidence | 10,001 | 62.7 s |
| Receiving GRN replay with one accepted stock movement and accrual | 10,001 | 30.1 s |
| Guest transport request replay with stable property and request identity | 10,001 | 33.7 s |
| Delivery intake retry wrapper with one order and one audit entry | 10,001 | 48.9 s |
| Delivery intake wrapper with distinct request keys and one order and audit entry per key | 10,001 | 45.1 s |
| Cashier reconciliation read with the same three receipts and shift count | 10,001 | 76.2 s |
| POS production coverage read with the same required stations and ticket | 10,001 | 75.4 s |
| Payment Register read with the same provider and receipt deduplication | 10,001 | 93.6 s |
| Maintenance release replay with no extra audit entry or room-state change | 10,001 | 31.6 s |
| Guest laundry intake replay with the original order and audit | 10,001 | 31.4 s |
| Event collection refusal above the open balance | 10,001 | 24.1 s |
| Payroll posting replay with one saved journal | 10,001 | 56.7 s |
| Selected staff duty lookup with the same role, property and station | 10,001 | 145.4 s |

The staff fixture's heavier access query combined role, station, department, permission, fingerprint and snapshot checks. Its 10,001-call run hit the five-minute test deadline. The narrower selected-duty lookup completed in 151.8 seconds. Full staff access under load stays open.

The current workspace selector shows a retry if memberships fail to load and gives feedback if a switch cannot be confirmed. The retry control stays disabled while it is fetching. The two reported production fetch errors still need their screen, action and error text to identify the affected route.

The workflow rerun passed 1,069 assertions and 27 readiness checks. The workspace recovery, navigation and role tests passed, as did TypeScript and a fresh SSR smoke build. The full offline rerun recorded 7,174 passed assertions, zero failed assertions and 155 skips. Vitest exited nonzero after an internal worker-update timeout, so the overall gate stays open.

```mermaid
flowchart LR
    A[Signup] --> B[Email verification and session]
    B --> W[Workspace, property and staff access]
    W --> M[Menu, station and store mapping]
    M --> O[Waiter or Guest order]
    O --> K[Kitchen, Bar and Coffee]
    K --> S[Service or delivery handover]
    S --> C[Cashier and payment confirmation]
    S --> I[Stock consumption]
    C --> F[Receipt, Finance journal and shift close]
    I --> F
    I --> L[Store balance and reorder levels]
    L --> R[Replenishment or department requisition]
    R --> T[Storekeeper review and issue]
    T --> Q[Supplier quote and approval]
    Q --> P[Purchase order]
    P --> G[Accepted GRN and stock receipt]
    G --> L
    G --> AP[Invoice match and supplier settlement]
    AP --> F
    W --> H[Reservation, room nights and folio]
    H --> C
    H --> E[Checkout, cleaning and room release]
```

| Handoff | Evidence and open link |
| --- | --- |
| Signup → verification → workspace | Local burst tests exercise admission, provider timeout/error handling, and the provider response contract using fixtures. Load on the real confirmation email and workspace provisioning still needs isolated provider and database evidence. Managed auth quotas and CAPTCHA coverage apply separately to calls outside the Cloudflare app. |
| Menu → POS → preparation → service → stock | The live Mawimbi Guinness bill proves one Bar ticket and one bottle consumed. Save a mixed fresh-workspace bill proving Kitchen, Bar and Coffee separately. Guest and Delivery still need one linked order through the same stock and Finance records. |
| Cashier → provider confirmation → Finance | The Guinness STK receipt and zero balance are proven. Its original revenue and cost journals are the unresolved Finance link. The reopened period addresses the cost prerequisite. Approve the Mawimbi restaurant revenue account before journal retry. A real three-bill cashier close and approval/evidence for each other provider remain open. |
| Low stock or requisition → purchasing → supplier → GRN → Finance | The application passes the active property and confirms a saved replenishment draft. Four RFQ commands are installed. Save the linked shortage, supplier quotation, approved LPO, accepted GRN, exact stock movement, invoice match and settlement journal. |
| Reservation → folio → checkout → clean room | Code has Front Office calculation and room-move coverage. Save a full stay across business dates, one group split and a signed-in housekeeping handoff. |
| Staff → assignment → access to each station | Reporting-manager defaults have local database evidence. Managed installation and role-by-role signed-in checks remain open. Separate Waiter and Chef duties still require independent property, department and station scope. |
| Workflow → print and device | Receipt and invoice samples were rendered locally. Native preview and actual receipt, station ticket and A4 printing remain hardware acceptance steps. |

## Department and app handoffs beyond the first chains

| Department or audience | Records that must connect | Scope to prove |
| --- | --- | --- |
| Front Office, Housekeeping and Maintenance · WF13–WF20 | Reservation and deposit → check-in → nightly charges and room move → folio settlement → checkout task → inspection. Maintenance hold → repair → independent release → cleaning. Group allocations, laundry, minibar and room service each retain the same stay or folio reference. | Front Office can reconcile money. Housekeeping gets room readiness and assigned jobs. Maintenance gets faults and assignments. Each action stays in its permitted property. |
| Events, catering and Sales · WF21, WF31 | Consent or customer enquiry → quote and deposit → event booking and banquet order → station preparation and stock → final invoice, receipt and Finance. | Sales has customer and event work. Production gets its own tasks. Collections and accounting follow the cash and journal authorities. |
| Guest, Delivery, Rider and Transport · WF12, WF27, WF32, WF34 | Property menu, price and photo → order and payment → production → pickup or rider assignment → proof of delivery or cancellation → cash handover and reconciliation. Transport assignment also joins driver, vehicle, trip and costs. | A guest sees their own orders. A rider sees assigned work and the information needed for that handoff. Staff access stays within the assigned property and function. |
| Stores, Procurement, Receiving and Supplier · WF04–WF09, WF33 | Requisition or reorder → issue or approved quotation → supplier LPO → independent receiving → accepted GRN → store lot and valuation → invoice match and settlement. | Supplier records stay scoped to that supplier. Receiving and approval retain separation where required. Warehouse access follows the configured store. |
| HR, payroll and Finance · WF22, WF23, WF29 | Employee record → roster, attendance and leave → payroll calculation → approval, payout, payslip and journal. Operational journals feed reports using the same source IDs and business dates. | Payroll and personal records require the proper staff or HR scope. Managers receive the reports allowed by their own role and property. |
| Security, approvals and support · WF26, WF28, WF30 | Visitor, incident or lost-property intake → custody and assignment → resolution and shift handover. Failed operational checks → saved defect → retest or recovery evidence. | Restricted case details, approval and recovery actions stay with authorized staff. Alert delivery and recovery require their own evidence. |
| Staff access, configuration, documents and devices · WF01–WF03, WF24–WF25 | Workspace and property → role and station → authorized job or source record → document preview, print and reprint → same source on the correct device. | Verify direct routes and saved actions for each intended staff role, including Waiter, Kitchen, Bar, Coffee, Pastry, Cashier and Receiving. Verify the public brand and media separately for Guest, Supplier and Rider. |

For each row the full acceptance record is the linked transaction or job, the role and property that performed each step, and the expected visibility from a second role or property. Use the individual workflow IDs in the register for exact finish conditions and the existing stage order.

### What each operator needs on shift

| Operator | Normal work and expected handoff | Boundary to prove |
| --- | --- | --- |
| Waiter | Browse the property's sellable menus, take an order, send it and serve the prepared lines. | Other teams' tickets and unrelated tables. Missing recipe cost is a management advisory. Availability and routing are selling checks. |
| Kitchen, pastry, Bar and Coffee | See tickets for the assigned station. Accept, prepare and mark their assigned items ready. Hand service back to the waiter. | Another station's tickets, cashier actions and account controls. Prove Café and Bar separately and then the approved combined display. |
| Cashier | Open the assigned till, collect authorized restaurant, folio and event bills using each bill's supported tenders, check pending payment, retrieve receipts, count and close. | A verified M-Pesa collection stays paid. An unverified claim stays pending. Test direct denial of chart setup, manual posting, approvals and other properties for a standard cashier. |
| Finance approver | Match ambiguous receipts, reconcile the shift and journals, resolve authorized retries, match supplier invoices and approve settlement according to scope. | Own-transaction approval restraints and closed periods. A period repair leaves existing journals alone. |
| Department, Stores, Procurement, supplier and Receiving | Request and issue stock, quote and approve the LPO, accept verified quantities, post the GRN, and pass evidence to Finance. | Requesters see their work. Supplier sees their own offers and issued orders. The receiver cannot use the handoff to bypass independent verification. |
| Front Office, Housekeeping, Maintenance and Laundry | Use the same booking or room identifier through arrivals, folio, departure, cleaning, repair, inspection or garment return. | Guest balance and journal access remains with authorized Front Office and Finance. Support staff see the job and information needed to complete it. |
| Events, Security, HR, fleet, CRM and marketing | Use assigned bookings or tasks through event fulfilment, shift handover, payroll control, trip completion or consent-driven customer work. | Test party, property, assignment and approval against the specific chain in the register. Direct action tests are required even when the navigation hides a link. |
| Guest, supplier and rider | Guest signs in or creates a profile at the hotel, confirms email if prompted, and returns to their stay or selected order. Supplier follows their authorized quote or order. Rider follows their assigned delivery. | Public Guest identity has no staff roles or equipment access. Guest, Supplier and Rider journeys each need independent deployed acceptance. |

Test with fresh QA staff and property records created by Simulation. A controlling workspace with an unused department does not need to create real staff for this. A missing or rejected QA role should identify the failed setup step and remain visible as a test issue. Multi-role workers need a separate test that proves each allowed duty and denial without merging the scope of the duties.

## Signup checks and alerts

- The edge admits signup requests on the Cloudflare preview for workspace owners and guest accounts. Cloudflare counts six signup attempts per minute per IP per location and approximately 300 interactive POSTs per minute per IP per location. The signup handler limits in-flight requests to 12 per Worker isolate with an eight-second deadline and a 16 KiB request cap. Parallel response counts in local tests use a deterministic limiter. Cloudflare's distributed counts are approximate.
- `/api/public/signup-readiness` checks the rate-limit binding and managed Auth reachability without creating an account or sending email. The external probe also checks `/auth`. It retries once, then fails its GitHub Actions run. The schedule starts once the workflow is present on the repository's default branch. Operator delivery still requires confirmed GitHub notifications or an alert destination.
- `neo_signup_dependency_failure` records provider or limiter failure categories without request bodies, user addresses, passwords or keys. Authorization for other entry points and provider callbacks keeps its established policy. The health probe does not verify mail capacity, actual workspace provisioning or settled payments.
## Finance and payment operating boundary · 13 December 2026

Keep one linked trail from the source bill, invoice or folio through collection, ledger posting and bank settlement. Each stage has its own evidence and can be investigated from the original source. A confirmed collection can remain eligible for a ledger retry. A posted collection can remain in clearing until Finance matches its payout.

| Department | Owns | Evidence to close the handoff |
| --- | --- | --- |
| Restaurant, Front Office, Events and Guest/Delivery | Prices, deposits, service completion, bill balance and source reference | The same source ID reaches the cashier with the correct property, amount and currency. A recorded deposit stays identifiable when it is applied or refunded. |
| Cashier and store tills | Take cash, start STK, review an existing attempt, capture terminal references and close counted shifts | One confirmed tender creates one receipt. A typed Paybill or Till reference stays pending without provider or independent verification. Cash differences remain visible by shift and payment method. |
| Payments integration | Merchant IDs, callback acceptance, retry rules, connection evidence and provider references | A delayed or replayed result applies once. Terminal authorisation, capture, reversal and settled payout have distinct provider evidence. Provider failures and timeouts remain traceable to the original attempt. |
| Finance | Accounts receivable and payable, period controls, journal posting, clearing, bank matching, fees, refunds and disputes | Source receipt, balanced journal and bank evidence trace to one collection. A closed period or configuration failure stays in the posting queue. Net payouts explain each fee, refund, chargeback and adjustment before clearing is closed. |
| Stores, Procurement and Accounts Payable | Receiving evidence, invoice match and supplier payment approval | Approved purchase, accepted quantities, posted GRN and matched invoice reach Finance. Settlement uses the approved supplier account and records the payable reduction once. |
| Management and Compliance | Merchant agreement, licensed counterparty and approved activity, custody responsibilities, KYC/AML allocation, access reviews and disputes | Record the legal provider and contracted service, who receives funds, settlement timing, approved fees and limits, who owns disputes and what evidence the hotel retains. |

### Which rails are ready to prove

- **Cash and bank transfer.** NEØ has till and statement workflows. Use a counted shift and a matched statement line as separate evidence. Reverse a controlled match and check that the transfer returns to the verification queue.
- **M-Pesa STK, Paybill and Till.** The earlier Mawimbi sale provides evidence of one STK receipt and zero remaining bill balance. Keep provider-confirmed collection, journal posting and payout evidence separate. Paybill reference matching and Till matching need their own provider-linked acceptance. Exercise timeout, partial collection and replay against the same bill.
- **Standalone card, integrated card and QR.** A recorded terminal slip is cashier evidence. The gateway accepts an `approved` outcome, so the provider adapter must send it only at the collection milestone agreed for that rail. Prove a card authorisation alone leaves the bill awaiting collection. The POS accounts include Card Clearing, and Banking supports statement matching. The linked acquirer batch test must reconcile gross captured collections, fees and adjustments to the net bank credit, clear the corresponding account, and cover replay and a later chargeback or reversal.
- **Foreign currency.** Keep order, tender, provider and settlement currencies explicit. If conversion is offered, retain the quoted rate, applied rate, fee, bank credit currency and difference separately. The Payment Register now groups its displayed figures by source currency. Rows missing a usable currency remain visible outside the totals. A capped result explicitly describes the limit.

### Card economics and payment scope

The card issuer authorises the transaction through the network and acquirer. Capture submits it for clearing. The acquirer funds the hotel through a later payout, often net of agreed fees. Interchange is generally a transfer from acquirer to issuer. The hotel's merchant charge can also include network, acquirer, gateway and device fees. For example, if a KES 1,000 card collection has a KES 30 merchant fee and KES 970 reaches the bank, Finance should be able to explain the KES 30 separately and clear all KES 1,000 without reducing the original sale. [Visa on interchange and merchant fees](https://www.visa.com/en-us/support/business/regulation-fees)

For the card acceptance run, Finance imports the hotel's actual bank statement in Banking and opens **Check payout** on the candidate credit. Compare a single-currency provider report against that bank line. Retain the provider batch reference, merchant and receiving account, each included receipt, the gross collections, fee and adjustment detail, the posted journal number and the bank line reference. Post through the existing journal approval flow. Verify the clearing balance and document any outstanding items, such as amounts withheld for future chargebacks. The payout check compares amounts and leaves the posting and reconciliation decisions with Finance.

Use the provider's gross captured total before deductions. If the refund or chargeback already has a journal, trace that entry through clearing when reconciling the payout. Bank matching should retain the existing journal, since entering the deduction as a second expense would overstate the loss. A later dispute needs its own provider reference and accounting date.

Use the hotel's receiving account with the authorised bank or payment provider. NEØ's proposed business scope is hotel software, payment orchestration and reconciliation, with the provider handling regulated money movement under the agreed contract. Verify the exact Kenyan entity and its approved service before launch. Record who performs merchant due diligence, screening, monitoring, safeguarding and reporting where applicable. Use provider-hosted or terminal card entry and retain only operational payment references and permitted masked details. [CBK licensed institutions](https://centralbank.go.ke/licensed_institution/) · [FRC compliance](https://www.frc.go.ke/?page_id=25) · [PCI SSC on verification-code storage](https://www.pcisecuritystandards.org/faqs/are-merchants-allowed-to-request-card-verification-codes-values-from-cardholders/)

Assess embedded finance with a licensed partner only after the hotel workflow earns repeat use. Launching a wallet, pooling guest funds, distributing payouts from an NEØ account, dealing in stablecoins, or offering remittance or FX would call for a separate market-specific product and regulatory decision. Stablecoin due diligence would cover the issuer, actual reserve assets, who holds them, redemption rights, segregation and the path back to a bank account. A token's quoted peg alone does not answer those questions. [CBK payment-system regulations](https://kenyalaw.org/akn/ke/act/ln/2014/109/eng%402022-12-31) · [CBK/CMA virtual-asset licensing notice](https://centralbank.go.ke/communications/press-releases/cbk-cma-public-notice-operationalisation-of-the-vritual-asset-service-providers-regulations-2026/)

The Federal Reserve's Evolve action illustrates why a partner arrangement still needs agreed recordkeeping, fraud controls and operational oversight. Build reconciliation so a provider outage, incomplete file or partner exit leaves every collection and unresolved balance traceable from NEØ to the bank or provider. [Federal Reserve enforcement action](https://www.federalreserve.gov/newsevents/pressreleases/enforcement20240614a.htm)

### What makes the product viable

Use hotel subscription and service fees as the starting revenue model. Count a payment-related fee only where NEØ has an explicit entitlement under its commercial agreement. Track contribution per active property after provider costs borne by NEØ, fraud and refund losses borne by NEØ, support and infrastructure. Track acquisition cost per paying property, payback from contribution, paid-property and revenue retention, and support time per property. Keep transaction volume separate from NEØ revenue.

Observe a cashier close, a settlement reconciliation and a disputed transaction with the actual operators before adding payment options. Track time to close, unexplained variance, duplicate collections, payout age and refunds with missing evidence. Acceptance starts with one linked transaction and one signed-in shift, then moves to batches, reversals and repeat operation across properties.
