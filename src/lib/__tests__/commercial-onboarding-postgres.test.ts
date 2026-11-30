import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
const read = (path: string) =>
  readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const migration = (name: string) => read("supabase/migrations/" + name);
function definition(file: string, name: string) {
  const match = migration(file).match(
    new RegExp(
      `CREATE OR REPLACE FUNCTION public\\.${name}\\([^]*?\\bAS\\s+(\\$[a-z_]*\\$)[^]*?\\1\\s*;`,
      "i",
    ),
  );
  if (!match) throw new Error(`Missing canonical function ${name}`);
  return match[0];
}
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const org = id(1),
  branch = id(2),
  customer = id(3),
  room = id(4),
  rate = id(5),
  account = id(6),
  equity = id(7);
let db: PGlite;

describe("commercial onboarding executes canonical reservation and journal creation", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${id(9)}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION is_active_staff() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION current_access_scope() RETURNS text LANGUAGE sql AS $$ SELECT 'property'::text $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$
        SELECT coalesce(current_setting('test.denied',true),'')<>$1||'.'||$2 $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${branch}'::uuid $$;
      CREATE FUNCTION neo_fact_currency(uuid,uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'KES'::text $$;
      CREATE FUNCTION neo_local_today(uuid) RETURNS date LANGUAGE sql AS $$ SELECT date '2026-01-01' $$;
      CREATE FUNCTION neo_system_posting() RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('neo.system_posting',true)='on' $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION next_document_number(text,text,uuid) RETURNS text LANGUAGE sql AS $$ SELECT gen_random_uuid()::text $$;
      CREATE TABLE organizations(id uuid PRIMARY KEY);
      CREATE TABLE branches(id uuid PRIMARY KEY,organization_id uuid);
      CREATE TABLE customers(id uuid PRIMARY KEY,organization_id uuid);
      CREATE TABLE corporate_accounts(id uuid PRIMARY KEY);
      CREATE TABLE group_bookings(id uuid PRIMARY KEY);
      CREATE TABLE room_types(id uuid PRIMARY KEY);
      CREATE TABLE meal_plans(id uuid PRIMARY KEY);
      CREATE TABLE loyalty_accounts(id uuid PRIMARY KEY);
      CREATE TABLE rooms(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,room_type_id uuid,status text);
      CREATE TABLE rate_plans(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,room_type_id uuid,
        meal_plan_id uuid,status text,currency text);
      CREATE TABLE data_migration_batches(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,
        data_type text,reference text,stage text,status text,row_count integer,reversed_at timestamptz,
        imported_rows integer,failed_rows integer,processed_rows integer,import_summary jsonb);
      CREATE TABLE data_migration_rows(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,
        batch_id uuid REFERENCES data_migration_batches(id) ON DELETE CASCADE,row_number integer,
        normalized_values jsonb,action text,status text,imported_at timestamptz,imported_record_id uuid,
        severity text,error_message text,UNIQUE(batch_id,row_number));
      ALTER TABLE data_migration_batches ENABLE ROW LEVEL SECURITY;
      ALTER TABLE data_migration_rows ENABLE ROW LEVEL SECURITY;
      CREATE POLICY batch_scope ON data_migration_batches TO authenticated USING(organization_id=current_org_id());
      CREATE POLICY row_scope ON data_migration_rows TO authenticated USING(EXISTS(
        SELECT 1 FROM data_migration_batches b WHERE b.id=batch_id AND b.organization_id=data_migration_rows.organization_id));
      GRANT SELECT ON data_migration_batches,data_migration_rows TO authenticated;
    `);
    const reservationSchema = migration(
      "20260811154839_f848389a-50b2-4fb5-baad-f4be5f29ccd8.sql",
    ).match(/CREATE TABLE public\.reservations \([^]*?\n\);/)![0];
    await db.exec(reservationSchema);
    await db.exec(`ALTER TABLE reservations ADD COLUMN deposit_basis text, ADD COLUMN deposit_value numeric,
      ADD COLUMN rate_source text, ADD COLUMN rate_override_reason text, ADD COLUMN rate_quoted_amount numeric,
      ADD COLUMN idempotency_key text;
      CREATE TABLE reservation_history(organization_id uuid,reservation_id uuid,action text,new_value jsonb,changed_by uuid);
      CREATE TABLE fixture_assignments(reservation_id uuid,room_id uuid);
      CREATE TABLE audit_logs(organization_id uuid,branch_id uuid,user_id uuid,action text,module text,record_id text,old_value jsonb,new_value jsonb);
      -- Controlled boundary doubles: these are not full PMS availability or room-readiness acceptance.
      CREATE FUNCTION pms_available_rooms(uuid,date,date,uuid,integer,integer,uuid)
      RETURNS TABLE(room_id uuid) LANGUAGE sql AS $$ SELECT r.id FROM rooms r WHERE r.branch_id=$1
        AND NOT EXISTS(SELECT 1 FROM reservations s WHERE s.room_id=r.id AND s.status='confirmed'
          AND s.arrival_date<$3 AND s.departure_date>$2) $$;
      CREATE FUNCTION pms_assign_room(uuid,uuid,text) RETURNS void LANGUAGE sql AS $$ INSERT INTO fixture_assignments VALUES($1,$2) $$;
      CREATE FUNCTION neo_reservation_confirmation_number(uuid) RETURNS text LANGUAGE sql AS $$ SELECT gen_random_uuid()::text $$;
      CREATE FUNCTION emit_domain_event(uuid,uuid,text,text,uuid,jsonb,text,uuid) RETURNS void LANGUAGE sql AS $$ SELECT $$;
    `);
    await db.exec(
      read("scripts/fixtures/commercial-onboarding/accounting.sql"),
    );
    await db.exec(
      definition(
        "20261023184500_f02_reservation_create_deposit_integration.sql",
        "neo_reservation_create",
      ),
    );
    await db.exec(
      definition(
        "20260824061411_4a5ea0a9-50b0-432e-9dfa-20e867f53f07.sql",
        "fin_post_journal",
      ),
    );
    await db.exec(
      definition(
        "20261114013000_shared_workspace_workflows.sql",
        "neo_gl_post",
      ),
    );
    await db.exec(
      migration("20261129123000_operational_record_prerequisite.sql"),
    );
    await db.exec(migration("20261129130000_commercial_onboarding.sql"));
    await db.exec(
      migration("20261129133000_onboarding_failed_row_correction.sql"),
    );
  }, 60000);
  afterAll(async () => {
    await db?.close();
  });
  beforeEach(async () => {
    await db.exec(`TRUNCATE audit_logs,data_migration_rows,data_migration_batches,reservations,fixture_assignments,
      reservation_history,rooms,rate_plans,customers,branches,organizations,room_types,
      journal_entry_lines,journal_entries,chart_of_accounts,accounting_periods CASCADE;
      SELECT set_config('test.denied','',false);
      INSERT INTO organizations VALUES('${org}');
      INSERT INTO branches VALUES('${branch}','${org}');
      INSERT INTO customers VALUES('${customer}','${org}');
      INSERT INTO room_types VALUES('${id(8)}');
      INSERT INTO rooms VALUES('${room}','${org}','${branch}','${id(8)}','active');
      INSERT INTO rate_plans VALUES('${rate}','${org}',null,'${id(8)}',null,'active','KES');
      INSERT INTO chart_of_accounts(id,organization_id,code) VALUES('${account}','${org}','1000'),('${equity}','${org}','3000');
      INSERT INTO accounting_periods VALUES('${id(10)}','${org}','Opening test','open');`);
  });
  async function stage(domain: string, rows: Record<string, unknown>[]) {
    const batch = crypto.randomUUID();
    await db.query(
      "INSERT INTO data_migration_batches(id,organization_id,branch_id,data_type,reference,stage,row_count) VALUES($1::uuid,$2,$3,$4,$1::text,'ready',$5)",
      [batch, org, branch, domain, rows.length],
    );
    await db.query(
      "INSERT INTO data_migration_rows(organization_id,batch_id,row_number,normalized_values,action,status) SELECT $1,$2,ordinality,value,'create','valid' FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY",
      [org, batch, JSON.stringify(rows)],
    );
    return batch;
  }
  async function run(batch: string, after = 0) {
    return (
      await db.query<{ result: Record<string, unknown> }>(
        "SELECT neo_run_commercial_onboarding($1,$2) result",
        [batch, after],
      )
    ).rows[0]!.result;
  }
  async function count(table: string) {
    return Number(
      (await db.query<{ n: number }>(`SELECT count(*) n FROM ${table}`))
        .rows[0]!.n,
    );
  }
  const opening = (ref = "OPEN-001") => [
    {
      journal_reference: ref,
      accounting_date: "2026-01-01",
      currency: "KES",
      debit: 100,
      credit: 0,
      _resolved: { account },
    },
    {
      journal_reference: ref,
      accounting_date: "2026-01-01",
      currency: "KES",
      debit: 0,
      credit: 100,
      _resolved: { account: equity },
    },
  ];
  const reservation = () => ({
    confirmation_number: "LEGACY-001",
    arrival_date: "2027-01-15",
    departure_date: "2027-01-17",
    adults: 1,
    children: 0,
    nightly_rate: 100,
    total_amount: 200,
    _resolved: { customer, room, rate_plan: rate },
  });
  it("creates a canonical reservation, assignment and history once", async () => {
    const batch = await stage("reservations", [reservation()]);
    expect(await run(batch)).toMatchObject({
      imported: 1,
      failed: 0,
      remaining: 0,
    });
    await run(batch);
    expect(await count("reservations")).toBe(1);
    expect(await count("fixture_assignments")).toBe(1);
    expect(await count("reservation_history")).toBe(1);
  });
  it("rejects a repeated confirmation and preserves the original stay", async () => {
    await run(await stage("reservations", [reservation()]));
    expect(
      await run(await stage("reservations", [reservation()])),
    ).toMatchObject({ imported: 0, failed: 1 });
    expect(await count("reservations")).toBe(1);
  });
  it.each([
    "foreign-guest",
    "foreign-room",
    "foreign-rate",
    "past",
    "price",
    "NaN",
    "sub-cent",
  ])(
    "rejects %s reservation evidence without partial records",
    async (kind) => {
      const row = reservation();
      if (kind === "foreign-guest") row._resolved.customer = id(900);
      if (kind === "foreign-room") row._resolved.room = id(900);
      if (kind === "foreign-rate") row._resolved.rate_plan = id(900);
      if (kind === "past") row.arrival_date = "2025-01-01";
      if (kind === "price") row.total_amount = 199;
      if (kind === "NaN") row.nightly_rate = Number.NaN;
      if (kind === "sub-cent") {
        row.nightly_rate = 100.005;
        row.total_amount = 200.01;
      }
      expect(await run(await stage("reservations", [row]))).toMatchObject({
        imported: 0,
        failed: 1,
      });
      expect(await count("reservations")).toBe(0);
      expect(await count("fixture_assignments")).toBe(0);
    },
  );
  it("posts a whole balanced journal once through the real GL commands", async () => {
    const batch = await stage("opening_balances", opening());
    expect(await run(batch)).toMatchObject({
      imported: 2,
      failed: 0,
      remaining: 0,
    });
    await run(batch);
    expect(await count("journal_entries")).toBe(1);
    expect(await count("journal_entry_lines")).toBe(2);
    expect(
      (
        await db.query<{ status: string; total_debit: number }>(
          "SELECT status,total_debit::float8 FROM journal_entries",
        )
      ).rows,
    ).toEqual([{ status: "posted", total_debit: 100 }]);
  });
  it("rolls back a closed-period group and retries after the period opens", async () => {
    const batch = await stage("opening_balances", opening());
    await db.exec("UPDATE accounting_periods SET status='closed'");
    expect(await run(batch)).toMatchObject({ imported: 0, failed: 2 });
    expect(await count("journal_entries")).toBe(0);
    await db.exec("UPDATE accounting_periods SET status='open'");
    expect(await run(batch)).toMatchObject({ imported: 2, failed: 0 });
    await run(batch);
    expect(await count("journal_entries")).toBe(1);
  });
  it("corrects a failed group while preserving an independent successful journal", async () => {
    const bad = opening("BAD");
    bad[1]!.credit = 99;
    const batch = await stage("opening_balances", [...bad, ...opening("GOOD")]);
    expect(await run(batch)).toMatchObject({ imported: 2, failed: 2 });
    await db.query(
      "UPDATE data_migration_rows SET normalized_values=jsonb_set(normalized_values,'{credit}','100') WHERE batch_id=$1 AND row_number=2",
      [batch],
    );
    expect(await run(batch)).toMatchObject({ imported: 4, failed: 0 });
    expect(await count("journal_entries")).toBe(2);
  });
  it.each([
    "foreign-account",
    "inactive",
    "currency",
    "mixed-date",
    "two-sided",
    "nonfinite",
    "sub-cent",
  ])("rolls back %s accounting evidence", async (kind) => {
    const rows = opening();
    if (kind === "foreign-account") rows[0]!._resolved.account = id(900);
    if (kind === "inactive")
      await db.exec(
        `UPDATE chart_of_accounts SET active=false WHERE id='${account}'`,
      );
    if (kind === "currency") rows[0]!.currency = "USD";
    if (kind === "mixed-date") rows[0]!.accounting_date = "2026-01-02";
    if (kind === "two-sided") rows[0]!.credit = 1;
    if (kind === "sub-cent") {
      rows[0]!.debit = 100.004;
      rows[1]!.credit = 100.004;
    }
    if (kind === "nonfinite")
      (rows[0] as Record<string, unknown>)["debit"] = "NaN";
    expect(await run(await stage("opening_balances", rows))).toMatchObject({
      imported: 0,
      failed: 2,
    });
    expect(await count("journal_entries")).toBe(0);
  });
  it("prevents duplicates across uploads, and freezes posted source and property identity", async () => {
    const batch = await stage("opening_balances", opening());
    await run(batch);
    expect(await run(await stage("opening_balances", opening()))).toMatchObject(
      { imported: 0, failed: 2 },
    );
    await expect(
      db.query(
        "UPDATE data_migration_rows SET normalized_values='{}' WHERE batch_id=$1",
        [batch],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      db.query("DELETE FROM data_migration_batches WHERE id=$1", [batch]),
    ).rejects.toThrow(/owning workflow/);
    await expect(
      db.query("UPDATE data_migration_batches SET branch_id=$2 WHERE id=$1", [
        batch,
        id(900),
      ]),
    ).rejects.toThrow();
    expect(await count("journal_entries")).toBe(1);
  });
  it("keeps interleaved financial groups whole over the 100-group page boundary", async () => {
    const pairs = Array.from({ length: 101 }, (_, i) => opening(`GROUP-${i}`));
    const rows = [
      ...pairs.map((pair) => pair[0]!),
      ...pairs.map((pair) => pair[1]!),
    ];
    const batch = await stage("opening_balances", rows);
    expect(await run(batch)).toMatchObject({
      imported: 200,
      remaining: 2,
      next_row: 100,
      more: true,
    });
    expect(await run(batch, 100)).toMatchObject({
      imported: 202,
      remaining: 0,
      more: false,
    });
    expect(await count("journal_entries")).toBe(101);
  }, 30000);
  it.each(["migration.edit", "finance.approve", "finance.journals.create"])(
    "requires %s at the command boundary",
    async (permission) => {
      const batch = await stage("opening_balances", opening());
      await db.query("SELECT set_config('test.denied',$1,false)", [permission]);
      await expect(run(batch)).rejects.toThrow(/permission/);
      expect(await count("journal_entries")).toBe(0);
    },
  );
  it("scopes reads and execution to the owning workspace/property", async () => {
    const batch = await stage("opening_balances", opening());
    await db.query(
      "UPDATE data_migration_batches SET branch_id=$2 WHERE id=$1",
      [batch, id(900)],
    );
    await db.exec("SET ROLE authenticated");
    try {
      expect(await count("data_migration_batches")).toBe(0);
      expect(await count("data_migration_rows")).toBe(0);
      await expect(run(batch)).rejects.toThrow(/permission/);
    } finally {
      await db.exec("RESET ROLE");
    }
  });
  it("does not grant commercial posting to public, anonymous or service roles", async () => {
    for (const role of ["anon", "service_role"]) {
      expect(
        (
          await db.query<{ allowed: boolean }>(
            "SELECT has_function_privilege($1,'public.neo_run_commercial_onboarding(uuid,integer)','EXECUTE') allowed",
            [role],
          )
        ).rows[0]!.allowed,
      ).toBe(false);
    }
  });
  it("corrects a failed row through its authorized command and retries without changing the posted group", async () => {
    const bad = opening("FIX");
    bad[1]!.credit = 99;
    const batch = await stage("opening_balances", [...bad, ...opening("KEEP")]);
    expect(await run(batch)).toMatchObject({ imported: 2, failed: 2 });
    const row = (
      await db.query<{ id: string }>(
        "SELECT id FROM data_migration_rows WHERE batch_id=$1 AND row_number=2",
        [batch],
      )
    ).rows[0]!;
    const corrected = opening("FIX")[1]!;
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(
        (
          await db.query<{ result: Record<string, unknown> }>(
            "SELECT neo_correct_onboarding_row($1,$2::jsonb) result",
            [row.id, JSON.stringify(corrected)],
          )
        ).rows[0]!.result,
      ).toMatchObject({ corrected: true, imported: false });
    }
    expect(await count("audit_logs")).toBe(1);
    expect(await run(batch)).toMatchObject({ imported: 4, failed: 0 });
    expect(await count("journal_entries")).toBe(2);
    await expect(
      db.query("SELECT neo_correct_onboarding_row($1,$2::jsonb)", [
        row.id,
        JSON.stringify(corrected),
      ]),
    ).rejects.toThrow();
  });
  it("refuses failed-row correction outside property scope and without posting authority", async () => {
    const bad = opening();
    bad[1]!.credit = 99;
    const batch = await stage("opening_balances", bad);
    await run(batch);
    const row = (
      await db.query<{ id: string }>(
        "SELECT id FROM data_migration_rows WHERE batch_id=$1 LIMIT 1",
        [batch],
      )
    ).rows[0]!;
    await db.query("SELECT set_config('test.denied','finance.approve',false)");
    await expect(
      db.query("SELECT neo_correct_onboarding_row($1,$2::jsonb)", [
        row.id,
        JSON.stringify(opening()[0]),
      ]),
    ).rejects.toThrow(/permission/);
    await db.query("SELECT set_config('test.denied','',false)");
    await db.query(
      "UPDATE data_migration_batches SET branch_id=$2 WHERE id=$1",
      [batch, id(900)],
    );
    await expect(
      db.query("SELECT neo_correct_onboarding_row($1,$2::jsonb)", [
        row.id,
        JSON.stringify(opening()[0]),
      ]),
    ).rejects.toThrow(/permission/);
    expect(await count("audit_logs")).toBe(0);
  });
});
