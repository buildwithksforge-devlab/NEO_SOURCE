import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, it } from "vitest";

const org = "44000000-0000-4000-8000-000000000001";
const branch = "44000000-0000-4000-8000-000000000002";
const other = "44000000-0000-4000-8000-000000000003";
const actor = "44000000-0000-4000-8000-000000000004";
const migration = readFileSync("supabase/migrations/20261214180000_pos_stock_availability_single_pass.sql", "utf8");
let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${actor}'::uuid $$;
    CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${org}'::uuid $$;
    CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT $1='${branch}'::uuid $$;
    CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT current_setting('test.pos_access',true)='yes' $$;
    CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
    CREATE TABLE branches(id uuid,organization_id uuid);
    INSERT INTO branches VALUES('${branch}','${org}'),('${other}','${org}');
    CREATE FUNCTION neo_department_menu_stock(uuid,uuid,text,uuid DEFAULT NULL,numeric DEFAULT 1)
      RETURNS TABLE(menu_item_id uuid,available boolean,reason text)
      LANGUAGE sql STABLE AS $$
        SELECT '44000000-0000-4000-8000-000000000005'::uuid,true,'Available'::text
        UNION ALL
        SELECT '44000000-0000-4000-8000-000000000006'::uuid,false,'Out of stock at Bar Store'::text
      $$;
    CREATE FUNCTION neo_pos_department_menu_availability(uuid,text)
      RETURNS TABLE(menu_item_id uuid,available boolean,reason text)
      LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT NULL::uuid,false,NULL::text WHERE false $$;
    REVOKE ALL ON FUNCTION neo_pos_department_menu_availability(uuid,text) FROM PUBLIC,anon;
    GRANT EXECUTE ON FUNCTION neo_pos_department_menu_availability(uuid,text) TO authenticated;
  `);
  await db.exec(migration);
});

afterAll(async () => db?.close());

it("returns the canonical per-item stock result once and keeps the POS/property gate", async () => {
  await db.exec("SET test.pos_access='yes'");
  const rows = await db.query(
    "SELECT * FROM neo_pos_department_menu_availability($1,'bar') ORDER BY menu_item_id",
    [branch],
  );
  expect(rows.rows).toEqual([
    { menu_item_id: "44000000-0000-4000-8000-000000000005", available: true, reason: "Available" },
    { menu_item_id: "44000000-0000-4000-8000-000000000006", available: false, reason: "Out of stock at Bar Store" },
  ]);
  expect((await db.query("SELECT has_function_privilege('authenticated','neo_pos_department_menu_availability(uuid,text)','EXECUTE') AS staff, has_function_privilege('anon','neo_pos_department_menu_availability(uuid,text)','EXECUTE') AS guest")).rows)
    .toEqual([{ staff: true, guest: false }]);
  await expect(db.query("SELECT * FROM neo_pos_department_menu_availability($1,'bar')", [other]))
    .rejects.toMatchObject({ code: "42501" });
  await db.exec("SET test.pos_access='no'");
  await expect(db.query("SELECT * FROM neo_pos_department_menu_availability($1,'bar')", [branch]))
    .rejects.toMatchObject({ code: "42501" });
});

it("removes the per-menu loop and duplicate shortfall call from the installed reader", () => {
  const body = migration.slice(migration.indexOf("CREATE OR REPLACE FUNCTION"));
  expect(body).toContain("neo_department_menu_stock(org,_branch,_channel)");
  expect(body.match(/neo_department_menu_stock\(/g)).toHaveLength(1);
  expect(body).not.toContain("neo_pos_stock_shortfalls");
  expect(body).not.toMatch(/FOR\s+menu\s+IN/i);
});
