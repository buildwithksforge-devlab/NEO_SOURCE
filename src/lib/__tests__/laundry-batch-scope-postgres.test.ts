import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const [org, property, otherProperty, batch, otherBatch, worker, otherWorker, first, second] =
  [id(1), id(2), id(3), id(4), id(5), id(6), id(7), id(8), id(9)] as const;

describe("laundry assignment and linen handback database boundary", () => {
  let db: PGlite;
  const count = async () => (await db.query<{ movements: number; incidents: number }>(`
    SELECT (SELECT count(*)::integer FROM linen_movements) AS movements,
           (SELECT count(*)::integer FROM linen_incidents) AS incidents
  `)).rows[0];
  const returnLines = (lines: unknown, target = batch) =>
    db.query(`SELECT neo_laundry_batch_return($1, $2::jsonb) AS result`, [target, JSON.stringify(lines)]);
  const valid = [
    { id: first, returned_quantity: 3, damaged_quantity: 1 },
    { id: second, returned_quantity: 1.5, damaged_quantity: 0 },
  ];

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${worker}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION has_exact_permission(text,text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1 = '${property}'::uuid $$;
      CREATE FUNCTION neo_assert_worker_scope(uuid,uuid,text) RETURNS uuid LANGUAGE plpgsql AS $$
        BEGIN
          IF $1 IS DISTINCT FROM '${worker}'::uuid OR $2 IS DISTINCT FROM '${property}'::uuid OR $3 <> 'laundry'
            THEN RAISE EXCEPTION 'Worker is outside the active property or department'; END IF;
          RETURN $1;
        END
      $$;
      CREATE TABLE laundry_batches(id uuid PRIMARY KEY, organization_id uuid, branch_id uuid, attendant_id uuid,
        status text, notes text, source_department_id uuid, guest_order_id uuid, completed_at timestamptz);
      CREATE TABLE laundry_batch_items(id uuid PRIMARY KEY, batch_id uuid, organization_id uuid, linen_item_id uuid,
        item_kind text, guest_laundry_item_id uuid, description text, quantity numeric, returned_quantity numeric,
        damaged_quantity numeric, missing_quantity numeric);
      CREATE TABLE guest_laundry_items(id uuid, organization_id uuid, counted_quantity numeric, condition_notes text);
      CREATE TABLE guest_laundry_orders(id uuid, organization_id uuid, discrepancy_notes text);
      CREATE TABLE linen_movements(organization_id uuid, branch_id uuid, linen_item_id uuid, from_state text,
        to_state text, from_department_id uuid, to_department_id uuid, batch_id uuid, quantity numeric,
        received_quantity numeric, discrepancy numeric, performed_by uuid, confirmed_by uuid, confirmed_at timestamptz);
      CREATE TABLE linen_incidents(organization_id uuid, branch_id uuid, linen_item_id uuid, quantity numeric,
        department_id uuid, reason text, condition text, responsible_process text, reported_by uuid, status text);
    `);
    await db.exec(readFileSync("supabase/migrations/20261214080000_scope_laundry_assignment_and_handback.sql", "utf8"));
  });

  beforeEach(async () => {
    await db.exec(`
      TRUNCATE laundry_batches, laundry_batch_items, linen_movements, linen_incidents;
      INSERT INTO laundry_batches (id, organization_id, branch_id, status) VALUES
        ('${batch}', '${org}', '${property}', 'ready'), ('${otherBatch}', '${org}', '${otherProperty}', 'ready');
      INSERT INTO laundry_batch_items (id, batch_id, organization_id, linen_item_id, item_kind, quantity) VALUES
        ('${first}', '${batch}', '${org}', '${id(10)}', 'linen', 5), ('${second}', '${batch}', '${org}', '${id(11)}', 'linen', 1.5);
    `);
  });

  afterAll(async () => { await db?.close(); });

  it("uses property and worker scope for the assignment", async () => {
    const assign = (target: string, attendant: string) => db.query(`SELECT neo_laundry_batch_assign($1, $2, null) AS result`, [target, attendant]);
    await expect(assign(otherBatch, worker)).rejects.toThrow("outside the selected property");
    await expect(assign(batch, otherWorker)).rejects.toThrow("Worker is outside");
    expect((await assign(batch, worker)).rows[0]).toMatchObject({ result: { ok: true, batch, attendant: worker } });
  });

  it("rejects foreign, partial, duplicate and negative counts without posting any movements", async () => {
    await expect(returnLines(valid, otherBatch)).rejects.toThrow("outside the selected property");
    await expect(returnLines([valid[0]])).rejects.toThrow("every batch line exactly once");
    await expect(returnLines([valid[0], valid[0]])).rejects.toThrow("every batch line exactly once");
    await expect(returnLines([valid[0], { ...valid[1], id: id(99) }])).rejects.toThrow("does not belong");
    await expect(returnLines([valid[0], { ...valid[1], damaged_quantity: -1 }])).rejects.toThrow("non-negative");
    expect(await count()).toEqual({ movements: 0, incidents: 0 });
  });

  it("keeps the exact quantities and refuses to post again after completion", async () => {
    expect((await returnLines(valid)).rows[0]).toMatchObject({ result: { ok: true, incidents: 2 } });
    await expect(returnLines(valid)).rejects.toThrow("Only ready or handed-over batches");
    expect(await count()).toEqual({ movements: 2, incidents: 2 });
    expect((await db.query(`SELECT returned_quantity FROM laundry_batch_items WHERE id = $1`, [second])).rows[0])
      .toEqual({ returned_quantity: "1.5" });
  });
});
