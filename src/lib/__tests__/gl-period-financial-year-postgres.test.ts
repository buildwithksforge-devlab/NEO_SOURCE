import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261212110000_attach_missing_gl_period_to_financial_year.sql",
  "utf8",
);
const workspace = "00000000-0000-4000-8000-000000000001";
const otherWorkspace = "00000000-0000-4000-8000-000000000002";
const year = "00000000-0000-4000-8000-000000000003";

it("creates one missing period in its configured year and preserves finance scope and closed periods", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${workspace}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${workspace}'::uuid $$;
      CREATE TABLE financial_years (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
        starts_on date, ends_on date, status text);
      CREATE TABLE accounting_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
        financial_year_id uuid NOT NULL REFERENCES financial_years, name text, starts_on date, ends_on date, status text);
      CREATE FUNCTION fin_period_for(uuid,date) RETURNS accounting_periods LANGUAGE sql AS $$
        SELECT * FROM accounting_periods WHERE organization_id=$1 AND $2 BETWEEN starts_on AND ends_on LIMIT 1
      $$;
      CREATE FUNCTION neo_gl_period(_org uuid, _date date) RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
      GRANT EXECUTE ON FUNCTION neo_gl_period(uuid,date) TO authenticated;
      INSERT INTO financial_years VALUES ('${year}','${workspace}','2025-01-15','2025-12-31','open');
    `);
    await db.exec(migration);
    const grants = await db.query(`SELECT
      has_function_privilege('authenticated','neo_gl_period(uuid,date)','EXECUTE') AS staff,
      has_function_privilege('anon','neo_gl_period(uuid,date)','EXECUTE') AS anonymous`);
    expect(grants.rows).toEqual([{ staff: true, anonymous: false }]);
    const { rows: [created] } = await db.query<{ id: string }>(
      "SELECT neo_gl_period($1, DATE '2025-01-20') AS id", [workspace],
    );
    const period = await db.query(
      "SELECT financial_year_id, starts_on::text, ends_on::text, status FROM accounting_periods WHERE id=$1",
      [created!.id],
    );
    expect(period.rows).toEqual([{
      financial_year_id: year, starts_on: "2025-01-15", ends_on: "2025-01-31", status: "open",
    }]);
    const repeated = await db.query("SELECT neo_gl_period($1, DATE '2025-01-22') AS id", [workspace]);
    expect(repeated.rows).toEqual([created]);

    await db.query("UPDATE accounting_periods SET status='closed' WHERE id=$1", [created!.id]);
    const closed = await db.query("SELECT neo_gl_period($1, DATE '2025-01-22') AS id", [workspace]);
    expect(closed.rows).toEqual([created]);
    const denied = (date: string, organization = workspace) =>
      db.query("SELECT neo_gl_period($1, $2)", [organization, date]);
    await expect(denied("2024-12-01")).rejects.toThrow(/exactly one financial year/);
    await expect(denied("2025-01-20", otherWorkspace)).rejects.toThrow(/outside your workspace/);

    await db.query(`INSERT INTO accounting_periods(organization_id,financial_year_id,starts_on,ends_on,status)
      VALUES ($1,$2,'2025-02-01','2025-02-10','closed')`, [workspace, year]);
    await expect(denied("2025-02-20")).rejects.toThrow(/overlapping accounting periods/);
    await db.query(`INSERT INTO financial_years(organization_id,starts_on,ends_on,status)
      VALUES ($1,'2025-06-01','2026-05-31','open')`, [workspace]);
    await expect(denied("2025-06-11")).rejects.toThrow(/exactly one financial year/);
    await db.query("UPDATE financial_years SET status='closed' WHERE id=$1", [year]);
    await expect(denied("2025-03-11")).rejects.toThrow(/open financial year/);
  } finally {
    await db.close();
  }
}, 30_000);
