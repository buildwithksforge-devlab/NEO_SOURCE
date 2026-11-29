import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261128223000_measured_production_finance.sql",
  "utf8",
);

describe("measured production Finance contract", () => {
  it("posts a balanced three-line production journal", () => {
    expect(migration).toContain(
      "neo_measured_production_balanced_journal_v1",
    );

    expect(migration).toContain(
      "'Saleable finished production'",
    );

    expect(migration).toContain(
      "'Measured input and output production waste'",
    );

    expect(migration).toContain(
      "'Raw materials issued to production'",
    );
  });

  it("forces exact balance after monetary rounding", () => {
    expect(migration).toContain(
      "v_waste := v_input - v_finished",
    );

    expect(migration).toContain(
      "abs(v_waste - v_recorded_waste) > 0.02",
    );

    expect(migration).toContain(
      "j.total_debit = e.input",
    );

    expect(migration).toContain(
      "j.total_credit = e.input",
    );
  });

  it("uses the configured inventory and production-waste accounts", () => {
    expect(migration).toContain(
      "production_waste_account_code",
    );

    expect(migration).toContain(
      "v_policy.inventory_account_code",
    );

    expect(migration).toContain(
      "public.neo_finance_ensure_account",
    );
  });

  it("prevents duplicate production journals", () => {
    expect(migration).toMatch(
      /FROM public\.production_batches[\s\S]*FOR UPDATE/,
    );

    expect(migration).toContain(
      "'duplicate_prevented',true",
    );
  });

  it("connects production posting to Finance", () => {
    expect(migration).toContain(
      "neo_measured_production_finance_bridge_v1",
    );

    expect(migration).toContain(
      "public.neo_production_post_finance",
    );
  });

  it("marks prepared-sale valuation verified and Finance pending", () => {
    expect(migration).toContain(
      "'valuation_status','verified'",
    );

    expect(migration).toContain(
      "finance_posting_status",
    );

    expect(migration).toContain(
      "'pending'",
    );
  });

  it("calls the existing COGS engine for prepared sales", () => {
    expect(migration).toContain(
      "neo_prepared_batch_finance_bridge_v1",
    );

    expect(migration).toContain(
      "public.neo_inventory_post_consumption_finance",
    );

    expect(migration).toContain(
      "'finance_posting',v_finance_result",
    );
  });

  it("does not backfill historical batches or journals", () => {
    expect(migration).not.toMatch(
      /UPDATE public\.production_batches[\s\S]*WHERE posted_at IS NOT NULL/
    );

    expect(migration).not.toContain(
      "INSERT INTO public.journal_entries",
    );
  });
});
