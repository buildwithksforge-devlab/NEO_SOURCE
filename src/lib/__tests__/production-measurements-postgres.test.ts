import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const ids = {
  org: "00000000-0000-0000-0000-000000000001",
  branch: "00000000-0000-0000-0000-000000000002",
  actor: "00000000-0000-0000-0000-000000000003",
  recipe: "00000000-0000-0000-0000-000000000004",
  stock: "00000000-0000-0000-0000-000000000005",
  batch: "00000000-0000-0000-0000-000000000006",
  other: "00000000-0000-0000-0000-000000000099",
};
const read = (name: string) =>
  readFileSync(`supabase/migrations/${name}`, "utf8")
    .replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");

describe("measured production SQL recording boundary", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE SCHEMA auth;

      CREATE TABLE organizations(id uuid PRIMARY KEY);
      CREATE TABLE branches(id uuid PRIMARY KEY);
      CREATE TABLE profiles(id uuid PRIMARY KEY);
      CREATE TABLE recipes(
        id uuid PRIMARY KEY, organization_id uuid, branch_id uuid,
        status text, yield_quantity numeric, yield_unit text, version integer
      );
      CREATE TABLE stock_items(
        id uuid PRIMARY KEY, organization_id uuid, branch_id uuid,
        name text, sku text, base_unit text
      );
      CREATE TABLE production_batches(
        id uuid PRIMARY KEY, organization_id uuid, branch_id uuid,
        recipe_id uuid, planned_quantity numeric, actual_quantity numeric,
        waste_quantity numeric, unit text, status text,
        prepared_at timestamptz, use_by timestamptz,
        posted_at timestamptz, updated_at timestamptz
      );
      CREATE TABLE fixture_recipe_inputs(
        stock_item_id uuid, quantity numeric, unit text
      );

      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
        SELECT CASE
          WHEN current_setting('fixture.auth',true) = 'no' THEN NULL
          ELSE '${ids.actor}'::uuid END
      $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$
        SELECT coalesce(
          nullif(current_setting('fixture.org',true),''),
          '${ids.org}'
        )::uuid
      $$;
      CREATE FUNCTION neo_branch_in_scope(uuid)
      RETURNS boolean LANGUAGE sql AS $$
        SELECT coalesce(current_setting('fixture.scope',true),'yes') <> 'no'
          AND $1 = '${ids.branch}'::uuid
      $$;
      CREATE FUNCTION has_permission(text,text)
      RETURNS boolean LANGUAGE sql AS $$
        SELECT coalesce(current_setting('fixture.permission',true),'yes') <> 'no'
      $$;
      CREATE FUNCTION has_permission(text,text,text)
      RETURNS boolean LANGUAGE sql AS $$
        SELECT coalesce(current_setting('fixture.permission',true),'yes') <> 'no'
      $$;

      -- Controlled recipe-expansion and conversion dependencies.
      -- These tests execute measurement SQL, not the inventory engine.
      CREATE FUNCTION recipe_expand_to_stock(uuid,numeric,uuid)
      RETURNS TABLE(stock_item_id uuid,quantity numeric,unit text)
      LANGUAGE sql AS $$
        SELECT i.stock_item_id,i.quantity*$2,i.unit
        FROM fixture_recipe_inputs i
      $$;
      CREATE FUNCTION inventory_convert_strict(numeric,text,text)
      RETURNS numeric LANGUAGE plpgsql AS $$
      BEGIN
        IF lower($2)=lower($3) THEN RETURN $1; END IF;
        IF lower($2)='g' AND lower($3)='kg' THEN RETURN $1/1000; END IF;
        IF lower($2)='kg' AND lower($3)='g' THEN RETURN $1*1000; END IF;
        IF lower($2)='ml' AND lower($3)='l' THEN RETURN $1/1000; END IF;
        IF lower($2)='l' AND lower($3)='ml' THEN RETURN $1*1000; END IF;
        RAISE EXCEPTION 'Incompatible fixture units';
      END $$;
    `);
    await db.exec(read("20261128210000_measured_production_cost_model.sql"));
    await db.exec(read("20261128230000_production_measurement_workflow.sql"));
  }, 60000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    await db.exec(`
      SELECT set_config('fixture.auth','yes',false),
             set_config('fixture.org','${ids.org}',false),
             set_config('fixture.scope','yes',false),
             set_config('fixture.permission','yes',false);

      TRUNCATE production_batch_cost_snapshots,
        production_batch_input_measurements,production_batches,
        fixture_recipe_inputs,recipes,stock_items,
        organizations,branches,profiles CASCADE;

      INSERT INTO organizations VALUES('${ids.org}');
      INSERT INTO branches VALUES('${ids.branch}');
      INSERT INTO profiles VALUES('${ids.actor}');
      INSERT INTO recipes VALUES(
        '${ids.recipe}','${ids.org}','${ids.branch}',
        'active',8,'l',1
      );
      INSERT INTO stock_items VALUES(
        '${ids.stock}','${ids.org}','${ids.branch}',
        'Mango','MANGO','kg'
      );
      INSERT INTO fixture_recipe_inputs VALUES('${ids.stock}',10000,'g');
      INSERT INTO production_batches(
        id,organization_id,branch_id,recipe_id,
        planned_quantity,unit,status
      ) VALUES(
        '${ids.batch}','${ids.org}','${ids.branch}',
        '${ids.recipe}',8,'l','planned'
      );
    `);
  });

  function inputs(overrides: Record<string,unknown> = {}) {
    return [{
      stock_item_id: ids.stock,
      issued_quantity: 10,
      input_waste_quantity: 3,
      unit: "kg",
      ...overrides,
    }];
  }

  async function record(
    lines: unknown = inputs(),
    gross: number|string = 8,
    waste: number|string = 0.5,
  ) {
    const result = await db.query<{result: Record<string,unknown>}>(
      `SELECT neo_production_measurements_record(
        $1,$2::numeric,$3::numeric,
        now(),now()+interval '2 days',0.25,'l',$4::jsonb
      ) AS result`,
      [ids.batch,gross,waste,JSON.stringify(lines)],
    );
    return result.rows[0]!.result;
  }

  async function batch() {
    return (await db.query<Record<string,unknown>>(
      "SELECT * FROM production_batches WHERE id=$1", [ids.batch],
    )).rows[0]!;
  }

  async function measurements() {
    return (await db.query<Record<string,unknown>>(
      "SELECT * FROM production_batch_input_measurements ORDER BY stock_item_id",
    )).rows;
  }

  it("executes both measurement migrations and records actual input/output", async () => {
    expect(await record()).toMatchObject({
      ok: true, input_lines: 1, gross_output: 8,
      output_waste: 0.5, saleable_output: 7.5,
    });
    const rows = await measurements();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!["issued_quantity"])).toBe(10);
    expect(Number(rows[0]!["input_waste_quantity"])).toBe(3);
    expect(Number(rows[0]!["usable_quantity"])).toBe(7);
    expect(rows[0]!["posted_at"]).toBeNull();
    expect((await batch())["posted_at"]).toBeNull();
    expect((await batch())["recipe_version_snapshot"]).toBe(1);
  });

  it("keeps saved expected quantity in the same unit as the template and measurement", async () => {
    const template = (await db.query<Record<string,unknown>>(
      "SELECT * FROM neo_production_measurement_template($1)", [ids.batch],
    )).rows[0]!;
    expect(Number(template["expected_quantity"])).toBe(10);
    expect(template["unit"]).toBe("kg");
    expect(template["issued_quantity"]).toBeNull();
    expect(template["input_waste_quantity"]).toBeNull();
    await record();
    const measured = (await measurements())[0]!;
    expect(measured["unit"]).toBe(template["unit"]);
    expect(Number(measured["expected_quantity"])).toBe(Number(template["expected_quantity"]));
  });

  it("accepts gram measurements with gram expected quantities", async () => {
    await record(inputs({
      issued_quantity: 10000,
      input_waste_quantity: 3000,
      unit: "g",
    }));
    const measured = (await measurements())[0]!;
    expect(measured["unit"]).toBe("g");
    expect(Number(measured["expected_quantity"])).toBe(10000);
    expect(Number(measured["issued_quantity"])).toBe(10000);
    expect(Number(measured["usable_quantity"])).toBe(7000);
    const reopened = (await db.query<Record<string, unknown>>(
      "SELECT * FROM neo_production_measurement_template($1)", [ids.batch],
    )).rows[0]!;
    expect(reopened["unit"]).toBe("kg");
    expect(Number(reopened["issued_quantity"])).toBe(10);
    expect(Number(reopened["input_waste_quantity"])).toBe(3);
  });

  it("rejects incompatible input units and restores prior measurements", async () => {
    await record();
    const previousBatch = await batch();
    const previousInputs = await measurements();
    await expect(record(inputs({unit: "l"}),12,1))
      .rejects.toThrow(/Incompatible/);
    expect(await batch()).toEqual(previousBatch);
    expect(await measurements()).toEqual(previousInputs);
  });

  it("replaces unposted measurements without accumulating duplicate rows", async () => {
    await record();
    await record(inputs({ issued_quantity: 12, input_waste_quantity: 2 }),9,0);
    const rows = await measurements();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!["issued_quantity"])).toBe(12);
    expect(Number(rows[0]!["usable_quantity"])).toBe(10);
    expect(Number((await batch())["actual_quantity"])).toBe(9);
  });

  it("rolls back output edits and preserves prior inputs when input validation fails", async () => {
    await record();
    const previousBatch = await batch();
    const previousInputs = await measurements();
    await expect(record(inputs({stock_item_id: ids.other}),12,1))
      .rejects.toThrow(/outside this property/);
    expect(await batch()).toEqual(previousBatch);
    expect(await measurements()).toEqual(previousInputs);
  });

  it("rolls back a duplicate input submission", async () => {
    await record();
    const previous = await measurements();
    await expect(record([...inputs(),...inputs()])).rejects.toThrow(/unique|duplicate/i);
    expect(await measurements()).toEqual(previous);
  });

  it.each(["fixture.auth","fixture.scope","fixture.permission"])(
    "denies recording through %s without changing the batch",
    async (setting) => {
      const previous = await batch();
      await db.query("SELECT set_config($1,'no',false)",[setting]);
      await expect(record()).rejects.toThrow(/Authentication|unavailable|permission/i);
      expect(await batch()).toEqual(previous);
      expect(await measurements()).toHaveLength(0);
    },
  );

  it("denies another organization", async () => {
    await db.query("SELECT set_config('fixture.org',$1,false)",[ids.other]);
    await expect(record()).rejects.toThrow(/unavailable/);
    expect(await measurements()).toHaveLength(0);
  });

  it("refuses changes to posted production", async () => {
    await record();
    await db.exec("UPDATE production_batches SET posted_at=now()");
    const previous = await measurements();
    await expect(record()).rejects.toThrow(/immutable/);
    expect(await measurements()).toEqual(previous);
  });

  it("requires an active recipe", async () => {
    await db.exec("UPDATE recipes SET status='inactive'");
    await expect(record()).rejects.toThrow(/active recipe/i);
    expect(await measurements()).toHaveLength(0);
    expect((await batch())["actual_quantity"]).toBeNull();
  });

  it.each(["NaN","Infinity","-Infinity",0,-1])(
    "rejects invalid gross output %s atomically", async (gross) => {
      await expect(record(inputs(),gross)).rejects.toThrow(/Gross production/);
      expect(await measurements()).toHaveLength(0);
      expect((await batch())["actual_quantity"]).toBeNull();
    },
  );

  it.each(["NaN","Infinity","-Infinity",-1,9])(
    "rejects invalid output waste %s atomically", async (waste) => {
      await expect(record(inputs(),8,waste)).rejects.toThrow(/Output waste/);
      expect(await measurements()).toHaveLength(0);
    },
  );

  it.each(["NaN","Infinity","-Infinity",0,-1])(
    "rejects invalid issued input %s atomically", async (quantity) => {
      await expect(record(inputs({issued_quantity:quantity})))
        .rejects.toThrow(/valid quantities/);
      expect(await measurements()).toHaveLength(0);
      expect((await batch())["actual_quantity"]).toBeNull();
    },
  );

  it("rejects output with nothing saleable", async () => {
    await expect(record(inputs(),8,8)).rejects.toThrow(/saleable/);
  });

  it("rejects use-by times before preparation", async () => {
    await expect(db.query(
      `SELECT neo_production_measurements_record(
        $1,8,0.5,now(),now()-interval '1 hour',
        0.25,'l',$2::jsonb
      )`,
      [ids.batch,JSON.stringify(inputs())],
    )).rejects.toThrow(/Use-by/);
    expect((await batch())["actual_quantity"]).toBeNull();
  });

  it("retains anonymous denial and authenticated RPC access", async () => {
    const result = (await db.query<{anon_allowed:boolean;staff_allowed:boolean}>(
      `SELECT
        has_function_privilege(
          'anon',
          'public.neo_production_measurements_save(uuid,jsonb,numeric,text)',
          'EXECUTE'
        ) AS anon_allowed,
        has_function_privilege(
          'authenticated',
          'public.neo_production_measurements_save(uuid,jsonb,numeric,text)',
          'EXECUTE'
        ) AS staff_allowed`,
    )).rows[0]!;
    expect(result).toEqual({anon_allowed:false,staff_allowed:true});
  });

  it("enables row security on both new evidence tables", async () => {
    const rows = (await db.query<{relname:string;relrowsecurity:boolean}>(
      `SELECT relname,relrowsecurity FROM pg_class
       WHERE oid IN (
         'public.production_batch_input_measurements'::regclass,
         'public.production_batch_cost_snapshots'::regclass
       )`,
    )).rows;
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.relrowsecurity)).toBe(true);
  });
});
