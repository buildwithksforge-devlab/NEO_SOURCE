import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261214190000_receipt_purchase_unit_cost_conversion.sql",
  "utf8",
);
const valuationFunction = migration.match(
  /CREATE OR REPLACE FUNCTION public\.neo_receipt_line_valuation\([\s\S]*?\$function\$\s*;/,
)?.[0];
const movementWrapper = migration.match(
  /CREATE OR REPLACE FUNCTION public\.inventory_apply_movement\([\s\S]*?\$function\$\s*;/,
)?.[0];

const org = "00000000-0000-4000-8000-000000000001";
const tubItem = "00000000-0000-4000-8000-000000000002";
const mlItem = "00000000-0000-4000-8000-000000000003";
const massItem = "00000000-0000-4000-8000-000000000004";

describe("receipt purchase-unit valuation", () => {
  let db: PGlite;

  beforeAll(async () => {
    if (!valuationFunction || !movementWrapper) throw new Error("Receipt valuation or movement wrapper is missing from the migration.");
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION public.current_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION public.has_permission(text,text,text DEFAULT NULL) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
      CREATE TABLE public.stock_items(
        id uuid PRIMARY KEY, organization_id uuid NOT NULL, base_unit text NOT NULL,
        purchase_unit text NOT NULL, purchase_to_base numeric NOT NULL
      );
      CREATE FUNCTION public.inventory_convert_strict(_quantity numeric, _from text, _to text)
      RETURNS numeric LANGUAGE plpgsql STABLE AS $$
      DECLARE v_from numeric; v_to numeric;
      BEGIN
        IF lower(trim(_from))=lower(trim(_to)) THEN RETURN _quantity; END IF;
        v_from := CASE lower(trim(_from)) WHEN 'l' THEN 1000 WHEN 'ml' THEN 1 WHEN 'kg' THEN 1000 WHEN 'g' THEN 1 ELSE NULL END;
        v_to := CASE lower(trim(_to)) WHEN 'l' THEN 1000 WHEN 'ml' THEN 1 WHEN 'kg' THEN 1000 WHEN 'g' THEN 1 ELSE NULL END;
        IF v_from IS NULL OR v_to IS NULL THEN
          RAISE EXCEPTION 'No unit conversion from % to %',_from,_to USING ERRCODE='data_exception';
        END IF;
        IF (lower(trim(_from)) IN ('l','ml')) <> (lower(trim(_to)) IN ('l','ml')) THEN
          RAISE EXCEPTION 'No unit conversion from % to %',_from,_to USING ERRCODE='data_exception';
        END IF;
        RETURN _quantity*v_from/v_to;
      END $$;
      CREATE TABLE public.received_calls(
        call_id integer GENERATED ALWAYS AS IDENTITY,
        item_id uuid, location_id uuid, quantity numeric, unit text, movement_type text,
        unit_cost numeric, reference_type text, reference_id uuid, reason text,
        idempotency_key text, batch_number text, expiry date
      );
      CREATE FUNCTION public.neo_receiving_movement_internal(
        _item uuid,_location uuid,_quantity numeric,_unit text,_movement_type text,
        _unit_cost numeric DEFAULT NULL,_reference_type text DEFAULT NULL,_reference_id uuid DEFAULT NULL,
        _reason text DEFAULT NULL,_idempotency_key text DEFAULT NULL,_batch_number text DEFAULT NULL,_expiry date DEFAULT NULL
      ) RETURNS uuid LANGUAGE plpgsql AS $$
      DECLARE v_id uuid := gen_random_uuid();
      BEGIN
        INSERT INTO public.received_calls(item_id,location_id,quantity,unit,movement_type,unit_cost,reference_type,
          reference_id,reason,idempotency_key,batch_number,expiry)
        VALUES(_item,_location,_quantity,_unit,_movement_type,_unit_cost,_reference_type,_reference_id,
          _reason,_idempotency_key,_batch_number,_expiry);
        RETURN v_id;
      END $$;
      INSERT INTO public.stock_items VALUES
        ('${tubItem}','${org}','ml','tub',4000),
        ('${mlItem}','${org}','ml','tub',4000),
        ('${massItem}','${org}','g','kg',1000);
    `);
    await db.exec(valuationFunction);
    await db.exec(movementWrapper);
  });

  afterAll(async () => { await db?.close(); });

  it("turns one 4 L tub at KES 840 into 4,000 ml stock valued at KES 840", async () => {
    const { rows } = await db.query<Record<string, string>>(
      "SELECT * FROM public.neo_receipt_line_valuation($1,1,'tub',840)", [tubItem],
    );
    expect(rows[0] && {
      base_quantity: Number(rows[0]["base_quantity"]), base_unit: rows[0]["base_unit"],
      base_unit_cost: Number(rows[0]["base_unit_cost"]), extended_cost: Number(rows[0]["extended_cost"]),
    }).toEqual({ base_quantity: 4000, base_unit: "ml", base_unit_cost: 0.21, extended_cost: 840 });
  });

  it("keeps a 4,000 ml line at KES 0.21 per ml valued at KES 840", async () => {
    const { rows } = await db.query<Record<string, string>>(
      "SELECT * FROM public.neo_receipt_line_valuation($1,4000,'ml',0.21)", [mlItem],
    );
    expect(rows[0] && {
      base_quantity: Number(rows[0]["base_quantity"]), base_unit: rows[0]["base_unit"],
      base_unit_cost: Number(rows[0]["base_unit_cost"]), extended_cost: Number(rows[0]["extended_cost"]),
    }).toEqual({ base_quantity: 4000, base_unit: "ml", base_unit_cost: 0.21, extended_cost: 840 });
  });

  it("receives four litres at KES 210 per litre as 4,000 ml worth KES 840", async () => {
    const { rows } = await db.query<Record<string, string>>(
      "SELECT base_quantity,base_unit_cost,extended_cost FROM public.neo_receipt_line_valuation($1,4,'l',210)",
      [tubItem],
    );
    expect(rows[0] && {
      base_quantity: Number(rows[0]["base_quantity"]),
      base_unit_cost: Number(rows[0]["base_unit_cost"]),
      extended_cost: Number(rows[0]["extended_cost"]),
    }).toEqual({ base_quantity: 4000, base_unit_cost: 0.21, extended_cost: 840 });
  });

  it("receives one kilogram at KES 180/kg as 1,000 g worth KES 180", async () => {
    const { rows } = await db.query<Record<string, string>>(
      "SELECT base_quantity,base_unit,base_unit_cost,extended_cost FROM public.neo_receipt_line_valuation($1,1,'kg',180)",
      [massItem],
    );
    expect(rows[0] && {
      base_quantity: Number(rows[0]["base_quantity"]),
      base_unit: rows[0]["base_unit"],
      base_unit_cost: Number(rows[0]["base_unit_cost"]),
      extended_cost: Number(rows[0]["extended_cost"]),
    }).toEqual({ base_quantity: 1000, base_unit: "g", base_unit_cost: 0.18, extended_cost: 180 });
    expect(400 * Number(rows[0]?.["base_unit_cost"])).toBe(72);
  });

  it("does not apply a tub conversion to a line entered in the stock base unit", async () => {
    const { rows } = await db.query<Record<string, string>>(
      "SELECT base_quantity FROM public.neo_receipt_line_valuation($1,4000,'ml',0.21)",
      [tubItem],
    );
    expect(Number(rows[0]?.["base_quantity"])).toBe(4000);
  });

  it("rejects unknown units that do not match the item's configured purchase unit", async () => {
    await expect(db.query("SELECT * FROM public.neo_receipt_line_valuation($1,1,'pail',840)", [tubItem]))
      .rejects.toThrow(/No unit conversion/);
  });

  it("normalizes direct receipt quantity and cost before updating the stock ledger", async () => {
    await db.query("SELECT public.inventory_apply_movement($1,$2,4,'l','receipt',210,'direct-receipt')", [tubItem, org]);
    const { rows } = await db.query<Record<string, string>>(
      "SELECT quantity,unit,unit_cost FROM public.received_calls ORDER BY call_id DESC LIMIT 1",
    );
    expect(rows[0] && {
      quantity: Number(rows[0]["quantity"]), unit: rows[0]["unit"], unit_cost: Number(rows[0]["unit_cost"]),
    }).toEqual({ quantity: 4000, unit: "ml", unit_cost: 0.21 });
  });

  it("normalizes opening stock while preserving null cost fallback", async () => {
    await db.query("SELECT public.inventory_apply_movement($1,$2,1,'kg','opening',NULL,'opening-balance')", [massItem, org]);
    const { rows } = await db.query<Record<string, string>>(
      "SELECT quantity,unit,unit_cost FROM public.received_calls ORDER BY call_id DESC LIMIT 1",
    );
    expect(rows[0] && {
      quantity: Number(rows[0]["quantity"]), unit: rows[0]["unit"], unit_cost: rows[0]["unit_cost"],
    }).toEqual({ quantity: 1000, unit: "g", unit_cost: null });
  });

  it("allows a negative opening correction in a purchase unit and preserves its sign", async () => {
    await db.query("SELECT public.inventory_apply_movement($1,$2,-1,'kg','opening',180,'opening-balance')", [massItem, org]);
    const { rows } = await db.query<Record<string, string>>(
      "SELECT quantity,unit,unit_cost FROM public.received_calls ORDER BY call_id DESC LIMIT 1",
    );
    expect(rows[0] && {
      quantity: Number(rows[0]["quantity"]), unit: rows[0]["unit"], unit_cost: Number(rows[0]["unit_cost"]),
    }).toEqual({ quantity: -1000, unit: "g", unit_cost: 0.18 });
  });

  it("continues to deny direct receipts without the existing inventory permission", async () => {
    await db.exec("CREATE OR REPLACE FUNCTION public.has_permission(text,text,text DEFAULT NULL) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$");
    await expect(db.query(
      "SELECT public.inventory_apply_movement($1,$2,4,'l','receipt',210,'direct-receipt')", [tubItem, org],
    )).rejects.toThrow(/Receipt stock movements must use receipt posting/);
    await db.exec("CREATE OR REPLACE FUNCTION public.has_permission(text,text,text DEFAULT NULL) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$");
  });
});
