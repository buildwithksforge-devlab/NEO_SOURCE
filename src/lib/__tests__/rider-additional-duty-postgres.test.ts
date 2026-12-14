import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("enrols a Receiving Clerk with an active Rider duty at the duty's property", async () => {
  const db = new PGlite();
  const read = (name: string) => readFileSync(`supabase/migrations/${name}.sql`, "utf8");
  const id = (name: string) => `md5('${name}')::uuid`;
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT coalesce(nullif(current_setting('test.actor', true), '')::uuid, ${id("manager")}) $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT ${id("org")} $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql STABLE AS
        $$ SELECT auth.uid() = ${id("manager")} AND $2 = 'riders.manage' $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql STABLE AS
        $$ SELECT coalesce($1 IN (${id("receiving")}, ${id("delivery")}), false) $$;
      CREATE TABLE profiles(id uuid, organization_id uuid, account_type text, account_status text, is_active boolean,
        employment_status text, full_name text, staff_id text, job_title text, branch_id uuid, phone text, avatar_url text);
      CREATE TABLE employees(id uuid, organization_id uuid, profile_id uuid, branch_id uuid, job_title text);
      CREATE TABLE roles(id uuid, organization_id uuid, name text, normalized_role_key text, active boolean, role_status text);
      CREATE TABLE user_roles(user_id uuid, organization_id uuid, role_id uuid);
      CREATE TABLE role_permissions(role_id uuid, permission_id uuid);
      CREATE TABLE permissions(id uuid, module text, action text);
      CREATE TABLE neo_staff_duties(id uuid, organization_id uuid, user_id uuid, branch_id uuid, role_id uuid, job_title text, duty_status text);
      CREATE FUNCTION neo_staff_duty_scope(uuid,uuid,uuid) RETURNS jsonb LANGUAGE sql STABLE AS
        $$ SELECT '{}'::jsonb FROM neo_staff_duties WHERE user_id=$1 AND organization_id=$2 AND id=$3
           AND duty_status='available' $$;
      CREATE TABLE rider_profiles(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, branch_id uuid,
        employee_id uuid, profile_id uuid, rider_code text, display_name text, work_phone text, vehicle_type text,
        vehicle_registration text, zone_ids uuid[], max_active_deliveries integer, cash_handling_allowed boolean,
        availability_status text, active boolean, created_by uuid, updated_at timestamptz);
      CREATE TABLE delivery_orders(organization_id uuid, rider_id uuid, order_status text, delivered_at timestamptz);
      CREATE FUNCTION neo_rider_holds_capability(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION neo_delivery_rider_candidates(uuid DEFAULT NULL)
      RETURNS TABLE(profile_id uuid, full_name text, staff_id text, job_title text, branch_id uuid, role_names text[],
        rider_profile_id uuid, rider_code text, rider_active boolean)
      LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;
      CREATE FUNCTION neo_delivery_dispatch_candidates(uuid) RETURNS boolean LANGUAGE sql AS
        $$ SELECT neo_rider_holds_capability(r.profile_id, _org) FROM rider_profiles r CROSS JOIN (SELECT $1 AS _org) org $$;
      CREATE FUNCTION neo_delivery_dispatch_board(uuid) RETURNS boolean LANGUAGE sql AS
        $$ SELECT neo_rider_holds_capability(r.profile_id, r.organization_id) FROM rider_profiles r $$;
      CREATE FUNCTION neo_delivery_rider_roster(uuid) RETURNS boolean LANGUAGE sql AS
        $$ SELECT neo_rider_holds_capability(rp.profile_id, rp.organization_id) FROM rider_profiles rp $$;
      CREATE FUNCTION neo_delivery_rider_reconcile(boolean) RETURNS boolean LANGUAGE sql AS
        $$ SELECT neo_rider_holds_capability(rp.profile_id, _org) FROM rider_profiles rp CROSS JOIN (SELECT current_org_id() AS _org) org $$;
      INSERT INTO profiles VALUES (${id("worker")}, ${id("org")}, 'staff', 'active', true, 'active',
        'Example Worker', 'TEST-01', 'Receiving Clerk', ${id("receiving")}, NULL, NULL);
      INSERT INTO roles VALUES
        (${id("receiving-role")}, ${id("org")}, 'Receiving Clerk', 'receiving-clerk', true, 'active'),
        (${id("rider-role")}, ${id("org")}, 'Rider', 'rider', true, 'active');
      INSERT INTO user_roles VALUES (${id("worker")}, ${id("org")}, ${id("receiving-role")});
      INSERT INTO neo_staff_duties VALUES
        (${id("duty")}, ${id("org")}, ${id("worker")}, ${id("delivery")}, ${id("rider-role")}, 'Rider', 'available');
    `);
    const historical = read("20260823111652_74c509cb-2c4c-4895-8b95-8d7bb9639228");
    await db.exec(historical.slice(
      historical.indexOf("CREATE OR REPLACE FUNCTION public.neo_delivery_rider_enrol("),
      historical.indexOf("-- 5. Retire"),
    ));
    await db.exec(read("20260921145335_fc2bfc98-68ca-4925-9665-4a1c6a43ac85"));
    const migration = read("20261214110000_delivery_rider_additional_duties");
    await db.exec(migration);
    await db.exec(migration);

    const candidates = (property: string) => db.query(`SELECT * FROM neo_delivery_rider_candidates(${id(property)})`);
    const enrol = (property: string) => db.query(`SELECT neo_delivery_rider_enrol(${id("worker")}, ${id(property)}) AS result`);
    expect((await candidates("delivery")).rows).toMatchObject([{ role_names: ["Rider"], job_title: "Rider" }]);
    expect((await candidates("receiving")).rows).toEqual([]);
    await expect(candidates("outside")).rejects.toMatchObject({ code: "42501" });
    await expect(enrol("receiving")).rejects.toMatchObject({ code: "42501" });
    const result = (await enrol("delivery")).rows;
    expect(result).toMatchObject([{ result: { operation: "enrolled", rider_code: "RDR-001" } }]);
    expect((await enrol("delivery")).rows).toMatchObject([{ result: { operation: "reinstated", rider_code: "RDR-001" } }]);
    expect((await db.query("SELECT neo_delivery_rider_roster(NULL) AS eligible")).rows).toEqual([{ eligible: true }]);
    await db.exec(`SELECT set_config('test.actor', ${id("worker")}::text, false)`);
    expect((await db.query("SELECT neo_rider_me() AS rider")).rows).toMatchObject([{ rider: {
      rider_code: "RDR-001", active: true, availability_status: "offline",
    } }]);
    await expect(candidates("delivery")).rejects.toMatchObject({ code: "42501" });
    expect((await db.query("SELECT count(*)::int AS assignments FROM user_roles")).rows).toEqual([{ assignments: 1 }]);
    await db.exec("UPDATE neo_staff_duties SET duty_status='unavailable'");
    expect((await db.query("SELECT neo_delivery_rider_roster(NULL) AS eligible")).rows).toEqual([{ eligible: false }]);
  } finally {
    await db.close();
  }
}, 30_000);
