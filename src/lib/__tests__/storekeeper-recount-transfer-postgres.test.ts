import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
const read=(path:string)=>readFileSync(path,"utf8");
const extract=(path:string,name:string)=>read(path).match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?\\$function\\$\\s*;`))![0];
const repair=read("supabase/migrations/20261116235900_inventory_batch_cost_integrity.sql");
const transferRepair=read("supabase/migrations/20261116235930_transfer_batch_cost_handoff.sql");
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const org=id(1),branch=id(2),actor=id(3),main=id(4),mini=id(5),item=id(6),order=id(7),orderLine=id(8);
describe("actual receiving, stock movements, batches and shared costing",()=>{
  let db:PGlite;
  beforeAll(async()=>{
    db=new PGlite();
    await db.exec(`CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${actor}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(current_setting('test.allowed',true),'true')='true' $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT $1='${branch}'::uuid $$;
      CREATE FUNCTION neo_system_posting() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
      CREATE FUNCTION neo_inventory_allows_negative(uuid,uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
      CREATE FUNCTION next_document_number(text,text,uuid) RETURNS text LANGUAGE sql VOLATILE AS $$ SELECT 'GRN-'||gen_random_uuid()::text $$;
      CREATE TABLE uom_units(organization_id uuid,code text,base_code text,factor_to_base numeric);
      INSERT INTO uom_units VALUES(null,'unit','unit',1),(null,'box','unit',12);
      CREATE TABLE stock_locations(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,active boolean,name text);
      CREATE TABLE stock_items(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,name text,base_unit text,average_cost numeric,last_cost numeric,track_batches boolean);
      ALTER TABLE stock_items ADD COLUMN active boolean DEFAULT true;
      CREATE TABLE stock_transfers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,transfer_number text,from_location_id uuid,to_location_id uuid,status text,reason text,notes text,attempt_key text,requested_by uuid,dispatched_by uuid,dispatched_at timestamptz,received_by uuid,received_at timestamptz,cancelled_by uuid,cancelled_at timestamptz,updated_at timestamptz);
      CREATE UNIQUE INDEX transfer_attempt ON stock_transfers(organization_id,attempt_key);
      CREATE TABLE stock_transfer_lines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,transfer_id uuid,stock_item_id uuid,quantity numeric,received_quantity numeric,unit text,updated_at timestamptz);
      CREATE FUNCTION neo_can_transfer_stock() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT has_permission('inventory','transfers.manage') $$;
      CREATE FUNCTION current_branch_ids() RETURNS uuid[] LANGUAGE sql STABLE AS $$ SELECT ARRAY['${branch}'::uuid] $$;
      CREATE FUNCTION next_document_number(text) RETURNS text LANGUAGE sql VOLATILE AS $$ SELECT 'TR-'||gen_random_uuid()::text $$;
      CREATE TABLE stock_levels(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,stock_item_id uuid,location_id uuid,quantity_on_hand numeric,opening_balance numeric DEFAULT 0,quantity_damaged numeric DEFAULT 0,quantity_expired numeric DEFAULT 0,last_movement_at timestamptz,UNIQUE(stock_item_id,location_id));
      CREATE TABLE stock_batches(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,stock_item_id uuid,location_id uuid,batch_number text,expiry_date date,quantity numeric,unit_cost numeric,status text DEFAULT 'active',received_at timestamptz DEFAULT now());
      CREATE TABLE stock_movements(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,stock_item_id uuid,location_id uuid,batch_id uuid,movement_type text,quantity numeric,unit text,unit_cost numeric,value numeric,balance_after numeric,reference_type text,reference_id uuid,reason text,idempotency_key text,performed_by uuid,UNIQUE(organization_id,idempotency_key));
      CREATE TABLE purchase_orders(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,status text,supplier_id uuid,order_number text);
      CREATE TABLE purchase_order_lines(id uuid PRIMARY KEY,order_id uuid,stock_item_id uuid,quantity numeric,cancelled_quantity numeric DEFAULT 0,received_quantity numeric DEFAULT 0,accepted_quantity numeric DEFAULT 0,rejected_quantity numeric DEFAULT 0,returned_quantity numeric DEFAULT 0,unit text,unit_price numeric,description text);
      CREATE TABLE procurement_attempts(organization_id uuid,action text,attempt_key uuid,record_id uuid,result jsonb,UNIQUE(organization_id,action,attempt_key));
      CREATE TABLE goods_receipts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,order_id uuid,supplier_id uuid,location_id uuid,grn_number text,status text,received_at timestamptz,received_by uuid,notes text,delivery_note_number text,supplier_invoice_number text,posted_at timestamptz,total_value numeric,accrual_journal_id uuid,accrual_error text,is_partial boolean);
      CREATE TABLE goods_receipt_lines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,receipt_id uuid,order_line_id uuid,stock_item_id uuid,quantity_ordered numeric,quantity_previously_received numeric,quantity_received numeric,quantity_rejected numeric,quantity_damaged numeric,quantity_returned numeric DEFAULT 0,quantity_accepted numeric,unit text,unit_price numeric,batch_number text,expiry_date date,location_id uuid,notes text,rejection_reason text,over_receipt_reason text);
      CREATE TABLE neo_blind_receiving_counts(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,purchase_order_id uuid,receiving_location_id uuid,
        supplier_delivery_note text,remarks text,status text,submitted_by uuid,submitted_at timestamptz DEFAULT now(),reviewed_by uuid,reviewed_at timestamptz,
        review_notes text,posted_grn_id uuid);
      CREATE TABLE neo_blind_receiving_count_lines(id uuid PRIMARY KEY,count_id uuid,purchase_order_line_id uuid,quantity_delivered numeric,quantity_rejected numeric,
        rejection_reason text,batch_number text,expiry_date date);
      CREATE FUNCTION neo_grn_post_accrual(uuid) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN
        IF current_setting('test.finance_failed',true)='true' THEN RAISE EXCEPTION 'Accounting unavailable'; END IF;
        UPDATE goods_receipts SET accrual_journal_id=gen_random_uuid() WHERE id=$1;
        RETURN jsonb_build_object('ok',true); END $$;
      CREATE FUNCTION neo_record_posting_receipt(uuid,uuid,text,uuid,text,text,numeric,text,uuid,text,text,date) RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$;
    `);
    const conversion=read("supabase/migrations/20260829015934_3f452398-9982-4ea6-85d3-cd2b15071132.sql").match(/CREATE OR REPLACE FUNCTION public\.inventory_convert_strict\([\s\S]*?END;\s*\$\$;/)![0];
    await db.exec(conversion);
    await db.exec(read("scripts/fixtures/queue-batch-29/original-inventory_apply_movement.sql"));
    await db.exec(extract("supabase/migrations/20260831050052_abb267b0-992c-448b-9292-715775ac34ba.sql","inventory_post_receipt"));
    const receiving=read("supabase/migrations/20261112160000_atomic_blind_receiving_review.sql").match(/CREATE OR REPLACE FUNCTION public\.neo_stores_receive_goods\([\s\S]*?END \$\$;/)![0];
    await db.exec(receiving);
    await db.exec("REVOKE ALL ON FUNCTION inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date),inventory_post_receipt(uuid) FROM PUBLIC; GRANT EXECUTE ON FUNCTION inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date),inventory_post_receipt(uuid) TO authenticated");
    await db.exec(repair);
    for(const name of ["neo_stores_transfer_create","neo_stores_transfer_receive","neo_stores_transfer_cancel"]){
      await db.exec(extract("supabase/migrations/20260919051525_feb17559-e7b1-43aa-87ff-c5a20b5ee274.sql",name));
    }
    await db.exec(read("supabase/migrations/20261116235000_store_transfer_scope_and_replay.sql"));
    await db.exec(transferRepair);
  },30_000);
  beforeEach(async()=>{
    await db.exec(`TRUNCATE stock_locations,stock_items,stock_levels,stock_batches,stock_movements,purchase_orders,purchase_order_lines,procurement_attempts,goods_receipts,goods_receipt_lines,stock_transfers,stock_transfer_lines;
      SELECT set_config('test.allowed','true',false),set_config('test.finance_failed','false',false);
      INSERT INTO stock_locations VALUES('${main}','${org}','${branch}',true,'Main'),('${mini}','${org}','${branch}',true,'Mini');
      INSERT INTO stock_items VALUES('${item}','${org}',null,'Water','unit',0,0,true,true);
      INSERT INTO purchase_orders VALUES('${order}','${org}','${branch}','approved','${id(9)}','LPO-BATCH');
      INSERT INTO purchase_order_lines(id,order_id,stock_item_id,quantity,unit,unit_price,description) VALUES('${orderLine}','${order}','${item}',10,'box',120,'Water');`);
  });
  afterAll(async()=>{await db?.close();});
  async function receive(delivered:number,rejected=0,key=crypto.randomUUID(),batch="B-1",location=main,extras={}){
    return (await db.query<{value:any}>("SELECT neo_stores_receive_goods($1,$2,$3::jsonb,$4,null,null,'DN-1',null) value",[order,location,JSON.stringify([{order_line_id:orderLine,quantity_received:delivered,quantity_rejected:rejected,batch_number:batch,expiry_date:"2027-01-01",rejection_reason:rejected?"Damaged":null,...extras}]),key])).rows[0]!.value;
  }
  async function move(quantity:number,cost:number|null,key:string,location=main,unit="unit",type="issue",batch:string|null=null){
    return (await db.query<{value:string}>("SELECT inventory_apply_movement($1,$2,$3,$4,$5,$6,'test',$7,'Test movement',$8,$9,null) value",[item,location,quantity,unit,type,cost,order,key,batch])).rows[0]!.value;
  }
  async function balance(){return (await db.query<{quantity:number}>("SELECT coalesce(sum(quantity_on_hand),0)::float8 quantity FROM stock_levels")).rows[0]!.quantity;}
  async function dispatch(quantity=2){return (await db.query<{value:any}>("SELECT neo_stores_transfer_create($1,$2,$3,$4::jsonb,'Mini-store replenishment',$5) value",[branch,main,mini,JSON.stringify([{stock_item_id:item,quantity,unit:"box"}]),crypto.randomUUID()])).rows[0]!.value;}
  async function finish(transfer:string,action:"receive"|"cancel"){return (await db.query<{value:any}>(`SELECT neo_stores_transfer_${action}($1${action==="cancel"?",'Not required'":""}) value`,[transfer])).rows[0]!.value;}

  it("moves the same lot after independent recount and GRN posting", async () => {
    const submitter = id(911), reviewer = id(912), store = main, line = orderLine;
    const count = id(901);
    const discrepancy = id(902);
    const countLine = id(903);
    const discrepancyLine = id(904);
    const keeper = id(905);
    await db.exec(`
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql
        AS $$ SELECT current_setting('test.actor')::uuid $$;
      CREATE OR REPLACE FUNCTION is_active_staff() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION has_permission(text,text,text) RETURNS boolean LANGUAGE sql AS $$
        SELECT CASE WHEN $1='stores' AND $2='issues' THEN auth.uid()='${keeper}'::uuid
            WHEN $1='procurement' AND $2='receiving' AND $3='create' THEN auth.uid()='${submitter}'::uuid
            WHEN $1='procurement' AND $2='orders' AND $3='approve' THEN auth.uid()='${reviewer}'::uuid
            ELSE false END
      $$;
      ALTER TABLE neo_blind_receiving_counts ALTER COLUMN id SET DEFAULT gen_random_uuid(),
        ALTER COLUMN status SET DEFAULT 'submitted';
      ALTER TABLE neo_blind_receiving_count_lines ALTER COLUMN id SET DEFAULT gen_random_uuid();
      ALTER TABLE purchase_order_lines ADD COLUMN organization_id uuid;
      UPDATE purchase_order_lines SET organization_id = '${org}';
      ALTER TABLE goods_receipts ENABLE ROW LEVEL SECURITY;
      ALTER TABLE goods_receipt_lines ENABLE ROW LEVEL SECURITY;
      INSERT INTO neo_blind_receiving_counts(id,organization_id,branch_id,purchase_order_id,
        receiving_location_id,supplier_delivery_note,status,submitted_by) VALUES
        ('${count}','${org}','${branch}','${order}','${store}','DN-CUSTODY','submitted','${submitter}'),
        ('${discrepancy}','${org}','${branch}','${order}','${store}','DN-DIFFERENT','submitted','${submitter}');
      INSERT INTO neo_blind_receiving_count_lines(id,count_id,purchase_order_line_id,quantity_delivered,
        quantity_rejected,rejection_reason,batch_number,expiry_date) VALUES
        ('${countLine}','${count}','${line}',8,2,'Damaged','B-1','2027-01-01'),
        ('${discrepancyLine}','${discrepancy}','${line}',8,2,'Damaged','B-1','2027-01-01');
    `);

    await db.exec(read("supabase/migrations/20261025100000_o03_grn_quantity_integrity.sql"));
    await db.exec(read("supabase/migrations/20261112160000_atomic_blind_receiving_review.sql"));
    await db.exec(readFileSync("supabase/migrations/20261119200000_receiving_custody_gate.sql", "utf8"));
    const actor = async (user: string) => {
      await db.exec("RESET ROLE");
      await db.query("SELECT set_config('test.actor',$1,false)", [user]);
      await db.exec("SET ROLE authenticated");
    };
    const custody = (key: string, item: string, delivered: number) => db.query(
      "SELECT neo_accept_receiving_custody($1,$2::jsonb) accepted",
      [key, JSON.stringify([{ line_id: item, delivered, rejected: 2, batch: "B-1", expiry: "2027-01-01" }])],
    );
    const decide = (key: string, decision: string) =>
      db.query<{ result: Record<string, unknown> }>("SELECT neo_blind_receiving_decide($1,$2,'Checked') result", [key, decision]);
    await actor(keeper);
    await custody(discrepancy, discrepancyLine, 7);
    await db.exec("RESET ROLE");
    const legacy = (await db.query("SELECT * FROM neo_receiving_custody WHERE count_id = $1", [discrepancy])).rows;
    await db.exec(`
      CREATE TABLE receiving_workflow_audit(action text, record_id text, actor uuid, details jsonb);
      CREATE FUNCTION log_audit_event(_action text, _module text, _record_id text,
        _previous jsonb, _new jsonb, _reason text, _branch uuid, _correlation text)
      RETURNS uuid LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO receiving_workflow_audit VALUES (_action, _record_id, auth.uid(), _new);
        RETURN gen_random_uuid();
      END;
      $$;
    `);
    const preflight = await db.query<{ matches_custody_baseline: boolean; recount_installed: boolean }>(
      readFileSync("supabase/repair/2026-11-21/receiving-custody-preflight.sql", "utf8"),
    );
    expect(preflight.rows).toHaveLength(6);
    expect(preflight.rows.every((row) => row.matches_custody_baseline && !row.recount_installed)).toBe(true);
    await db.exec(readFileSync("supabase/migrations/20261120173000_receiving_custody_on_request.sql", "utf8"));

    const request = (key: string) => db.query("SELECT neo_request_receiving_recount($1,'Verify batch and expiry') requested", [key]);
    const acknowledge = (key: string) => db.query("SELECT neo_accept_receiving_custody($1,'[]'::jsonb) accepted", [key]);
    const queued = async () => (await db.query<{ rows: Record<string, unknown>[] }>(
      "SELECT neo_receiving_custody_queue() rows",
    )).rows[0]?.rows ?? [];


    await actor(reviewer);
    await expect(decide(discrepancy, "approved")).rejects.toThrow(/matching independent recount/);
    await request(discrepancy);
    await actor(keeper);
    await custody(discrepancy, discrepancyLine, 8);
    await actor(reviewer);
    await decide(discrepancy, "approved");

    const post = () => db.query<{result: {grn_id: string; replayed?: boolean}}>(
      "SELECT neo_post_approved_blind_receiving($1) result", [discrepancy]);
    const grn = (await post()).rows[0]!.result.grn_id;
    expect((await post()).rows[0]!.result).toMatchObject({grn_id: grn, replayed: true});
    await db.exec("RESET ROLE");
    expect(await balance()).toBe(72);
    const receipt = (await db.query<{batch_id: string}>(
      "SELECT batch_id FROM stock_movements WHERE reference_id=$1 AND movement_type='receipt'",
      [grn])).rows[0]!;
    expect(receipt.batch_id).toBeTruthy();

    await actor(keeper);
    const transfer = await dispatch(2);
    await finish(transfer.transfer_id, "receive");
    expect(await finish(transfer.transfer_id, "receive")).toMatchObject({replayed: true});
    await db.exec("RESET ROLE");

    expect((await db.query(
      "SELECT location_id, quantity_on_hand::int quantity FROM stock_levels ORDER BY location_id")).rows)
      .toEqual([{location_id: main, quantity: 48}, {location_id: mini, quantity: 24}]);

    expect((await db.query(
      "SELECT movement_type, quantity::int quantity, value::int value, batch_allocations FROM stock_movements WHERE reference_id=$1 ORDER BY movement_type",
      [transfer.transfer_id])).rows).toMatchObject([
      {movement_type: "transfer-in", quantity: 24, value: 240},
      {movement_type: "transfer-out", quantity: -24, value: -240,
       batch_allocations: [{batch_id: receipt.batch_id}]},
    ]);

    expect((await db.query(
      "SELECT batch_number, expiry_date::text expiry, unit_cost::int cost FROM stock_batches WHERE location_id=$1",
      [mini])).rows).toEqual([{batch_number: "B-1", expiry: "2027-01-01", cost: 10}]);

    expect((await db.query(
      "SELECT action, actor FROM receiving_workflow_audit WHERE record_id=$1 ORDER BY action",
      [discrepancy])).rows).toEqual([
      {action: "receiving.recount.recorded", actor: keeper},
      {action: "receiving.recount.requested", actor: reviewer},
    ]);
  }, 60000);
});
