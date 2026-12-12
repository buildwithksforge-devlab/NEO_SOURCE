import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("counts the applied POS M-Pesa receipt once and preserves independent attempts", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE register_owner;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT md5('org')::uuid $$;
      CREATE FUNCTION is_org_admin_for(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1 = md5('branch')::uuid $$;
      CREATE FUNCTION neo_fact_timezone(uuid,uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'Africa/Nairobi' $$;
      CREATE TABLE reservation_deposits (
        id uuid, organization_id uuid, branch_id uuid, reservation_id uuid, payment_id uuid,
        amount numeric, currency text, method text, reference text, status text, received_at timestamptz, created_at timestamptz
      );
      CREATE TABLE event_payments (
        id uuid, organization_id uuid, branch_id uuid, payment_id uuid, amount numeric, currency text, entry_type text
      );
      CREATE TABLE payment_attempts (
        id uuid DEFAULT gen_random_uuid(), organization_id uuid DEFAULT md5('org')::uuid,
        branch_id uuid DEFAULT md5('branch')::uuid, source_module text DEFAULT 'pos',
        source_record_id uuid DEFAULT md5('order')::uuid, payment_table text, payment_id uuid,
        method text DEFAULT 'mpesa', provider_code text, environment text, amount numeric DEFAULT 510,
        currency text DEFAULT 'KES', tendered numeric, change_due numeric, reference text, state text,
        state_detail text, manual_tender boolean DEFAULT false, verified_at timestamptz,
        posted_journal_id uuid, requested_at timestamptz DEFAULT now(), confirmed_at timestamptz
      );
      CREATE TABLE mpesa_transactions (
        id uuid, organization_id uuid DEFAULT md5('org')::uuid, branch_id uuid DEFAULT md5('branch')::uuid,
        source_record_id uuid DEFAULT md5('order')::uuid, payment_table text DEFAULT 'pos_payments',
        payment_id uuid, status text DEFAULT 'success', applied_at timestamptz DEFAULT now()
      );
      GRANT USAGE ON SCHEMA public TO register_owner;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO register_owner;
      INSERT INTO mpesa_transactions(id,payment_id) VALUES(md5('stk')::uuid,md5('receipt')::uuid);
      INSERT INTO payment_attempts(payment_table,payment_id,reference,state) VALUES
        ('mpesa_transactions',md5('stk')::uuid,'provider-reference','confirmed'),
        ('pos_payments',md5('receipt')::uuid,'pos-receipt','confirmed');
    `);
    const baseline = readFileSync("supabase/migrations/20261109090000_deposit_payment_register.sql", "utf8");
    const register = baseline.match(/CREATE OR REPLACE FUNCTION public\.neo_payment_register[\s\S]*?\$function\$\s*;/)?.[0];
    if (!register) throw new Error("Baseline payment register definition missing");
    await db.exec(register);
    await db.exec(`
      ALTER FUNCTION neo_payment_register(uuid,date,date,text,integer) OWNER TO register_owner;
      REVOKE ALL ON FUNCTION neo_payment_register(uuid,date,date,text,integer) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION neo_payment_register(uuid,date,date,text,integer) TO authenticated;
    `);
    const received = () => db.query("SELECT sum(amount)::text AS amount FROM neo_payment_register() WHERE state IN ('confirmed','posted')");
    expect((await received()).rows).toEqual([{ amount: "1020" }]);

    const repair = readFileSync("supabase/migrations/20261212142500_deduplicate_applied_pos_mpesa_in_payment_register.sql", "utf8");
    await db.exec(repair);
    await db.exec(repair);
    expect((await received()).rows).toEqual([{ amount: "510" }]);
    expect((await db.query("SELECT reference FROM neo_payment_register()")).rows).toEqual([{ reference: "pos-receipt" }]);
    expect((await db.query("SELECT count(*)::int AS count FROM payment_attempts")).rows).toEqual([{ count: 2 }]);

    await db.exec(`
      UPDATE payment_attempts SET state='refunded' WHERE payment_id=md5('receipt')::uuid;
      INSERT INTO payment_attempts(payment_table,payment_id,reference,state) VALUES
        ('pos_payments',md5('other-receipt')::uuid,'separate-same-value-payment','confirmed'),
        ('mpesa_transactions',md5('pending')::uuid,'pending-prompt','pending'),
        ('mpesa_transactions',md5('unapplied')::uuid,'unapplied-provider-success','confirmed');
      INSERT INTO mpesa_transactions(id,payment_id,applied_at)
        VALUES (md5('unapplied')::uuid,md5('other-receipt')::uuid,NULL);
    `);
    const visible = (await db.query<{ reference: string }>("SELECT reference FROM neo_payment_register()")).rows;
    expect(visible.map((row) => row.reference).sort()).toEqual([
      "pending-prompt", "pos-receipt", "separate-same-value-payment", "unapplied-provider-success",
    ]);
    expect((await db.query(`
      SELECT has_function_privilege('anon',oid,'EXECUTE') AS anon,
        has_function_privilege('authenticated',oid,'EXECUTE') AS authenticated,
        pg_get_userbyid(proowner) AS owner, prosecdef AS definer
      FROM pg_proc WHERE oid='neo_payment_register(uuid,date,date,text,integer)'::regprocedure
    `)).rows).toEqual([{ anon: false, authenticated: true, owner: "register_owner", definer: true }]);
  } finally {
    await db.close();
  }
}, 30_000);
