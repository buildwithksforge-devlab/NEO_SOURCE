import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { compareCardPayout } from "@/lib/card-payout";

function migrationFunction(file: string, name: string) {
  const sql = readFileSync(`supabase/migrations/${file}`, "utf8");
  const command = sql.match(new RegExp(
    `CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?AS (\\$[a-zA-Z_]*\\$)[\\s\\S]*?\\1;`,
  ));
  if (!command) throw new Error(`Missing ${name} in ${file}`);
  return command[0];
}

it("keeps card collection in clearing even when a bank payout account is specified", async () => {
  const db = new PGlite();
  const org = "83000000-0000-4000-8000-000000000001";
  const otherOrg = "83000000-0000-4000-8000-000000000002";
  const account = "83000000-0000-4000-8000-000000000003";
  const ledger = "83000000-0000-4000-8000-000000000004";
  try {
    await db.exec(`
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE TABLE bank_accounts (id uuid, organization_id uuid, gl_account_id uuid, active boolean);
      CREATE TABLE chart_of_accounts (id uuid, organization_id uuid, code text, active boolean, postable boolean, is_header boolean);
      CREATE FUNCTION neo_gl_settlement_code_for(uuid, text) RETURNS text LANGUAGE sql AS $$
        SELECT CASE WHEN replace($2, '-', '_') IN ('card','card_terminal','credit_card','debit_card')
          THEN '1040' ELSE '1020' END
      $$;
      INSERT INTO bank_accounts VALUES ('${account}', '${org}', '${ledger}', true);
      INSERT INTO chart_of_accounts VALUES ('${ledger}', '${org}', '1015', true, true, false);
    `);
    await db.exec(readFileSync("supabase/migrations/20261004120000_card_payments_use_clearing_before_bank_settlement.sql", "utf8"));
    const codes = await db.query(`
      SELECT
        neo_gl_account_code($1, 'card', $2) AS standalone,
        neo_gl_account_code($1, 'card-terminal', $2) AS integrated,
        neo_gl_cash_code($1, 'credit_card', $2) AS legacy,
        neo_gl_account_code($1, 'bank_transfer', $2) AS transfer,
        neo_gl_account_code($3, 'bank_transfer', $2) AS foreign_destination
    `, [org, account, otherOrg]);
    expect(codes.rows).toEqual([{
      standalone: "1040", integrated: "1040", legacy: "1040", transfer: "1015", foreign_destination: "1020",
    }]);
  } finally {
    await db.close();
  }
}, 30_000);

