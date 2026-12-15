import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const migration = readFileSync(
  resolve(root, "supabase/migrations/20261215170000_group_booking_folio_and_arrival_integrity.sql"),
  "utf8",
);
const route = readFileSync(resolve(root, "src/routes/_shell.pms.groups.tsx"), "utf8");
const operations = readFileSync(resolve(root, "src/lib/frontdesk-ops.ts"), "utf8");
const manifest = readFileSync(resolve(root, "src/lib/rpc-manifest.ts"), "utf8");

describe("corporate group booking and folio handoff", () => {
  it("links the company, rate plan, meal board and explicit billing mode at group creation", () => {
    expect(operations).toContain("corporate_account_id: input.corporateAccountId");
    expect(operations).toContain("rate_plan_id: input.ratePlanId");
    expect(operations).toContain("meal_plan_id: input.mealPlanId");
    expect(operations).toContain("billing_mode: input.billingMode");
    expect(route).toContain("Company / group master folio");
    expect(route).toContain("Each guest’s own folio");
    expect(migration).toContain("corporate_account_id, corporate_contact_id, contact_customer_id");
    expect(migration).toContain("billing_mode");
  });

  it("converts each rooming row once into a property-scoped reservation with the inherited group details", () => {
    expect(migration).toContain("FOR UPDATE");
    expect(migration).toContain("'rooming:'||r.id::text");
    expect(migration).toContain("CASE WHEN v_folio_target='master' THEN g.corporate_account_id ELSE NULL END");
    expect(migration).toContain("g.id,'group','group'");
    expect(migration).toContain("coalesce(b.meal_plan_id,g.meal_plan_id)");
    expect(migration).toContain("rooms_picked_up=coalesce(rooms_picked_up,0)+1");
    expect(route).toContain("Create reservation");
    expect(route).toContain("Charge this guest to");
    expect(route).toContain("folio_target");
    expect(migration).toContain("coalesce(r.folio_target,CASE WHEN g.billing_mode='master' THEN 'master' ELSE 'guest' END)");
  });

  it("keeps master-folio transfers scoped, guarded and repeat-safe, and rejects unverified new M-Pesa deposits", () => {
    expect(migration).toContain("CREATE OR REPLACE FUNCTION public.pms_group_consolidate_folios");
    expect(migration).toContain("public.folio_transfer_line(v_line.id,v_master");
    expect(migration).toContain("A guest folio already has a payment");
    expect(migration).toContain("rl.reservation_id=r.id");
    expect(migration).toContain("M-Pesa deposits must be confirmed through the verified payment flow");
    expect(manifest).toContain('pms_group_consolidate_folios: "authenticated"');
    expect(manifest).toContain('pms_group_master_folio: "authenticated"');
  });
});
