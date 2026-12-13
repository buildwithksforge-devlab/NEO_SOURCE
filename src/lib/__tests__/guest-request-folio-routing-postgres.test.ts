import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const id = (n: number) => `90000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const org = id(1), branch = id(2), elsewhere = id(3);
const manager = id(4), ops = id(5), employee = id(6), housekeeping = id(7);
const reservation = id(8), stay = id(9), customer = id(10), folio = id(11), request = id(12);

it("routes requests within the property and only posts one exact charge to the active guest folio", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${employee}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${branch}' $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$
        SELECT current_setting('test.may_charge',true)='yes'
      $$;
      CREATE FUNCTION has_permission(text,text,text) RETURNS boolean LANGUAGE sql AS $$
        SELECT current_setting('test.may_assign',true)='yes'
      $$;
      CREATE TABLE departments(id uuid, organization_id uuid, branch_id uuid, manager_id uuid, active boolean,
        name text, catalogue_key text);
      CREATE TABLE profiles(id uuid, organization_id uuid, branch_id uuid, department_id uuid,
        account_type text, account_status text);
      CREATE TABLE roles(id uuid, organization_id uuid, active boolean, role_status text, normalized_role_key text, template_key text);
      CREATE TABLE user_roles(user_id uuid, organization_id uuid, role_id uuid);
      CREATE TABLE guest_requests(id uuid, organization_id uuid, branch_id uuid, department_id uuid, assignee_id uuid,
        reservation_id uuid, stay_id uuid, category text, status text DEFAULT 'new', correlation_id uuid DEFAULT gen_random_uuid(),
        due_at timestamptz, escalated_at timestamptz, escalated_to uuid, escalation_level int DEFAULT 0,
        priority text, description text, updated_at timestamptz,notes text,completed_at timestamptz,
        resolution_notes text,evidence_url text);
      CREATE TABLE guest_request_events(organization_id uuid,guest_request_id uuid,event_type text,
        reason text,actor_id uuid,correlation_id uuid);
      CREATE FUNCTION neo_notify(uuid,uuid,uuid,text,text,text,text,text,boolean,text,uuid,text,text)
        RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$;
      CREATE TABLE reservations(id uuid, organization_id uuid, branch_id uuid, customer_id uuid);
      CREATE TABLE stays(id uuid, organization_id uuid, branch_id uuid, reservation_id uuid, status text);
      CREATE TABLE folios(id uuid, organization_id uuid, branch_id uuid, reservation_id uuid, stay_id uuid,
        customer_id uuid, corporate_account_id uuid, folio_type text, status text, folio_number text, balance numeric);
      CREATE TABLE folio_lines(id uuid DEFAULT gen_random_uuid(), organization_id uuid, branch_id uuid, folio_id uuid,
        source_module text,source_record_uuid uuid,idempotency_key text UNIQUE,description text,
        quantity numeric,unit_price numeric,tax_amount numeric,net_amount numeric);
      CREATE TABLE audit_logs(organization_id uuid,branch_id uuid,user_id uuid,user_name text,action text,module text,
        record_id text,new_value jsonb,reason text);
      CREATE FUNCTION folio_post_charge(uuid,text,text,numeric,numeric,numeric,numeric,numeric,text,uuid,text,text,uuid)
        RETURNS uuid LANGUAGE plpgsql AS $$
        DECLARE line_id uuid;
        BEGIN
          INSERT INTO folio_lines(organization_id,branch_id,folio_id,source_module,source_record_uuid,
            idempotency_key,description,quantity,unit_price,tax_amount,net_amount)
          SELECT organization_id,branch_id,id,$9,$10,$12,$3,$4,$5,$6,round($4*$5,2)+$6
          FROM folios WHERE id=$1 RETURNING id INTO line_id;
          UPDATE folios SET balance=balance+round($4*$5,2)+$6 WHERE id=$1;
          RETURN line_id;
        END $$;
      INSERT INTO profiles VALUES
        ('${manager}','${org}','${branch}','${housekeeping}','staff','active'),
        ('${ops}','${org}','${branch}',NULL,'staff','active'),
        ('${employee}','${org}','${branch}','${housekeeping}','staff','active'),
        ('${id(14)}','${org}','${elsewhere}','${housekeeping}','staff','active');
      INSERT INTO departments VALUES ('${housekeeping}','${org}','${branch}','${manager}',true,'Housekeeping','housekeeping');
      INSERT INTO roles VALUES ('${id(15)}','${org}',true,'active','operations-manager',NULL);
      INSERT INTO user_roles VALUES ('${ops}','${org}','${id(15)}');
      INSERT INTO reservations VALUES ('${reservation}','${org}','${branch}','${customer}');
      INSERT INTO stays VALUES ('${stay}','${org}','${branch}','${reservation}','in-house');
      INSERT INTO folios VALUES
        ('${folio}','${org}','${branch}','${reservation}','${stay}','${customer}',NULL,'guest','open','G-1',1000),
        ('${id(16)}','${org}','${branch}','${reservation}','${stay}','${customer}','${id(17)}','corporate','open','C-1',1000);
    `);
    for (const migration of ["20261213162000_guest_request_charge_scope", "20261213163000_guest_request_department_routing"]) {
      await db.exec(readFileSync(`supabase/migrations/${migration}.sql`, "utf8"));
    }
    const add = (record: string, property = branch) => db.query(
      `INSERT INTO guest_requests(id,organization_id,branch_id,reservation_id,stay_id,category)
       VALUES ($1,$2,$3,$4,$5,'housekeeping') RETURNING assignee_id,department_id`,
      [record,org,property,reservation,stay],
    );
    expect((await add(request)).rows).toEqual([{ assignee_id:manager, department_id:housekeeping }]);
    await db.query("UPDATE profiles SET account_status='inactive' WHERE id=$1",[manager]);
    expect((await add(id(18))).rows).toEqual([{ assignee_id:ops, department_id:housekeeping }]);
    expect((await add(id(19),elsewhere)).rows).toEqual([{ assignee_id:null, department_id:null }]);
    await expect(db.query("SELECT pms_request_assign($1,NULL,NULL,NULL)",[request])).rejects.toThrow(/not permitted/i);
    await expect(db.query("SELECT pms_request_complete($1,'Done',NULL)",[id(19)])).rejects.toThrow(/not permitted/i);
    await db.exec("SET test.may_assign='yes'");
    await expect(db.query("SELECT pms_request_assign($1,$2,NULL,NULL)",[request,id(14)])).rejects.toThrow(/active worker/);
    const post = async (record: string, amount = "99.99", rate = "16") =>
      (await db.query<{value: unknown}>("SELECT neo_request_charge_post($1,'Extra linen',2,$2,$3,NULL) value", [record,amount,rate])).rows[0]?.value;
    expect(await post(request)).toEqual({ ok:false,reason:"not_permitted" });
    await db.exec("SET test.may_charge='yes'");
    expect(await post(id(19))).toEqual({ ok:false,reason:"unknown_request" });
    expect(await post(request,"-10")).toEqual({ ok:false,reason:"no_amount" });
    expect(await post(request,"99.99","-16")).toEqual({ ok:false,reason:"no_amount" });
    await db.query("UPDATE guest_requests SET status='cancelled' WHERE id=$1",[id(18)]);
    expect(await post(id(18))).toEqual({ ok:false,reason:"cancelled" });
    await db.query("UPDATE folios SET status='closed' WHERE id=$1",[folio]);
    expect(await post(request)).toEqual({ ok:false,reason:"no_open_folio" });
    await db.query("UPDATE folios SET status='open' WHERE id=$1",[folio]);
    const saved = await post(request);
    expect(saved).toMatchObject({ ok:true,folio_id:folio,net:199.98,tax:32,total:231.98,idempotent:false });
    expect(await post(request)).toMatchObject({ ...saved as object,idempotent:true });
    expect(await post(request,"100")).toEqual({ ok:false,reason:"existing_charge_conflict" });
    expect((await db.query("SELECT folio_id, source_module, source_record_uuid FROM folio_lines")).rows)
      .toEqual([{ folio_id:folio,source_module:"guest_requests",source_record_uuid:request }]);
    expect((await db.query("SELECT balance::text FROM folios ORDER BY id")).rows)
      .toEqual([{ balance:"1231.98" },{ balance:"1000" }]);
  } finally {
    await db.close();
  }
}, 30_000);
