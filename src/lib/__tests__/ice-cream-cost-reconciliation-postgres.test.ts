import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const repair = readFileSync("docs/repair/apply-ice-cream-cost-reconciliation.sql", "utf8");
const org = "c10e5d20-dc04-4959-9db4-4c2afb9d2f8c";
const branch = "c6169bc5-2123-4f2e-a660-c2aa81b83df2";
const item = "dc5b9b41-4ffe-4552-a714-234bbc198305";
const movement = "01e477b5-cf4c-4854-b3ce-1bf36fb55498";
const batch = "82b2b8ab-620d-4927-bc1a-96702c6d14a9";
const originalJournal = "b108622e-b5b6-4e7e-a73f-0c81f6ba7c6d";
const inventoryAccount = "a108622e-b5b6-4e7e-a73f-0c81f6ba7c6d";
const equityAccount = "e108622e-b5b6-4e7e-a73f-0c81f6ba7c6d";
const period = "f108622e-b5b6-4e7e-a73f-0c81f6ba7c6d";

describe("guarded historical ice-cream cost correction", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT NULL::uuid';
      CREATE TABLE stock_items(
        id uuid PRIMARY KEY, organization_id uuid, branch_id uuid, name text, base_unit text,
        purchase_unit text, purchase_to_base numeric, average_cost numeric, last_cost numeric
      );
      CREATE TABLE stock_movements(
        id uuid PRIMARY KEY, organization_id uuid, branch_id uuid, stock_item_id uuid,
        movement_type text, quantity numeric, unit text, unit_cost numeric, value numeric, notes text
      );
      CREATE TABLE stock_batches(
        id uuid PRIMARY KEY, organization_id uuid, stock_item_id uuid, quantity numeric, unit_cost numeric
      );
      CREATE TABLE stock_levels(organization_id uuid, stock_item_id uuid, quantity_on_hand numeric);
      CREATE TABLE branches(id uuid PRIMARY KEY, organization_id uuid);
      CREATE TABLE chart_of_accounts(
        id uuid PRIMARY KEY, organization_id uuid, code text, active boolean, postable boolean, is_header boolean
      );
      CREATE TABLE accounting_periods(
        id uuid PRIMARY KEY, organization_id uuid, starts_on date, ends_on date, status text
      );
      CREATE TABLE journal_entries(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, branch_id uuid,
        journal_number text, journal_type text, accounting_date date, period_id uuid,
        source_module text, source_document_type text, source_document_id uuid, idempotency_key text,
        description text, currency text, total_debit numeric, total_credit numeric, status text,
        created_by uuid, posted_by uuid, posted_at timestamptz, created_at timestamptz DEFAULT now(),
        UNIQUE(organization_id,journal_number), UNIQUE(organization_id,idempotency_key)
      );
      CREATE TABLE journal_entry_lines(
        organization_id uuid, journal_id uuid, line_number integer, account_id uuid,
        description text, debit numeric, credit numeric, branch_id uuid
      );
      CREATE TABLE audit_logs(
        organization_id uuid, branch_id uuid, user_id uuid, action text, module text,
        record_id text, previous_value jsonb, new_value jsonb, reason text
      );
      INSERT INTO stock_items VALUES('${item}','${org}','${branch}','Vanilla Ice Cream 4ltrs','ml','Tub',1,970,970);
      INSERT INTO stock_movements VALUES('${movement}','${org}','${branch}','${item}','opening',4000,'ml',970,3880000,NULL);
      INSERT INTO stock_batches VALUES('${batch}','${org}','${item}',4000,970);
      INSERT INTO stock_levels VALUES('${org}','${item}',4000);
      INSERT INTO branches VALUES('${branch}','${org}');
      INSERT INTO chart_of_accounts VALUES
        ('${inventoryAccount}','${org}','1300',true,true,false),
        ('${equityAccount}','${org}','3000',true,true,false);
      INSERT INTO accounting_periods VALUES('${period}','${org}',date_trunc('month',current_date)::date,(date_trunc('month',current_date)+interval '1 month - 1 day')::date,'open');
      INSERT INTO journal_entries(id,organization_id,branch_id,journal_number,journal_type,accounting_date,period_id,
        source_module,source_document_type,source_document_id,description,currency,total_debit,total_credit,status)
      VALUES('${originalJournal}','${org}','${branch}','JV-ORIGINAL','automatic',current_date,'${period}',
        'inventory','stock_movement:accrual','${movement}','Opening stock','KES',3880000,3880000,'posted');
      INSERT INTO journal_entry_lines VALUES
        ('${org}','${originalJournal}',1,'${inventoryAccount}','Inventory opening',3880000,0,'${branch}'),
        ('${org}','${originalJournal}',2,'${equityAccount}','Opening equity',0,3880000,'${branch}');
      CREATE FUNCTION public.neo_gl_period(_org uuid,_date date) RETURNS uuid
        LANGUAGE sql STABLE AS 'SELECT id FROM accounting_periods WHERE organization_id=_org AND _date BETWEEN starts_on AND ends_on';
      CREATE FUNCTION public.next_document_number(_doc_type text,_prefix text,_branch uuid,_org_override uuid) RETURNS text
        LANGUAGE sql AS 'SELECT ''JV-ICECREAM-CORRECTION''::text';
    `);
  });

  beforeEach(async () => {
    await db.exec(`
      DELETE FROM journal_entry_lines WHERE journal_id <> '${originalJournal}';
      DELETE FROM journal_entries WHERE id <> '${originalJournal}';
      DELETE FROM audit_logs;
      DELETE FROM stock_movements WHERE id <> '${movement}';
      UPDATE stock_items SET purchase_to_base=1, average_cost=970, last_cost=970 WHERE id='${item}';
      UPDATE stock_batches SET unit_cost=970 WHERE id='${batch}';
      UPDATE stock_movements SET unit_cost=970, value=3880000, notes=NULL WHERE id='${movement}';
    `);
  });

  afterAll(async () => { await db?.close(); });

  it("reduces the stock value and posts a balanced, audited adjustment exactly once", async () => {
    await db.exec(repair);
    await db.exec(repair);

    const state = await db.query<{
      base_cost: number; pack_factor: number; on_hand: number; stock_value: number;
      batch_cost: number; movement_value: number; correction_count: number; audit_count: number;
      debit: number; credit: number;
    }>(`
      SELECT i.average_cost::float8 AS base_cost, i.purchase_to_base::float8 AS pack_factor,
        sum(sl.quantity_on_hand)::float8 AS on_hand,
        sum(sl.quantity_on_hand*i.average_cost)::float8 AS stock_value,
        b.unit_cost::float8 AS batch_cost, m.value::float8 AS movement_value,
        (SELECT count(*) FROM journal_entries WHERE idempotency_key='inventory_valuation_correction:${movement}:4l_tub_unit_cost')::int AS correction_count,
        (SELECT count(*) FROM audit_logs WHERE action='stock-unit-cost-reconciled')::int AS audit_count,
        (SELECT sum(debit)::float8 FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journal_id WHERE j.idempotency_key='inventory_valuation_correction:${movement}:4l_tub_unit_cost') AS debit,
        (SELECT sum(credit)::float8 FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journal_id WHERE j.idempotency_key='inventory_valuation_correction:${movement}:4l_tub_unit_cost') AS credit
      FROM stock_items i JOIN stock_levels sl ON sl.stock_item_id=i.id
      JOIN stock_batches b ON b.stock_item_id=i.id JOIN stock_movements m ON m.stock_item_id=i.id
      WHERE i.id='${item}' GROUP BY i.id,b.unit_cost,m.value
    `);
    expect(state.rows[0]).toMatchObject({
      base_cost: 0.2425, pack_factor: 4000, on_hand: 4000, stock_value: 970,
      batch_cost: 0.2425, movement_value: 970, correction_count: 1, audit_count: 1,
      debit: 3879030, credit: 3879030,
    });
  });

  it("refuses to revalue if any later stock movement exists", async () => {
    await db.exec("INSERT INTO stock_movements VALUES(gen_random_uuid(),'" + org + "','" + branch + "','" + item + "','sale',-1,'ml',0.2425,-0.2425,NULL)");
    await expect(db.exec(repair)).rejects.toThrow("Item has 2 stock movements");
    await db.exec("ROLLBACK");
    const current = await db.query<{ average_cost: number }>("SELECT average_cost FROM stock_items WHERE id=$1", [item]);
    expect(Number(current.rows[0]?.average_cost)).toBe(970);
  });
});
