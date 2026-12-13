import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const report = ".output/local-workflow-tests.json";
const fixtures = [
  "staff-pin-login-contract", "pin-device-session-flow", "neo-access-boundaries",
  "guest-experience-quality", "guest-operations-property-postgres", "guest-basket-property-postgres",
  "cross-entry-guest-rider-contract", "public-delivery-publication-postgres", "delivery-intake-postgres",
  "delivery-dispatch-contract", "guest-mpesa-deposit-idempotency", "guest-laundry-postgres",
  "pms-missing-accommodation-postgres", "pms-multi-folio-checkout-postgres", "pms-nightly-pricing-parity-postgres",
  "pms-in-house-room-move-postgres", "pms-in-house-room-move-ui",
  "group-master-deposit-postgres", "group-deposit-recovery-ui",
  "pms-night-audit-close-gate-postgres", "pos-room-transfer-postgres", "payment-gateway-dispatch-safety",
  "sales-tax-workflow-postgres", "thermal-receipt-layout", "print-agent-postgres-api",
  "inventory-batch-cost-postgres", "blind-receiving-review-workflow", "receiving-document-postgres", "supplier-payable-integration-postgres",
  "rfq-quotation-postgres", "cashier-event-collection-postgres",
  "housekeeping-execution-chain", "simulation-housekeeping-handoff", "simulation-guest-reception-handoff",
  "pms-checkout-execution-postgres", "guest-request-folio-routing-postgres", "events-property-contract", "payroll-posting-release-guard",
  "automatic-platform-checks-postgres", "platform-public-app-health", "simulation-release", "simulation-cashier-chain", "managed-service-relay",
  "pos-kds-contract", "pos-send-routing", "pos-send-idempotency", "pos-serve-production", "menu-catalogue-audit",
  "pos-department-menu-availability", "pos-stock-column-scope-postgres",
  "department-requisition-family-contract", "service-chain-role-repair",
  "partner-lpo-download-postgres", "supplier-evidence-current-postgres",
  "guest-receipt-property-postgres", "ar-receipt-settlement-postgres", "business-day-close-postgres",
  "maintenance-release-postgres", "courier-handoff-postgres",
  "simulation-role-provisioning", "simulation-bootstrap-postgres", "simulation-stale-recovery-postgres",
  "role-template-reconciliation-postgres", "role-certification-matrix", "navigation-access", "cashier-workspace-links",
  "workspace-service-baseline-postgres", "mpesa-callback-integration",
  "mpesa-receipt-approval-boundary-postgres", "supplier-settlement-current-postgres",
  "pos-direct-mpesa-receipt-postgres",
  "mpesa-direct-notice-matching-postgres",
  "mpesa-direct-confirmation", "rpc-manifest",
  "pos-mpesa-entry-flow", "pos-payment-tender", "mpesa-delayed-observation",
  "payment-settlement-evidence-postgres", "payment-canonical-evidence-postgres",
  "bank-reconciliation", "collection-rules", "pms-payment-dialog-recovery",
  "manual-provider-payment-guard-postgres",
];

function run(...args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

mkdirSync(new URL("../.output/", import.meta.url), { recursive: true });
console.log("Running isolated PostgreSQL fixtures and workflow contracts.");
run("node_modules/vitest/vitest.mjs", "run", "--configLoader", "runner", "--maxWorkers", "2",
  "--hookTimeout", "30000", "--testTimeout", "15000",
  "--reporter=default", "--reporter=json", `--outputFile=${report}`,
  ...fixtures.map((name) => `src/lib/__tests__/${name}.test.ts`));
run("scripts/test-readiness-queue-boundaries.mjs");
console.log(`Local workflow checks passed. Test report: ${report}`);
