import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("saves additional roles with separate station scopes and keeps effective access unchanged", async () => {
  const db = new PGlite();
  const id = (value: number) => `33000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
  const org = id(1), other = id(2), admin = id(3), worker = id(4), outsider = id(5);
  const hotel = id(6), otherHotel = id(7), kitchen = id(8), delivery = id(9), finance = id(10);
  const chef = id(11), rider = id(12), cashier = id(13), grill = id(14), pastry = id(15), foreignStation = id(16);
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth;
      GRANT USAGE ON SCHEMA auth TO authenticated;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('test.actor')::uuid $$;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$
        SELECT jsonb_build_object('session_id', current_setting('test.auth_session', true)) $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION is_active_staff() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT auth.uid() = '${admin}' $$;
      CREATE FUNCTION has_permission(text,text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1 = '${hotel}' $$;
      CREATE FUNCTION neo_department_identity(text,text) RETURNS text LANGUAGE sql AS $$ SELECT coalesce($1,lower($2)) $$;
      CREATE FUNCTION role_scope_level(text) RETURNS text LANGUAGE sql AS $$ SELECT 'self' $$;
      CREATE FUNCTION neo_reporting_candidates(uuid,uuid,uuid,uuid,uuid[]) RETURNS TABLE(profile_id uuid)
        LANGUAGE sql AS $$ SELECT '${admin}'::uuid WHERE $2='${hotel}' AND $4 IS DISTINCT FROM '${foreignStation}' $$;
      CREATE TABLE organizations(id uuid PRIMARY KEY);
      CREATE TABLE branches(id uuid PRIMARY KEY,organization_id uuid,name text,active boolean);
      CREATE TABLE profiles(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,account_type text,
        account_status text DEFAULT 'active',full_name text DEFAULT 'Duty manager');
      CREATE TABLE departments(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,name text,catalogue_key text,active boolean);
      CREATE TABLE roles(id uuid PRIMARY KEY,organization_id uuid,name text,department_id uuid,access_scope text,
        normalized_role_key text,active boolean,role_status text);
      CREATE TABLE role_catalogue(role_key text PRIMARY KEY,access_scope text,department text,retired boolean);
      CREATE TABLE user_roles(organization_id uuid,user_id uuid,role_id uuid);
      CREATE TABLE user_departments(organization_id uuid,user_id uuid,department_id uuid);
      CREATE TABLE user_stations(organization_id uuid,user_id uuid,station_id uuid);
      CREATE TABLE operational_stations(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,department_id uuid,
        name text,active boolean,status text);
      CREATE TABLE audit_logs(organization_id uuid,user_id uuid,action text,module text,record_id text,new_value jsonb,previous_value jsonb);
      INSERT INTO organizations VALUES ('${org}'),('${other}');
      INSERT INTO branches VALUES ('${hotel}','${org}','Hotel',true),('${otherHotel}','${other}','Other hotel',true);
      INSERT INTO profiles VALUES
        ('${admin}','${org}','${hotel}','staff'),('${worker}','${org}','${hotel}','staff'),('${outsider}','${other}','${otherHotel}','staff');
      INSERT INTO departments VALUES
        ('${kitchen}','${org}','${hotel}','Kitchen','kitchen',true),
        ('${delivery}','${org}','${hotel}','Delivery','delivery',true),
        ('${finance}','${org}','${hotel}','Finance','finance',true);
      INSERT INTO roles VALUES
        ('${chef}','${org}','Chef','${kitchen}','team','hot-kitchen-chef',true,'active'),
        ('${rider}','${org}','Rider','${delivery}','self','rider',true,'active'),
        ('${cashier}','${org}','Cashier','${finance}','team','cashier',true,'custom');
      INSERT INTO operational_stations VALUES
        ('${grill}','${org}','${hotel}','${kitchen}','Grill',true,'active'),
        ('${pastry}','${org}','${hotel}','${kitchen}','Pastry',true,'active'),
        ('${foreignStation}','${other}','${otherHotel}','${kitchen}','Other Grill',true,'active');
      INSERT INTO user_roles VALUES ('${org}','${worker}','${chef}');
      INSERT INTO user_departments VALUES ('${org}','${worker}','${kitchen}');
      INSERT INTO user_stations VALUES ('${org}','${worker}','${grill}');
    `);
    const validation = readFileSync(
      "supabase/migrations/20260916132041_b19cb3b3-35d5-49d6-8450-065a064f934a.sql", "utf8",
    );
    await db.exec(validation.slice(validation.indexOf("CREATE OR REPLACE FUNCTION public.neo_validate_role_assignment")));
    await db.exec(readFileSync("supabase/migrations/20261213130000_staff_duty_assignments.sql", "utf8"));
    await db.exec(readFileSync("supabase/migrations/20261213141000_full_staff_duty_details.sql", "utf8"));
    await db.exec(readFileSync("supabase/migrations/20261213142000_staff_duty_session_context.sql", "utf8"));

    const list = (user = worker) => db.query("SELECT neo_staff_duties_list($1) AS duties", [user]);
    const save = (role: string, department: string, stations: string[] = [], user = worker) =>
      db.query<{ duty: string }>("SELECT neo_staff_duty_save($1,$2,$3,$4,$5) AS duty", [user,role,hotel,department,stations]);
    await db.exec(`SET ROLE anon; SET test.actor='${admin}'`);
    await expect(list()).rejects.toMatchObject({ code: "42501" });
    await db.exec("SET ROLE authenticated");
    await expect(db.query("SELECT * FROM neo_staff_duties")).rejects.toMatchObject({ code: "42501" });
    await expect(db.query("SELECT neo_staff_duty_select(NULL)")).rejects.toMatchObject({ code: "42501" });
    await expect(db.query("SELECT * FROM neo_staff_duty_sessions")).rejects.toMatchObject({ code: "42501" });
    await expect(list(outsider)).rejects.toMatchObject({ code: "42501" });
    await expect(save(rider, delivery, [], admin)).rejects.toMatchObject({ code: "42501" });
    await expect(save(rider, kitchen)).rejects.toThrow(/does not belong to department/);
    await expect(db.query("SELECT neo_staff_duty_save($1,$2,$3,$4)", [worker,rider,otherHotel,delivery]))
      .rejects.toThrow(/active duty property/);
    await expect(save(chef, kitchen)).rejects.toMatchObject({ code: "22023" });
    await expect(save(chef, kitchen, [foreignStation])).rejects.toMatchObject({ code: "42501" });
    const riderDuty = (await save(rider, delivery)).rows[0]!.duty;
    const cashierDuty = (await save(cashier, finance)).rows[0]!.duty;
    const details = (job: string, manager: string, status: string) => db.query(
      "SELECT neo_staff_duty_save_details($1,$2,$3,$4,$5,$6) AS duty",
      [worker,cashier,hotel,finance,[],{ id: cashierDuty, job_title: job, employment_status: "part-time",
        duty_status: status, reporting_manager_id: manager }],
    );
    await expect(details("Evening cashier", outsider, "available")).rejects.toThrow(/eligible/);
    expect((await details("Evening cashier", admin, "paused")).rows).toEqual([{ duty: cashierDuty }]);
    await save(cashier, finance); // Older screens preserve the new details.
    const chefDuty = (await save(chef, kitchen, [grill, pastry, pastry])).rows[0]!.duty;
    expect((await save(chef, kitchen, [grill])).rows[0]!.duty).toBe(chefDuty);
    expect((await list()).rows).toEqual([{ duties: [
      expect.objectContaining({ role: "Rider", department: "Delivery", station_names: [] }),
      expect.objectContaining({ role: "Cashier", department: "Finance", station_names: [],
        job_title: "Evening cashier", employment_status: "part-time", duty_status: "paused", reporting_manager_id: admin }),
      expect.objectContaining({ role: "Chef", department: "Kitchen", station_names: ["Grill"] }),
    ] }]);
    await db.exec(`SET test.actor='${worker}'`);
    await expect(save(cashier, finance)).rejects.toMatchObject({ code: "42501" });
    await expect(list()).rejects.toMatchObject({ code: "42501" });
    await db.exec("RESET ROLE");
    const select = (duty: string | null) => db.query("SELECT neo_staff_duty_select($1) AS context", [duty]);
    const context = () => db.query("SELECT neo_staff_duty_context() AS context");
    const session = (value: string) => db.query("SELECT set_config('test.auth_session',$1,false)", [value]);
    await session("invalid");
    await expect(select(chefDuty)).rejects.toMatchObject({ code: "42501" });
    await session(id(20));
    expect((await context()).rows).toEqual([{ context: { mode: "main" } }]);
    await expect(select(cashierDuty)).rejects.toMatchObject({ code: "42501" });
    expect((await select(chefDuty)).rows).toMatchObject([{ context: {
      mode: "duty", role_id: chef, department_id: kitchen, branch_id: hotel, station_ids: [grill],
    } }]);
    await session(id(21));
    expect((await context()).rows).toEqual([{ context: { mode: "main" } }]);
    expect((await select(riderDuty)).rows).toMatchObject([{ context: {
      mode: "duty", role_id: rider, department_id: delivery, station_ids: [],
    } }]);
    await session(id(20));
    expect((await context()).rows).toMatchObject([{ context: { mode: "duty", role_id: chef } }]);
    await db.exec(`UPDATE neo_staff_duties SET revision=gen_random_uuid() WHERE id='${chefDuty}'`);
    expect((await context()).rows).toEqual([{ context: { mode: "unavailable" } }]);
    expect((await select(chefDuty)).rows).toMatchObject([{ context: { mode: "duty", role_id: chef } }]);
    await db.exec(`UPDATE roles SET active=false WHERE id='${chef}'`);
    expect((await context()).rows).toEqual([{ context: { mode: "unavailable" } }]);
    expect((await select(null)).rows).toEqual([{ context: { mode: "main" } }]);
    await db.exec(`UPDATE roles SET active=true WHERE id='${chef}'; SET test.actor='${admin}'; SET ROLE authenticated`);
    await expect(db.query("SELECT neo_staff_duty_remove($1,$2) AS removed", [worker,riderDuty]))
      .resolves.toMatchObject({ rows: [{ removed: true }] });
    await db.exec(`RESET ROLE; SET test.actor='${worker}'`);
    await session(id(21));
    expect((await context()).rows).toEqual([{ context: { mode: "unavailable" } }]);
    await db.exec(`SET test.actor='${outsider}'`);
    await expect(select(chefDuty)).rejects.toMatchObject({ code: "42501" });
    await db.exec(`SET test.actor='${worker}'; UPDATE profiles SET account_status='inactive' WHERE id='${worker}'`);
    await expect(select(chefDuty)).rejects.toMatchObject({ code: "42501" });
    expect((await db.query("SELECT role_id FROM user_roles")).rows).toEqual([{ role_id: chef }]);
    expect((await db.query("SELECT department_id FROM user_departments")).rows).toEqual([{ department_id: kitchen }]);
    expect((await db.query("SELECT station_id FROM user_stations")).rows).toEqual([{ station_id: grill }]);
    expect((await db.query("SELECT count(*)::integer AS count FROM audit_logs")).rows).toEqual([{ count: 7 }]);

    // Check account separation and repeat saves over a large roster in the same property.
    await db.exec(`
      INSERT INTO profiles (id, organization_id, branch_id, account_type, account_status)
        SELECT gen_random_uuid(),'${org}','${hotel}','staff','active' FROM generate_series(1,1000);
      SET test.actor='${admin}';
    `);
    await db.exec(`
      DO $workload$
      DECLARE staff record;
      BEGIN
        FOR staff IN SELECT id FROM profiles WHERE organization_id='${org}' AND id NOT IN ('${worker}','${admin}')
        LOOP
          PERFORM neo_staff_duty_save(staff.id,'${rider}','${hotel}','${delivery}');
          PERFORM neo_staff_duty_save(staff.id,'${chef}','${hotel}','${kitchen}',ARRAY['${grill}'::uuid,'${pastry}'::uuid]);
          PERFORM neo_staff_duty_save(staff.id,'${rider}','${hotel}','${delivery}');
        END LOOP;
      END;
      $workload$;
    `);
    expect((await db.query(`
      SELECT count(*)::integer AS staff, min(duties)::integer AS fewest, max(duties)::integer AS most
      FROM (SELECT count(*) AS duties FROM neo_staff_duties WHERE user_id <> '${worker}' GROUP BY user_id) roster
    `)).rows).toEqual([{ staff: 1000, fewest: 2, most: 2 }]);
    expect((await db.query("SELECT count(*)::integer AS count FROM user_roles")).rows).toEqual([{ count: 1 }]);
  } finally {
    await db.close();
  }
}, 30_000);
