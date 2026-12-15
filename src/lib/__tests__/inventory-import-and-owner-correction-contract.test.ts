import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  "supabase/migrations/20261215180000_owner_stock_correction_and_import_preflight.sql",
  "utf8",
);
const onboarding = readFileSync("src/lib/onboarding/data.ts", "utf8");
const route = readFileSync("src/routes/_shell.inventory.counts.tsx", "utf8");

describe("inventory import preflight and Owner correction", () => {
  it("rechecks imports on the server before Ready and before post or retry", () => {
    expect(sql).toContain("FUNCTION public.neo_inventory_import_preflight(_batch uuid)");
    expect(sql).toContain("inventory_convert_strict(qty,f->>'unit',item.base_unit)");
    expect(sql).toContain("stock_levels sl");
    expect(sql).toContain("stock_movements m");
    expect(sql).toContain("'checked_at',clock_timestamp(),'read_only',true");
    expect(onboarding).toContain("input.ready && input.domain.key === \"opening_stock\"");
    expect(onboarding).toContain("if (domain.key === \"opening_stock\") await assertOpeningStockPreflight(input.batchId)");
  });

  it("limits direct corrections to the active Owner and writes an idempotent movement plus audit", () => {
    expect(sql).toContain("lower(btrim(ro.name))='owner'");
    expect(sql).toContain("ro.active IS TRUE");
    expect(sql).toContain("public.neo_branch_in_scope(loc.branch_id)");
    expect(sql).toContain("public.inventory_apply_movement(");
    expect(sql).toContain("'owner-stock-correction:'||_attempt::text");
    expect(sql).toContain("owner_stock_correction_attempts");
    expect(sql).toContain("INSERT INTO public.audit_logs");
    expect(sql).toContain("public.neo_gl_post(");
    expect(sql).toContain("public.neo_finance_ensure_account");
    expect(sql).toContain("item.track_batches IS TRUE OR item.track_expiry IS TRUE");
    expect(sql).not.toMatch(/UPDATE\s+public\.stock_levels/i);
    expect(route).toContain("Owner physical count correction");
    expect(route).toContain("roleNames.some((name) => name.trim().toLowerCase() === \"owner\")");
  });
});
