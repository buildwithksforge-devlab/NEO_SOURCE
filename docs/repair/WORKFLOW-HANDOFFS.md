# NEØ workflow handoffs

Checkpoint for 12 December 2026. The [active queue](ACTIVE-EXECUTION-QUEUE.md) records the sign-off evidence. The [workflow register](SYSTEM-WORKFLOW-QUEUE.json) tracks all 34 workflows.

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
