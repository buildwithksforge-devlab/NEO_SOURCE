import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, afterAll, describe, it, expect } from "vitest";
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const org = id(1),
  branch = id(2),
  other = id(3),
  batch = id(4),
  store = id(5),
  supplier = id(6),
  category = id(7),
  group = id(8);
const migration = (name: string) =>
  readFileSync("supabase/migrations/" + name, "utf8");
let db: PGlite;
describe("stock master imports through the actual canonical item save service", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth;
   CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${id(9)}'::uuid $$;
   CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
   CREATE FUNCTION current_branch_ids() RETURNS uuid[] LANGUAGE sql AS $$ SELECT ARRAY['${branch}'::uuid] $$;
   CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${branch}'::uuid $$;
   CREATE FUNCTION current_access_scope() RETURNS text LANGUAGE sql AS $$ SELECT 'property'::text $$;
   CREATE FUNCTION is_active_staff() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
   CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.denied',true) IS DISTINCT FROM 'true' $$;
   CREATE FUNCTION has_permission(text,text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT has_permission($1,$3) $$;
   CREATE TABLE branches(id uuid PRIMARY KEY,organization_id uuid);
   CREATE TABLE stock_categories(id uuid PRIMARY KEY,organization_id uuid,group_id uuid,active boolean DEFAULT true);
   CREATE TABLE stock_locations(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,active boolean DEFAULT true);
   CREATE TABLE suppliers(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,active boolean DEFAULT true);
   CREATE TABLE uom_units(organization_id uuid,code text,label text);
   CREATE TABLE stock_items(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,
    name text,sku text,barcode text,description text,category_id uuid,base_unit text,purchase_unit text,purchase_to_base numeric,
    min_level numeric,max_level numeric,reorder_point numeric,par_level numeric,reorder_quantity numeric,shelf_life_days integer,
    track_batches boolean,track_expiry boolean,preferred_supplier_id uuid,default_location_id uuid,container_type text,
    container_volume_ml numeric,tracking_method text,may_open_for_pours boolean,default_pour_ml numeric,is_divisible boolean,
    active boolean,created_by uuid,updated_at timestamptz);
   CREATE TABLE stock_movements(organization_id uuid,stock_item_id uuid);
   CREATE TABLE audit_logs(organization_id uuid,branch_id uuid,user_id uuid,action text,module text,record_id text,old_value jsonb,new_value jsonb);
   CREATE FUNCTION log_audit_event(text,text,text,jsonb,jsonb,text) RETURNS void LANGUAGE sql AS $$
    INSERT INTO audit_logs(action,module,record_id,old_value,new_value) VALUES($1,$2,$3,$4,$5) $$;
   CREATE TABLE data_migration_batches(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,data_type text,stage text,
    status text,reversed_at timestamptz,row_count integer,imported_rows integer,failed_rows integer,processed_rows integer);
   CREATE TABLE data_migration_rows(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,batch_id uuid,row_number integer,
    normalized_values jsonb,raw_values jsonb,action text,status text,severity text,error_message text,duplicate_of uuid,
    imported_record_id uuid,imported_at timestamptz);
  `);
    await db.exec(
      migration("20260923033012_815e6d77-a1ca-4f05-b388-05436d7bbf6e.sql"),
    );
    await db.exec(
      migration("20261129133000_onboarding_failed_row_correction.sql"),
    );
    const commercial = migration("20261129130000_commercial_onboarding.sql");
    await db.exec(
      commercial.slice(
        commercial.indexOf(
          "CREATE FUNCTION public.neo_commercial_import_evidence_guard()",
        ),
        commercial.indexOf("NOTIFY pgrst"),
      ),
    );
    await db.exec(migration("20261130100001_stock_master_onboarding.sql"));
  }, 60000);
  afterAll(async () => {
    await db?.close();
  });
  beforeEach(async () => {
    await db.exec(`TRUNCATE data_migration_rows,data_migration_batches,stock_items,stock_movements,audit_logs,stock_categories,stock_locations,suppliers,branches,uom_units;
    SELECT set_config('test.denied','false',false);
    INSERT INTO branches VALUES('${branch}','${org}'),('${other}','${org}');
    INSERT INTO stock_locations VALUES('${store}','${org}','${branch}',true);
    INSERT INTO suppliers VALUES('${supplier}','${org}',null,true);
    INSERT INTO stock_categories VALUES('${category}','${org}','${group}',true);
    INSERT INTO uom_units VALUES(null,'kg','Kilograms'),(null,'box','Boxes'),(null,'g','Grams');
    INSERT INTO data_migration_batches(id,organization_id,branch_id,data_type,stage,status,row_count)
      VALUES('${batch}','${org}','${branch}','stock_items','ready','ready',0);`);
  });
  async function stage(
    values: Record<string, unknown>[],
    action = "create",
    target: string | null = null,
  ) {
    await db.query(
      "UPDATE data_migration_batches SET row_count=$1 WHERE id=$2",
      [values.length, batch],
    );
    await db.query(
      "INSERT INTO data_migration_rows(organization_id,batch_id,row_number,action,status,normalized_values,duplicate_of,raw_values) SELECT $1,$2,ordinality,$3,'valid',value,$4,'{}'::jsonb FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY",
      [org, batch, action, target, JSON.stringify(values)],
    );
  }
  const row = (extra: Record<string, unknown> = {}) => ({
    name: "Ingredient",
    sku: "HIST-001",
    base_unit: "kg",
    ...extra,
  });
  const run = async (after = 0) =>
    (
      await db.query<{ result: Record<string, unknown> }>(
        "SELECT neo_run_stock_master_onboarding($1,$2) result",
        [batch, after],
      )
    ).rows[0]!.result;
  const items = async () =>
    (await db.query<Record<string, unknown>>("SELECT * FROM stock_items")).rows;
  it("imports and replays without duplicating the canonical item or audit", async () => {
    await stage([
      row({
        purchase_unit: "Boxes",
        purchase_to_base: 12,
        _resolved: {
          category,
          item_group: group,
          default_location: store,
          preferred_supplier: supplier,
        },
      }),
    ]);
    expect(await run()).toMatchObject({ imported: 1, failed: 0 });
    expect(await run()).toMatchObject({ imported: 1, failed: 0 });
    expect(await items()).toMatchObject([
      {
        sku: "HIST-001",
        purchase_unit: "box",
        purchase_to_base: "12",
        default_location_id: store,
        preferred_supplier_id: supplier,
      },
    ]);
    expect((await db.query("SELECT * FROM audit_logs")).rows).toHaveLength(1);
  });
  it.each(["NaN", "Infinity", 0, -1])(
    "rejects invalid conversion %s without item or audit",
    async (value) => {
      await stage([row({ purchase_to_base: value })]);
      expect(await run()).toMatchObject({ failed: 1, imported: 0 });
      expect(await items()).toHaveLength(0);
      expect((await db.query("SELECT * FROM audit_logs")).rows).toHaveLength(0);
    },
  );
  it.each([
    "bad-unit",
    "missing-factor",
    "bad-category",
    "bad-store",
    "bad-supplier",
  ])("rejects %s", async (kind) => {
    const extra =
      kind === "bad-unit"
        ? { base_unit: "invented" }
        : kind === "missing-factor"
          ? { purchase_unit: "box" }
          : kind === "bad-category"
            ? { _resolved: { category, item_group: id(99) } }
            : kind === "bad-store"
              ? { _resolved: { default_location: id(99) } }
              : { _resolved: { preferred_supplier: id(99) } };
    await stage([row(extra)]);
    expect(await run()).toMatchObject({ failed: 1, imported: 0 });
    expect(await items()).toHaveLength(0);
  });
  it("corrects failed source values, retries and freezes the successful receipt", async () => {
    await stage([row({ base_unit: "unknown" })]);
    await run();
    const r = (
      await db.query<{ id: string }>("SELECT id FROM data_migration_rows")
    ).rows[0]!;
    await db.query("SELECT neo_correct_onboarding_row($1,$2::jsonb)", [
      r.id,
      JSON.stringify(row({ _resolved: {} })),
    ]);
    expect(await run()).toMatchObject({ imported: 1, failed: 0 });
    await expect(
      db.query(
        "UPDATE data_migration_rows SET normalized_values='{}' WHERE id=$1",
        [r.id],
      ),
    ).rejects.toThrow(/immutable/);
  });
  it("updates a shared item without reassigning its property or historical SKU", async () => {
    await db.exec(
      `INSERT INTO stock_items(id,organization_id,name,sku,base_unit,purchase_unit,purchase_to_base) VALUES('${id(20)}','${org}','Existing','OLD-1','kg','kg',1)`,
    );
    await stage(
      [
        {
          name: "Existing",
          reorder_quantity: 7,
          _resolved: { preferred_supplier: supplier, default_location: store },
        },
      ],
      "update",
      id(20),
    );
    expect(await run()).toMatchObject({ imported: 1, failed: 0 });
    expect(await items()).toMatchObject([
      {
        branch_id: null,
        sku: "OLD-1",
        reorder_quantity: "7",
        preferred_supplier_id: supplier,
        default_location_id: store,
      },
    ]);
  });
  it.each(["code", "used-unit", "foreign-target"])(
    "protects %s during update",
    async (kind) => {
      await db.exec(
        `INSERT INTO stock_items(id,organization_id,branch_id,name,sku,base_unit) VALUES('${id(20)}','${org}',${kind === "foreign-target" ? `'${other}'` : "NULL"},'Existing','OLD-1','kg'); INSERT INTO stock_movements VALUES('${org}','${id(20)}')`,
      );
      await stage(
        [
          {
            name: "Existing",
            ...(kind === "code"
              ? { sku: "NEW-1" }
              : kind === "used-unit"
                ? { base_unit: "g" }
                : {}),
          },
        ],
        "update",
        id(20),
      );
      expect(await run()).toMatchObject({ imported: 0, failed: 1 });
      expect(await items()).toMatchObject([{ sku: "OLD-1", base_unit: "kg" }]);
    },
  );
  it("rejects a second upload of the exact existing code", async () => {
    await stage([row(), row({ name: "Other name" })]);
    expect(await run()).toMatchObject({ imported: 1, failed: 1 });
    expect(await items()).toHaveLength(1);
  });
  it("imports 1001 distinct codes in pages without retry duplicates", async () => {
    await stage(
      Array.from({ length: 1001 }, (_, i) =>
        row({ name: `Ingredient ${i}`, sku: `OLD-${i}` }),
      ),
    );
    for (let after = 0; after <= 1000; after += 100) await run(after);
    expect(await run()).toMatchObject({
      imported: 1001,
      remaining: 0,
      failed: 0,
    });
    expect(await items()).toHaveLength(1001);
  }, 30000);
  it("gives an exact unit code priority over another unit's label", async () => {
    await db.exec(`INSERT INTO uom_units VALUES('${org}','local-pack','kg')`);
    await stage([row()]);
    expect(await run()).toMatchObject({ imported: 1, failed: 0 });
    expect(await items()).toMatchObject([{ base_unit: "kg" }]);
  });
  it("rejects an ambiguous unit label instead of choosing a different stock unit", async () => {
    await db.exec(
      "INSERT INTO uom_units VALUES(null,'crate','Cases'),(null,'carton','Cases')",
    );
    await stage([row({ purchase_unit: "Cases", purchase_to_base: 12 })]);
    expect(await run()).toMatchObject({ imported: 0, failed: 1 });
  });
  it("rolls back item and audit if saving the staging receipt fails", async () => {
    await stage([row()]);
    await db.exec(`CREATE FUNCTION fail_master_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.status='imported' THEN RAISE EXCEPTION 'Receipt unavailable'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_master_receipt BEFORE UPDATE ON data_migration_rows FOR EACH ROW EXECUTE FUNCTION fail_master_receipt()`);
    try {
      expect(await run()).toMatchObject({ imported: 0, failed: 1 });
      expect(await items()).toHaveLength(0);
      expect((await db.query("SELECT * FROM audit_logs")).rows).toHaveLength(0);
    } finally {
      await db.exec(
        "DROP TRIGGER fail_master_receipt ON data_migration_rows; DROP FUNCTION fail_master_receipt()",
      );
    }
    expect(await run()).toMatchObject({ imported: 1, failed: 0 });
  });
  it("requires conversion 1 when purchase and base units are identical", async () => {
    await stage([row({ purchase_unit: "kg", purchase_to_base: 12 })]);
    expect(await run()).toMatchObject({ imported: 0, failed: 1 });
  });
  it("does not carry an old factor into a changed purchase unit", async () => {
    await db.exec(`INSERT INTO stock_items(id,organization_id,name,sku,base_unit,purchase_unit,purchase_to_base)
      VALUES('${id(20)}','${org}','Existing','OLD-1','kg','kg',1)`);
    await stage([{ name: "Existing", purchase_unit: "box" }], "update", id(20));
    expect(await run()).toMatchObject({ imported: 0, failed: 1 });
    expect(await items()).toMatchObject([{ purchase_unit: "kg", purchase_to_base: "1" }]);
  });
  it("enforces property and execution permissions", async () => {
    await stage([row()]);
    await db.exec("SELECT set_config('test.denied','true',false)");
    await expect(run()).rejects.toThrow(/permission/);
    await db.exec(
      `SELECT set_config('test.denied','false',false); UPDATE data_migration_batches SET branch_id='${other}'`,
    );
    await expect(run()).rejects.toThrow(/permission/);
    expect(
      (
        await db.query<{ allowed: boolean }>(
          "SELECT has_function_privilege('anon','neo_run_stock_master_onboarding(uuid,integer)','EXECUTE') allowed",
        )
      ).rows[0]!.allowed,
    ).toBe(false);
  });
});
