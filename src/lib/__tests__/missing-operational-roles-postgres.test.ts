import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(`supabase/migrations/${file}`, "utf8");
const migration = read("20261209173000_restore_missing_receiving_and_cashier_roles.sql");
const provision = read("20260820143019_9675c6ac-8c33-4f9c-a539-fdc6fd0c6b70.sql")
  .match(/CREATE OR REPLACE FUNCTION public\.neo_provision_modern_roles[\s\S]*?\$fn\$;/)?.[0];
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

it("restores only absent roles and includes Receiving Clerk in future workspace provisioning", async () => {
  expect(provision).toBeDefined();
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE organizations(id uuid PRIMARY KEY);
      CREATE TABLE branches(organization_id uuid, active boolean);
      CREATE TABLE neo_test_environments(test_org_id uuid);
      CREATE TABLE role_catalogue(role_key text, role_name text, department text, optional_role boolean,
        retired boolean, summary text, access_scope text, restricted_authority boolean, reports_to_key text,
        sort_order integer, updated_at timestamptz);
      CREATE TABLE role_template_versions(role_key text, version integer);
      CREATE TABLE departments(id uuid, organization_id uuid, name text, branch_id uuid, active boolean,
        department_status text, created_at timestamptz DEFAULT now());
      CREATE TABLE roles(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, name text,
        description text, is_system boolean, active boolean, access_scope text, normalized_role_key text,
        role_status text, catalogue_version integer, department_id uuid, approval_class text,
        managerial_scope text, position_level integer, migration_status text, template_key text,
        follows_template boolean, template_version integer, template_state text, reports_to_role_id uuid,
        UNIQUE(organization_id,name));
      CREATE TABLE user_roles(user_id uuid, role_id uuid);
      CREATE FUNCTION neo_norm_key(text) RETURNS text LANGUAGE sql AS $$ SELECT lower(trim($1)) $$;
      CREATE FUNCTION neo_resolve_role_template_key(text,text) RETURNS text LANGUAGE sql AS $$
        SELECT CASE WHEN $2='Legacy Teller' THEN 'cashier' ELSE $1 END $$;
      CREATE FUNCTION neo_internal_ctx() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION neo_access_cache_bump() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;
      INSERT INTO organizations VALUES ('${id(1)}'),('${id(2)}'),('${id(3)}'),('${id(4)}');
      INSERT INTO branches VALUES ('${id(1)}',true),('${id(2)}',true),('${id(3)}',true),('${id(4)}',false);
      INSERT INTO neo_test_environments VALUES ('${id(3)}');
      INSERT INTO role_catalogue VALUES
        ('receiving-clerk','Receiving Clerk','Inventory & Stores',true,false,'Counts deliveries','self',false,'storekeeper',1,now()),
        ('cashier','Cashier','Finance',false,false,'Collects payments','self',false,'finance-manager',2,now());
      INSERT INTO role_template_versions VALUES ('receiving-clerk',2),('cashier',3);
      INSERT INTO roles(id,organization_id,name,normalized_role_key,role_status,active) VALUES
        ('${id(15)}','${id(1)}','Storekeeper','storekeeper','active',true),
        ('${id(16)}','${id(2)}','Receiving Clerk','receiving-clerk','archived',false),
        ('${id(17)}','${id(2)}','Legacy Teller',NULL,'custom',true);
      INSERT INTO user_roles VALUES ('${id(19)}','${id(17)}');
      INSERT INTO departments(id,organization_id,name,active,department_status)
        VALUES ('${id(20)}','${id(1)}','Inventory & Stores',true,'active');
      ${provision}
    `);
    const assignments = (await db.query("SELECT * FROM user_roles")).rows;
    await db.exec(migration);
    await db.exec(migration);
    expect((await db.query("SELECT * FROM user_roles")).rows).toEqual(assignments);
    const backfilled = await db.query(
      "SELECT name, normalized_role_key, template_version, follows_template, department_id, reports_to_role_id FROM roles WHERE organization_id=$1 AND id<>$2 ORDER BY name",
      [id(1), id(15)],
    );
    expect(backfilled.rows).toEqual([
      { name: "Cashier", normalized_role_key: "cashier", template_version: 3, follows_template: true, department_id: null, reports_to_role_id: null },
      { name: "Receiving Clerk", normalized_role_key: "receiving-clerk", template_version: 2, follows_template: true, department_id: id(20), reports_to_role_id: id(15) },
    ]);
    expect((await db.query("SELECT name,active FROM roles WHERE organization_id<>$1 ORDER BY name", [id(1)])).rows)
      .toEqual([{ name: "Legacy Teller", active: true }, { name: "Receiving Clerk", active: false }]);

    await db.query("INSERT INTO organizations VALUES ($1)", [id(5)]);
    await db.query("SELECT neo_provision_modern_roles($1)", [id(5)]);
    expect((await db.query("SELECT normalized_role_key FROM roles WHERE organization_id=$1 ORDER BY normalized_role_key", [id(5)])).rows)
      .toEqual([{ normalized_role_key: "cashier" }, { normalized_role_key: "receiving-clerk" }]);
  } finally {
    await db.close();
  }
}, 30_000);
