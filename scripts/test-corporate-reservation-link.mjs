import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
const org = "a4400000-0000-4000-8000-000000000001";
const otherOrg = "a4400000-0000-4000-8000-000000000002";
const active = "a4400000-0000-4000-8000-000000000011";
const pending = "a4400000-0000-4000-8000-000000000012";
const inactive = "a4400000-0000-4000-8000-000000000013";
const other = "a4400000-0000-4000-8000-000000000014";
let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log(`PASS ${name}`);
};
const insert = (company, guarantee = "deposit", organization = org) =>
  db.query(
    "INSERT INTO reservations (organization_id,corporate_account_id,guarantee_method) VALUES ($1,$2,$3)",
    [organization, company, guarantee],
  );
const wizard = readFileSync(
  new URL("../src/routes/_shell.pms.reservations.new.tsx", import.meta.url),
  "utf8",
);
const crm = readFileSync(
  new URL("../src/routes/_shell.crm.corporate.tsx", import.meta.url),
  "utf8",
);
const crmData = readFileSync(new URL("../src/lib/crm.ts", import.meta.url), "utf8");
const rollback = async (fn) => {
  await db.exec("BEGIN");
  try {
    await fn();
  } finally {
    await db.exec("ROLLBACK");
  }
};

try {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE TABLE corporate_accounts(id uuid PRIMARY KEY, organization_id uuid NOT NULL, account_status text NOT NULL);
    CREATE TABLE corporate_credit_settings(corporate_account_id uuid NOT NULL, organization_id uuid NOT NULL, credit_status text, credit_limit numeric, PRIMARY KEY (corporate_account_id, organization_id));
    CREATE TABLE reservations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, corporate_account_id uuid, guarantee_method text, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE group_bookings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, corporate_account_id uuid, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE stays(id uuid PRIMARY KEY, organization_id uuid NOT NULL, reservation_id uuid);
    CREATE TABLE folios(id uuid PRIMARY KEY, organization_id uuid NOT NULL, stay_id uuid);
    CREATE FUNCTION neo_folio_projection(_folio uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
      SELECT jsonb_build_object('found', true, 'folio_id', _folio)
    $$;
    INSERT INTO folios(id, organization_id, stay_id) VALUES
      ('a4400000-0000-4000-8000-000000000101','${org}','a4400000-0000-4000-8000-000000000201'),
      ('a4400000-0000-4000-8000-000000000102','${org}','a4400000-0000-4000-8000-000000000201');
    INSERT INTO corporate_accounts VALUES
      ('${active}','${org}','active'),
      ('${pending}','${org}','active'),
      ('${inactive}','${org}','closed'),
      ('${other}','${otherOrg}','active');
    INSERT INTO corporate_credit_settings VALUES
      ('${active}','${org}','approved',50000),
      ('${pending}','${org}','pending',0),
      ('${other}','${otherOrg}','approved',50000);
  `);
  await db.exec(
    readFileSync(
      new URL(
        "../supabase/migrations/20261223150000_front_office_company_reservation_link.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );

  await check("linked individual guest booking persists the same-workspace company", async () => {
    await insert(active);
    const row = (await db.query("SELECT corporate_account_id FROM reservations")).rows[0];
    assert.equal(row.corporate_account_id, active);
  });
  await check("active company can be linked for planning/history without activating credit", () =>
    rollback(() => insert(pending, "deposit")),
  );
  await check("foreign-workspace company is refused", () =>
    rollback(async () => {
      await assert.rejects(insert(other), /outside this workspace/);
    }),
  );
  await check("inactive company is refused for a new reservation", () =>
    rollback(async () => {
      await assert.rejects(insert(inactive), /not active/);
    }),
  );
  await check("corporate credit cannot be selected without a company", () =>
    rollback(async () => {
      await assert.rejects(insert(null, "corporate-credit"), /Select a company account/);
    }),
  );
  await check("company LPO guarantee cannot be selected without a company", () =>
    rollback(async () => {
      await assert.rejects(insert(null, "company-lpo"), /Select a company account/);
    }),
  );
  await check("pending credit cannot guarantee a company reservation", () =>
    rollback(async () => {
      await assert.rejects(insert(pending, "corporate-credit"), /approved positive credit terms/);
    }),
  );
  await check("company LPO is not confused with approved revolving credit", () =>
    rollback(() => insert(pending, "company-lpo")),
  );
  await check("approved positive credit can guarantee a company reservation", () =>
    rollback(() => insert(active, "corporate-credit")),
  );
  await check(
    "active company LPO link does not pretend to be a cash payment",
    () => rollback(() => insert(pending, "company-lpo")),
  );
  await check("trigger and migration replay safely", async () => {
    await db.exec(
      readFileSync(
        new URL(
          "../supabase/migrations/20261223150000_front_office_company_reservation_link.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
  });
  await check("checkout projects all linked folios in one batch RPC", async () => {
    const result = await db.query(
      "SELECT public.neo_folio_projections($1::uuid[]) AS projections",
      [["a4400000-0000-4000-8000-000000000101", "a4400000-0000-4000-8000-000000000102"]],
    );
    assert.equal(result.rows[0].projections.length, 2);
    assert.deepEqual(
      result.rows[0].projections.map((entry) => entry.folio_id),
      ["a4400000-0000-4000-8000-000000000101", "a4400000-0000-4000-8000-000000000102"],
    );
    assert.equal(result.rows[0].projections[0].projection.found, true);
  });
  await check("batch projection deduplicates IDs and omits inaccessible IDs", async () => {
    const result = await db.query(
      "SELECT public.neo_folio_projections($1::uuid[]) AS projections",
      [
        [
          "a4400000-0000-4000-8000-000000000101",
          "a4400000-0000-4000-8000-000000000101",
          "a4400000-0000-4000-8000-000000000199",
        ],
      ],
    );
    assert.equal(result.rows[0].projections.length, 1);
  });
  await check("company history filters and ordering have matching composite indexes", async () => {
    const result = await db.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('reservations_company_history_idx','group_bookings_company_history_idx','stays_reservation_scope_idx','folios_stay_checkout_idx')",
    );
    assert.equal(result.rows.length, 4);
  });
  await check(
    "Reception wizard sends the selected company separately from the named guest",
    async () => {
      assert.match(
        wizard,
        /corporate_account_id:\s*corporateAccountId === "none" \? null : corporateAccountId/,
      );
      assert.match(wizard, /customer_id:\s*guestId as string/);
      assert.doesNotMatch(
        wizard,
        /corporateAccountId !== "none" && !corporateCreditApproved/,
        "linking an active company must not require using its credit line",
      );
    },
  );
  await check("corporate CRM exposes property-scoped reservation and group history", async () => {
    assert.match(crmData, /useCorporateBookingHistory/);
    assert.match(crmData, /eq\("corporate_account_id", accountId\)/);
    assert.match(crm, /Reservation and group history/);
    assert.match(crm, /\/pms\/reservations\/\$id/);
    const checkout = readFileSync(
      new URL("../src/lib/checkout-position.ts", import.meta.url),
      "utf8",
    );
    assert.match(checkout, /neo_folio_projections/);
    assert.doesNotMatch(checkout, /rows\.map\(async/);
  });
  console.log(
    JSON.stringify({
      passed: true,
      checks,
      scope:
        "Synthetic company and reservation fixtures only; no live company or guest records changed.",
    }),
  );
} finally {
  await db.close();
}
