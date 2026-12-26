import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261215180000_owner_stock_correction_and_import_preflight.sql",
  "utf8",
).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
const org = "00000000-0000-4000-8000-000000000001";
const branch = "00000000-0000-4000-8000-000000000002";
const owner = "00000000-0000-4000-8000-000000000003";
const clerk = "00000000-0000-4000-8000-000000000004";
const location = "00000000-0000-4000-8000-000000000005";
const item = "00000000-0000-4000-8000-000000000006";
const batch = "00000000-0000-4000-8000-000000000007";
const attempt = "00000000-0000-4000-8000-000000000008";

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE anon;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('test.actor',true),'')::uuid $$;
    CREATE FUNCTION public.current_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${org}'::uuid $$;
    CREATE FUNCTION public.has_permission(text,text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
    CREATE FUNCTION public.neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT $1='${branch}'::uuid $$;
    CREATE FUNCTION public.inventory_convert_strict(numeric,text,text) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
      SELECT $1 * CASE WHEN lower($2) IN ('kg') AND lower($3) IN ('g') THEN 1000
                       WHEN lower($2) IN ('l','litre','litres','liter','liters') AND lower($3)='ml' THEN 1000
                       WHEN lower($2)=lower($3) THEN 1 ELSE NULL END
    $$;
    CREATE TYPE public.procurement_matching_policies AS (inventory_account_code text,cost_of_sales_account_code text);
    CREATE FUNCTION public.neo_matching_policy(uuid,uuid) RETURNS public.procurement_matching_policies
      LANGUAGE sql STABLE AS $$ SELECT ROW('1200','5100')::public.procurement_matching_policies $$;
    CREATE FUNCTION public.neo_finance_ensure_account(uuid,text,text,text,text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;
    CREATE FUNCTION public.neo_local_today(uuid) RETURNS date LANGUAGE sql STABLE AS $$ SELECT DATE '2026-12-15' $$;
    CREATE FUNCTION public.neo_fact_currency(uuid,uuid) RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'KES' $$;
    CREATE FUNCTION public.neo_gl_post(uuid,uuid,text,text,uuid,text,date,text,text,jsonb) RETURNS jsonb
      LANGUAGE sql AS $$ SELECT jsonb_build_object('journal_id','00000000-0000-4000-8000-000000000099') $$;
    CREATE TABLE public.organizations(id uuid PRIMARY KEY);
    CREATE TABLE public.branches(id uuid PRIMARY KEY);
    CREATE TABLE public.profiles(id uuid PRIMARY KEY);
    CREATE TABLE public.roles(id uuid PRIMARY KEY,organization_id uuid,name text,active boolean);
    CREATE TABLE public.user_roles(organization_id uuid,user_id uuid,role_id uuid);
    CREATE TABLE public.stock_locations(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,active boolean,name text);
    CREATE TABLE public.stock_items(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,name text,base_unit text,
      average_cost numeric,last_cost numeric,active boolean,track_batches boolean,track_expiry boolean);
    CREATE TABLE public.stock_levels(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,stock_item_id uuid,
      location_id uuid,quantity_on_hand numeric,opening_balance numeric DEFAULT 0,quantity_damaged numeric DEFAULT 0,
      quantity_expired numeric DEFAULT 0,last_movement_at timestamptz,UNIQUE(stock_item_id,location_id));
    CREATE TABLE public.stock_batches(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,stock_item_id uuid,
      location_id uuid,batch_number text,expiry_date date,quantity numeric,unit_cost numeric,status text DEFAULT 'active');
    CREATE TABLE public.stock_movements(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,
      stock_item_id uuid,location_id uuid,batch_id uuid,movement_type text,quantity numeric,unit text,unit_cost numeric,
      value numeric,balance_after numeric,reference_type text,reference_id uuid,reason text,idempotency_key text,
      performed_by uuid,UNIQUE(organization_id,idempotency_key));
    CREATE TABLE public.data_migration_batches(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,data_type text,
      reversed_at timestamptz,stage text,row_count integer);
    CREATE TABLE public.data_migration_rows(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,batch_id uuid,
      row_number integer,normalized_values jsonb,imported_at timestamptz,action text);
    CREATE TABLE public.audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,
      user_id uuid,user_name text,action text,module text,record_id text,previous_value jsonb,new_value jsonb,reason text,
      permission_used text,created_at timestamptz DEFAULT now());
    CREATE FUNCTION public.inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)
      RETURNS uuid LANGUAGE plpgsql AS $m$
      DECLARE v_id uuid; v_balance numeric;
      BEGIN
        INSERT INTO public.stock_levels(organization_id,stock_item_id,location_id,quantity_on_hand)
          VALUES('${org}',$1,$2,0) ON CONFLICT(stock_item_id,location_id) DO NOTHING;
        UPDATE public.stock_levels SET quantity_on_hand=quantity_on_hand+$3
          WHERE organization_id='${org}' AND stock_item_id=$1 AND location_id=$2 RETURNING quantity_on_hand INTO v_balance;
        INSERT INTO public.stock_movements(organization_id,branch_id,stock_item_id,location_id,movement_type,quantity,unit,unit_cost,value,balance_after,reference_type,reference_id,reason,idempotency_key,performed_by)
          VALUES('${org}','${branch}',$1,$2,$5,$3,$4,$6,$3*$6,v_balance,$7,$8,$9,$10,auth.uid()) RETURNING id INTO v_id;
        RETURN v_id;
      END $m$;
  `);
  await db.exec(migration);
  await db.exec(`
    INSERT INTO public.roles VALUES('${owner}','${org}','Owner',true),('${clerk}','${org}','Storekeeper',true);
    INSERT INTO public.user_roles VALUES('${org}','${owner}','${owner}');
    INSERT INTO public.organizations VALUES('${org}');
    INSERT INTO public.branches VALUES('${branch}');
    INSERT INTO public.profiles VALUES('${owner}');
    INSERT INTO public.stock_locations VALUES('${location}','${org}','${branch}',true,'Main Store');
    INSERT INTO public.stock_items VALUES('${item}','${org}','${branch}','Test rice','kg',2,2,true,false,false);
    INSERT INTO public.stock_levels(organization_id,stock_item_id,location_id,quantity_on_hand,opening_balance)
      VALUES('${org}','${item}','${location}',5,5);
    INSERT INTO public.data_migration_batches VALUES('${batch}','${org}','${branch}','opening_stock',NULL,'ready',1);
    INSERT INTO public.data_migration_rows(organization_id,batch_id,row_number,normalized_values,action)
      VALUES('${org}','${batch}',1,'{"quantity":"1","unit":"kg","unit_cost":"2","_resolved":{"stock_item":"${item}","store":"${location}"}}','create');
    SELECT set_config('test.actor','${owner}',false);
  `);
  return db;
}

describe("server-side opening-stock validation and Owner correction SQL", () => {
  it("preflights active item/store, strict units, opening balance and lot evidence without writes", async () => {
    const db = await setup();
    const { rows } = await db.query("SELECT public.neo_inventory_import_preflight($1) AS result", [batch]);
    const firstRows = rows as Record<string, unknown>[];
    expect(firstRows[0]?.["result"]).toMatchObject({ ok: true, checked: 1, blocker_count: 0, read_only: true });
    await db.exec(`UPDATE public.stock_levels SET quantity_on_hand=6 WHERE stock_item_id='${item}' AND location_id='${location}'`);
    const changed = await db.query("SELECT public.neo_inventory_import_preflight($1) AS result", [batch]);
    const changedRows = changed.rows as Record<string, unknown>[];
    expect((changedRows[0]?.["result"] as { blockers: { message: string }[] }).blockers[0]?.message)
      .toContain("Live balance differs from opening baseline");
    const levels = await db.query("SELECT quantity_on_hand FROM public.stock_levels WHERE stock_item_id=$1", [item]);
    expect(Number((levels.rows as Record<string, unknown>[])[0]?.["quantity_on_hand"])).toBe(6);
    await db.close();
  });

  it("posts exact Owner count as a replay-safe movement and balanced journal, and denies non-Owner", async () => {
    const db = await setup();
    const corrected = await db.query("SELECT public.neo_owner_stock_correct($1,$2,7,'kg','Verified shelf count after recount',$3) AS result", [location,item,attempt]);
    const correctedRows = corrected.rows as Record<string, unknown>[];
    expect(correctedRows[0]?.["result"]).toMatchObject({ok:true,before_quantity:5,counted_quantity:7,delta:2,unit:"kg",value:4,
      journal_id:"00000000-0000-4000-8000-000000000099"});
    const replay = await db.query("SELECT public.neo_owner_stock_correct($1,$2,7,'kg','Verified shelf count after recount',$3) AS result", [location,item,attempt]);
    expect((replay.rows as Record<string, unknown>[])[0]?.["result"]).toMatchObject({ok:true,replayed:true});
    const balance = await db.query("SELECT quantity_on_hand FROM public.stock_levels WHERE stock_item_id=$1", [item]);
    expect(Number((balance.rows as Record<string, unknown>[])[0]?.["quantity_on_hand"])).toBe(7);
    const audit = await db.query("SELECT count(*)::int AS n FROM public.audit_logs WHERE action='inventory.owner_stock_corrected'");
    expect(Number((audit.rows as Record<string, unknown>[])[0]?.["n"])).toBe(1);
    await db.exec(`SELECT set_config('test.actor','${clerk}',false)`);
    await expect(db.query("SELECT public.neo_owner_stock_correct($1,$2,8,'kg','Unauthorized test count',$3)", [location,item,"00000000-0000-4000-8000-000000000010"]))
      .rejects.toThrow("restricted to the Owner role");
    await db.close();
  });
});
