import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps primary and additional duties selectable and validates the same recipient on save", async () => {
  const db = new PGlite();
  const read = (name: string) => readFileSync(`supabase/migrations/${name}.sql`, "utf8");
  const id = (name: string) => `md5('${name}')::uuid`;
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT ${id("hotel-group")} $$;
      CREATE FUNCTION neo_department_catalogue_key(text) RETURNS text LANGUAGE sql AS $$ SELECT lower($1) $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS
        $$ SELECT coalesce($1 IN (${id("east")},${id("west")}), false) $$;
      CREATE TABLE profiles(id uuid, organization_id uuid, department_id uuid, branch_id uuid, full_name text,
        staff_id text, job_title text, account_status text, employment_status text);
      CREATE TABLE employees(profile_id uuid, organization_id uuid, department_id uuid, branch_id uuid,
        job_title text, employment_status text, system_access_status text, id uuid DEFAULT gen_random_uuid(), updated_at timestamptz);
      CREATE TABLE roles(id uuid, organization_id uuid, department_id uuid, name text, active boolean, role_status text);
      CREATE TABLE user_roles(user_id uuid, role_id uuid, organization_id uuid);
      CREATE TABLE branches(id uuid, name text);
      CREATE TABLE departments(id uuid, organization_id uuid, name text, catalogue_key text, branch_id uuid,
        active boolean, department_status text);
      CREATE TABLE neo_staff_duties(id uuid, user_id uuid, organization_id uuid, role_id uuid,
        branch_id uuid, department_id uuid, job_title text, duty_status text);
      CREATE FUNCTION neo_staff_duty_scope(uuid,uuid,uuid) RETURNS jsonb LANGUAGE sql STABLE AS
        $$ SELECT '{}'::jsonb FROM neo_staff_duties WHERE user_id=$1 AND organization_id=$2 AND id=$3
           AND duty_status='available' $$;
      INSERT INTO branches VALUES (${id("east")},'East'),(${id("west")},'West');
      INSERT INTO departments VALUES
        (${id("receiving")},current_org_id(),'Receiving','receiving',${id("east")},true,'active'),
        (${id("kitchen")},current_org_id(),'Kitchen','kitchen',${id("west")},true,'active');
      INSERT INTO roles VALUES
        (${id("clerk")},current_org_id(),${id("receiving")},'Clerk',true,'active'),
        (${id("chef")},current_org_id(),${id("kitchen")},'Chef',true,'active');
      INSERT INTO profiles VALUES
        (${id("worker")},current_org_id(),${id("receiving")},${id("east")},'Example Worker','TEST-01','Clerk','active','active');
      INSERT INTO employees(profile_id,organization_id,department_id,branch_id,job_title,employment_status,system_access_status)
      VALUES (${id("worker")},current_org_id(),${id("receiving")},${id("east")},'Clerk','active','active');
      INSERT INTO user_roles VALUES (${id("worker")},${id("clerk")},current_org_id());
      INSERT INTO neo_staff_duties VALUES
        (${id("duty")},${id("worker")},current_org_id(),${id("chef")},${id("west")},${id("kitchen")},'Chef','available');
    `);
    const picker = read("20261120080000_scope_guest_operations_property");
    const start = picker.indexOf("CREATE OR REPLACE FUNCTION public.neo_scoped_workers(");
    await db.exec(picker.slice(start, picker.indexOf("$function$;", start) + "$function$;".length));
    await db.exec(read("20260831151148_b73c3473-4717-4a0b-8f82-b73b6e6a7b00"));
    await db.exec(`
      REVOKE ALL ON FUNCTION neo_scoped_workers(uuid,uuid,text) FROM PUBLIC, anon;
      GRANT EXECUTE ON FUNCTION neo_scoped_workers(uuid,uuid,text) TO authenticated;
    `);
    const migration = read("20261214111000_shared_worker_selectors_additional_duties");
    if (process.env["NEO_VERIFY_DUTY_RELEASE_SQL"] === "1") {
      const rehearsal = readFileSync(".wrangler/neo-shared-worker-duties-corrected-rehearsal.sql", "utf8");
      expect((await db.exec(rehearsal)).at(-1)?.rows).toEqual([{ rehearsal_passed: true }]);
      expect((await db.query("SELECT to_regprocedure('neo_worker_available_duties(uuid,uuid)') AS helper")).rows)
        .toEqual([{ helper: null }]);
      const installer = readFileSync(".wrangler/neo-shared-worker-duties-corrected-install.sql", "utf8");
      expect((await db.exec(installer)).at(-1)?.rows).toEqual([{ release_installed: true }]);
    }
    await db.exec(migration);
    await db.exec(migration);
    const options = (property: string, dept: string) => db.query(
      `SELECT job_title FROM neo_scoped_workers(${id(property)}, ${id(dept)}, NULL)`,
    );
    const validate = (property: string, dept: string) => db.query(
      `SELECT neo_assert_worker_scope(${id("worker")}, ${id(property)}, '${dept}') = ${id("worker")} AS allowed`,
    );
    expect((await options("east", "receiving")).rows).toEqual([{ job_title: "Clerk" }]);
    expect((await options("west", "kitchen")).rows).toEqual([{ job_title: "Chef" }]);
    expect((await options("east", "kitchen")).rows).toEqual([]);
    expect((await db.query("SELECT count(*)::int AS workers FROM neo_scoped_workers()")).rows).toEqual([{ workers: 1 }]);
    expect((await validate("east", "receiving")).rows).toEqual([{ allowed: true }]);
    expect((await validate("west", "kitchen")).rows).toEqual([{ allowed: true }]);
    await expect(validate("west", "receiving")).rejects.toThrow(/another property/);
    await db.exec("UPDATE neo_staff_duties SET duty_status = 'unavailable'");
    expect((await options("west", "kitchen")).rows).toEqual([]);
    await expect(validate("west", "kitchen")).rejects.toThrow(/another property/);
  } finally {
    await db.close();
  }
}, 30_000);
