import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

describe("canonical property replenishment", () => {
  const db = new PGlite();

  const org = "00000000-0000-0000-0000-000000007001";
  const foreignOrg = "00000000-0000-0000-0000-000000007002";
  const branch = "00000000-0000-0000-0000-000000007003";
  const other = "00000000-0000-0000-0000-000000007004";
  const item = "00000000-0000-0000-0000-000000007005";
  const main = "00000000-0000-0000-0000-000000007006";
  const foreignStore = "00000000-0000-0000-0000-000000007007";

  beforeAll(async () => {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;

      CREATE TABLE public.branches (
        id uuid PRIMARY KEY,
        organization_id uuid
      );

      CREATE TABLE public.stock_items (
        id uuid PRIMARY KEY,
        organization_id uuid,
        branch_id uuid,
        name text,
        base_unit text,
        active boolean,
        min_level numeric,
        reorder_point numeric,
        par_level numeric,
        max_level numeric,
        reorder_quantity numeric,
        average_cost numeric,
        preferred_supplier_id uuid
      );

      CREATE TABLE public.stock_locations (
        id uuid PRIMARY KEY,
        organization_id uuid,
        branch_id uuid,
        active boolean,
        is_main boolean DEFAULT false
      );

      CREATE TABLE public.stock_levels (
        organization_id uuid,
        stock_item_id uuid,
        location_id uuid,
        quantity_on_hand numeric,
        quantity_reserved numeric DEFAULT 0
      );

      CREATE TABLE public.stock_branch_thresholds (
        organization_id uuid,
        branch_id uuid,
        stock_item_id uuid,
        min_level numeric,
        reorder_point numeric,
        par_level numeric,
        max_level numeric,
        reorder_quantity numeric
      );

      CREATE TABLE public.suppliers (
        id uuid PRIMARY KEY,
        organization_id uuid,
        name text
      );
      CREATE TABLE public.stock_location_thresholds (
        organization_id uuid,branch_id uuid,location_id uuid,stock_item_id uuid,
        min_level numeric,reorder_point numeric,par_level numeric,max_level numeric,reorder_quantity numeric,
        minimum_order_quantity numeric,pack_size numeric
      );

      CREATE TABLE public.stock_replenishment_recommendations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid,
        branch_id uuid,
        stock_item_id uuid,
        on_hand numeric,
        threshold numeric,
        recommended_quantity numeric,
        source text,
        source_record_id uuid,
        status text DEFAULT 'recommended',
        updated_at timestamptz DEFAULT now()
      );

      CREATE UNIQUE INDEX recommendation_active
      ON public.stock_replenishment_recommendations (
        organization_id,
        stock_item_id,
        (coalesce(
          branch_id,
          '00000000-0000-0000-0000-000000000000'::uuid
        ))
      )
      WHERE status='recommended';

      CREATE FUNCTION public.current_org_id()
      RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT '${org}'::uuid $$;

      CREATE FUNCTION public.current_branch_ids()
      RETURNS uuid[] LANGUAGE sql STABLE AS
      $$ SELECT ARRAY['${branch}'::uuid] $$;

      CREATE FUNCTION public.neo_branch_in_scope(uuid)
      RETURNS boolean LANGUAGE sql STABLE AS
      $$ SELECT $1='${branch}'::uuid $$;

      CREATE FUNCTION public.can_read_stock()
      RETURNS boolean LANGUAGE sql STABLE AS
      $$ SELECT true $$;

      CREATE FUNCTION public.has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION public.is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE TABLE purchase_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,branch_id uuid,
        source_reference text,status text,created_at timestamptz DEFAULT now(),
        request_number text,title text,justification text,source text,priority text,requested_by uuid
      );
      CREATE TABLE purchase_request_lines (
        organization_id uuid,request_id uuid,stock_item_id uuid,description text,
        quantity numeric,unit text,estimated_unit_price numeric
      );
      CREATE TABLE purchase_orders (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,
        request_id uuid,status text,deliver_to_location_id uuid
      );
      CREATE TABLE purchase_order_lines (
        organization_id uuid,order_id uuid,stock_item_id uuid,quantity numeric,
        received_quantity numeric DEFAULT 0,cancelled_quantity numeric DEFAULT 0,unit text
      );
      CREATE TABLE uom_units(organization_id uuid,code text,base_code text,factor_to_base numeric);
      INSERT INTO uom_units VALUES(NULL,'kg','kg',1),(NULL,'g','kg',0.001);

      INSERT INTO public.branches VALUES
        ('${branch}','${org}'),
        ('${other}','${foreignOrg}');

      INSERT INTO public.stock_items VALUES (
        '${item}','${org}',NULL,'Sugar','kg',true,
        5,10,30,40,0,100,NULL
      );

      INSERT INTO public.stock_locations(id,organization_id,branch_id,active) VALUES
        ('${main}','${org}','${branch}',true),
        ('${foreignStore}','${foreignOrg}','${other}',true);

      INSERT INTO public.stock_levels(organization_id,stock_item_id,location_id,quantity_on_hand) VALUES
        ('${org}','${item}','${main}',8),
        ('${foreignOrg}','${item}','${foreignStore}',500);

      INSERT INTO public.stock_branch_thresholds VALUES (
        '${org}','${branch}','${item}',5,12,25,30,15
      );
    `);

    await db.exec(readFileSync(
      "supabase/migrations/20260829015934_3f452398-9982-4ea6-85d3-cd2b15071132.sql","utf8",
    ).match(/CREATE OR REPLACE FUNCTION public\.inventory_convert_strict\([\s\S]*?END;\s*\$\$;/)![0]);
    await db.exec(readFileSync(
      "supabase/migrations/20260829030119_8aba2a3d-a14a-41b5-8035-55e6d0203dcb.sql","utf8",
    ));
    await db.exec(readFileSync(
      "supabase/migrations/20261130100000_canonical_property_replenishment.sql",
      "utf8"
    ));
  },60000);

  afterAll(async () => {
    await db.close();
  });

  async function position() {
    const result = await db.query<{
      on_hand:number;
      suggested:number;
      maximum:number;
    }>(`
      SELECT
        on_hand::float8 AS on_hand,
        suggested_quantity::float8 AS suggested,
        max_level::float8 AS maximum
      FROM public.neo_property_replenishment_position(
        $1,$2,$3
      )
    `,[org,branch,item]);

    return result.rows[0];
  }

  it("uses only authorized property stock and imported thresholds", async () => {
    expect(await position()).toEqual({
      on_hand:8,
      suggested:15,
      maximum:30
    });
  });

  it("excludes a foreign property", async () => {
    const result = await db.query(`
      SELECT *
      FROM public.neo_property_reorder_suggestions($1)
    `,[other]);

    expect(result.rows).toEqual([]);
  });

  it("preserves legacy and extended dashboard quantity parity", async () => {
    const legacy = await db.query<{
      quantity:number;
    }>(`
      SELECT suggested_quantity::float8 AS quantity
      FROM public.inventory_reorder_suggestions()
    `);

    const extended = await db.query<{
      quantity:number;
    }>(`
      SELECT suggested_quantity::float8 AS quantity
      FROM public.neo_property_reorder_suggestions($1)
    `,[branch]);

    expect(legacy.rows).toEqual([{quantity:15}]);
    expect(extended.rows).toEqual(legacy.rows);
  });

  it("uses the identical calculation for automatic recommendations", async () => {
    await db.query(`
      SELECT public.neo_evaluate_low_stock(
        $1,$2,$3,'acceptance',NULL
      )
    `,[org,branch,item]);

    const result = await db.query<{
      quantity:number;
    }>(`
      SELECT recommended_quantity::float8 AS quantity
      FROM public.stock_replenishment_recommendations
      WHERE status='recommended'
    `);

    expect(result.rows).toEqual([{quantity:15}]);
  });

  it("caps a fixed recommendation at the maximum level", async () => {
    await db.exec("BEGIN");

    try {
      await db.exec(`
        UPDATE public.stock_branch_thresholds
        SET reorder_quantity=100
      `);

      expect(await position()).toEqual({
        on_hand:8,
        suggested:22,
        maximum:30
      });
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("falls back to catalogue thresholds when property settings are absent", async () => {
    await db.exec("BEGIN");

    try {
      await db.exec(`
        DELETE FROM public.stock_branch_thresholds
      `);

      expect(await position()).toEqual({
        on_hand:8,
        suggested:22,
        maximum:40
      });
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("does not recommend replenishment above the reorder point", async () => {
    await db.exec("BEGIN");

    try {
      await db.query(`
        UPDATE public.stock_levels
        SET quantity_on_hand=20
        WHERE location_id=$1
      `,[main]);

      expect(await position()).toEqual({
        on_hand:20,
        suggested:0,
        maximum:30
      });
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("keeps internal calculation unavailable to ordinary callers", async () => {
    const result = await db.query<{
      allowed:boolean;
    }>(`
      SELECT has_function_privilege(
        'authenticated',
        'public.neo_property_replenishment_position(uuid,uuid,uuid)',
        'EXECUTE'
      ) AS allowed
    `);

    expect(result.rows[0]?.allowed).toBe(false);
  });

  it("uses store thresholds with property fallback and pack rounding", async () => {
    await db.exec("BEGIN");
    try {
      await db.query("INSERT INTO stock_location_thresholds VALUES($1,$2,$3,$4,2,9,18,30,0,5,4)",
        [org,branch,main,item]);
      const result = await db.query<{quantity:number;policy:string}>(
        "SELECT suggested_quantity::float8 quantity,replenishment_policy policy FROM neo_location_reorder_suggestions($1,$2)",
        [branch,main],
      );
      expect(result.rows).toEqual([{quantity:12,policy:"internal-requisition"}]);
      expect((await position())?.suggested).toBe(15);
      await db.query("UPDATE stock_locations SET is_main=true WHERE id=$1",[main]);
      expect((await db.query<{policy:string}>(
        "SELECT replenishment_policy policy FROM neo_location_reorder_suggestions($1,$2)",[branch,main],
      )).rows[0]?.policy).toBe("purchase-request");
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("keeps two authorized properties in the same organization independent", async () => {
    await db.exec("BEGIN");
    try {
      await db.exec(`CREATE OR REPLACE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean
        LANGUAGE sql STABLE AS $$ SELECT true $$`);
      await db.query("UPDATE branches SET organization_id=$1 WHERE id=$2",[org,other]);
      await db.query("UPDATE stock_locations SET organization_id=$1 WHERE id=$2",[org,foreignStore]);
      await db.query("UPDATE stock_levels SET organization_id=$1 WHERE location_id=$2",[org,foreignStore]);
      await db.query(
        "INSERT INTO stock_branch_thresholds VALUES($1,$2,$3,5,10,50,60,0)",[org,other,item],
      );
      expect((await db.query("SELECT * FROM neo_property_reorder_suggestions($1)",[other])).rows).toEqual([]);
      expect((await position())?.on_hand).toBe(8);
      expect((await position())?.suggested).toBe(15);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it.each(["archived","inactive-store","denied-read"])("handles %s without leaking a recommendation", async (scenario) => {
    await db.exec("BEGIN");
    try {
      if (scenario === "archived") await db.exec("UPDATE stock_items SET active=false");
      if (scenario === "inactive-store") {
        await db.query("UPDATE stock_locations SET active=false WHERE id=$1",[main]);
        expect((await position())?.on_hand).toBe(0);
      }
      if (scenario === "denied-read") {
        await db.exec("CREATE OR REPLACE FUNCTION can_read_stock() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$");
      }
      const result = (await db.query("SELECT * FROM neo_property_reorder_suggestions($1)",[branch])).rows;
      expect(result).toHaveLength(scenario === "inactive-store" ? 1 : 0);
      if (scenario === "denied-read") {
        expect((await db.query("SELECT * FROM inventory_reorder_suggestions()")).rows).toEqual([]);
      }
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("validates request quantity and preserves duplicate request identity", async () => {
    await db.exec("BEGIN");
    try {
    await db.exec("SAVEPOINT invalid_quantity");
    await expect(db.query(
      "SELECT neo_purchase_request_from_reorder($1,$2,99,'kg')",[item,branch],
    )).rejects.toThrow(/Stock position changed/);
    await db.exec("ROLLBACK TO SAVEPOINT invalid_quantity");
    await expect(db.query(
      "SELECT neo_purchase_request_from_reorder($1,$2,15,'box')",[item,branch],
    )).rejects.toThrow(/item or unit/);
    await db.exec("ROLLBACK TO SAVEPOINT invalid_quantity");
    const first = (await db.query<{result: {request_id:string}}>(
      "SELECT neo_purchase_request_from_reorder($1,$2,15,'kg') result",[item,branch],
    )).rows[0]!.result;
    const second = (await db.query<{result: {request_id:string;duplicate:boolean}}>(
      "SELECT neo_purchase_request_from_reorder($1,$2,15,'kg') result",[item,branch],
    )).rows[0]!.result;
    expect(second).toMatchObject({request_id:first.request_id,duplicate:true});
    expect((await db.query("SELECT * FROM purchase_request_lines")).rows).toHaveLength(1);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("counts reservations and partially received orders in base units without duplicating their request", async () => {
    await db.exec("BEGIN");
    try {
      await db.query("UPDATE stock_levels SET quantity_reserved=2 WHERE location_id=$1",[main]);
      const request = (await db.query<{id:string}>(
        "INSERT INTO purchase_requests(organization_id,branch_id,status) VALUES($1,$2,'approved') RETURNING id",
        [org,branch],
      )).rows[0]!.id;
      await db.query("INSERT INTO purchase_request_lines(organization_id,request_id,stock_item_id,quantity,unit) VALUES($1,$2,$3,10,'kg')",
        [org,request,item]);
      const order = (await db.query<{id:string}>(
        "INSERT INTO purchase_orders(organization_id,branch_id,request_id,status,deliver_to_location_id) "+
        "VALUES($1,$2,$3,'partially-received',$4) RETURNING id",[org,branch,request,main],
      )).rows[0]!.id;
      await db.query("INSERT INTO purchase_order_lines VALUES($1,$2,$3,10000,7000,1000,'g')",
        [org,order,item]);
      expect((await db.query(
        "SELECT reserved::float8,confirmed_incoming::float8,proposed_incoming::float8 "+
        "FROM neo_replenishment_commitments($1,$2,$3,NULL)",[org,branch,item],
      )).rows).toEqual([{reserved:2,confirmed_incoming:2,proposed_incoming:0}]);
      await db.query("UPDATE purchase_orders SET status='cancelled' WHERE id=$1",[order]);
      expect((await position())?.suggested).toBe(0);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it.each(["-1","NaN","Infinity","-Infinity"])("rejects invalid threshold %s", async (value) => {
    await db.exec("BEGIN");
    try {
      await db.query("UPDATE stock_branch_thresholds SET par_level=$1::numeric",[value]);
      await expect(position()).rejects.toThrow(/Invalid replenishment configuration/);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("reports negative physical stock as a reconciliation exception", async () => {
    await db.exec("BEGIN");
    try {
      await db.query("UPDATE stock_levels SET quantity_on_hand=-1 WHERE location_id=$1",[main]);
      await expect(position()).rejects.toThrow(/Inventory quantity requires reconciliation/);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("respects explicit zero and dismisses the earlier active recommendation", async () => {
    await db.exec("BEGIN");
    try {
      await db.exec("UPDATE stock_branch_thresholds SET reorder_point=0");
      expect((await position())?.suggested).toBe(0);
      await db.query("SELECT neo_evaluate_low_stock($1,$2,$3,'test',NULL)",[org,branch,item]);
      expect((await db.query("SELECT id FROM stock_replenishment_recommendations WHERE status='recommended'")).rows)
        .toHaveLength(0);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("runs the public dashboard as authenticated and denies anon", async () => {
    await db.exec("SET ROLE authenticated");
    try {
      expect((await db.query("SELECT * FROM neo_property_reorder_suggestions($1)",[branch])).rows).toHaveLength(1);
      await expect(db.query("SELECT * FROM neo_property_replenishment_position($1,$2,$3)",[org,branch,item]))
        .rejects.toThrow(/permission denied/);
    } finally {
      await db.exec("RESET ROLE");
    }
    await db.exec("SET ROLE anon");
    try {
      await expect(db.query("SELECT * FROM neo_property_reorder_suggestions($1)",[branch]))
        .rejects.toThrow(/permission denied/);
    } finally {
      await db.exec("RESET ROLE");
    }
  });
});
