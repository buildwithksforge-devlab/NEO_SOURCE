import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runWorkflowBurst, workflowBurstEnabled, workflowBurstTimeoutMs } from "./fixtures/workflow-burst";

it("saves additional roles with separate station scopes and keeps effective access unchanged", async () => {
  const db = new PGlite();
  const id = (value: number) => `33000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
  const org = id(1), other = id(2), admin = id(3), worker = id(4), outsider = id(5);
  const hotel = id(6), otherHotel = id(7), kitchen = id(8), delivery = id(9), finance = id(10);
  const chef = id(11), rider = id(12), cashier = id(13), grill = id(14), pastry = id(15), foreignStation = id(16);
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth;
      GRANT USAGE ON SCHEMA auth TO authenticated;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('test.actor')::uuid $$;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$
        SELECT jsonb_build_object('session_id', current_setting('test.auth_session', true)) $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION is_active_staff() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        RETURN auth.uid() = '${admin}';
      END $$;
      CREATE FUNCTION has_permission(_module text,_feature text,_action text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        RETURN _module = 'primary';
      END $$;
      CREATE FUNCTION has_explicit_permission(_module text,_feature text,_action text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        RETURN _module = 'primary';
      END $$;
      CREATE FUNCTION has_exact_permission(_module text,_feature text,_action text)
      RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$ SELECT true; $$;
      CREATE FUNCTION can_read_journals() RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$ SELECT true; $$;
      CREATE FUNCTION can_approve_restricted() RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$ SELECT true; $$;
      CREATE FUNCTION neo_device_admin_allowed() RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$ SELECT true; $$;
      CREATE FUNCTION current_access_scope() RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        RETURN 'team';
      END $$;
      CREATE FUNCTION current_user_role_ids() RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        RETURN ARRAY['${chef}'::uuid];
      END $$;
      CREATE FUNCTION current_branch_ids() RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        RETURN ARRAY['${hotel}'::uuid];
      END $$;
      CREATE FUNCTION current_department_ids() RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        RETURN ARRAY['${kitchen}'::uuid];
      END $$;
      CREATE FUNCTION current_station_ids() RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        RETURN ARRAY['${grill}'::uuid];
      END $$;
      CREATE FUNCTION my_effective_access() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        RETURN '{"access_version":"main"}'::jsonb;
      END $$;
      CREATE FUNCTION my_permission_version() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT 'main'::text; $$;
      CREATE FUNCTION hr_my_department_id() RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $$ SELECT '${kitchen}'::uuid; $$;
      CREATE FUNCTION in_my_scope(_org uuid,_branch uuid,_department uuid,_station uuid,_assigned_user uuid,_created_by uuid)
      RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$ SELECT _assigned_user=auth.uid(); $$;
      CREATE FUNCTION neo_kitchen_visible_station_ids() RETURNS uuid[] LANGUAGE sql SECURITY DEFINER AS $$
        SELECT ARRAY['${grill}'::uuid,'${pastry}'::uuid];
      $$;
      CREATE FUNCTION neo_user_has_permission_in_org(_user uuid,_org uuid,_module text,_feature text,_action text)
      RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$
        WITH primary_role AS (SELECT _module = 'primary' AS allowed) SELECT allowed FROM primary_role;
      $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1 = '${hotel}' $$;
      CREATE FUNCTION neo_department_identity(text,text) RETURNS text LANGUAGE sql AS $$ SELECT coalesce($1,lower($2)) $$;
      CREATE FUNCTION role_scope_level(text) RETURNS text LANGUAGE sql AS $$ SELECT 'self' $$;
      CREATE FUNCTION neo_reporting_candidates(uuid,uuid,uuid,uuid,uuid[]) RETURNS TABLE(profile_id uuid)
        LANGUAGE sql AS $$ SELECT '${admin}'::uuid WHERE $2='${hotel}' AND $4 IS DISTINCT FROM '${foreignStation}' $$;
      CREATE TABLE organizations(id uuid PRIMARY KEY);
      CREATE TABLE branches(id uuid PRIMARY KEY,organization_id uuid,name text,active boolean);
      CREATE TABLE profiles(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,account_type text,
        account_status text DEFAULT 'active',full_name text DEFAULT 'Duty manager',staff_id text);
      CREATE TABLE departments(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,name text,catalogue_key text,active boolean);
      CREATE TABLE roles(id uuid PRIMARY KEY,organization_id uuid,name text,department_id uuid,access_scope text,
        normalized_role_key text,active boolean,role_status text,approval_class text);
      CREATE TABLE role_catalogue(role_key text PRIMARY KEY,access_scope text,department text,retired boolean,restricted_authority boolean);
      CREATE TABLE user_roles(organization_id uuid,user_id uuid,role_id uuid);
      CREATE TABLE permissions(id uuid PRIMARY KEY,module text,feature text,action text);
      CREATE TABLE role_permissions(role_id uuid,permission_id uuid);
      CREATE TABLE user_permissions(organization_id uuid,user_id uuid,permission_id uuid,effect text,valid_from timestamptz,valid_until timestamptz);
      CREATE TABLE organization_entitlements(organization_id uuid,feature_key text,enabled boolean,expires_at date);
      CREATE FUNCTION role_permission_ids(uuid) RETURNS TABLE(permission_id uuid) LANGUAGE sql AS $$
        SELECT r.permission_id FROM role_permissions r WHERE r.role_id=$1 $$;
      CREATE FUNCTION canonical_permission(text,text,text) RETURNS TABLE(module text,feature text,action text) LANGUAGE sql AS $$
        SELECT $1,coalesce($2,'*'),$3 $$;
      CREATE FUNCTION permission_action_class(text) RETURNS text LANGUAGE sql AS $$ SELECT $1 $$;
      CREATE FUNCTION neo_dashboard_key(text,text) RETURNS text LANGUAGE sql AS $$ SELECT $1 $$;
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
      INSERT INTO permissions VALUES
        ('${id(31)}','kitchen','ticket','edit'),('${id(32)}','delivery','route','edit'),
        ('${id(33)}','finance','payments','edit'),('${id(34)}','kitchen','menu','edit');
      INSERT INTO role_permissions VALUES ('${chef}','${id(31)}'),('${chef}','${id(34)}'),('${rider}','${id(32)}');
      INSERT INTO user_permissions VALUES
        ('${org}','${worker}','${id(33)}','grant',NULL,NULL),
        ('${org}','${worker}','${id(34)}','deny',NULL,NULL);
    `);
    const validation = readFileSync(
      "supabase/migrations/20260916132041_b19cb3b3-35d5-49d6-8450-065a064f934a.sql", "utf8",
    );
    await db.exec(validation.slice(validation.indexOf("CREATE OR REPLACE FUNCTION public.neo_validate_role_assignment")));
    await db.exec(readFileSync("supabase/migrations/20261213130000_staff_duty_assignments.sql", "utf8"));
    await db.exec(readFileSync("supabase/migrations/20261213141000_full_staff_duty_details.sql", "utf8"));
    await db.exec(readFileSync("supabase/migrations/20261213142000_staff_duty_session_context.sql", "utf8"));
    await db.exec(readFileSync("supabase/migrations/20261213150000_staff_duty_effective_access.sql", "utf8"));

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
    const access = () => db.query(`
      SELECT current_user_role_ids() roles, current_department_ids() departments, current_station_ids() stations,
        has_permission('kitchen','ticket','edit') kitchen, has_explicit_permission('kitchen','menu','edit') menu,
        has_permission('delivery','route','edit') delivery, has_permission('finance','payments','edit') finance,
        has_permission('primary','*','edit') main_grant, my_permission_version() version, my_effective_access() snapshot,
        can_read_journals() journals, can_approve_restricted() restricted, neo_device_admin_allowed() devices,
        has_exact_permission('finance','payments','edit') exact_finance
    `);
    const session = (value: string) => db.query("SELECT set_config('test.auth_session',$1,false)", [value]);
    await session("invalid");
    await expect(select(chefDuty)).rejects.toMatchObject({ code: "42501" });
    await session(id(20));
    expect((await context()).rows).toEqual([{ context: { mode: "main" } }]);
    await expect(select(cashierDuty)).rejects.toMatchObject({ code: "42501" });
    expect((await select(chefDuty)).rows).toMatchObject([{ context: {
      mode: "duty", role_id: chef, department_id: kitchen, branch_id: hotel, station_ids: [grill],
    } }]);
    expect((await access()).rows).toMatchObject([{ roles: [chef], departments: [kitchen], stations: [grill],
      kitchen: true, menu: false, delivery: false, finance: false, main_grant: false,
      journals: false, restricted: false, devices: false, exact_finance: false,
      version: expect.stringMatching(/^duty:/), snapshot: { role_ids: [chef], is_org_admin: false,
        permissions: [{ module: "kitchen", feature: "ticket", action: "edit" }] },
    }]);
    expect((await db.query(`SELECT neo_kitchen_visible_station_ids() visible,
      in_my_scope('${org}','${hotel}','${kitchen}','${grill}',NULL,NULL) own_station,
      in_my_scope('${org}','${hotel}','${kitchen}','${pastry}','${worker}',NULL) sibling_station,
      in_my_scope('${org}','${hotel}','${finance}',NULL,'${worker}',NULL) other_department,
      in_my_scope('${org}','${otherHotel}',NULL,NULL,'${worker}',NULL) other_property`)).rows)
      .toEqual([{ visible: [grill], own_station: true, sibling_station: false, other_department: false, other_property: false }]);
    await session(id(21));
    expect((await context()).rows).toEqual([{ context: { mode: "main" } }]);
    expect((await select(riderDuty)).rows).toMatchObject([{ context: {
      mode: "duty", role_id: rider, department_id: delivery, station_ids: [],
    } }]);
    expect((await access()).rows).toMatchObject([{ roles: [rider], departments: [delivery], stations: [],
      kitchen: false, delivery: true, finance: false, main_grant: false,
    }]);
    expect((await db.query(`SELECT hr_my_department_id() dept,
      neo_user_has_permission_in_org('${worker}','${org}','primary','*','edit') inherited,
      neo_user_has_permission_in_org('${admin}','${org}','primary','*','edit') other_user,
      neo_user_has_permission_in_org('${worker}','${other}','delivery','route','edit') other_workspace`)).rows)
      .toEqual([{ dept: delivery, inherited: false, other_user: true, other_workspace: false }]);
    await session(id(20));
    expect((await context()).rows).toMatchObject([{ context: { mode: "duty", role_id: chef } }]);
    if (workflowBurstEnabled) {
      await runWorkflowBurst("selected staff duty context read", async () => {
        expect((await context()).rows).toMatchObject([{ context: {
          mode: "duty", role_id: chef, department_id: kitchen, branch_id: hotel, station_ids: [grill],
        } }]);
      });
    }
    await db.exec(`UPDATE neo_staff_duties SET revision=gen_random_uuid() WHERE id='${chefDuty}'`);
    expect((await context()).rows).toEqual([{ context: { mode: "unavailable" } }]);
    expect((await access()).rows).toMatchObject([{ roles: [], departments: [], stations: [], kitchen: false,
      delivery: false, main_grant: false, snapshot: { state_reason: "staff_duty_unavailable" },
    }]);
    expect((await select(chefDuty)).rows).toMatchObject([{ context: { mode: "duty", role_id: chef } }]);
    await db.exec(`UPDATE roles SET active=false WHERE id='${chef}'`);
    expect((await context()).rows).toEqual([{ context: { mode: "unavailable" } }]);
    expect((await select(null)).rows).toEqual([{ context: { mode: "main" } }]);
    expect((await access()).rows).toMatchObject([{ roles: [chef], main_grant: true, version: "main" }]);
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
}, workflowBurstEnabled ? workflowBurstTimeoutMs : 60_000);
