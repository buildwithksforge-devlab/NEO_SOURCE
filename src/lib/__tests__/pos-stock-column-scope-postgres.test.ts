import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("qualifies standard, modifier and committed stock without changing their quantities or grants", async () => {
  const db = new PGlite();
  const stock = "00000000-0000-0000-0000-000000000001";
  const location = "00000000-0000-0000-0000-000000000002";
  const requirements = `neo_pos_effective_item_requirements(null,null,null,null,1,'[]')`;
  const shortfalls = `neo_pos_stock_shortfalls(null,null,null,null,1,null,'[]')`;
  try {
    await db.exec(`
      CREATE FUNCTION neo_pos_effective_item_requirements(uuid,uuid,uuid,uuid,numeric,jsonb)
      RETURNS TABLE(stock_item_id uuid,location_id uuid,required_base numeric,checkable boolean)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $$
      BEGIN RETURN QUERY WITH standard_requirements AS (
        SELECT '${stock}'::uuid stock_item_id, '${location}'::uuid location_id, 2::numeric quantity_base, true checkable
      ), modifier_requirements AS (
        SELECT s.stock_item_id,s.location_id,1::numeric quantity_base,s.checkable FROM standard_requirements s
      ), combined AS (
        SELECT stock_item_id, location_id, quantity_base, checkable FROM standard_requirements
        UNION ALL SELECT stock_item_id, location_id, quantity_base, checkable FROM modifier_requirements
      ) SELECT c.stock_item_id,c.location_id,sum(c.quantity_base),c.checkable FROM combined c GROUP BY 1,2,4;
      END $$;
      CREATE FUNCTION neo_pos_stock_shortfalls(uuid,uuid,uuid,uuid,numeric,uuid,jsonb)
      RETURNS TABLE(stock_item_id uuid,location_id uuid,committed numeric)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $$
      BEGIN RETURN QUERY WITH outstanding_requirements AS (
        SELECT r.* FROM ${requirements} r
      ), committed_totals AS (
        SELECT stock_item_id, location_id, GREATEST(SUM(required_base), 0) AS quantity_committed
        FROM outstanding_requirements WHERE checkable IS TRUE GROUP BY stock_item_id, location_id
      ) SELECT c.stock_item_id,c.location_id,c.quantity_committed FROM committed_totals c;
      END $$;
      REVOKE EXECUTE ON FUNCTION neo_pos_stock_shortfalls(uuid,uuid,uuid,uuid,numeric,uuid,jsonb) FROM PUBLIC;
      CREATE ROLE ordinary;
    `);
    await expect(db.query(`SELECT * FROM ${requirements}`)).rejects.toThrow(/stock_item_id.*ambiguous/);
    await expect(db.query(`SELECT * FROM ${shortfalls}`)).rejects.toThrow(/stock_item_id.*ambiguous/);
    const sql = readFileSync("supabase/migrations/20261208110000_pos_stock_requirement_column_scope.sql", "utf8");
    await db.exec(sql);
    await db.exec(sql);
    expect((await db.query(`SELECT stock_item_id,location_id,required_base::int AS required FROM ${requirements}`)).rows)
      .toEqual([{ stock_item_id: stock, location_id: location, required: 3 }]);
    expect((await db.query(`SELECT committed::int FROM ${shortfalls}`)).rows).toEqual([{ committed: 3 }]);
    expect((await db.query(`SELECT has_function_privilege('ordinary',
      'neo_pos_stock_shortfalls(uuid,uuid,uuid,uuid,numeric,uuid,jsonb)','EXECUTE') AS allowed`)).rows)
      .toEqual([{ allowed: false }]);
  } finally {
    await db.close();
  }
}, 30000);
