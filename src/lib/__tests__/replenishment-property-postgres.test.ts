import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const org = id(1),
  branch = id(2),
  other = id(3),
  item = id(4),
  main = id(5),
  department = id(6),
  foreignStore = id(7);
let db: PGlite;
describe("one property-specific replenishment calculation for automation and dashboard", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${id(9)}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION is_active_staff() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION current_access_scope() RETURNS text LANGUAGE sql AS $$ SELECT 'property'::text $$;
      CREATE FUNCTION current_branch_ids() RETURNS uuid[] LANGUAGE sql AS $$ SELECT ARRAY['${branch}'::uuid] $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${branch}'::uuid $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.denied',true) IS DISTINCT FROM 'true' $$;
      CREATE TABLE suppliers(id uuid PRIMARY KEY,organization_id uuid,name text);
      CREATE TABLE stock_items(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,name text,base_unit text,
        active boolean DEFAULT true,average_cost numeric,min_level numeric,max_level numeric,par_level numeric,
        reorder_point numeric,reorder_quantity numeric,preferred_supplier_id uuid);
      CREATE TABLE stock_locations(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,active boolean DEFAULT true);
      CREATE TABLE stock_levels(organization_id uuid,stock_item_id uuid,location_id uuid,quantity_on_hand numeric);
      CREATE TABLE stock_branch_thresholds(organization_id uuid,branch_id uuid,stock_item_id uuid,
        min_level numeric,max_level numeric,par_level numeric,reorder_point numeric,reorder_quantity numeric);
      CREATE TABLE stock_replenishment_recommendations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,
        branch_id uuid,stock_item_id uuid,on_hand numeric,threshold numeric,recommended_quantity numeric,
        source text,source_record_id uuid,status text DEFAULT 'recommended',updated_at timestamptz DEFAULT now());
      CREATE UNIQUE INDEX active_recommendation ON stock_replenishment_recommendations(organization_id,stock_item_id,
        (coalesce(branch_id,'00000000-0000-0000-0000-000000000000'::uuid))) WHERE status='recommended';
    `);
    await db.exec(`
      ALTER TABLE suppliers ADD COLUMN branch_id uuid, ADD COLUMN active boolean DEFAULT true;
      CREATE TABLE stock_batches(organization_id uuid,location_id uuid,status text,quantity numeric,expiry_date date);
      CREATE TABLE purchase_requests(organization_id uuid,branch_id uuid,status text);
      CREATE TABLE stock_adjustments(organization_id uuid,branch_id uuid,status text);
      CREATE TABLE purchase_orders(organization_id uuid,branch_id uuid,status text);
      CREATE TABLE stock_movements(organization_id uuid,branch_id uuid,movement_type text,value numeric,created_at timestamptz);
      CREATE FUNCTION neo_local_today(uuid) RETURNS date LANGUAGE sql AS $$ SELECT date '2026-01-01' $$;
      CREATE FUNCTION neo_fact_timezone(uuid,uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'Africa/Nairobi'::text $$;
    `);
    await db.exec(
      readFileSync(
        "supabase/migrations/20261129140000_scoped_reorder_suggestions.sql",
        "utf8",
      ),
    );
    await db.exec(
      readFileSync(
        "supabase/migrations/20261129143000_inventory_metrics_property_scope.sql",
        "utf8",
      ),
    );
  });
  afterAll(async () => {
    await db?.close();
  });
  beforeEach(async () => {
    await db.exec(`TRUNCATE stock_batches,purchase_requests,stock_adjustments,purchase_orders,stock_movements,stock_items,stock_locations,stock_levels,stock_branch_thresholds,stock_replenishment_recommendations;
      SELECT set_config('test.denied','false',false);
      INSERT INTO stock_items(id,organization_id,name,base_unit,average_cost,min_level,max_level,par_level,reorder_point,reorder_quantity)
        VALUES('${item}','${org}','Ingredient','kg',100,1,10,8,3,0);
      INSERT INTO stock_locations(id,organization_id,branch_id) VALUES('${main}','${org}','${branch}'),
        ('${department}','${org}','${branch}'),('${foreignStore}','${org}','${other}');
      INSERT INTO stock_levels VALUES('${org}','${item}','${main}',1),('${org}','${item}','${department}',1),
        ('${org}','${item}','${foreignStore}',500);
      INSERT INTO stock_branch_thresholds VALUES('${org}','${branch}','${item}',5,20,15,8,null);
    `);
  });
  async function suggestions(property = branch) {
    return (
      await db.query<{
        on_hand: number;
        suggested_quantity: number;
        min_level: number;
        reorder_point: number;
      }>(
        "SELECT on_hand::float8,suggested_quantity::float8,min_level::float8,reorder_point::float8 FROM inventory_reorder_suggestions($1)",
        [property],
      )
    ).rows;
  }
  async function evaluate() {
    await db.query("SELECT neo_evaluate_low_stock($1,$2,$3,'test',$4)", [
      org,
      branch,
      item,
      id(10),
    ]);
  }
  it("combines Main and departmental stock only in the chosen property and uses imported settings", async () => {
    expect(await suggestions()).toEqual([
      { on_hand: 2, suggested_quantity: 13, min_level: 5, reorder_point: 8 },
    ]);
    await evaluate();
    expect(
      (
        await db.query<{ on_hand: number; recommended_quantity: number }>(
          "SELECT on_hand::float8,recommended_quantity::float8 FROM stock_replenishment_recommendations",
        )
      ).rows,
    ).toEqual([{ on_hand: 2, recommended_quantity: 13 }]);
  });
  it("honours fixed reorder quantities and caps them at the property maximum", async () => {
    await db.exec("UPDATE stock_branch_thresholds SET reorder_quantity=100");
    expect((await suggestions())[0]!.suggested_quantity).toBe(18);
    await evaluate();
    expect(
      (
        await db.query<{ quantity: number }>(
          "SELECT recommended_quantity::float8 quantity FROM stock_replenishment_recommendations",
        )
      ).rows[0]!.quantity,
    ).toBe(18);
  });
  it("dismisses automation and removes the dashboard suggestion once local stock recovers", async () => {
    await evaluate();
    await db.query(
      "UPDATE stock_levels SET quantity_on_hand=30 WHERE location_id=$1",
      [main],
    );
    await evaluate();
    expect(await suggestions()).toEqual([]);
    expect(
      (
        await db.query<{ status: string }>(
          "SELECT status FROM stock_replenishment_recommendations",
        )
      ).rows,
    ).toEqual([{ status: "dismissed" }]);
  });
  it("uses existing catalogue settings when no property override exists, including its maximum", async () => {
    await db.exec("DELETE FROM stock_branch_thresholds");
    expect((await suggestions())[0]!.suggested_quantity).toBe(6);
    await db.exec("UPDATE stock_items SET reorder_quantity=100");
    expect((await suggestions())[0]!.suggested_quantity).toBe(8);
  });
  it("excludes inactive locations, items and a different property item", async () => {
    await db.query("UPDATE stock_locations SET active=false WHERE id=$1", [
      department,
    ]);
    expect((await suggestions())[0]!.on_hand).toBe(1);
    await db.exec("UPDATE stock_items SET active=false");
    expect(await suggestions()).toEqual([]);
    await db.query("UPDATE stock_items SET active=true,branch_id=$1", [other]);
    expect(await suggestions()).toEqual([]);
  });
  it("retains the legacy single-property callable without global aggregation", async () => {
    expect(
      (
        await db.query<{ on_hand: number }>(
          "SELECT on_hand::float8 FROM inventory_reorder_suggestions()",
        )
      ).rows,
    ).toEqual([{ on_hand: 2 }]);
  });
  it("rejects an outside property and an unauthorized caller", async () => {
    await expect(suggestions(other)).rejects.toThrow(/authorized property/);
    await db.exec("SELECT set_config('test.denied','true',false)");
    await expect(suggestions()).rejects.toThrow(/authorized property/);
  });
  it("keeps the shared calculation private", async () => {
    for (const role of ["anon", "authenticated", "service_role"])
      expect(
        (
          await db.query<{ allowed: boolean }>(
            "SELECT has_function_privilege($1,'neo_stock_replenishment_position(uuid,uuid,uuid)','EXECUTE') allowed",
            [role],
          )
        ).rows[0]!.allowed,
      ).toBe(false);
  });
  it("keeps stock valuation, request counts, expiry and property-local daily movements in the same property", async () => {
    await db.query(
      "INSERT INTO stock_batches VALUES($1,$2,'active',1,'2025-12-31'),($1,$2,'active',1,'2026-01-03'),($1,$3,'active',1,'2026-01-03')",
      [org, main, foreignStore],
    );
    await db.query(
      "INSERT INTO purchase_requests VALUES($1,$2,'draft'),($1,$3,'draft')",
      [org, branch, other],
    );
    await db.query(
      "INSERT INTO stock_movements VALUES($1,$2,'receipt',10,'2025-12-31T22:00:00Z'),($1,$2,'receipt',20,'2026-01-01T22:00:00Z'),($1,$3,'receipt',999,'2025-12-31T22:00:00Z')",
      [org, branch, other],
    );
    const metrics = (
      await db.query<{ result: Record<string, unknown> }>(
        "SELECT inventory_metrics($1) result",
        [branch],
      )
    ).rows[0]!.result;
    expect(metrics).toMatchObject({
      stock_value: 200,
      low_stock: 1,
      out_of_stock: 0,
      open_requests: 1,
      expiring_soon: 1,
      expired: 1,
      receipts_today: 10,
    });
    await expect(
      db.query("SELECT inventory_metrics($1)", [other]),
    ).rejects.toThrow(/authorized property/);
  });
});
