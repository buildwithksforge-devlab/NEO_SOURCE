import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
const sql = (name: string) =>
  readFileSync("supabase/migrations/" + name, "utf8");
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const org = id(1),
  branch = id(2),
  actor = id(3),
  supplier = id(4),
  request = id(5),
  line = id(6),
  relationship = id(7);
let db: PGlite;

describe.each(["checked-in", "CRLF", "restored"])(
  "%s RFQ and quotation prerequisite upgrade and execution",
  (mode) => {
    beforeAll(async () => {
      db = new PGlite();
      await db.exec(`
      CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${actor}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT coalesce(current_setting('test.denied',true),'')<>$1||'.'||$2 $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${branch}'::uuid $$;
      CREATE FUNCTION neo_local_today(uuid) RETURNS date LANGUAGE sql AS $$ SELECT current_date $$;
      CREATE FUNCTION neo_fact_timezone(uuid,uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'Africa/Nairobi'::text $$;
      CREATE FUNCTION neo_fact_currency(uuid,uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'KES'::text $$;
      CREATE FUNCTION next_document_number(text,text,uuid) RETURNS text LANGUAGE sql AS $$ SELECT $2||'-'||gen_random_uuid()::text $$;
      CREATE FUNCTION next_document_number(text) RETURNS text LANGUAGE sql AS $$ SELECT $1||'-'||gen_random_uuid()::text $$;
      CREATE TABLE branches(id uuid PRIMARY KEY,organization_id uuid,active boolean DEFAULT true);
      CREATE TABLE suppliers(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,name text,currency text,active boolean DEFAULT true);
      CREATE TABLE neo_access_relationships(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,auth_user_id uuid,
        door text,status text,supplier_id uuid);
      CREATE TABLE stock_items(id uuid PRIMARY KEY,organization_id uuid,name text);
      CREATE TABLE purchase_requests(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,status text,department_id uuid,updated_at timestamptz);
      CREATE TABLE purchase_request_lines(id uuid PRIMARY KEY,organization_id uuid,request_id uuid,stock_item_id uuid,
        description text,quantity numeric,unit text,created_at timestamptz DEFAULT now());
      CREATE TABLE purchase_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,
        request_id uuid,status text,department_id uuid,supplier_id uuid,quotation_id uuid,order_number text,
        expected_date date,deliver_to_location_id uuid,currency text,created_by uuid,prepared_by uuid,
        subtotal numeric,tax_amount numeric,total_amount numeric,created_at timestamptz DEFAULT now());
      CREATE TABLE purchase_order_lines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,order_id uuid,
        stock_item_id uuid,description text,quantity numeric,unit text,unit_price numeric,tax_rate numeric,tax_amount numeric,line_total numeric,
        cancelled_quantity numeric,received_quantity numeric);
      CREATE TABLE neo_blind_receiving_counts(organization_id uuid,branch_id uuid,purchase_order_id uuid);
      CREATE TABLE goods_receipts(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,order_id uuid,status text);
      CREATE TABLE procurement_attempts(organization_id uuid,action text,attempt_key uuid,record_id uuid,result jsonb,
        UNIQUE(organization_id,action,attempt_key));
      CREATE TABLE rfqs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,request_id uuid,
        rfq_number text,title text,status text,issued_at timestamptz,closes_at timestamptz,notes text,created_by uuid);
      CREATE TABLE rfq_suppliers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,rfq_id uuid,supplier_id uuid,
        dispatch_state text,dispatch_channel text,dispatch_note text,dispatched_at timestamptz,dispatched_by uuid,responded_at timestamptz);
      CREATE TABLE supplier_quotations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,
        supplier_id uuid,request_id uuid,rfq_id uuid,quotation_number text,status text,notes text,valid_until date,
        total_amount numeric,currency text,selected boolean DEFAULT false,selected_by uuid,selected_at timestamptz,
        selection_reason text,created_at timestamptz DEFAULT now());
      CREATE TABLE supplier_quotation_lines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,quotation_id uuid,
        request_line_id uuid,stock_item_id uuid,description text,quantity numeric,unit text,unit_price numeric,tax_rate numeric,
        lead_time_days integer,notes text);
    `);
      // These migrations run with their original anchor guards.
      // This is a bounded RFQ prerequisite replay, not a full hotel fresh install.
      for (const file of [
        "20261123120000_partner_supplier_rfq_quotes.sql",
        "20261123121000_atomic_procurement_rfq.sql",
        "20261126011000_procurement_transaction_integrity.sql",
        "20261126012000_supplier_portal_rfq_integration.sql",
        "20261126014000_procurement_quote_selection_integrity.sql",
        "20261126015000_rfq_and_supplier_operational_closure.sql",
        "20261126017000_supplier_procurement_command_integrity.sql",
        "20261130151000_require_receiving_awarded_quote.sql",
      ]) {
        const source = sql(file);
        await db.exec(
          mode === "CRLF" ? source.replace(/\r?\n/g, "\r\n") : source,
        );
      }
      if (mode === "restored") {
        const signatures = [
          "public.neo_procurement_record_supplier_quote(uuid,uuid,jsonb,text,date)",
          "public.neo_procurement_recommend_supplier_quote(uuid,uuid,text,boolean)",
          "public.neo_procurement_order_from_request(uuid,uuid,date,uuid,uuid)",
          "public.neo_blind_receiving_orders()",
        ];
        const definitions = () => db.query<{ definition: string }>(
          "SELECT pg_get_functiondef(routine::regprocedure) AS definition FROM unnest($1::text[]) AS f(routine)",
          [signatures],
        );
        const before = await definitions();
        await db.exec(`
          DROP FUNCTION public.neo_procurement_record_supplier_quote(uuid,uuid,jsonb,text,date);
          DROP FUNCTION public.neo_procurement_recommend_supplier_quote(uuid,uuid,text,boolean);
        `);
        const restore = sql("20261207160000_restore_procurement_quotation_routines.sql");
        const normalize = (rows: { definition: string }[]) =>
          rows.map(({ definition }) => definition.replace(/[ \t]+$/gm, "").trimEnd());
        await db.exec(restore);
        expect(normalize((await definitions()).rows)).toEqual(normalize(before.rows));
        await db.exec(restore);
        expect(normalize((await definitions()).rows)).toEqual(normalize(before.rows));
        await db.exec(sql("20261129123000_operational_record_prerequisite.sql"));
        const portalCommands = [
          "neo_procurement_create_rfq(uuid,uuid[],date,uuid,text,text)",
          "neo_procurement_record_rfq_dispatch(uuid,text,text)",
          "neo_partner_supplier_rfqs(uuid,uuid)",
          "neo_partner_supplier_quote_submit(uuid,uuid,uuid,jsonb,text,uuid)",
        ].map((name) => "public." + name);
        const installedPortal = () => db.query<{ definition: string; anon: boolean; signed_in: boolean }>(
          `SELECT pg_get_functiondef(signature::regprocedure) AS definition,
                  has_function_privilege('anon',signature,'EXECUTE') AS anon,
                  has_function_privilege('authenticated',signature,'EXECUTE') AS signed_in
             FROM unnest($1::text[]) AS signatures(signature)`,
          [portalCommands],
        );
        const originalPortal = (await installedPortal()).rows;
        for (const signature of portalCommands) await db.exec("DROP FUNCTION " + signature);
        await db.exec(`
          DROP FUNCTION next_document_number(text,text,uuid);
          CREATE FUNCTION next_document_number(text,text,uuid,uuid DEFAULT NULL) RETURNS text
          LANGUAGE sql AS $$ SELECT $2||'-'||gen_random_uuid()::text $$;
        `);
        const restorePortal = sql("20261211170000_restore_supplier_rfq_portal_commands.sql");
        const normalizePortal = (rows: typeof originalPortal) => rows.map((row) => ({
          ...row, definition: row.definition.split("\n").map((line) => line.trimEnd()).filter(Boolean).join("\n"),
        }));
        await db.exec(restorePortal);
        expect(normalizePortal((await installedPortal()).rows)).toEqual(normalizePortal(originalPortal));
        await db.exec(restorePortal);
        expect(normalizePortal((await installedPortal()).rows)).toEqual(normalizePortal(originalPortal));
      }
    }, 60000);
    afterAll(async () => {
      await db?.close();
    });
    beforeEach(async () => {
      await db.exec(`TRUNCATE branches,suppliers,neo_access_relationships,stock_items,purchase_requests,
      purchase_request_lines,purchase_orders,purchase_order_lines,procurement_attempts,rfqs,rfq_suppliers,
      supplier_quotations,supplier_quotation_lines,neo_blind_receiving_counts,goods_receipts;
      SELECT set_config('test.denied','',false);
      INSERT INTO branches VALUES('${branch}','${org}',true);
      INSERT INTO suppliers(id,organization_id,name,currency) VALUES('${supplier}','${org}','Test supplier','KES');
      INSERT INTO neo_access_relationships VALUES('${relationship}','${org}',null,'${actor}','partner','active','${supplier}');
      INSERT INTO purchase_requests(id,organization_id,branch_id,status) VALUES('${request}','${org}','${branch}','approved');
      INSERT INTO purchase_request_lines(id,organization_id,request_id,description,quantity,unit)
        VALUES('${line}','${org}','${request}','Test item',2,'kg');
    `);
    });
    async function create(attempt = crypto.randomUUID()) {
      return (
        await db.query<{
          result: { id: string; rfq_number: string; replayed?: boolean };
        }>(
          "SELECT neo_procurement_create_rfq($1,ARRAY[$2::uuid],null,$3,null,null) result",
          [request, supplier, attempt],
        )
      ).rows[0]!.result;
    }
    async function inbox(rel = relationship) {
      return (
        await db.query<{ result: { id: string }[] }>(
          "SELECT neo_partner_supplier_rfqs($1,$2) result",
          [branch, rel],
        )
      ).rows[0]!.result;
    }
    async function submit(
      rfq: unknown,
      attempt = crypto.randomUUID(),
      price: unknown = 100,
    ) {
      return (
        await db.query<{
          result: {
            quotation_id: string;
            total_amount: number;
            replayed?: boolean;
          };
        }>(
          "SELECT neo_partner_supplier_quote_submit($1,$2,$3,$4::jsonb,null,$5) result",
          [
            branch,
            relationship,
            rfq,
            JSON.stringify([
              { request_line_id: line, unit_price: price, tax_rate: 16 },
            ]),
            attempt,
          ],
        )
      ).rows[0]!.result;
    }
    it("reproduces the missing helper, installs its prerequisite and completes both sides", async () => {
      await db.exec(
        "DROP FUNCTION IF EXISTS neo_record_operationally_enabled(jsonb)",
      );
      await expect(create()).rejects.toThrow(
        /neo_record_operationally_enabled/,
      );
      // A portal invitation already on file also fails its eligibility query.
      await db.exec(`INSERT INTO rfqs(id,organization_id,branch_id,request_id,status,issued_at)
      VALUES('${id(20)}','${org}','${branch}','${request}','issued',now());
      INSERT INTO rfq_suppliers(organization_id,rfq_id,supplier_id,dispatch_state)
      VALUES('${org}','${id(20)}','${supplier}','prepared')`);
      await expect(inbox()).rejects.toThrow(/neo_record_operationally_enabled/);
      await expect(submit(id(20))).rejects.toThrow(
        /neo_record_operationally_enabled/,
      );
      await db.exec(sql("20261129123000_operational_record_prerequisite.sql"));
      const rfq = await create();
      expect(rfq.rfq_number).toBeTruthy();
      expect((await inbox()).some((row) => row.id === rfq.id)).toBe(true);
      expect(await submit(rfq.id)).toMatchObject({ total_amount: 232 });
    });
    it("replays RFQ and supplier attempts without duplicate receipts", async () => {
      await db.exec(sql("20261129123000_operational_record_prerequisite.sql"));
      const attempt = crypto.randomUUID(),
        quoteAttempt = crypto.randomUUID();
      const rfq = await create(attempt);
      expect(await create(attempt)).toMatchObject({
        id: rfq.id,
        replayed: true,
      });
      const quote = await submit(rfq.id, quoteAttempt);
      expect(await submit(rfq.id, quoteAttempt)).toMatchObject({
        quotation_id: quote.quotation_id,
        replayed: true,
      });
      await expect(submit(rfq.id, quoteAttempt, 101)).rejects.toThrow(
        /payload_mismatch/,
      );
    });
    it("captures an internal quotation and recommends it through the existing engine", async () => {
      await db.exec(sql("20261129123000_operational_record_prerequisite.sql"));
      const result = (
        await db.query<{ result: Record<string, unknown> }>(
          "SELECT neo_procurement_record_supplier_quote($1,$2,$3::jsonb,null,null) result",
          [
            request,
            supplier,
            JSON.stringify([
              { request_line_id: line, unit_price: 100, tax_rate: 16 },
            ]),
          ],
        )
      ).rows[0]!.result;
      expect(result["total_amount"]).toBe(232);
      expect(
        (
          await db.query<{ result: Record<string, unknown> }>(
            "SELECT neo_procurement_recommend_supplier_quote($1,$2,'Approved single source',true) result",
            [request, result["quotation_id"]],
          )
        ).rows[0]!.result,
      ).toMatchObject({ selected: true });
    });
    it("carries a supplier portal quote into one LPO and unlocks the same order for receiving", async () => {
      await db.exec(sql("20261129123000_operational_record_prerequisite.sql"));
      const rfq = await create();
      const quote = await submit(rfq.id);
      const attempt = crypto.randomUUID();
      const raiseOrder = () => db.query<{ result: { order_id: string; quotation_id: string; replayed?: boolean } }>(
        "SELECT neo_procurement_order_from_request($1,$2,current_date+2,$3,null) AS result",
        [request, supplier, attempt],
      );
      await expect(raiseOrder()).rejects.toThrow(/select_an_itemized_supplier_quote_before_ordering/);
      await db.query("SELECT neo_procurement_recommend_supplier_quote($1,$2,'Approved single source',true)", [request, quote.quotation_id]);
      const order = (await raiseOrder()).rows[0]!.result;
      expect(order).toMatchObject({ quotation_id: quote.quotation_id });
      expect((await raiseOrder()).rows[0]!.result).toMatchObject({ order_id: order.order_id, replayed: true });
      expect((await db.query("SELECT request_id, quotation_id, total_amount::int FROM purchase_orders")).rows)
        .toEqual([{ request_id: request, quotation_id: quote.quotation_id, total_amount: 232 }]);
      await db.query("UPDATE purchase_orders SET status='sent' WHERE id=$1", [order.order_id]);
      await db.query("INSERT INTO neo_blind_receiving_counts VALUES ($1,$2,$3)", [org, branch, order.order_id]);
    });
    it("requires authenticated execution for both Simulation quotation commands", async () => {
      const { rows } = await db.query<{ anonymous: boolean; signed_in: boolean }>(`
        SELECT has_function_privilege('anon', routine, 'EXECUTE') AS anonymous,
               has_function_privilege('authenticated', routine, 'EXECUTE') AS signed_in
        FROM (VALUES
          ('public.neo_procurement_record_supplier_quote(uuid,uuid,jsonb,text,date)'),
          ('public.neo_procurement_recommend_supplier_quote(uuid,uuid,text,boolean)')
        ) AS expected(routine)
      `);
      expect(rows).toEqual([
        { anonymous: false, signed_in: true },
        { anonymous: false, signed_in: true },
      ]);
    });
    it("locks delivery entry and GRN posting until the order has its selected quotation", async () => {
      const order = id(30), quote = id(31), receipt = id(32);
      const countSql = `INSERT INTO neo_blind_receiving_counts VALUES ('${org}','${branch}','${order}')`;
      const grnSql = `INSERT INTO goods_receipts VALUES ('${receipt}','${org}','${branch}','${order}','posted')`;
      const list = () => db.query("SELECT neo_blind_receiving_orders() AS orders");
      await db.exec(`
        INSERT INTO purchase_orders(id,organization_id,branch_id,request_id,supplier_id,currency,status)
          VALUES ('${order}','${org}','${branch}','${request}','${supplier}','KES','sent');
        INSERT INTO purchase_order_lines(organization_id,order_id,quantity,description,unit)
          VALUES ('${org}','${order}',2,'Test item','kg');
      `);
      expect((await list()).rows).toMatchObject([{ orders: [{ has_selected_quotation: false }] }]);
      await expect(db.exec(countSql)).rejects.toThrow(/selected supplier quotation/);
      await expect(db.exec(grnSql)).rejects.toThrow(/selected supplier quotation/);
      await db.exec(`
        INSERT INTO supplier_quotations(id,organization_id,branch_id,request_id,supplier_id,currency,status,selected,valid_until)
          VALUES ('${quote}','${org}','${branch}','${request}','${supplier}','KES','selected',true,current_date-1);
        INSERT INTO supplier_quotation_lines(organization_id,quotation_id) VALUES ('${org}','${quote}');
        UPDATE purchase_orders SET quotation_id='${quote}' WHERE id='${order}';
      `);
      expect((await list()).rows).toMatchObject([{ orders: [{ has_selected_quotation: true }] }]);
      await db.exec(countSql);
      await db.exec(grnSql);
    });
    it.each(["inactive", "foreign-supplier", "wrong-relationship", "ordered"])(
      "rejects %s access or operational evidence",
      async (kind) => {
        await db.exec(
          sql("20261129123000_operational_record_prerequisite.sql"),
        );
        const rfq = await create();
        if (kind === "inactive")
          await db.exec("UPDATE suppliers SET active=false");
        if (kind === "foreign-supplier")
          await db.exec(`UPDATE suppliers SET organization_id='${id(900)}'`);
        if (kind === "wrong-relationship")
          await db.exec(
            `UPDATE neo_access_relationships SET auth_user_id='${id(900)}'`,
          );
        if (kind === "ordered")
          await db.exec("UPDATE purchase_requests SET status='ordered'");
        await expect(submit(rfq.id)).rejects.toThrow();
      },
    );
    it("preserves an installed eligibility implementation and keeps the new helper private", async () => {
      await db.exec(sql("20261129123000_operational_record_prerequisite.sql"));
      const before = (
        await db.query<{ definition: string }>(
          "SELECT pg_get_functiondef('neo_record_operationally_enabled(jsonb)'::regprocedure) definition",
        )
      ).rows;
      await db.exec(sql("20261129123000_operational_record_prerequisite.sql"));
      expect(
        (
          await db.query<{ definition: string }>(
            "SELECT pg_get_functiondef('neo_record_operationally_enabled(jsonb)'::regprocedure) definition",
          )
        ).rows,
      ).toEqual(before);
      for (const role of ["anon", "authenticated", "service_role"])
        expect(
          (
            await db.query<{ allowed: boolean }>(
              "SELECT has_function_privilege($1,'neo_record_operationally_enabled(jsonb)','EXECUTE') allowed",
              [role],
            )
          ).rows[0]!.allowed,
        ).toBe(false);
    });
    it.each([
      { active: false },
      { active: null },
      { account_status: "blocked" },
      { archived_at: "2026-01-01" },
      { merged_into_id: id(900) },
    ])("rejects disabled or retired record evidence %j", async (flags) => {
      await db.exec(sql("20261129123000_operational_record_prerequisite.sql"));
      expect(
        (
          await db.query<{ allowed: boolean }>(
            "SELECT neo_record_operationally_enabled($1::jsonb) allowed",
            [JSON.stringify({ id: supplier, organization_id: org, ...flags })],
          )
        ).rows[0]!.allowed,
      ).toBe(false);
    });
  },
);
