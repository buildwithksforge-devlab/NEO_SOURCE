import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("routes only the unissued quantity once and rejects a Storekeeper outside the property", async () => {
  const db = new PGlite();
  const org = "10000000-0000-0000-0000-000000000001";
  const property = "20000000-0000-0000-0000-000000000001";
  const requisition = "30000000-0000-0000-0000-000000000001";
  const item = "40000000-0000-0000-0000-000000000001";
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT ''${org}''::uuid';
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS 'SELECT ''${org}''::uuid';
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS 'SELECT false';
      CREATE FUNCTION has_permission(text,text,text) RETURNS boolean LANGUAGE sql
        AS 'SELECT $1 = ''stores'' AND $2 = ''issues'' AND $3 = ''create''';
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS 'SELECT false';
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql
        AS 'SELECT $1::text = current_setting(''qa.property'', true)';
      CREATE FUNCTION next_document_number(text) RETURNS text LANGUAGE sql AS 'SELECT ''PR-1''::text';
      CREATE FUNCTION neo_procurement_order_from_request(uuid,uuid,date,uuid,uuid)
      RETURNS jsonb LANGUAGE plpgsql AS $order$
      DECLARE _quote_count int := current_setting('qa.quote_count')::int;
      BEGIN
        IF _quote_count > 1 THEN
          RAISE EXCEPTION 'Resolve the multiple recommended quotations before creating this LPO' USING ERRCODE='23514';
        END IF;
        RETURN jsonb_build_object('status','draft');
      END;
      $order$;
      CREATE TABLE internal_requisitions (
        id uuid PRIMARY KEY, organization_id uuid, branch_id uuid, department_id uuid, request_number text,
        purchase_request_id uuid, priority text, shortage_notes text, status text
      );
      CREATE TABLE internal_requisition_lines (
        requisition_id uuid, stock_item_id uuid, description text, unit text,
        quantity_approved numeric, quantity_requested numeric, quantity_issued numeric
      );
      CREATE TABLE stock_items (id uuid PRIMARY KEY, name text, base_unit text, last_cost numeric, average_cost numeric);
      CREATE TABLE purchase_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, branch_id uuid, department_id uuid,
        request_number text, title text, justification text, source text, source_reference text, status text,
        priority text, estimated_total numeric, requested_by uuid
      );
      CREATE TABLE purchase_request_lines (
        organization_id uuid, request_id uuid, stock_item_id uuid, description text, quantity numeric, unit text, estimated_unit_price numeric
      );
      INSERT INTO internal_requisitions (id, organization_id, branch_id, request_number, status)
        VALUES ('${requisition}', '${org}', '${property}', 'REQ-1', 'draft');
      INSERT INTO stock_items VALUES ('${item}', 'Chicken', 'kg', 550, 550);
      INSERT INTO internal_requisition_lines VALUES ('${requisition}', '${item}', 'Chicken', 'kg', 1, 20, 1);
    `);
    const source = readFileSync("supabase/migrations/20261004082000_storekeeper_requisition_permissions.sql", "utf8");
    const definition = source.match(/CREATE OR REPLACE FUNCTION public\.neo_stores_shortage_to_pr\([\s\S]*?\$function\$;/);
    expect(definition).not.toBeNull();
    await db.exec(definition![0]);
    const migration = readFileSync("supabase/migrations/20261210100000_guard_requisition_shortage_handoff.sql", "utf8");
    await db.exec(migration);
    await db.exec(migration);
    const route = () => db.query<{ result: { purchase_request_id: string; created: boolean } }>(
      "SELECT neo_stores_shortage_to_pr($1, 'QA shortage') AS result", [requisition],
    );
    await db.exec("SET qa.property = 'another-property'");
    await expect(route()).rejects.toMatchObject({ code: "42501" });
    const order = () => db.query("SELECT neo_procurement_order_from_request(NULL,NULL,NULL,NULL,NULL) AS result");
    await db.exec("SET qa.quote_count = '0'");
    await expect(order()).rejects.toMatchObject({ code: "22023", message: "select_an_itemized_supplier_quote_before_ordering" });
    await db.exec("SET qa.quote_count = '1'");
    expect((await order()).rows).toEqual([{ result: { status: "draft" } }]);
    await db.exec("SET qa.quote_count = '2'");
    await expect(order()).rejects.toMatchObject({ code: "23514" });
    await db.query("SELECT set_config('qa.property', $1, false)", [property]);
    await expect(route()).rejects.toMatchObject({ code: "23514" });
    await db.query("UPDATE internal_requisitions SET status = 'issued' WHERE id = $1", [requisition]);
    const first = (await route()).rows[0]?.result;
    expect(first).toMatchObject({ created: true });
    expect((await route()).rows[0]?.result).toMatchObject({ purchase_request_id: first?.purchase_request_id, created: false });
    const actual = await db.query(`
      SELECT pr.source_reference, pr.branch_id, pr.status, l.quantity::int, l.unit
      FROM purchase_requests pr JOIN purchase_request_lines l ON l.request_id = pr.id
    `);
    expect(actual.rows).toEqual([{ source_reference: "REQ-1", branch_id: property, status: "submitted", quantity: 19, unit: "kg" }]);
    await db.exec("SET qa.property = 'another-property'");
    await expect(route()).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.close();
  }
}, 20_000);
