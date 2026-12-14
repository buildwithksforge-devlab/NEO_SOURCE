import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { runWorkflowBurst, workflowBurstEnabled, workflowBurstTimeoutMs } from "./fixtures/workflow-burst";

it("counts linked provider collections once and preserves separate money", async () => {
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
        amount numeric, currency text, method text, reference text, status text, received_at timestamptz, created_at timestamptz,
        idempotency_key text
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
        posted_journal_id uuid, requested_at timestamptz DEFAULT now(), confirmed_at timestamptz,
        linked_table text, linked_id uuid, provider_reference text
      );
      CREATE TABLE pos_payments (
        id uuid PRIMARY KEY, organization_id uuid DEFAULT md5('org')::uuid,
        branch_id uuid DEFAULT md5('branch')::uuid, order_id uuid DEFAULT md5('order')::uuid,
        external_reference text, currency text DEFAULT 'KES'
      );
      CREATE TABLE mpesa_transactions (
        id uuid, organization_id uuid DEFAULT md5('org')::uuid, branch_id uuid DEFAULT md5('branch')::uuid,
        source_record_id uuid DEFAULT md5('order')::uuid, payment_table text DEFAULT 'pos_payments',
        payment_id uuid, status text DEFAULT 'success', applied_at timestamptz DEFAULT now(),
        amount numeric DEFAULT 510, source_module text DEFAULT 'pos'
      );
      CREATE TABLE mpesa_deposit_exceptions (
        transaction_id uuid PRIMARY KEY, organization_id uuid, branch_id uuid, reservation_id uuid,
        amount_received numeric, amount_applied numeric, excess_amount numeric, status text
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

    await db.exec(`
      TRUNCATE payment_attempts, mpesa_transactions;
      INSERT INTO mpesa_transactions(id,payment_table,payment_id,source_module,amount) VALUES
        (md5('folio-stk')::uuid,'payments',md5('folio-receipt')::uuid,'pms',1020.25),
        (md5('deposit-stk')::uuid,NULL,NULL,'reservation_deposit',1000),
        (md5('partial-stk')::uuid,NULL,NULL,'reservation_deposit',1500),
        (md5('unlinked-stk')::uuid,NULL,NULL,'reservation_deposit',1000);
      INSERT INTO payment_attempts(payment_table,payment_id,reference,state,amount,currency,source_record_id) VALUES
        ('mpesa_transactions',md5('folio-stk')::uuid,'folio-provider','confirmed',1020.25,NULL,md5('order')::uuid),
        ('payments',md5('folio-receipt')::uuid,'folio-receipt','posted',1020.25,'KES',md5('folio')::uuid),
        ('mpesa_transactions',md5('deposit-stk')::uuid,'deposit-provider','confirmed',1000,NULL,md5('order')::uuid),
        ('mpesa_transactions',md5('partial-stk')::uuid,'partial-provider','confirmed',1500,NULL,md5('order')::uuid),
        ('mpesa_transactions',md5('unlinked-stk')::uuid,'unlinked-provider','confirmed',1000,NULL,md5('order')::uuid);
      INSERT INTO reservation_deposits(id,organization_id,branch_id,reservation_id,amount,currency,method,reference,status,created_at,idempotency_key) VALUES
        (gen_random_uuid(),md5('org')::uuid,md5('branch')::uuid,md5('order')::uuid,1000,'KES','mpesa','deposit-receipt','held',now(),'mpesa-deposit:' || md5('deposit-stk')::uuid::text),
        (gen_random_uuid(),md5('org')::uuid,md5('branch')::uuid,md5('order')::uuid,800,'KES','mpesa','partial-deposit','held',now(),'mpesa-deposit:' || md5('partial-stk')::uuid::text),
        (gen_random_uuid(),md5('org')::uuid,md5('other-branch')::uuid,md5('order')::uuid,1000,'KES','mpesa','other-property','held',now(),'mpesa-deposit:' || md5('unlinked-stk')::uuid::text);
      INSERT INTO mpesa_deposit_exceptions VALUES
        (md5('partial-stk')::uuid,md5('org')::uuid,md5('branch')::uuid,md5('order')::uuid,1500,800,700,'refund_required');
    `);
    const list = async () => (await db.query<{ reference: string }>(
      "SELECT reference FROM neo_payment_register() ORDER BY reference",
    )).rows.map((row) => row.reference);
    expect(await list()).toEqual([
      "deposit-provider", "deposit-receipt", "folio-provider", "folio-receipt",
      "partial-deposit", "partial-provider", "unlinked-provider",
    ]);
    const folioRepair = readFileSync("supabase/migrations/20261212153000_deduplicate_linked_provider_collections.sql", "utf8");
    const functionDefinition = () =>
      db.query("SELECT pg_get_functiondef('neo_payment_register(uuid,date,date,text,integer)'::regprocedure)");
    const beforeRehearsal = await functionDefinition();
    await db.exec(folioRepair.replace(/COMMIT;\s*$/, "ROLLBACK;"));
    expect((await functionDefinition()).rows).toEqual(beforeRehearsal.rows);
    expect(await list()).toContain("folio-provider");
    await db.exec(folioRepair);
    await db.exec(folioRepair);
    expect(await list()).toEqual([
      "deposit-receipt", "folio-receipt", "partial-deposit", "partial-provider", "unlinked-provider",
    ]);
    expect((await received()).rows).toEqual([{ amount: "4520.25" }]);
    expect((await db.query(`
      SELECT reference, amount::text, manual_tender, verified_at IS NOT NULL AS verified
      FROM neo_payment_register()
      WHERE reference IN ('deposit-receipt','partial-deposit','partial-provider')
      ORDER BY reference
    `)).rows).toEqual([
      { reference: "deposit-receipt", amount: "1000", manual_tender: false, verified: true },
      { reference: "partial-deposit", amount: "800", manual_tender: false, verified: true },
      { reference: "partial-provider", amount: "700", manual_tender: false, verified: false },
    ]);
    await db.exec("UPDATE mpesa_deposit_exceptions SET status = 'refunded'");
    expect((await db.query("SELECT reference FROM neo_payment_register(_state => 'refunded')")).rows)
      .toEqual([{ reference: "partial-provider" }]);
    await db.exec("UPDATE reservation_deposits SET status = 'refunded' WHERE reference = 'deposit-receipt'");
    expect(await list()).not.toContain("deposit-provider");
    await db.exec("UPDATE payment_attempts SET amount = 1020.24 WHERE reference = 'folio-receipt'");
    expect(await list()).toContain("folio-provider");

    await db.exec(`
      INSERT INTO pos_payments(id,external_reference) VALUES
        (md5('card')::uuid,'processor-card-1'),(md5('qr')::uuid,'processor-qr-1');
      INSERT INTO payment_attempts(payment_table,payment_id,reference,state,method,linked_table,linked_id,provider_reference) VALUES
        ('pos_payments',md5('card')::uuid,'card-receipt','confirmed','card-terminal',NULL,NULL,NULL),
        ('pos_payments',md5('qr')::uuid,'qr-receipt','confirmed','qr',NULL,NULL,NULL),
        ('payment_intents',gen_random_uuid(),'card-provider','confirmed','card-terminal','pos_payments',md5('card')::uuid,'processor-card-1'),
        ('payment_intents',gen_random_uuid(),'qr-provider','confirmed','qr','pos_payments',md5('qr')::uuid,'processor-qr-1'),
        ('payment_intents',gen_random_uuid(),'distinct-card-reference','confirmed','card-terminal','pos_payments',md5('card')::uuid,'processor-card-2'),
        ('payment_intents',gen_random_uuid(),'pending-card-attempt','pending','card-terminal','pos_payments',md5('card')::uuid,'processor-card-1');
      UPDATE payment_attempts SET currency = NULL WHERE reference = 'card-provider';
    `);
    const collectionReferences = await list();
    expect(collectionReferences).toEqual(expect.arrayContaining([
      "card-receipt", "qr-receipt", "distinct-card-reference", "pending-card-attempt",
    ]));
    expect(collectionReferences).not.toContain("card-provider");
    expect(collectionReferences).not.toContain("qr-provider");
    if (workflowBurstEnabled) {
      await runWorkflowBurst("payment register provider-receipt projection", async () => {
        expect(await list()).toEqual(collectionReferences);
      });
    }
  } finally {
    await db.close();
  }
}, workflowBurstEnabled ? workflowBurstTimeoutMs : 30_000);
