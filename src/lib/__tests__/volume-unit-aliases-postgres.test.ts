import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261215140000_canonical_volume_unit_aliases.sql",
  "utf8",
);

describe("canonical volume unit aliases", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE TABLE public.uom_units (
        organization_id uuid,
        code text NOT NULL,
        label text NOT NULL,
        dimension text NOT NULL,
        base_code text NOT NULL,
        factor_to_base numeric NOT NULL
      );
      INSERT INTO public.uom_units VALUES
        (NULL,'l','Litres','volume','ml',1000),
        (NULL,'ml','Millilitres','volume','ml',1);
      CREATE FUNCTION public.current_org_id() RETURNS uuid
        LANGUAGE sql STABLE AS 'SELECT NULL::uuid';
    `);
    await db.exec(migration);
  });

  afterAll(async () => { await db?.close(); });

  it.each([
    [4, "litre", "ml", 4000],
    [4, "litres", "ml", 4000],
    [4, "liter", "ml", 4000],
    [4, "liters", "ml", 4000],
    [4000, "ml", "litres", 4],
    [2.5, "litres", "l", 2.5],
  ])("converts %s %s to %s without changing the physical quantity", async (qty, from, to, expected) => {
    const { rows } = await db.query<{ converted: number }>(
      "SELECT public.inventory_convert_strict($1,$2,$3)::float8 AS converted",
      [qty, from, to],
    );
    expect(rows[0]?.converted).toBe(expected);
  });

  it("still rejects incompatible dimensions instead of silently treating them as 1:1", async () => {
    await expect(db.query(
      "SELECT public.inventory_convert_strict(1,'litres','kg')",
    )).rejects.toThrow("No unit conversion from litres to kg");
  });
});