it("reconciles an imported net credit to a posted clearing journal and rejects a duplicate posting", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE SCHEMA auth;
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '10000000-0000-0000-0000-000000000001'::uuid $$;
      CREATE FUNCTION has_permission(text,text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.finance',true)='on' $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.finance',true)='on' $$;
      CREATE FUNCTION neo_system_posting() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE TABLE bank_accounts(id uuid PRIMARY KEY, organization_id uuid);
      CREATE TABLE bank_statement_entries(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, bank_account_id uuid,
        value_date date, description text NOT NULL DEFAULT '', external_reference text NOT NULL DEFAULT '',
        amount numeric(18,2), direction text, fees numeric, imported_by uuid,
        status text NOT NULL DEFAULT 'unreconciled'
          CHECK (status IN ('unreconciled','partially_reconciled','reconciled','exception','disputed'))
      );
      CREATE UNIQUE INDEX statement_identity ON bank_statement_entries
        (bank_account_id,value_date,amount,coalesce(external_reference,''),coalesce(description,''));
      CREATE TABLE audit_logs(organization_id uuid,action text,module text,record_id text,new_value jsonb,reason text);
      CREATE TABLE accounting_periods(id uuid,status text,name text);
      CREATE FUNCTION fin_period_for(uuid,date) RETURNS SETOF accounting_periods LANGUAGE sql AS $$ SELECT * FROM accounting_periods $$;
      CREATE TABLE chart_of_accounts(id int, active boolean, postable boolean, is_header boolean);
      CREATE TABLE journal_entries(
        id uuid PRIMARY KEY,organization_id uuid,status text,accounting_date date,journal_type text,
        source_document_type text,source_document_id uuid,total_debit numeric,total_credit numeric,
        period_id uuid,posted_by uuid,posted_at timestamptz
      );
      CREATE TABLE journal_entry_lines(journal_id uuid,account_id int,debit numeric,credit numeric);
      INSERT INTO bank_accounts VALUES ('20000000-0000-0000-0000-000000000001',current_org_id());
      INSERT INTO bank_accounts VALUES ('20000000-0000-0000-0000-000000000002',gen_random_uuid());
      INSERT INTO accounting_periods VALUES (gen_random_uuid(),'open','Test December');
      INSERT INTO chart_of_accounts VALUES (1040,true,true,false),(1015,true,true,false),(6100,true,true,false),(4000,true,true,false);
    `);
    await db.exec(readFileSync("supabase/migrations/20261213160000_bank_statement_import_contract.sql", "utf8"));
    await db.exec(migrationFunction("20260824061411_4a5ea0a9-50b0-432e-9dfa-20e867f53f07.sql", "fin_post_journal"));
    const bank = "20000000-0000-0000-0000-000000000001";
    const collection = "30000000-0000-0000-0000-000000000001";
    const payout = "30000000-0000-0000-0000-000000000002";
    const duplicate = "30000000-0000-0000-0000-000000000003";
    const statement = JSON.stringify([{ amount: 970, value_date: "2026-12-13", reference: "TEST-PAYOUT-1" }]);
    const importLine = () => db.query("SELECT neo_bank_statement_import($1,$2) result", [bank, statement]);
    await db.exec("SET test.finance='off'");
    await expect(importLine()).rejects.toThrow(/not permitted/i);
    await db.exec("SET test.finance='on'");
    expect((await db.query("SELECT neo_bank_statement_import($1,$2) result", [
      "20000000-0000-0000-0000-000000000002", statement,
    ])).rows).toEqual([{ result: { ok: false, reason: "account_not_found" } }]);
    expect((await importLine()).rows).toEqual([{ result: { ok: true, imported: 1, skipped: 0 } }]);
    expect((await importLine()).rows).toEqual([{ result: { ok: true, imported: 0, skipped: 1 } }]);
    const { rows: [credit] } = await db.query<{ id: string; amount: string }>("SELECT id, amount::text FROM bank_statement_entries");
    if (!credit) throw new Error("Expected an imported payout credit");
    expect(compareCardPayout("KES", {
      gross: "1000", fees: "30", refunds: "", chargebacks: "", adjustments: "", bankCredit: credit.amount,
    })).toEqual({ matches: true, expected: "970.00", difference: "0.00" });
    await db.query(`
      INSERT INTO journal_entries (id,organization_id,status,accounting_date,journal_type,source_document_type,source_document_id)
      VALUES ($1,current_org_id(),'draft','2026-12-13','standard','pos-payment',$1),
             ($2,current_org_id(),'draft','2026-12-13','standard','card-payout',$4),
             ($3,current_org_id(),'draft','2026-12-13','standard','card-payout',$4)
    `, [collection, payout, duplicate, credit.id]);
    await db.query(`
      INSERT INTO journal_entry_lines VALUES ($1,1040,1000,0),($1,4000,0,1000),
        ($2,1015,970,0),($2,6100,30,0),($2,1040,0,1000),
        ($3,1015,970,0),($3,6100,30,0),($3,1040,0,1000)
    `, [collection, payout, duplicate]);
    for (const journal of [collection, payout]) {
      expect((await db.query("SELECT fin_post_journal($1) result", [journal])).rows[0])
        .toMatchObject({ result: { ok: true, journal_id: journal } });
    }
    expect((await db.query("SELECT fin_post_journal($1) result", [payout])).rows[0])
      .toMatchObject({ result: { ok: true, already_posted: true } });
    await expect(db.query("SELECT fin_post_journal($1)", [duplicate])).rejects.toThrow(/already been posted/);
    expect((await db.query(`
      SELECT l.account_id, sum(l.debit-l.credit)::int AS balance
      FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journal_id
      WHERE j.status='posted' GROUP BY l.account_id ORDER BY l.account_id
    `)).rows).toEqual([
      { account_id: 1015, balance: 970 }, { account_id: 1040, balance: 0 },
      { account_id: 4000, balance: -1000 }, { account_id: 6100, balance: 30 },
    ]);
  } finally {
    await db.close();
  }
}, 30_000);
