import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261207130000_preserve_property_department_assignments.sql", "utf8",
);

it("moves each staff assignment only within its property and preserves assignments without a target", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE departments(id integer PRIMARY KEY, organization_id uuid, branch_id integer,
        catalogue_key text, active boolean, department_status text, created_at timestamptz DEFAULT now());
      CREATE TABLE profiles(id integer PRIMARY KEY, organization_id uuid, branch_id integer, department_id integer);
      CREATE TABLE roles(id integer PRIMARY KEY, organization_id uuid, department_id integer);
      CREATE FUNCTION neo_align_departments(_org uuid) RETURNS void LANGUAGE plpgsql AS $$
      DECLARE _id integer := 1;
      BEGIN
        UPDATE profiles SET department_id = (SELECT id FROM departments WHERE organization_id = _org AND catalogue_key = 'food-and-beverage' LIMIT 1)
     WHERE organization_id = _org AND department_id = _id;
        UPDATE roles SET department_id = (SELECT id FROM departments WHERE organization_id = _org AND catalogue_key = 'food-and-beverage' LIMIT 1)
     WHERE organization_id = _org AND department_id = _id;
      END $$;
      INSERT INTO departments(id,organization_id,branch_id,catalogue_key,active,department_status) VALUES
        (1,'00000000-0000-0000-0000-000000000001',1,'bar',true,'active'),
        (2,'00000000-0000-0000-0000-000000000001',3,'food-and-beverage',true,'active'),
        (3,'00000000-0000-0000-0000-000000000001',1,'food-and-beverage',true,'active'),
        (4,'00000000-0000-0000-0000-000000000001',2,'food-and-beverage',false,'active');
      INSERT INTO profiles VALUES (1,'00000000-0000-0000-0000-000000000001',1,1),
        (2,'00000000-0000-0000-0000-000000000001',2,1);
      INSERT INTO roles VALUES (1,'00000000-0000-0000-0000-000000000001',1);
    `);
    await db.exec(migration);
    await db.exec(migration);
    await db.exec("SELECT neo_align_departments('00000000-0000-0000-0000-000000000001')");
    expect((await db.query("SELECT department_id FROM profiles ORDER BY id")).rows)
      .toEqual([{ department_id: 3 }, { department_id: 1 }]);
    expect((await db.query("SELECT department_id FROM roles")).rows).toEqual([{ department_id: 3 }]);
  } finally {
    await db.close();
  }
}, 20_000);

it("keeps a configured finance calendar when repairing workspace defaults", async () => {
  const db = new PGlite();
  const configured = "00000000-0000-0000-0000-000000000001";
  const fresh = "00000000-0000-0000-0000-000000000002";
  try {
    await db.exec(`
      CREATE TABLE public.accounting_periods(organization_id uuid, starts_on date, ends_on date);
      CREATE FUNCTION public.neo_seed_workspace_finance_defaults(org uuid) RETURNS void LANGUAGE plpgsql AS $$
      DECLARE fy uuid; y integer := extract(year from current_date)::integer;
      BEGIN
        IF fy IS NULL THEN
          INSERT INTO public.accounting_periods VALUES(org,make_date(y,1,1),make_date(y,12,31));
        END IF;
      END $$;
      INSERT INTO public.accounting_periods VALUES('${configured}',date_trunc('year',current_date)::date,
        (date_trunc('year',current_date) + interval '1 month - 1 day')::date);
    `);
    await db.exec(readFileSync(
      "supabase/migrations/20261207131000_preserve_configured_finance_calendars_on_backfill.sql", "utf8",
    ));
    await db.query("SELECT public.neo_seed_workspace_finance_defaults($1), public.neo_seed_workspace_finance_defaults($2)",
      [configured, fresh]);
    const periods = await db.query("SELECT organization_id, extract(month from ends_on)::integer AS last_month FROM accounting_periods ORDER BY organization_id");
    expect(periods.rows).toEqual([
      { organization_id: configured, last_month: 1 },
      { organization_id: fresh, last_month: 12 },
    ]);
  } finally {
    await db.close();
  }
}, 20_000);
