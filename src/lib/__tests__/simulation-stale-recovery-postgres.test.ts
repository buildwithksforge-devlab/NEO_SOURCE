import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("recovers a months-old run while retaining results and other workspaces' runs", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$
        SELECT '00000000-0000-0000-0000-000000000001'::uuid
      $$;
      CREATE FUNCTION is_org_admin_for(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE TABLE neo_test_runs (
        id int PRIMARY KEY, control_org_id uuid, status text, totals jsonb, started_at timestamptz,
        heartbeat_at timestamptz, updated_at timestamptz, finished_at timestamptz,
        duration_ms integer, failure_detail text
      );
      CREATE TABLE neo_test_results (id int PRIMARY KEY, run_id int, status text);
      INSERT INTO neo_test_runs (id,control_org_id,status,started_at,heartbeat_at) VALUES
        (1,current_org_id(),'running',now()-interval '85 days',now()-interval '85 days'),
        (2,current_org_id(),'running',now()-interval '20 minutes',now()),
        (3,'00000000-0000-0000-0000-000000000002','running',now()-interval '85 days',NULL);
      INSERT INTO neo_test_results VALUES (1,1,'pass'), (2,1,'fail');
    `);
    const original = readFileSync(
      "supabase/migrations/20260914074407_8f94620a-3512-4558-9541-cf83036f2a66.sql",
      "utf8",
    ).match(/CREATE OR REPLACE FUNCTION public\.neo_test_run_recover_stale[\s\S]+?\$function\$;/)?.[0];
    if (!original) throw new Error("The historical recovery definition is missing.");
    await db.exec(original);
    const recover = () => db.query("SELECT neo_test_run_recover_stale() AS repaired");
    await expect(recover()).rejects.toThrow(/out of range/);
    const migration = readFileSync(
      "supabase/migrations/20261208103000_simulation_stale_run_duration_overflow.sql",
      "utf8",
    );
    await db.exec(migration);
    await db.exec(migration);
    expect((await recover()).rows).toEqual([{ repaired: 1 }]);
    expect((await db.query("SELECT id,status,duration_ms,totals FROM neo_test_runs ORDER BY id")).rows)
      .toMatchObject([
        { id: 1, status: "interrupted", duration_ms: 2147483647, totals: { passed: 1, failed: 1 } },
        { id: 2, status: "running" },
        { id: 3, status: "running" },
      ]);
    expect((await db.query("SELECT id FROM neo_test_results ORDER BY id")).rows).toEqual([{ id: 1 }, { id: 2 }]);
  } finally {
    await db.close();
  }
}, 30_000);
