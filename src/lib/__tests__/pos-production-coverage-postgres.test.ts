import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runWorkflowBurst, workflowBurstEnabled, workflowBurstTimeoutMs } from "./fixtures/workflow-burst";

it("reports the sold line's active ticket and retains captured station requirements when present", async () => {
  const db = new PGlite();
  const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const [org, branch, order, item, bar, kitchen, actor, original, cancelled] =
    Array.from({ length: 9 }, (_, index) => id(index + 1));
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${actor}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION current_access_scope() RETURNS text LANGUAGE sql AS $$ SELECT 'self'::text $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${branch}'::uuid $$;
      CREATE FUNCTION in_my_scope(uuid,uuid,uuid,uuid,uuid,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $5=auth.uid() $$;
      CREATE FUNCTION is_shared_with_me(text,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE TABLE pos_orders(id uuid,organization_id uuid,branch_id uuid,department_id uuid,station_id uuid,waiter_id uuid,created_by uuid);
      CREATE TABLE pos_order_items(id uuid,organization_id uuid,order_id uuid,item_name text,held boolean,status text,station_id uuid,created_at timestamptz);
      CREATE TABLE pos_void_requests(organization_id uuid,order_id uuid,order_item_id uuid,status text);
      CREATE TABLE station_ticket_items(id uuid,ticket_id uuid,organization_id uuid,order_item_id uuid,status text,remake_of_id uuid,
        accepted_at timestamptz,started_at timestamptz,ready_at timestamptz,collected_at timestamptz,served_at timestamptz);
      CREATE TABLE station_tickets(id uuid,organization_id uuid,branch_id uuid,order_id uuid,station_id uuid,status text);
      CREATE TABLE operational_stations(id uuid,organization_id uuid,branch_id uuid,name text);
      INSERT INTO pos_orders VALUES ('${order}','${org}','${branch}',null,'${bar}','${actor}','${actor}');
      INSERT INTO pos_order_items VALUES ('${item}','${org}','${order}','TEST drink',false,'sent','${bar}',now());
      INSERT INTO operational_stations VALUES ('${bar}','${org}','${branch}','TEST Bar');
      INSERT INTO station_tickets VALUES
        ('${original}','${org}','${branch}','${order}','${bar}','served'),
        ('${cancelled}','${org}','${branch}','${order}','${bar}','cancelled');
      INSERT INTO station_ticket_items (id,ticket_id,organization_id,order_item_id,status) VALUES
        ('${id(11)}','${original}','${org}','${item}','served'),
        ('${id(12)}','${cancelled}','${org}','${item}','ready');
    `);
    const migration = readFileSync("supabase/migrations/20261212100000_restore_pos_production_coverage.sql", "utf8");
    await db.exec(migration);
    await db.exec(migration);
    const read = () => db.query("SELECT neo_order_production_coverage($1) AS coverage", [order]);
    expect((await read()).rows).toMatchObject([{ coverage: { items: [{
      order_item_id: item, required_station_ids: [bar],
      production_tasks: [{ station_name: "TEST Bar", status: "served", ticket_id: original }],
    }] } }]);
    await db.exec(`
      CREATE TABLE neo_pos_production_requirements(organization_id uuid,branch_id uuid,order_id uuid,order_item_id uuid,station_id uuid);
      INSERT INTO neo_pos_production_requirements VALUES
        ('${org}','${branch}','${order}','${item}','${bar}'), ('${org}','${branch}','${order}','${item}','${kitchen}');
    `);
    expect((await read()).rows).toMatchObject([{ coverage: { items: [{
      required_station_ids: expect.arrayContaining([bar, kitchen]),
    }] } }]);
    if (workflowBurstEnabled) {
      await runWorkflowBurst("POS station-coverage read", async () => {
        expect((await read()).rows).toMatchObject([{ coverage: { items: [{
          required_station_ids: expect.arrayContaining([bar, kitchen]),
          production_tasks: [{ station_name: "TEST Bar", status: "served", ticket_id: original }],
        }] } }]);
      });
    }
    await db.query("UPDATE pos_orders SET waiter_id = NULL");
    await expect(read()).rejects.toThrow("outside authorised access");
    await db.exec("SET ROLE anon");
    await expect(read()).rejects.toThrow("permission denied");
  } finally {
    await db.close();
  }
}, workflowBurstEnabled ? workflowBurstTimeoutMs : 60_000);
