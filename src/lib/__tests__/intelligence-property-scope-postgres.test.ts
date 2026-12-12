import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("keeps the property briefing out of narrower work scopes and refuses unassigned properties", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT md5('org')::uuid $$;
      CREATE FUNCTION current_access_scope() RETURNS text LANGUAGE sql AS $$ SELECT current_setting('test.staff_scope') $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1=md5('assigned')::uuid $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='ai' AND $2='view' $$;
      CREATE FUNCTION neo_fact_timezone(uuid,uuid) RETURNS text LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'Reached briefing data boundary'; END;
      $$;
      CREATE TABLE branches (id uuid, organization_id uuid);
      INSERT INTO branches VALUES (md5('assigned')::uuid,current_org_id()), (md5('unassigned')::uuid,current_org_id());
    `);
    const original = readFileSync("supabase/migrations/20260822132244_42e38318-ca81-4399-9fed-3d814edc3bec.sql", "utf8")
      .match(/CREATE OR REPLACE FUNCTION public\.neo_intelligence[\s\S]+?\$function\$;/)?.[0];
    if (!original) throw new Error("Intelligence baseline missing");
    await db.exec(original);
    const migration = readFileSync("supabase/migrations/20261212151500_scope_intelligence_property_aggregates.sql", "utf8");
    await db.exec(migration);
    await db.exec(migration);

    const check = (branch: string | null) => db.query("SELECT neo_intelligence(md5($1)::uuid) AS result", [branch]);
    await db.exec("SET test.staff_scope='department'");
    expect((await check("assigned")).rows).toEqual([{ result: { authorised: false, reason: "property_scope_required" } }]);
    await db.exec("SET test.staff_scope='branch'");
    expect((await check(null)).rows).toEqual([{ result: { authorised: false, reason: "property_scope_required" } }]);
    expect((await check("unassigned")).rows).toEqual([{ result: { authorised: false, reason: "property_outside_scope" } }]);
    await expect(check("assigned")).rejects.toThrow("Reached briefing data boundary");
    await db.exec("SET test.staff_scope='organisation'");
    await expect(check(null)).rejects.toThrow("Reached briefing data boundary");
  } finally {
    await db.close();
  }
}, 30_000);
