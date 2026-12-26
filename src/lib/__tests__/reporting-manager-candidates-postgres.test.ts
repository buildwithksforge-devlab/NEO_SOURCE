import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const migration = readFileSync("supabase/migrations/20261212123000_offer_operations_reporting_manager.sql", "utf8");

it("keeps the department manager first and adds only an eligible Operations Manager", async () => {
  const db = new PGlite();
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const [org, branch, dept, role, manager, ops, other] = [1, 2, 3, 4, 5, 6, 7].map(id);

  try {
    await db.exec(`
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION has_permission(text,text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT coalesce(current_setting('test.users_admin', true),'on') = 'on' $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${branch}'::uuid $$;
      CREATE TABLE profiles (id uuid, organization_id uuid);
      CREATE TABLE departments (id uuid, organization_id uuid, branch_id uuid);
      CREATE TABLE roles (id uuid, organization_id uuid);
      INSERT INTO departments VALUES ('${dept}','${org}','${branch}');
      INSERT INTO roles VALUES ('${role}','${org}');
      CREATE FUNCTION neo_role_reporting_meta(uuid[]) RETURNS TABLE(worker_level integer) LANGUAGE sql AS $$ SELECT 2 $$;
      CREATE TYPE candidate AS (profile_id uuid, full_name text, staff_id text, job_title text, role_key text,
        role_name text, branch_id uuid, department_id uuid, management_level integer, property_match text);
      CREATE TABLE candidates OF candidate;
      INSERT INTO candidates VALUES
        ('${manager}','Kitchen Lead',null,null,'hot-kitchen-supervisor',null,'${branch}','${dept}',3,'property'),
        ('${ops}','Operations Lead',null,null,'operations-manager',null,'${branch}',null,4,'property'),
        ('${other}','Other Property',null,null,'operations-manager',null,'${other}',null,4,'wider');
      CREATE FUNCTION neo_reporting_candidate_rows(uuid,uuid,uuid,uuid[]) RETURNS SETOF candidate LANGUAGE sql AS $$
        SELECT * FROM candidates WHERE role_key='hot-kitchen-supervisor' $$;
      CREATE FUNCTION neo_reporting_candidate_rows_for(uuid,uuid,uuid,text[],integer) RETURNS SETOF candidate LANGUAGE sql AS $$
        SELECT * FROM candidates WHERE role_key=ANY($4) AND management_level >= $5 $$;
    `);
    await db.exec(migration);
    const lookup = (property = branch) => db.query(
      "SELECT profile_id FROM neo_reporting_candidates(NULL,$1,$2,NULL,ARRAY[$3]::uuid[])", [property, dept, role],
    );
    expect((await lookup()).rows).toEqual([{ profile_id: manager }, { profile_id: ops }]);
    await db.query("DELETE FROM candidates WHERE profile_id=$1", [manager]);
    expect((await lookup()).rows).toEqual([{ profile_id: ops }]);
    await expect(lookup(other)).rejects.toThrow(/outside your scope/);
    await db.exec("SET test.users_admin = 'off'");
    await expect(lookup()).rejects.toThrow(/Not permitted/);
  } finally {
    await db.close();
  }
}, 30_000);
