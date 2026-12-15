import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compileRoleTemplate } from "@/lib/role-templates";
import { PGlite } from "@electric-sql/pglite";

const sql = readFileSync(
  "supabase/migrations/20261202090000_service_chain_role_and_final_stock_repair.sql",
  "utf8",
);
const features = {
  restaurant: ["orders", "requisitions"],
  procurement: ["receiving"],
  stores: ["issues"],
  finance: ["collections", "till"],
  events: ["billing"],
};

describe("workspace service-chain role repair", () => {
  it("lets a Waiter create orders and raise a Stores requisition without approval authority", () => {
    const grants = compileRoleTemplate("waiter", features);
    const keys = grants.map((g) => `${g.module}.${g.feature}.${g.action}`);
    expect(keys).toContain("restaurant.orders.create");
    expect(keys).toContain("restaurant.requisitions.create");
    expect(keys).not.toContain("restaurant.requisitions.approve");
  });

  it("keeps Cashier money work in one role across POS, events and collections", () => {
    const grants = compileRoleTemplate("cashier", features);
    const keys = grants.map((g) => `${g.module}.${g.feature}.${g.action}`);
    expect(keys).toContain("restaurant.orders.view");
    expect(keys).toContain("events.billing.view");
    expect(keys).toContain("finance.collections.collect_payment");
    expect(keys).toContain("finance.collections.verify_bill");
    expect(keys).not.toContain("finance.collections.approve");
  });

  it("repairs existing organizations and future templates together", () => {
    expect(sql).toContain("INSERT INTO public.role_permissions");
    expect(sql).toContain("('storekeeper','procurement','receiving','create')");
    expect(sql).toContain("('storekeeper','stores','issues','create')");
  });

  it("adds grants to active catalogue roles across workspaces and preserves custom grants on replay", async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE TABLE permissions(id integer PRIMARY KEY, module text, feature text, action text);
        CREATE TABLE roles(id integer PRIMARY KEY, organization_id integer, normalized_role_key text, name text, active boolean, role_status text DEFAULT 'active');
        CREATE TABLE role_feature_templates(role_key text, module text, feature text, action text,
          PRIMARY KEY(role_key,module,feature,action));
        CREATE TABLE role_permissions(organization_id integer,role_id integer,permission_id integer,source text,
          PRIMARY KEY(role_id,permission_id));
        CREATE FUNCTION neo_resolve_role_template_key(text,text) RETURNS text
          LANGUAGE sql AS $$ SELECT coalesce($1,lower($2)) $$;
        INSERT INTO permissions VALUES
          (1,'restaurant','orders','create'), (2,'stores','issues','create'), (3,'events','billing','view'),
          (4,'finance','collections','verify_bill'), (5,'custom','feature','view');
        INSERT INTO roles(id,organization_id,normalized_role_key,name,active) VALUES (1,1,'waiter','Waiter',true),(2,2,null,'Waiter',true),
          (3,2,'storekeeper','Storekeeper',true),(4,2,'cashier','Cashier',true),(5,1,'waiter','Old Waiter',false);
        INSERT INTO roles VALUES (6,1,'waiter','Archived Waiter',true,'archived');
        INSERT INTO role_permissions VALUES(1,1,5,'custom');
      `);
      await db.exec(sql);
      await db.exec(sql);
      const { rows } = await db.query("SELECT role_id,permission_id,source FROM role_permissions ORDER BY role_id,permission_id");
      expect(rows).toEqual([
        { role_id: 1, permission_id: 1, source: "template" },
        { role_id: 1, permission_id: 5, source: "custom" },
        { role_id: 2, permission_id: 1, source: "template" },
        { role_id: 3, permission_id: 2, source: "template" },
        { role_id: 4, permission_id: 3, source: "template" },
        { role_id: 4, permission_id: 4, source: "template" },
      ]);
    } finally {
      await db.close();
    }
  }, 20_000);
});
