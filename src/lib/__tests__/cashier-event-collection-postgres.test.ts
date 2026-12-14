import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { runWorkflowBurst, workflowBurstEnabled, workflowBurstTimeoutMs } from "./fixtures/workflow-burst";

const migration = readFileSync(
  "supabase/migrations/20261207153000_cashier_event_bill_collection.sql",
  "utf8",
);

it("opens only the cashier's scoped event balance while preserving the booking and tender guards", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE event_bookings (id uuid PRIMARY KEY, branch_id uuid, organization_id uuid);
      CREATE TABLE event_billing_items (
        booking_id uuid, organization_id uuid, line_total numeric, is_complimentary boolean
      );
      CREATE TABLE event_payments (booking_id uuid, organization_id uuid, amount numeric);

      CREATE FUNCTION public.has_permission(module text, feature text, action text)
      RETURNS boolean LANGUAGE sql AS $$
        SELECT CASE current_setting('test.role', true)
          WHEN 'events' THEN (module, feature, action) = ('events','billing','create')
          WHEN 'cashier' THEN (module, feature, action) IN
            (('finance','collections','collect_payment'), ('events','billing','view'))
          ELSE false
        END
      $$;
      CREATE FUNCTION public.neo_branch_in_scope(branch uuid)
      RETURNS boolean LANGUAGE sql AS $$ SELECT branch = '00000000-0000-0000-0000-000000000001'::uuid $$;
      CREATE FUNCTION public.neo_assert_financial_account(org uuid, branch uuid, account uuid)
      RETURNS uuid LANGUAGE sql AS $$ SELECT account $$;

      -- Stand-in for the canonical posting path. The patch runs against the
      -- real PostgreSQL definition here, with only the posting effects stubbed.
      CREATE FUNCTION public.neo_event_billing_record_payment(
        _booking uuid, _amount numeric, _entry_type text, _method text,
        _reference text, _reason text, _account uuid, _intent_key text
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public AS $$
      DECLARE
        org uuid := '00000000-0000-0000-0000-000000000001';
        b public.event_bookings;
        acct uuid;
        charged numeric;
        paid numeric;
      BEGIN
        IF NOT public.has_permission('events','billing','create') THEN
          RAISE EXCEPTION 'Event collection denied' USING ERRCODE = '42501';
        END IF;
        SELECT * INTO b FROM public.event_bookings
          WHERE id = _booking AND organization_id = org FOR UPDATE;
        IF b.id IS NULL OR NOT public.neo_branch_in_scope(b.branch_id) THEN
          RAISE EXCEPTION 'Event property denied' USING ERRCODE = '42501';
        END IF;
        IF _method = 'mpesa' THEN
          RAISE EXCEPTION 'Verified provider collection required';
        END IF;
        acct := public.neo_assert_financial_account(org, b.branch_id, _account);
        RETURN jsonb_build_object('ok', true);
      END;
      $$;
      INSERT INTO event_bookings VALUES
        ('00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001'),
        ('00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000001');
      INSERT INTO event_billing_items SELECT id, organization_id, 100, false FROM event_bookings;
      INSERT INTO event_payments SELECT id, organization_id, 25 FROM event_bookings;
    `);
    await db.exec(migration);
    await db.exec(migration);

    const bill = "00000000-0000-0000-0000-000000000010";
    const outsideBill = "00000000-0000-0000-0000-000000000011";
    const collect = async (booking: string, amount: number, entry = "payment", method = "cash", account: string | null = null) => {
      const { rows } = await db.query<{ result: object }>(
        "SELECT public.neo_event_billing_record_payment($1,$2,$3,$4,NULL,NULL,$5,'intent') AS result",
        [booking, amount, entry, method, account],
      );
      return rows[0]?.result;
    };

    await expect(collect(bill, 75)).rejects.toThrow("Event collection denied");
    await db.exec("SET test.role = 'cashier'");
    await expect(collect(bill, 75)).resolves.toEqual({ ok: true });
    await expect(collect(bill, 75, "payment", "card")).resolves.toEqual({ ok: true });
    await expect(collect(bill, 76)).resolves.toMatchObject({ ok: false, reason: "amount_above_balance" });
    if (workflowBurstEnabled) {
      await runWorkflowBurst("event collection above-balance refusal", async () => {
        expect(await collect(bill, 76)).toMatchObject({ ok: false, reason: "amount_above_balance" });
      });
    }
    await expect(collect(outsideBill, 10)).rejects.toThrow("Event property denied");
    await expect(collect(bill, 10, "deposit")).rejects.toThrow("Event collection denied");
    await expect(collect(bill, 10, "payment", "mpesa")).rejects.toThrow("Event collection denied");
    await expect(collect(bill, 10, "payment", "card", bill)).rejects.toThrow("Event collection denied");

    await db.exec("SET test.role = 'events'");
    await expect(collect(bill, 10, "deposit")).resolves.toEqual({ ok: true });
    await expect(collect(bill, 10, "payment", "mpesa")).rejects.toThrow("Verified provider collection required");
  } finally {
    await db.close();
  }
}, workflowBurstEnabled ? workflowBurstTimeoutMs : 30_000);
