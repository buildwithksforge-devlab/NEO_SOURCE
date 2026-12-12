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

## Signup checks and alerts

- The edge admits signup requests on the Cloudflare preview for workspace owners and guest accounts. Cloudflare counts six signup attempts per minute per IP per location and approximately 300 interactive POSTs per minute per IP per location. The signup handler limits in-flight requests to 12 per Worker isolate with an eight-second deadline and a 16 KiB request cap. Parallel response counts in local tests use a deterministic limiter. Cloudflare's distributed counts are approximate.
- `/api/public/signup-readiness` checks the rate-limit binding and managed Auth reachability without creating an account or sending email. The external probe also checks `/auth`. It retries once, then fails its GitHub Actions run. The schedule starts once the workflow is present on the repository's default branch. Operator delivery still requires confirmed GitHub notifications or an alert destination.
- `neo_signup_dependency_failure` records provider or limiter failure categories without request bodies, user addresses, passwords or keys. Authorization for other entry points and provider callbacks keeps its established policy. The health probe does not verify mail capacity, actual workspace provisioning or settled payments.
