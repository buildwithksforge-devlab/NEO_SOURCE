import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261128220000_prepared_batch_sale_consumption.sql",
  "utf8",
);

describe("prepared batch sale consumption contract", () => {
  it("allocates prepared batches using FEFO with row locks", () => {
    expect(migration).toContain(
      "neo_prepared_output_fefo_allocation_v1",
    );

    expect(migration).toMatch(
      /ORDER BY[\s\S]*pb\.use_by NULLS LAST[\s\S]*FOR UPDATE/,
    );
  });

  it("deducts the prepared output stock item", () => {
    expect(migration).toContain(
      "neo_prepared_output_inventory_consumption_v1",
    );

    expect(migration).toMatch(
      /v_recipe\.output_stock_item_id,[\s\S]*v_location,[\s\S]*-v_take_batch,[\s\S]*'consumption'/,
    );

    expect(migration).toContain(
      "'prepared-sale:'",
    );
  });

  it("values every allocation at its originating batch cost", () => {
    expect(migration).toContain(
      "v_unit_cost := v_batch.actual_unit_cost",
    );

    
    // prepared_sale_recorded_valuation_contract_v1
    expect(migration).toMatch(
      /SELECT\s+-value\s+INTO\s+STRICT\s+v_allocation_cost\s+FROM\s+public\.stock_movements\s+WHERE\s+id\s*=\s*v_movement\s+AND\s+organization_id\s*=\s*v_org/,
    );
    expect(migration).toMatch(
      /v_cost\s*:=\s*v_cost\s*\+\s*v_allocation_cost\s*;/,
    );
    expect(migration).toMatch(
      /'allocated_cost'\s*,\s*v_allocation_cost/,
    );

    expect(migration).toContain(
      "'costing','measured-batch-actual'",
    );
  });

  it("writes one canonical inventory and COGS event", () => {
    expect(migration).toContain(
      "INSERT INTO public.inventory_posting_events",
    );

    expect(migration).toContain(
      "'consume:' || _order_item::text",
    );

    expect(migration).toContain(
      "'raw_recipe_consumption',false",
    );
  });

  it("preserves exact batch restoration evidence for voids", () => {
    expect(migration).toContain(
      "'batch.operational.consumed'",
    );

    expect(migration).toContain(
      "'batch_quantity',v_take_batch",
    );

    expect(migration).toContain(
      "'stock_movement_id',v_movement",
    );
  });

  it("short-circuits before raw recipe expansion", () => {
    expect(migration).toContain(
      "neo_batch_finished_inventory_short_circuit_v1",
    );

    expect(migration).toContain(
      "RETURN v_batch_result;",
    );

    expect(migration).toContain(
      "prevents recipe_expand_to_stock_kinds",
    );
  });

  it("serializes retry paths and refuses partial allocation", () => {
    expect(migration).toContain(
      "pg_advisory_xact_lock",
    );

    expect(migration).toContain(
      "Insufficient prepared batch quantity",
    );

    expect(migration).toContain(
      "Prepared batch inventory receipt was not confirmed",
    );
  });

  it("never expands raw recipe ingredients inside the new helper", () => {
    const helperStart = migration.indexOf(
      "CREATE OR REPLACE FUNCTION public.neo_consume_prepared_batch",
    );

    const helperEnd = migration.indexOf(
      "REVOKE ALL",
      helperStart,
    );

    const helper = migration.slice(
      helperStart,
      helperEnd,
    );

    expect(helper).not.toContain(
      "recipe_expand_to_stock",
    );

    expect(helper).not.toContain(
      "recipe_expand_to_stock_kinds",
    );
  });
});
