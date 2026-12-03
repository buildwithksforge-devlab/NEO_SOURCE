import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const org = "10000000-0000-4000-8000-000000000001";
const branch = "10000000-0000-4000-8000-000000000002";
const order = "10000000-0000-4000-8000-000000000003";
const account = "10000000-0000-4000-8000-000000000004";
const actor = "10000000-0000-4000-8000-000000000005";

describe("direct M-Pesa intake database transaction", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${actor}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${branch}'::uuid $$;
      CREATE TABLE pos_orders(id uuid, organization_id uuid, branch_id uuid, currency text);
      INSERT INTO pos_orders VALUES('${order}','${org}','${branch}','KES');
      CREATE FUNCTION neo_financial_accounts(uuid)
      RETURNS TABLE(id uuid,name text,account_kind text,currency text,gl_code text)
      LANGUAGE sql AS $$ SELECT '${account}'::uuid,'Fixture account','mpesa','KES','1030' $$;
      CREATE TABLE attempts(id uuid DEFAULT gen_random_uuid(), key text PRIMARY KEY, status text, amount numeric);
      CREATE FUNCTION pos_record_payment_attempt(
        _order_id uuid, _amount numeric, _method text, _reference text, _idempotency_key text,
        _manual_confirm boolean, _account uuid
      ) RETURNS jsonb LANGUAGE plpgsql AS $$
      DECLARE result attempts;
      BEGIN
        IF _method <> 'mpesa' OR _manual_confirm OR _account <> '${account}' THEN
          RAISE EXCEPTION 'Wrong collection contract';
        END IF;
        INSERT INTO attempts(key,status,amount) VALUES(_idempotency_key,'pending',_amount)
        ON CONFLICT(key) DO UPDATE SET key=excluded.key RETURNING * INTO result;
        RETURN jsonb_build_object('payment_id',result.id,'status',result.status);
      END $$;
      CREATE TABLE reviews(id uuid DEFAULT gen_random_uuid(), payment_id uuid PRIMARY KEY, receipt text, evidence text);
      CREATE FUNCTION neo_mpesa_receipt_review_request(_payment uuid,_receipt text,_evidence text)
      RETURNS jsonb LANGUAGE plpgsql AS $$
      DECLARE result reviews;
      BEGIN
        IF _receipt='BLOCKED123' THEN RAISE EXCEPTION 'Independent routing unavailable'; END IF;
        INSERT INTO reviews(payment_id,receipt,evidence) VALUES(_payment,_receipt,_evidence)
        ON CONFLICT(payment_id) DO UPDATE SET payment_id=excluded.payment_id RETURNING * INTO result;
        RETURN jsonb_build_object('request_id',result.id,'payment_id',result.payment_id,'status','pending_approval');
      END $$;
    `);
    await db.exec(readFileSync("supabase/migrations/20261203120000_pos_direct_mpesa_receipt_intake.sql", "utf8"));
  });
  afterAll(() => db?.close());

  async function submit(receipt: string, amount = 100, receivingAccount = account) {
    const { rows } = await db.query<{ result: unknown }>(
      "SELECT neo_pos_submit_direct_mpesa_receipt($1,$2,$3,$4,$5) result",
      [order, amount, receivingAccount, receipt, "Customer paid to the fixture account"],
    );
    return rows[0]?.result;
  }

  it("keeps a well-shaped claim pending and replays it without another payment", async () => {
    const claim = await submit("qwerty1234");
    expect(claim).toMatchObject({ status: "pending_approval" });
    expect(await submit(" QWERTY1234 ")).toEqual(claim);
    expect((await db.query("SELECT status FROM attempts")).rows).toEqual([{ status: "pending" }]);
    expect((await db.query("SELECT receipt FROM reviews")).rows).toEqual([{ receipt: "QWERTY1234" }]);
  });

  it("rejects mistyped syntax, sub-cent amounts and a different receiving account", async () => {
    await expect(submit("bad")).rejects.toThrow(/receipt code/);
    await expect(submit("QWERTY1234", 99.999)).rejects.toThrow(/amount/);
    await expect(submit("QWERTY1234", 100, branch)).rejects.toThrow(/mapped KES/);
  });

  it("rolls back the pending attempt when review cannot be opened", async () => {
    await expect(submit("BLOCKED123")).rejects.toThrow(/routing unavailable/);
    const { rows } = await db.query("SELECT id FROM attempts WHERE key LIKE '%BLOCKED123'");
    expect(rows).toEqual([]);
  });
});
