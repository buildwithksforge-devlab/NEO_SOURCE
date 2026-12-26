import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { corporateCreditStatusLabel, isCorporateCreditApproved } from "@/lib/crm";

const migration = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/20261222140000_front_office_corporate_credit_approval_integrity.sql",
  ),
  "utf8",
);
const corporateRoute = readFileSync(
  resolve(process.cwd(), "src/routes/_shell.crm.corporate.tsx"),
  "utf8",
);
const creditRoute = readFileSync(
  resolve(process.cwd(), "src/routes/_shell.credit-accounts.tsx"),
  "utf8",
);

describe("corporate credit approval handoff", () => {
  it("does not represent legacy statuses as usable credit", () => {
    expect(isCorporateCreditApproved("approved")).toBe(true);
    expect(isCorporateCreditApproved("active")).toBe(false);
    expect(isCorporateCreditApproved("on-hold")).toBe(false);
    expect(corporateCreditStatusLabel("active")).toContain("not approved");
    expect(corporateCreditStatusLabel("on-hold")).toContain("not approved");
  });

  it("links requested credit to the company and carries terms into the approval executor", () => {
    expect(corporateRoute).toContain('source_module: "credit-account"');
    expect(corporateRoute).toContain("source_record_id: creditFor.id");
    expect(corporateRoute).toContain(
      "execution_payload: { payment_terms_days: paymentTermsDays }",
    );
    expect(migration).toContain("r.execution_payload->>'payment_terms_days'");
    expect(migration).toContain("last_approval_request_id = r.id");
    expect(migration).toContain("execution_status = 'running'");
    expect(migration).toContain("execution_status = CASE WHEN _did THEN 'succeeded'");
  });

  it("seeds companies as pending and prevents manual approval outside the approval executor", () => {
    expect(migration).toContain("ALTER COLUMN credit_status SET DEFAULT 'pending'");
    expect(migration).toContain("AFTER INSERT ON public.corporate_accounts");
    expect(migration).toContain(
      "Corporate credit can only be activated by the authorised approval workflow",
    );
    expect(migration).toContain("PERFORM 1 FROM public.corporate_credit_settings");
    expect(migration).toContain("FOR UPDATE");
    expect(creditRoute).toContain('disabled={s === "approved"}');
    expect(creditRoute).toContain(
      "disabled={!canEdit || invalid || save.isPending || approvedUnchanged}",
    );
  });
});
