import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261128213000_measured_production_posting.sql",
  "utf8",
);

describe("atomic measured-production posting contract", () => {
  it("locks the batch before checking replay", () => {
    expect(migration).toMatch(
      /FROM public\.production_batches[\s\S]*FOR UPDATE/,
    );

    expect(migration).toContain(
      "neo_measured_production_exactly_once_v1",
    );

    expect(migration).toContain(
      "IF v_batch.posted_at IS NOT NULL THEN",
    );
  });

  it("requires a complete measured input set", () => {
    expect(migration).toContain(
      "'reason','input_measurements_required'",
    );

    expect(migration).toContain(
      "production_batch_input_measurements",
    );

    expect(migration).toContain(
      "recipe_changed_since_measurement",
    );
  });

  it("deducts actual raw input at production exactly once", () => {
    expect(migration).toContain(
      "neo_measured_production_input_posting_v1",
    );

    expect(migration).toContain(
      "-v_input.issued_quantity",
    );

    expect(migration).toContain(
      "'production-input:'",
    );

    expect(migration).not.toContain(
      "-v_input.input_waste_quantity",
    );
  });

  it("receives only saleable finished output", () => {
    expect(migration).toContain(
      "neo_measured_production_output_receipt_v1",
    );

    expect(migration).toMatch(
      /v_recipe\.output_stock_item_id,[\s\S]*v_location,[\s\S]*v_saleable,[\s\S]*v_output_unit,[\s\S]*'receipt'/,
    );

    expect(migration).toContain(
      "'production-output:'",
    );
  });

  it("does not use the obsolete no-inventory production policy", () => {
    expect(migration).not.toContain(
      "'inventory_effect', 'none'",
    );

    expect(migration).not.toContain(
      "'inventory_policy', 'order_is_canonical_consumption'",
    );
  });

  it("freezes the actual batch cost and remaining quantity", () => {
    expect(migration).toContain(
      "INSERT INTO public.production_batch_cost_snapshots",
    );

    expect(migration).toContain(
      "remaining_quantity = v_saleable",
    );

    expect(migration).toContain(
      "finished_inventory_cost =",
    );

    expect(migration).toContain(
      "actual_unit_cost = v_actual_unit_cost",
    );
  });

  it("uses only the station departmental store", () => {
    expect(migration).toContain(
      "public.neo_station_consumption_location",
    );

    expect(migration).toContain(
      "sl.is_main IS TRUE",
    );

    expect(migration).toContain(
      "'reason','department_store_required'",
    );
  });

  it("keeps production finance explicitly pending for coordinated posting", () => {
    expect(migration).toContain(
      "production_finance_status = 'pending'",
    );

    expect(migration).toContain(
      "'finance_status','pending'",
    );
  });
});
