import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("binds the provider request and receipt to the same POS tender without posting twice", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE authenticated;
      CREATE ROLE anon;
      CREATE ROLE service_role;
      CREATE SCHEMA auth;
      CREATE SCHEMA extensions;
      CREATE FUNCTION extensions.digest(bytea,text) RETURNS bytea LANGUAGE sql AS $$ SELECT sha256($1) $$;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT md5('cashier')::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT md5('org')::uuid $$;
      CREATE FUNCTION has_permission(text,text,text) RETURNS bool LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION has_permission(text,text) RETURNS bool LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS bool LANGUAGE sql AS $$ SELECT $1 = md5('property')::uuid $$;
      CREATE FUNCTION neo_payment_provider_code(text) RETURNS text LANGUAGE sql AS $$ SELECT 'card_terminal' $$;
      CREATE TABLE pos_payments (
        id uuid PRIMARY KEY, organization_id uuid, branch_id uuid, order_id uuid,
        method text, amount numeric, currency text, status text, provider_status text,
        paid_at timestamptz, external_reference text, receipt_number text, updated_at timestamptz
      );
      CREATE TABLE payments (
        id uuid, status text, paid_at timestamptz, external_reference text, updated_at timestamptz
      );
      CREATE TABLE payment_attempt_events (
        organization_id uuid, attempt_id uuid, from_state text, to_state text, detail text
      );
      CREATE TABLE audit_logs (
        organization_id uuid, branch_id uuid, action text, module text, record_id uuid, new_value jsonb
      );
      CREATE SEQUENCE receipt_numbers;
      CREATE FUNCTION next_document_number(text,text,uuid,uuid) RETURNS text LANGUAGE sql AS $$
        SELECT $2 || '-' || nextval('receipt_numbers')
        WHERE $3 = md5('property')::uuid AND $4 = md5('org')::uuid
      $$;
      CREATE FUNCTION pos_reconcile_settlement_internal(uuid) RETURNS jsonb LANGUAGE sql AS $$
        SELECT jsonb_build_object('paid_total',sum(amount)) FROM pos_payments WHERE order_id=$1 AND status='confirmed'
      $$;
      CREATE TABLE integration_connections (
        id uuid PRIMARY KEY, organization_id uuid, branch_id uuid, provider_code text,
        enabled boolean, status text, environment text
      );
      CREATE TABLE payment_attempts (
        id uuid DEFAULT gen_random_uuid() PRIMARY KEY, organization_id uuid, branch_id uuid,
        source_record_id uuid, payment_table text, payment_id uuid, method text, provider_code text,
        environment text, amount numeric, currency text, state text, requested_at timestamptz DEFAULT now(),
        callback_token text, dispatch_started_at timestamptz, linked_table text, linked_id uuid,
        state_detail text, provider_reference text, reference text, provider_payload jsonb,
        confirmed_at timestamptz, updated_at timestamptz
      );
      CREATE FUNCTION neo_payment_attempt_sync(uuid,uuid,text,uuid,text,uuid,text,numeric,text,text,text,text,text,numeric,numeric,uuid,timestamptz,uuid)
      RETURNS uuid LANGUAGE sql AS $$
        INSERT INTO payment_attempts (organization_id,branch_id,source_record_id,payment_table,payment_id,
          method,provider_code,amount,currency,state,environment)
        VALUES ($1,$2,$4,$5,$6,$7,neo_payment_provider_code($7),$8,$9,$11,$13) RETURNING id
      $$;
      INSERT INTO integration_connections VALUES
        (gen_random_uuid(),md5('org')::uuid,md5('property')::uuid,'card_terminal',true,'connected','sandbox');
      INSERT INTO pos_payments(id,organization_id,branch_id,order_id,method,amount,currency,status) VALUES
        (md5('payment')::uuid,md5('org')::uuid,md5('property')::uuid,md5('order')::uuid,'card-terminal',12.25,'USD','pending'),
        (md5('other')::uuid,md5('org')::uuid,md5('other-property')::uuid,md5('order')::uuid,'card-terminal',12.25,'USD','pending');
    `);
    const source = readFileSync("supabase/migrations/20261112140000_provider_payment_dispatch_safety.sql", "utf8");
    const original = source.match(/CREATE OR REPLACE FUNCTION public\.neo_payment_intent_open[\s\S]*?\$function\$;/)?.[0];
    if (!original) throw new Error("Payment intent definition missing");
    await db.exec(original);
    const callbackSource = readFileSync("supabase/migrations/20261121123600_provider_refund_reconciliation_guard.sql", "utf8");
    await db.exec(callbackSource);
    await db.exec(`
      REVOKE ALL ON FUNCTION neo_payment_intent_apply(text,text,text,text,jsonb) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION neo_payment_intent_apply(text,text,text,text,jsonb) TO service_role;
    `);
    const migration = readFileSync("supabase/migrations/20261212154000_bind_pos_provider_request_to_saved_tender.sql", "utf8");
    await db.exec(migration);
    expect((await db.query(`
      SELECT has_function_privilege('anon',oid,'EXECUTE') AS anon,
        has_function_privilege('authenticated',oid,'EXECUTE') AS staff,
        has_function_privilege('service_role',oid,'EXECUTE') AS service
      FROM pg_proc WHERE oid='neo_payment_intent_apply(text,text,text,text,jsonb)'::regprocedure
    `)).rows).toEqual([{ anon: false, staff: false, service: true }]);
    await db.exec(migration);

    const open = async (amount = 12.25, currency: string | null = null, order = "order", method = "card-terminal", payment = "payment") => {
      const { rows } = await db.query<{ result: { ok: boolean; intent_id?: string; reused?: boolean; reason?: string } }>(
        "SELECT neo_payment_intent_open('pos',md5($3)::uuid,$4,$1,md5('property')::uuid,$2,NULL,'pos_payments',md5($5)::uuid) AS result",
        [amount, currency, order, method, payment],
      );
      return rows[0]?.result;
    };
    for (const rejected of [
      await open(12.24), await open(12.25, "KES"), await open(12.25, null, "wrong"),
      await open(12.25, null, "order", "qr"), await open(12.25, null, "order", "card-terminal", "other"),
    ]) expect(rejected).toMatchObject({ ok: false, reason: "link_not_found" });

    const first = await open();
    expect(first).toMatchObject({ ok: true, intent_id: expect.any(String) });
    expect(await open()).toMatchObject({ ok: true, intent_id: first?.intent_id, reused: true });
    expect((await db.query("SELECT currency,amount::text FROM payment_attempts")).rows)
      .toEqual([{ currency: "USD", amount: "12.25" }]);
    await db.exec(`
      UPDATE payment_attempts SET callback_token = encode(sha256(convert_to('test-callback','UTF8')), 'hex');
      UPDATE pos_payments SET external_reference = 'original-request', amount = 12.24 WHERE id = md5('payment')::uuid;
    `);
    const confirm = () => db.query(
      "SELECT neo_payment_intent_apply('test-callback','approved','processor-reference') AS result",
    );
    expect((await confirm()).rows).toEqual([{ result: { ok: false, reason: "linked_payment_mismatch" } }]);
    await db.exec("UPDATE pos_payments SET amount = 12.25 WHERE id = md5('payment')::uuid");
    expect((await confirm()).rows).toMatchObject([{ result: { ok: true, state: "confirmed", paid_total: 12.25 } }]);
    expect((await confirm()).rows).toMatchObject([{ result: { ok: true, reason: "already_applied" } }]);
    expect((await db.query(`
      SELECT receipt_number,external_reference,status FROM pos_payments WHERE id = md5('payment')::uuid
    `)).rows).toEqual([{ receipt_number: "RCP-1", external_reference: "processor-reference", status: "confirmed" }]);
    expect((await db.query("SELECT last_value::int FROM receipt_numbers")).rows).toEqual([{ last_value: 1 }]);
    expect(await open()).toMatchObject({ ok: false, reason: "link_not_found" });
  } finally {
    await db.close();
  }
}, 30_000);
