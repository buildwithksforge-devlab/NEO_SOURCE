import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("reconciles inherited and saved grants without regranting an explicit denial", async () => {
  const db = new PGlite();
  const id = (n: number) => `10000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
  const [org, other, role, custom, foreign, retired, inherited, missing, denied] =
    Array.from({ length: 9 }, (_, i) => id(i + 1));
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${custom}'::uuid $$;
      CREATE FUNCTION public.current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION public.neo_can_manage_roles() RETURNS boolean LANGUAGE sql AS $$
        SELECT coalesce(current_setting('test.manage_roles', true) = 'yes', false) $$;
      CREATE TABLE roles(id uuid, organization_id uuid, name text, active boolean, role_status text);
      CREATE TABLE profiles(id uuid, full_name text);
      CREATE TABLE role_feature_templates(role_key text);
      CREATE TABLE role_permissions_base(organization_id uuid, role_id uuid, permission_id uuid, source text,
        UNIQUE(role_id, permission_id));
      CREATE TABLE role_permission_overrides(organization_id uuid, role_id uuid, permission_id uuid, effect text);
      CREATE TABLE audit_logs(organization_id uuid, user_id uuid, user_name text, action text,
        module text, record_id uuid, new_value jsonb);
      CREATE TABLE grants(id uuid, module text, action text, inherited boolean);
      INSERT INTO roles VALUES
        ('${role}', '${org}', 'Waiter', true, 'active'),
        ('${custom}', '${org}', 'Custom', true, 'custom'),
        ('${foreign}', '${other}', 'Another workspace', true, 'active'),
        ('${retired}', '${org}', 'Retired', true, 'retired');
      INSERT INTO role_feature_templates VALUES ('waiter');
      INSERT INTO grants VALUES
        ('${inherited}', 'pos', 'view', true), ('${missing}', 'pos', 'create', false),
        ('${denied}', 'pos', 'edit', true);
      INSERT INTO role_permission_overrides VALUES ('${org}', '${role}', '${denied}', 'deny');
      CREATE FUNCTION public.canonical_role_template_key(uuid) RETURNS text LANGUAGE sql STABLE AS $$
        SELECT CASE WHEN $1 NOT IN ('${custom}'::uuid) THEN 'waiter' END $$;
      CREATE FUNCTION public.recommended_template_grants(uuid)
        RETURNS TABLE(permission_id uuid, template_module text, template_action text) LANGUAGE sql STABLE AS $$
        SELECT id, module, action FROM grants $$;
      CREATE VIEW role_permissions AS
        SELECT p.* FROM (
          SELECT * FROM role_permissions_base UNION ALL
          SELECT '${org}'::uuid, '${role}'::uuid, id, 'template' FROM grants WHERE inherited
        ) p WHERE NOT EXISTS (SELECT 1 FROM role_permission_overrides d
          WHERE d.role_id=p.role_id AND d.permission_id=p.permission_id AND d.effect='deny');
      CREATE FUNCTION no_reclone() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS(SELECT 1 FROM grants g WHERE g.id=NEW.permission_id AND g.inherited) THEN
          DELETE FROM role_permission_overrides WHERE role_id=NEW.role_id AND permission_id=NEW.permission_id;
          RETURN NULL;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER no_reclone BEFORE INSERT ON role_permissions_base FOR EACH ROW EXECUTE FUNCTION no_reclone();
    `);
    await db.exec(readFileSync("supabase/migrations/20261209143000_reconcile_effective_role_template_grants.sql", "utf8"));
    const reconcile = "SELECT public.neo_reconcile_org_role_templates() AS result";
    await expect(db.query(reconcile)).rejects.toThrow(/Not authorised/);
    await db.exec("SET test.manage_roles = 'yes'");
    expect((await db.query(reconcile)).rows).toEqual([{
      result: expect.objectContaining({ ok: true, roles: 2, reconciled: 1, no_template: 1, added: 1, withheld: 1 }),
    }]);
    expect((await db.query("SELECT role_id, permission_id FROM role_permissions_base")).rows)
      .toEqual([{ role_id: role, permission_id: missing }]);
    expect((await db.query("SELECT permission_id FROM role_permission_overrides")).rows)
      .toEqual([{ permission_id: denied }]);
    expect((await db.query(reconcile)).rows).toEqual([{
      result: expect.objectContaining({ ok: true, added: 0, withheld: 1 }),
    }]);
    await expect(db.query("SELECT apply_recommended_permissions($1, false)", [foreign]))
      .rejects.toThrow(/active organization/);
    expect((await db.query("SELECT apply_recommended_permissions($1, true) AS result", [role])).rows)
      .toEqual([{ result: expect.objectContaining({ verified: true, added: 0, missing_after: 0, withheld: 1 }) }]);
    await db.exec("INSERT INTO grants VALUES (NULL, 'missing-module', 'view', false)");
    expect((await db.query(reconcile)).rows).toEqual([{
      result: expect.objectContaining({ ok: false, incomplete: 1, unavailable: 1 }),
    }]);
  } finally {
    await db.close();
  }
}, 20000);
