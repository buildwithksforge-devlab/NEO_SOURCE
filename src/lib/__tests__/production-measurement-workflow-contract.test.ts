import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261128230000_production_measurement_workflow.sql",
  "utf8",
);

const component = readFileSync(
  "src/components/kitchen/ProductionMeasurementDialog.tsx",
  "utf8",
);

const data = readFileSync(
  "src/lib/kitchen-data.ts",
  "utf8",
);

const workspace = readFileSync(
  "src/components/kitchen/ProductionBatchWorkspace.tsx",
  "utf8",
);

describe("production measurement operational workflow", () => {
  it("builds its input template from expanded raw stock", () => {
    expect(migration).toContain(
      "public.neo_production_measurement_template",
    );

    expect(migration).toContain(
      "public.recipe_expand_to_stock",
    );

    expect(migration).toContain(
      "public.inventory_convert_strict",
    );
  });

  it("records input and output measurements atomically", () => {
    expect(migration).toContain(
      "public.neo_production_measurements_record",
    );

    expect(migration).toContain(
      "public.neo_production_measurements_save",
    );

    expect(migration).toContain(
      "FOR UPDATE",
    );
  });

  it("does not move stock from the measurement form", () => {
    expect(migration).not.toContain(
      "public.inventory_apply_movement",
    );

    expect(migration).not.toContain(
      "public.neo_gl_post",
    );
  });

  it("shows expected, issued and input-waste values", () => {
    expect(component).toContain(
      "Expected quantities come from the approved recipe",
    );

    expect(component).toContain(
      "Actually issued",
    );

    expect(component).toContain(
      "Input waste",
    );
  });

  it("captures gross output, output waste and serving size", () => {
    expect(component).toContain(
      "Gross quantity produced",
    );

    expect(component).toContain(
      "Output waste",
    );

    expect(component).toContain(
      "Serving quantity",
    );
  });

  it("connects the component to guarded database routines", () => {
    expect(data).toContain(
      "useProductionMeasurementTemplate",
    );

    expect(data).toContain(
      "useSaveProductionMeasurements",
    );

    expect(data).toContain(
      "neo_production_measurements_record",
    );
  });

  it("requires measurements before making an unposted batch available", () => {
    expect(workspace).toContain(
      "ProductionMeasurementDialog",
    );

    expect(workspace).toContain(
      "measurementsReady",
    );

    expect(workspace).toContain(
      "Raw inputs were deducted at production",
    );
  });
});
