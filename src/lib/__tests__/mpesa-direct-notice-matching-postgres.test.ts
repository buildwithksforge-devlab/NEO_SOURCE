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
        active boolean,account_kind text,currency text,gl_account_id uuid,name text);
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
      INSERT INTO bank_accounts VALUES('${account}','${org}',NULL,true,'mpesa','KES','${id(9)}','Test receiving account');
      INSERT INTO pos_orders VALUES('${order}','${org}','${branch}','POS-42');
      INSERT INTO pos_payments VALUES('${payment}','${org}','${branch}','${order}','${account}','mpesa','KES',2500,'pos-direct-mpesa:fixture');
      INSERT INTO approval_requests VALUES('${request}','${org}','${branch}','${payment}',
        'mpesa-receipt-review','pos','pending_approval',2500,'{"receipt":"QWERTY1234"}');
    `);
    await db.exec(readFileSync("supabase/migrations/20261203130000_mpesa_direct_confirmation_matching.sql","utf8"));
    await db.exec(readFileSync("supabase/migrations/20261210143000_distinguish_mpesa_paybill_and_till.sql","utf8"));
    await db.query(
      "INSERT INTO neo_mpesa_direct_channels(organization_id,branch_id,receiving_account_id,shortcode,token_digest,enabled,channel_type) VALUES($1,$2,$3,'123456',$4,true,'paybill')",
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

  it("requires the Paybill order reference, and matches a Till receipt without one", async () => {
    await db.query("UPDATE neo_mpesa_direct_channels SET branch_id=$1 WHERE shortcode='123456'", [branch]);
    await db.exec("SET test.can_review='yes'");
    const tillToken = "b".repeat(64);
    const tillAccount = id(10);
    await db.query(
      "INSERT INTO bank_accounts VALUES ($1,$2,NULL,true,'mpesa','KES',$3,'Test Till account')",
      [tillAccount, org, id(11)],
    );
    await db.query(
      "INSERT INTO neo_mpesa_direct_channels(organization_id,branch_id,receiving_account_id,shortcode,token_digest,enabled,channel_type) VALUES($1,$2,$3,'654321',$4,true,'till')",
      [org, branch, tillAccount, tillToken],
    );
    const attempt = (digest: string, shortcode: string, receipt: string, reference: string | null, name: string | null = null) =>
      db.query("SELECT neo_mpesa_record_direct_notice_v2($1,$2,$3,2500,$4,'2026-12-10T10:00:00Z',$5) AS status",
        [digest, shortcode, receipt, reference, name]);
    const selectReceipt = (receipt: string) => db.query(
      "UPDATE approval_requests SET receipt_review_payload=jsonb_build_object('receipt',$1::text)", [receipt],
    );
    for (const [receipt, reference] of [["PAYBILL01", null], ["PAYBILL02", "WRONG-BILL"]] as const) {
      await selectReceipt(receipt);
      expect((await attempt(token, "123456", receipt, reference)).rows).toEqual([{ status: "stored" }]);
      expect(await match()).toEqual([]);
    }
    await selectReceipt("TILLTEST01");
    expect((await attempt(token, "654321", "TILLTEST01", null)).rows).toEqual([{ status: "denied" }]);
    expect((await attempt(tillToken, "654321", "TILLTEST01", null, "Test Payer")).rows).toEqual([{ status: "stored" }]);
    expect(await match()).toEqual([]);
    await db.query("UPDATE pos_payments SET destination_account_id=$1", [tillAccount]);
    expect((await attempt(tillToken, "654321", "TILLTEST01", null, "Different Name")).rows).toEqual([{ status: "stored" }]);
    expect((await db.query("SELECT channel_type,has_bill_reference,payer_name,account_name FROM neo_mpesa_direct_notice_matches($1)", [branch])).rows)
      .toEqual([{ channel_type: "till", has_bill_reference: false, payer_name: "Test Payer", account_name: "Test Till account" }]);
    await db.exec("UPDATE neo_mpesa_direct_channels SET channel_type='paybill' WHERE shortcode='654321'");
    expect(await match()).toEqual([{ request_id: request, has_bill_reference: false }]);
    await db.exec("SET test.can_review='no'");
    expect(await match()).toEqual([]);
  });

  it("applies an exact provider notice to one folio and never collects on a code alone", async () => {
    const folio = id(31);
    const otherFolio = id(32);
    await db.exec(`
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${id(33)}'::uuid $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.can_record',true)='yes' $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${branch}' $$;
      CREATE TABLE folios(id uuid PRIMARY KEY, organization_id uuid, branch_id uuid, currency text,
        folio_number text, total_payments numeric, balance numeric, updated_at timestamptz);
      CREATE TABLE payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, folio_id uuid,
        branch_id uuid, amount numeric, currency text, method text, destination_account_id uuid,
        idempotency_key text UNIQUE, status text, external_reference text, receipt_number text, paid_at timestamptz, updated_at timestamptz);
      CREATE TABLE payment_allocations(organization_id uuid,payment_id uuid UNIQUE,folio_id uuid,amount numeric,created_by uuid);
      CREATE TABLE audit_logs(organization_id uuid,branch_id uuid,user_id uuid,action text,module text,record_id text,new_value jsonb);
      CREATE FUNCTION neo_pms_collection_lock(uuid) RETURNS void LANGUAGE sql AS $$ SELECT pg_advisory_xact_lock(hashtextextended($1::text,0)) $$;
      ALTER TABLE pos_payments ADD COLUMN status text, ADD COLUMN external_reference text;
      CREATE TABLE mpesa_transactions(id uuid, organization_id uuid, status text,
        applied_at timestamptz, mpesa_receipt_number text);
      CREATE TABLE reservation_deposits(organization_id uuid, method text, status text,
        reference text, payment_id uuid, idempotency_key text);
      CREATE FUNCTION neo_financial_accounts(uuid) RETURNS TABLE(id uuid, account_kind text,currency text,gl_code text)
      LANGUAGE sql AS $$ SELECT id, account_kind,currency,'1030' FROM bank_accounts WHERE organization_id=current_org_id() $$;
      CREATE FUNCTION pms_record_payment(uuid,numeric,text,text,text,text,uuid) RETURNS uuid LANGUAGE plpgsql AS $$
      DECLARE saved uuid;
      BEGIN
        IF $2 > (SELECT balance FROM folios WHERE id=$1) THEN RAISE EXCEPTION 'Payment exceeds headroom'; END IF;
        INSERT INTO payments(organization_id,folio_id,branch_id,amount,currency,method,destination_account_id,
          idempotency_key,status,external_reference,receipt_number)
        SELECT organization_id,id,branch_id,$2,currency,$3,$7,$6,'pending',$4,'FOL-RCPT'
        FROM folios WHERE id=$1 RETURNING id INTO saved;
        RETURN saved;
      END $$;
      INSERT INTO folios VALUES ('${folio}','${org}','${branch}','KES','FOL-42',0,5000,NULL),
        ('${otherFolio}','${org}','${branch}','KES','FOL-43',0,5000,NULL);
    `);
    const receiptReview = readFileSync("supabase/migrations/20261116110000_mpesa_receipt_review.sql", "utf8");
    const receiptAvailable = receiptReview.match(/CREATE OR REPLACE FUNCTION public\.neo_mpesa_receipt_available\([\s\S]*?\$function\$;/)?.[0];
    if (!receiptAvailable) throw new Error("Missing shared M-Pesa receipt deduplication");
    await db.exec(receiptAvailable);
    await db.exec(readFileSync("supabase/migrations/20261213161000_verify_folio_direct_mpesa_receipt.sql","utf8"));
    const verify = async (code: string, amount = 2500, target = folio, receivingAccount = account) =>
      (await db.query<{ result: unknown }>("SELECT neo_pms_verify_direct_mpesa_receipt($1,$2,$3,$4) AS result",
        [target, amount, receivingAccount, code])).rows[0]?.result;
    await db.exec("SET test.can_record='no'");
    await expect(verify("FOLIOPAY01")).rejects.toThrow(/permission/);
    await db.exec("SET test.can_record='yes'");
    expect(await verify("FOLIOPAY01")).toEqual({ status: "unmatched" });
    expect(await notice("123456", "FOLIOPAY01", 2500, "FOL-42")).toBe("stored");
    expect(await verify("FOLIOPAY01", 2499)).toEqual({ status: "unmatched" });
    expect(await verify("FOLIOPAY01", 2500, otherFolio)).toEqual({ status: "unmatched" });
    expect(await verify("FOLIOPAY01", 2500, folio, id(10))).toEqual({ status: "unmatched" });
    const verified = await verify("FOLIOPAY01");
    expect(verified).toMatchObject({ status:"confirmed", receipt_number:"FOL-RCPT", channel_type:"paybill" });
    expect(await verify("FOLIOPAY01")).toEqual(verified);

    await db.exec("UPDATE neo_mpesa_direct_channels SET channel_type='till' WHERE shortcode='654321'");
    await db.query("SELECT neo_mpesa_record_direct_notice_v2($1,'654321','FOLIOTILL1',1000,NULL,NULL,'Test Guest')",
      ["b".repeat(64)]);
    expect(await verify("FOLIOTILL1", 1000, folio, id(10))).toMatchObject({
      status:"confirmed", payer_name:"Test Guest", channel_type:"till",
    });
    await expect(verify("FOLIOTILL1", 1000, otherFolio, id(10))).rejects.toThrow(/already linked/);
    await db.query("UPDATE pos_payments SET status='confirmed', external_reference='POSUSED001' WHERE id=$1",[payment]);
    expect(await notice("123456","POSUSED001",1000,"FOL-42")).toBe("stored");
    await expect(verify("POSUSED001",1000)).rejects.toThrow(/recorded against another collection/);
    expect((await db.query("SELECT balance::int FROM folios WHERE id=$1", [folio])).rows).toEqual([{ balance:1500 }]);
    expect((await db.query("SELECT payment_id FROM payment_allocations")).rows).toHaveLength(2);
    expect((await db.query("SELECT id FROM payments WHERE status='confirmed'")).rows).toHaveLength(2);
  });
});
