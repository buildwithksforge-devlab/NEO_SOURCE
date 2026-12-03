import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const id = (n: number) => "20000000-0000-4000-8000-" + String(n).padStart(12, "0");
const [org, branch, account, order, payment, request, otherBranch] = Array.from({ length: 7 }, (_, i) => id(i + 1)) as [string, string, string, string, string, string, string];
const token = "a".repeat(64);

describe("Safaricom direct notices and existing cashier review", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE TABLE organizations(id uuid PRIMARY KEY);
      CREATE TABLE branches(id uuid PRIMARY KEY,organization_id uuid,active boolean);
      CREATE TABLE bank_accounts(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,
        active boolean,account_kind text,currency text,gl_account_id uuid);
      CREATE TABLE pos_orders(id uuid,organization_id uuid,branch_id uuid,order_number text);
      CREATE TABLE pos_payments(id uuid,organization_id uuid,branch_id uuid,order_id uuid,
        destination_account_id uuid,method text,currency text,amount numeric,idempotency_key text);
      CREATE TABLE approval_requests(id uuid,organization_id uuid,branch_id uuid,source_record_id uuid,
        approval_type text,source_module text,status text,amount numeric,receipt_review_payload jsonb);
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION neo_mpesa_receipt_can_approve(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$
        SELECT $1=current_org_id() AND $2='${branch}' AND current_setting('test.can_review',true)='yes'
      $$;
      INSERT INTO organizations VALUES('${org}');
      INSERT INTO branches VALUES('${branch}','${org}',true),('${otherBranch}','${org}',true);
      INSERT INTO bank_accounts VALUES('${account}','${org}',NULL,true,'mpesa','KES','${id(9)}');
      INSERT INTO pos_orders VALUES('${order}','${org}','${branch}','POS-42');
      INSERT INTO pos_payments VALUES('${payment}','${org}','${branch}','${order}','${account}','mpesa','KES',2500,'pos-direct-mpesa:fixture');
      INSERT INTO approval_requests VALUES('${request}','${org}','${branch}','${payment}',
        'mpesa-receipt-review','pos','pending_approval',2500,'{"receipt":"QWERTY1234"}');
    `);
    await db.exec(readFileSync("supabase/migrations/20261203130000_mpesa_direct_confirmation_matching.sql","utf8"));
    await db.query(
      "INSERT INTO neo_mpesa_direct_channels(organization_id,branch_id,receiving_account_id,shortcode,token_digest,enabled) VALUES($1,$2,$3,'123456',$4,true)",
      [org, branch, account, token],
    );
  });
  afterAll(() => db?.close());

  async function notice(shortcode = "123456", receipt = "QWERTY1234", amount = 2500, reference = "POS-42") {
    const { rows } = await db.query<{ status: string }>(
      "SELECT neo_mpesa_record_direct_notice($1,$2,$3,$4,$5) status",
      [token, shortcode, receipt, amount, reference],
    );
    return rows[0]?.status;
  }
  async function match() {
    return (await db.query("SELECT request_id,has_bill_reference FROM neo_mpesa_direct_notice_matches($1)", [branch])).rows;
  }

  it("keeps a provider notice separate from settlement and replays identical confirmations", async () => {
    expect(await notice("654321")).toBe("denied");
    expect(await notice()).toBe("stored");
    expect(await notice()).toBe("stored");
    expect(await notice("123456", "QWERTY1234", 2501)).toBe("conflict");
    expect((await db.query("SELECT status FROM approval_requests")).rows).toEqual([{ status: "pending_approval" }]);
    expect((await db.query("SELECT id FROM neo_mpesa_direct_notices")).rows).toHaveLength(1);
  });

  it("only shows exact matches to scoped cashier reviewers", async () => {
    await db.exec("SET test.can_review='no'");
    expect(await match()).toEqual([]);
    await db.exec("SET test.can_review='yes'");
    expect(await match()).toEqual([{ request_id: request, has_bill_reference: true }]);
    await db.exec("UPDATE pos_orders SET order_number='POS-WRONG'");
    expect(await match()).toEqual([]);
    await db.exec("UPDATE pos_orders SET order_number='POS-42'; UPDATE pos_payments SET amount=2501");
    expect(await match()).toEqual([]);
    await db.exec("UPDATE pos_payments SET amount=2500");
  });

  it("keeps old confirmation scope when the shortcode is reconfigured", async () => {
    await db.query("UPDATE neo_mpesa_direct_channels SET branch_id=$1",[otherBranch]);
    expect(await notice()).toBe("conflict");
    expect(await match()).toEqual([{ request_id: request, has_bill_reference: true }]);
    expect((await db.query("SELECT * FROM neo_mpesa_direct_notice_matches($1)",[otherBranch])).rows).toEqual([]);
  });
});
