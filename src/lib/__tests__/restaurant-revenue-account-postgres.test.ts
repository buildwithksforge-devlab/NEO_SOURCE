import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("resolves an ambiguous restaurant chart with an organization-scoped, audited mapping", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT md5('administrator')::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT md5('organization')::uuid $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION current_access_scope() RETURNS text LANGUAGE sql AS $$
        SELECT current_setting('neo.test_scope', true)
      $$;
      CREATE TABLE chart_of_accounts (
        id uuid PRIMARY KEY, organization_id uuid, code text, name text, category text,
        active boolean DEFAULT true, postable boolean DEFAULT true, is_header boolean DEFAULT false
      );
      CREATE TABLE account_mappings (
        organization_id uuid, source_module text, event_key text, credit_account_id uuid,
        active boolean, created_by uuid, branch_id uuid, payment_method text, updated_at timestamptz
      );
      CREATE UNIQUE INDEX account_mappings_uidx ON account_mappings (
        organization_id, source_module, event_key, coalesce(payment_method, ''),
        coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)
      );
      CREATE TABLE audit_logs (
        organization_id uuid, user_id uuid, action text, module text, record_id text,
        previous_value jsonb, new_value jsonb
      );
      INSERT INTO chart_of_accounts(id, organization_id, code, name, category) VALUES
        (md5('restaurant')::uuid, md5('organization')::uuid, '4020', 'Restaurant Revenue', 'revenue'),
        (md5('food')::uuid, md5('organization')::uuid, '8002', 'Food & Beverage Revenue', 'revenue'),
        (md5('other')::uuid, md5('other org')::uuid, '4020', 'Restaurant Revenue', 'revenue');
    `);
    const source = readFileSync("supabase/migrations/20261114013000_shared_workspace_workflows.sql", "utf8");
    const resolver = source.match(/CREATE OR REPLACE FUNCTION public\.neo_gl_revenue_code_scoped[\s\S]*?\$function\$;/)?.[0];
    if (!resolver) throw new Error("Restaurant posting resolver fixture is missing");
    await db.exec(resolver);
    await db.exec(readFileSync("supabase/migrations/20261213110000_restaurant_revenue_account_setup.sql", "utf8"));

    const resolve = () => db.query("SELECT neo_gl_revenue_code_scoped(current_org_id(), 'dine-in') AS code");
    const save = (key: string) => db.query("SELECT neo_finance_set_restaurant_revenue_account(md5($1)::uuid) AS code", [key]);
    await expect(resolve()).rejects.toThrow(/Ambiguous revenue accounts/);
    await db.exec("SET neo.test_scope = 'branch'");
    await expect(save("restaurant")).rejects.toMatchObject({ code: "42501" });
    await db.exec("SET neo.test_scope = 'organisation'");
    await expect(save("other")).rejects.toThrow(/from this organization/);
    expect((await save("restaurant")).rows).toEqual([{ code: "4020" }]);
    expect((await resolve()).rows).toEqual([{ code: "4020" }]);
    expect((await save("food")).rows).toEqual([{ code: "8002" }]);
    expect((await db.query("SELECT count(*)::int AS count FROM account_mappings")).rows).toEqual([{ count: 1 }]);
    expect((await db.query("SELECT new_value->>'account_code' AS code FROM audit_logs ORDER BY code")).rows)
      .toEqual([{ code: "4020" }, { code: "8002" }]);
  } finally {
    await db.close();
  }
}, 30_000);
