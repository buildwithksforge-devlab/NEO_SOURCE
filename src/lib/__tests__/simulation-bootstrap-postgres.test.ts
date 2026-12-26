import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("retries tenant provisioning against the composite ledger without adopting another kind's result", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
      CREATE TABLE provisioning_runs (
        kind text CHECK (kind IN ('workspace','worker')), subject_id uuid, idempotency_key text,
        status text CHECK (status IN ('running','ready','failed')), organization_id uuid, attempts int,
        current_step text,
        UNIQUE(kind, idempotency_key)
      );
      CREATE TABLE roles (
        organization_id uuid, name text, catalogue_key text,
        UNIQUE(organization_id, name), UNIQUE(organization_id, catalogue_key)
      );
      CREATE TABLE user_roles (organization_id uuid,user_id uuid,role_id uuid);
      CREATE FUNCTION verify_scope() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('neo.system_org',true) IS DISTINCT FROM NEW.organization_id::text THEN
          RAISE EXCEPTION 'Workspace context mismatch';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER require_scope BEFORE INSERT ON user_roles FOR EACH ROW EXECUTE FUNCTION verify_scope();
      CREATE FUNCTION bootstrap_tenant_for(_uid uuid, _org_name text, _full_name text)
      RETURNS uuid LANGUAGE plpgsql AS $$
      DECLARE _idem text := 'bootstrap:' || _uid; _org uuid; _owner_role uuid := _uid;
      BEGIN
        SELECT r.organization_id INTO _org FROM provisioning_runs r
        WHERE r.idempotency_key = _idem AND r.status = 'completed';
        IF _org IS NOT NULL THEN RETURN _org; END IF;
        INSERT INTO provisioning_runs VALUES ('tenant', _uid, _idem, 'running',_uid,1,'organization')
        ON CONFLICT (idempotency_key) DO UPDATE SET attempts=provisioning_runs.attempts+1;
        INSERT INTO roles VALUES (_uid,'Bar Manager','bar-manager'), (_uid,'Bar Supervisor','bar-manager')
        ON CONFLICT (organization_id, name) DO NOTHING;
        _org := _uid;
        INSERT INTO public.user_roles (organization_id, user_id, role_id) VALUES (_org, _uid, _owner_role);
        UPDATE provisioning_runs SET status = 'completed', current_step = 'done'
        WHERE idempotency_key=_idem AND subject_id=_uid;
  RETURN _org;
END;
      $$;
    `);
    const id = "00000000-0000-0000-0000-000000000001";
    const launch = () => db.query("SELECT bootstrap_tenant_for($1,'TEST','TEST') AS org", [id]);
    await expect(launch()).rejects.toThrow(/no unique or exclusion constraint/);
    await db.query("INSERT INTO provisioning_runs VALUES ('worker',NULL,'bootstrap:'||$1,'ready','00000000-0000-0000-0000-000000000002',1,'done')", [id]);
    const migration = readFileSync("supabase/migrations/20261208104500_simulation_bootstrap_idempotency_key.sql", "utf8");
    await db.exec(migration);
    await db.exec(migration);
    await db.exec("SET neo.system_org = 'prior-context'");
    expect((await launch()).rows).toEqual([{ org: id }]);
    expect((await db.query("SELECT current_setting('neo.system_org') AS context")).rows)
      .toEqual([{ context: "prior-context" }]);
    await db.exec("UPDATE provisioning_runs SET status='failed' WHERE kind='workspace'");
    expect((await launch()).rows).toEqual([{ org: id }]);
    expect((await launch()).rows).toEqual([{ org: id }]);
    expect((await db.query("SELECT kind,status,attempts FROM provisioning_runs ORDER BY kind")).rows)
      .toEqual([{ kind: "worker", status: "ready", attempts: 1 }, { kind: "workspace", status: "ready", attempts: 2 }]);
    expect((await db.query("SELECT catalogue_key FROM roles")).rows).toEqual([{ catalogue_key: "bar-manager" }]);
  } finally {
    await db.close();
  }
}, 30_000);
