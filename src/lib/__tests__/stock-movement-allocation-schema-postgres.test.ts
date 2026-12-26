import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261215130000_restore_stock_movement_batch_allocations.sql",
  "utf8",
);

describe("stock movement allocation schema repair", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec("CREATE TABLE public.stock_movements(id uuid PRIMARY KEY, movement_type text)");
    await db.exec(migration);
  });
  afterAll(async () => { await db?.close(); });

  it("restores the missing JSONB column with an empty-array default", async () => {
    const { rows } = await db.query<{ data_type: string; column_default: string; is_nullable: string }>(`
      SELECT data_type, column_default, is_nullable
      FROM information_schema.columns
      WHERE table_schema='public' AND table_name='stock_movements' AND column_name='batch_allocations'
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ data_type: "jsonb", is_nullable: "NO" });
    expect(rows[0]?.column_default).toContain("[]");
    await db.exec("INSERT INTO public.stock_movements(id,movement_type) VALUES(gen_random_uuid(),'opening')");
    const inserted = await db.query<{ batch_allocations: unknown }>("SELECT batch_allocations FROM public.stock_movements");
    expect(inserted.rows[0]?.batch_allocations).toEqual([]);
  });

  it("keeps an existing JSONB column and normalizes null allocation rows", async () => {
    const existing = new PGlite();
    try {
      await existing.exec(`CREATE TABLE public.stock_movements(
        id uuid PRIMARY KEY, movement_type text, batch_allocations jsonb
      );
      INSERT INTO public.stock_movements(id,movement_type,batch_allocations)
      VALUES(gen_random_uuid(),'opening',NULL);`);
      await existing.exec(migration);
      const { rows } = await existing.query<{ batch_allocations: unknown }>("SELECT batch_allocations FROM public.stock_movements");
      expect(rows[0]?.batch_allocations).toEqual([]);
    } finally {
      await existing.close();
    }
  });
});
