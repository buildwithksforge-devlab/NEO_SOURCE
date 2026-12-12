import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261130160000_complete_workspace_service_baseline.sql",
  "utf8",
);

let db: PGlite;

describe("complete workspace service baseline migration", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec([
      "CREATE ROLE authenticated",
      "CREATE ROLE anon",
      "CREATE ROLE service_role",
      "CREATE SCHEMA auth",
      "CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$",
      "CREATE TABLE organizations(id uuid PRIMARY KEY, created_at timestamptz DEFAULT now())",
      "CREATE TABLE branches(id uuid PRIMARY KEY, organization_id uuid, active boolean DEFAULT true, is_main boolean DEFAULT false, created_at timestamptz DEFAULT now())",
      "CREATE TABLE profiles(id uuid PRIMARY KEY, organization_id uuid, active_organization_id uuid, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now())",
      "CREATE TABLE roles(id uuid PRIMARY KEY, organization_id uuid, normalized_role_key text, name text, previous_name text, department_id uuid, role_status text DEFAULT 'active', active boolean DEFAULT true, migration_status text, successor_role_id uuid, migration_review_reason text, created_at timestamptz DEFAULT now(), UNIQUE(organization_id,name))",
      "CREATE TABLE user_roles(user_id uuid, organization_id uuid, role_id uuid, is_primary boolean DEFAULT false)",
      "CREATE TABLE role_catalogue(role_key text PRIMARY KEY, role_name text, department text, retired boolean DEFAULT false)",
      "CREATE TABLE role_catalogue_aliases(alias_key text, role_key text, ambiguous boolean DEFAULT false)",
      "CREATE UNIQUE INDEX roles_org_key_active_uniq ON roles(organization_id,normalized_role_key) WHERE normalized_role_key IS NOT NULL AND coalesce(role_status,'active')='active'",
      "CREATE FUNCTION fill_catalogue_key() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.normalized_role_key IS NULL THEN SELECT a.role_key INTO NEW.normalized_role_key FROM role_catalogue_aliases a WHERE a.alias_key=lower(NEW.name); END IF; RETURN NEW; END $$",
      "CREATE TRIGGER role_catalogue_key BEFORE UPDATE OF normalized_role_key ON roles FOR EACH ROW EXECUTE FUNCTION fill_catalogue_key()",
      "CREATE TABLE departments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, branch_id uuid, name text, code text, catalogue_key text, department_status text DEFAULT 'active', active boolean DEFAULT true, created_at timestamptz DEFAULT now())",
      "CREATE TABLE operational_stations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, branch_id uuid, department_id uuid, code text, name text, description text, station_type text, color text, sort_order integer, active boolean DEFAULT true, created_by uuid)",
      "CREATE TABLE organization_memberships(user_id uuid, organization_id uuid, membership_type text, status text, note text, updated_at timestamptz DEFAULT now(), UNIQUE(user_id, organization_id))",
      "CREATE TABLE tenant_lifecycle_states(organization_id uuid PRIMARY KEY, state text, reason text)",
      "CREATE TABLE system_settings(organization_id uuid UNIQUE, settings jsonb, updated_at timestamptz DEFAULT now())",
      "CREATE TABLE workspace_provisioning_attempts(id uuid PRIMARY KEY, status text)",
      "CREATE TABLE audit_logs(organization_id uuid, branch_id uuid, user_id uuid, user_name text, action text, module text, record_id uuid, new_value jsonb)",
      "CREATE FUNCTION neo_finalize_creator_workspace(_uid uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$ DECLARE org uuid; branch uuid; BEGIN\n  UPDATE public.workspace_provisioning_attempts\n     SET status = status;\n  RETURN jsonb_build_object('organization_id', org, 'branch_id', branch);\nEND; $$",
      "CREATE FUNCTION neo_create_workspace(_payload jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$ DECLARE _uid uuid; _org uuid; _branch uuid; BEGIN\n  INSERT INTO public.audit_logs (organization_id, branch_id, user_id, user_name, action, module, record_id, new_value)\n  VALUES (_org, _branch, _uid, '', '', '', _org, '{}'::jsonb);\n  RETURN '{}'::jsonb;\nEND; $$",
      "CREATE FUNCTION neo_provision_workspace_for(_uid uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$ DECLARE _org uuid; _branch uuid; BEGIN\n  INSERT INTO public.audit_logs (organization_id, branch_id, user_id, user_name, action, module, record_id, new_value)\n  VALUES (_org, _branch, _uid, '', '', '', _org, '{}'::jsonb);\n  RETURN '{}'::jsonb;\nEND; $$",
      "CREATE FUNCTION bootstrap_tenant_for(_uid uuid, _org_name text, _full_name text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $$ DECLARE _org uuid; _branch uuid; BEGIN\n  RETURN _org;\nEND; $$",
      "CREATE FUNCTION neo_internal_ctx() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$",
      "CREATE FUNCTION neo_norm_key(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT lower(btrim($1)) $$",
      "CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT p.active_organization_id FROM profiles p JOIN organization_memberships m ON m.user_id=p.id AND m.organization_id=p.active_organization_id WHERE p.id=nullif(current_setting('request.jwt.claim.sub', true),'')::uuid AND m.status='active' $$",
      "CREATE FUNCTION neo_access_cache_bump() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END; $$",
      "CREATE FUNCTION is_org_admin_for(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$",
      "CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$",
      "CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$",
      "CREATE FUNCTION neo_adopt_modern_model(uuid,text) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$",
      "CREATE FUNCTION neo_align_departments(_org uuid) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN UPDATE operational_stations s SET department_id = (SELECT id FROM departments WHERE organization_id = _org AND catalogue_key = 'food-and-beverage' LIMIT 1) WHERE s.organization_id = _org AND s.code = 'MAIN-BAR'; UPDATE operational_stations s SET department_id = (SELECT id FROM departments WHERE organization_id = _org AND catalogue_key = 'pastry-and-bakery' LIMIT 1) WHERE s.organization_id = _org AND s.code = 'PASTRY'; RETURN '{}'::jsonb; END; $$",
      "CREATE TABLE permissions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), module text, feature text, action text)",
      "CREATE TABLE role_feature_templates(role_key text, module text, feature text, action text)",
      "CREATE TABLE role_permissions(organization_id uuid, role_id uuid, permission_id uuid, source text, UNIQUE(role_id,permission_id))",
      "CREATE FUNCTION neo_resolve_role_template_key(text,text) RETURNS text LANGUAGE sql AS $$ SELECT $1 $$",
      "CREATE TABLE baseline_approval_types(key text PRIMARY KEY)",
      "CREATE TABLE baseline_workflows(organization_id uuid, key text, PRIMARY KEY(organization_id,key))",
      "CREATE FUNCTION neo_approval_ensure_types() RETURNS integer LANGUAGE sql AS $$ WITH inserted AS (INSERT INTO baseline_approval_types(key) VALUES ('discount'),('purchase'),('payment') ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer FROM inserted $$",
      "CREATE FUNCTION neo_install_default_workflows(uuid) RETURNS integer LANGUAGE sql AS $$ WITH inserted AS (INSERT INTO baseline_workflows(organization_id,key) VALUES ($1,'purchase-approval'),($1,'discount-approval'),($1,'payment-approval'),($1,'stock-adjustment') ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer FROM inserted $$",
      "CREATE FUNCTION fin_seed_finance_defaults() RETURNS jsonb LANGUAGE plpgsql AS $$ DECLARE org uuid := current_org_id(); BEGIN\n  IF org IS NULL THEN RAISE EXCEPTION 'No organization'; END IF;\n  IF NOT (has_permission('finance','create') OR is_org_admin()) THEN RAISE EXCEPTION 'Not permitted'; END IF;\n  RETURN jsonb_build_object('ok',true,'organization_id',org); END; $$",
    ].join(";\n"));
  }, 30_000);

  afterAll(async () => {
    await db.close();
  });

  it("installs and patches every workspace creation entry point", async () => {
    await db.exec(migration);
    const result = await db.query<{ proname: string; prosrc: string }>([
      "SELECT p.proname, p.prosrc",
      "FROM pg_proc p",
      "JOIN pg_namespace n ON n.oid = p.pronamespace",
      "WHERE n.nspname = 'public'",
      "AND p.proname IN ('neo_finalize_creator_workspace','neo_create_workspace','neo_provision_workspace_for','bootstrap_tenant_for')",
      "ORDER BY p.proname",
    ].join(" "));

    expect(result.rows).toHaveLength(4);
    for (const row of result.rows) {
      expect(row.prosrc, row.proname).toContain(
        "neo_ensure_workspace_service_baseline",
      );
    }
    const grants = await db.query(
      "SELECT has_function_privilege('authenticated','neo_seed_workspace_finance_defaults(uuid)','EXECUTE') AS staff, has_function_privilege('service_role','neo_seed_workspace_finance_defaults(uuid)','EXECUTE') AS service",
    );
    expect(grants.rows).toEqual([{ staff: false, service: false }]);
  });

  it("materialises service data without overwriting workspace settings", async () => {
    const org = "00000000-0000-4000-8000-000000000001";
    const branch = "00000000-0000-4000-8000-000000000002";
    const creator = "00000000-0000-4000-8000-000000000003";
    await db.exec([
      "INSERT INTO organizations(id) VALUES ('" + org + "')",
      "INSERT INTO branches(id,organization_id,is_main) VALUES ('" + branch + "','" + org + "',true)",
      "INSERT INTO profiles(id,organization_id) VALUES ('" + creator + "','" + org + "')",
      "INSERT INTO role_catalogue VALUES ('fnb','F&B Manager','Food & Beverage',false),('kitchen','Kitchen Manager','Main Kitchen',false),('stores','Storekeeper','Inventory & Stores',false),('admin','Administrator','Administration',false),('bar-manager','Bar Manager','Bar',false)",
      "INSERT INTO role_catalogue_aliases VALUES ('bar manager','bar-manager',false),('bar supervisor','bar-manager',false)",
      "INSERT INTO permissions(module,feature,action) VALUES ('bar','orders','view')",
      "INSERT INTO role_feature_templates VALUES ('bar-manager','bar','orders','view')",
      "INSERT INTO departments(organization_id,branch_id,name,active) VALUES ('" + org + "','" + branch + "','Bar',false)",
      "INSERT INTO roles(id,organization_id,normalized_role_key,name,role_status,migration_status) VALUES ('00000000-0000-4000-8000-000000000010','" + org + "','bar-manager','Bar Manager','active','migrated'),('00000000-0000-4000-8000-000000000011','" + org + "','bar-supervisor','Bar Supervisor','active','migrated')",
      "INSERT INTO system_settings VALUES ('" + org + "','{\"sessionTimeoutMinutes\":90}'::jsonb,now())",
    ].join(";"));

    await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [creator]);
    const result = await db.query<{ baseline: Record<string, unknown> }>(
      "SELECT neo_ensure_workspace_service_baseline($1,$2,$3) AS baseline",
      [org, branch, creator],
    );
    expect(result.rows[0]?.baseline).toMatchObject({
      departments_created: 4,
      stations_created: 6,
      approval_types_created: 3,
      workflows_created: 4,
      feature_grants: { granted: 1 },
      finance: { ok: true, organization_id: org },
    });
    expect((await db.query("SELECT d.name FROM operational_stations s JOIN departments d ON d.id=s.department_id WHERE s.code='MAIN-BAR'")).rows)
      .toEqual([{ name: "Food and Beverage" }]);

    const repeated = await db.query<{ baseline: Record<string, unknown> }>(
      "SELECT neo_ensure_workspace_service_baseline($1,$2,$3) AS baseline",
      [org, branch, creator],
    );
    expect(repeated.rows[0]?.baseline).toMatchObject({
      departments_created: 0,
      stations_created: 0,
      approval_types_created: 0,
      workflows_created: 0,
      feature_grants: { granted: 0 },
    });

    const settings = await db.query<{ timeout: number; open: string }>(
      "SELECT (settings->>'sessionTimeoutMinutes')::int timeout, settings->'operatingHours'->>'open' open FROM system_settings WHERE organization_id=$1",
      [org],
    );
    expect(settings.rows[0]).toEqual({ timeout: 90, open: "06:00" });
    expect(
      (await db.query("SELECT 1 FROM organization_memberships WHERE organization_id=$1", [org]))
        .rows,
    ).toHaveLength(1);
    expect(
      (await db.query("SELECT 1 FROM tenant_lifecycle_states WHERE organization_id=$1", [org]))
        .rows,
    ).toHaveLength(1);
    expect(
      await db.query<{ name: string; role_status: string; normalized_role_key: string | null }>(
        "SELECT name,role_status,normalized_role_key FROM roles WHERE organization_id=$1 ORDER BY name",
        [org],
      ),
    ).toMatchObject({
      rows: [
        { name: "Bar Manager", role_status: "active", normalized_role_key: "bar-manager" },
        { name: "Bar Supervisor", role_status: "legacy", normalized_role_key: "bar-supervisor" },
      ],
    });
  });
});
