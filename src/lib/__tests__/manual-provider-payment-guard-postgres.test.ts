import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("rejects provider methods in manual Events and Delivery commands while retaining recorded tenders", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS 'SELECT true';
      CREATE FUNCTION neo_assert_financial_account(uuid,uuid,uuid) RETURNS uuid LANGUAGE sql AS 'SELECT $3';
      CREATE FUNCTION neo_event_billing_record_payment(uuid,numeric,text,_method text,text,text,_account uuid,text)
      RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $body$
      DECLARE org uuid; b record; acct uuid;
      BEGIN
        SELECT NULL::uuid AS branch_id INTO b;
        PERFORM public.neo_branch_in_scope(b.branch_id);
        acct := public.neo_assert_financial_account(org, b.branch_id, _account);
        RETURN jsonb_build_object('ok',true);
      END;
      $body$;
      CREATE FUNCTION neo_delivery_record_payment_v2(uuid,numeric,_method text,text,text,text,uuid,uuid)
      RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $body$
      DECLARE inv record; v_balance numeric;
      BEGIN
        SELECT 100::numeric AS balance INTO inv;
        PERFORM public.neo_branch_in_scope(NULL);
        v_balance := round(coalesce(inv.balance, 0)::numeric, 2);
        RETURN jsonb_build_object('ok',v_balance > 0);
      END;
      $body$;
    `);
    const sql = readFileSync("supabase/migrations/20261210120000_require_verified_provider_on_manual_bills.sql", "utf8");
    await db.exec(sql);
    await db.exec(sql);
    for (const command of [
      "SELECT neo_event_billing_record_payment(NULL,50,'payment',$1,'REF',NULL,NULL,'attempt') AS result",
      "SELECT neo_delivery_record_payment_v2(NULL,50,$1,'payment','REF',NULL,NULL,NULL) AS result",
    ]) {
      for (const provider of ["mpesa", " M-Pesa ", "mobile_money", "card-terminal", "card_terminal", "qr", "qr_code"]) {
        await expect(db.query(command, [provider])).rejects.toMatchObject({ code: "23514" });
      }
      for (const tender of ["cash", "card", "bank-transfer"]) {
        expect((await db.query(command, [tender])).rows).toEqual([{ result: { ok: true } }]);
      }
    }
  } finally {
    await db.close();
  }
}, 20_000);
