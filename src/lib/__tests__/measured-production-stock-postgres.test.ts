import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
const read=(path:string)=>readFileSync(path,"utf8");
const extract=(path:string,name:string)=>read(path).match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?\\$function\\$\\s*;`))![0];
const repair=read("supabase/migrations/20261116235900_inventory_batch_cost_integrity.sql");
const transferRepair=read("supabase/migrations/20261116235930_transfer_batch_cost_handoff.sql");
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const org=id(1),branch=id(2),actor=id(3),main=id(4),mini=id(5),item=id(6),order=id(7),orderLine=id(8);

describe("measured production with actual inventory movement engine", () => {
  let db: PGlite;
  const recipe=id(101), batch=id(102), output=id(103);
  const migration=(name:string)=>read("supabase/migrations/"+name)
    .replace(/^\uFEFF/,"").replace(/\r\n/g,"\n");

  beforeAll(async()=>{

    db=new PGlite();
    await db.exec(`CREATE ROLE authenticated; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${actor}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(current_setting('test.allowed',true),'true')='true' $$;
      CREATE FUNCTION is_org_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT $1='${branch}'::uuid $$;
      CREATE FUNCTION neo_system_posting() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
      CREATE FUNCTION neo_inventory_allows_negative(uuid,uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
      CREATE FUNCTION next_document_number(text,text,uuid) RETURNS text LANGUAGE sql VOLATILE AS $$ SELECT 'GRN-'||gen_random_uuid()::text $$;
      CREATE TABLE uom_units(organization_id uuid,code text,base_code text,factor_to_base numeric);
      INSERT INTO uom_units VALUES(null,'unit','unit',1),(null,'box','unit',12);
      CREATE TABLE stock_locations(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,active boolean,name text);
      CREATE TABLE stock_items(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,name text,base_unit text,average_cost numeric,last_cost numeric,track_batches boolean);
      ALTER TABLE stock_items ADD COLUMN active boolean DEFAULT true;
      CREATE TABLE stock_transfers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,transfer_number text,from_location_id uuid,to_location_id uuid,status text,reason text,notes text,attempt_key text,requested_by uuid,dispatched_by uuid,dispatched_at timestamptz,received_by uuid,received_at timestamptz,cancelled_by uuid,cancelled_at timestamptz,updated_at timestamptz);
      CREATE UNIQUE INDEX transfer_attempt ON stock_transfers(organization_id,attempt_key);
      CREATE TABLE stock_transfer_lines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,transfer_id uuid,stock_item_id uuid,quantity numeric,received_quantity numeric,unit text,updated_at timestamptz);
      CREATE FUNCTION neo_can_transfer_stock() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT has_permission('inventory','transfers.manage') $$;
      CREATE FUNCTION current_branch_ids() RETURNS uuid[] LANGUAGE sql STABLE AS $$ SELECT ARRAY['${branch}'::uuid] $$;
      CREATE FUNCTION next_document_number(text) RETURNS text LANGUAGE sql VOLATILE AS $$ SELECT 'TR-'||gen_random_uuid()::text $$;
      CREATE TABLE stock_levels(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,stock_item_id uuid,location_id uuid,quantity_on_hand numeric,opening_balance numeric DEFAULT 0,quantity_damaged numeric DEFAULT 0,quantity_expired numeric DEFAULT 0,last_movement_at timestamptz,UNIQUE(stock_item_id,location_id));
      CREATE TABLE stock_batches(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,stock_item_id uuid,location_id uuid,batch_number text,expiry_date date,quantity numeric,unit_cost numeric,status text DEFAULT 'active',received_at timestamptz DEFAULT now());
      CREATE TABLE stock_movements(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,stock_item_id uuid,location_id uuid,batch_id uuid,movement_type text,quantity numeric,unit text,unit_cost numeric,value numeric,balance_after numeric,reference_type text,reference_id uuid,reason text,idempotency_key text,performed_by uuid,UNIQUE(organization_id,idempotency_key));
      CREATE TABLE purchase_orders(id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,status text,supplier_id uuid,order_number text);
      CREATE TABLE purchase_order_lines(id uuid PRIMARY KEY,order_id uuid,stock_item_id uuid,quantity numeric,cancelled_quantity numeric DEFAULT 0,received_quantity numeric DEFAULT 0,accepted_quantity numeric DEFAULT 0,rejected_quantity numeric DEFAULT 0,returned_quantity numeric DEFAULT 0,unit text,unit_price numeric,description text);
      CREATE TABLE procurement_attempts(organization_id uuid,action text,attempt_key uuid,record_id uuid,result jsonb,UNIQUE(organization_id,action,attempt_key));
      CREATE TABLE goods_receipts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,branch_id uuid,order_id uuid,supplier_id uuid,location_id uuid,grn_number text,status text,received_at timestamptz,received_by uuid,notes text,delivery_note_number text,supplier_invoice_number text,posted_at timestamptz,total_value numeric,accrual_journal_id uuid,accrual_error text,is_partial boolean);
      CREATE TABLE goods_receipt_lines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,receipt_id uuid,order_line_id uuid,stock_item_id uuid,quantity_ordered numeric,quantity_previously_received numeric,quantity_received numeric,quantity_rejected numeric,quantity_damaged numeric,quantity_returned numeric DEFAULT 0,quantity_accepted numeric,unit text,unit_price numeric,batch_number text,expiry_date date,location_id uuid,notes text,rejection_reason text,over_receipt_reason text);
      CREATE FUNCTION neo_grn_post_accrual(uuid) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN
        IF current_setting('test.finance_failed',true)='true' THEN RAISE EXCEPTION 'Accounting unavailable'; END IF;
        UPDATE goods_receipts SET accrual_journal_id=gen_random_uuid() WHERE id=$1;
        RETURN jsonb_build_object('ok',true); END $$;
      CREATE FUNCTION neo_record_posting_receipt(uuid,uuid,text,uuid,text,text,numeric,text,uuid,text,text,date) RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$;
    `);
    const conversion=read("supabase/migrations/20260829015934_3f452398-9982-4ea6-85d3-cd2b15071132.sql").match(/CREATE OR REPLACE FUNCTION public\.inventory_convert_strict\([\s\S]*?END;\s*\$\$;/)![0];
    await db.exec(conversion);
    await db.exec(read("scripts/fixtures/queue-batch-29/original-inventory_apply_movement.sql"));
    await db.exec(extract("supabase/migrations/20260831050052_abb267b0-992c-448b-9292-715775ac34ba.sql","inventory_post_receipt"));
    const receiving=read("supabase/migrations/20261112160000_atomic_blind_receiving_review.sql").match(/CREATE OR REPLACE FUNCTION public\.neo_stores_receive_goods\([\s\S]*?END \$\$;/)![0];
    await db.exec(receiving);
    await db.exec("REVOKE ALL ON FUNCTION inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date),inventory_post_receipt(uuid) FROM PUBLIC; GRANT EXECUTE ON FUNCTION inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date),inventory_post_receipt(uuid) TO authenticated");
    await db.exec(repair);
    for(const name of ["neo_stores_transfer_create","neo_stores_transfer_receive","neo_stores_transfer_cancel"]){
      await db.exec(extract("supabase/migrations/20260919051525_feb17559-e7b1-43aa-87ff-c5a20b5ee274.sql",name));
    }
    await db.exec(read("supabase/migrations/20261116235000_store_transfer_scope_and_replay.sql"));
    await db.exec(transferRepair);

    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE service_role;
      CREATE TABLE organizations(id uuid PRIMARY KEY);
      CREATE TABLE branches(id uuid PRIMARY KEY);
      CREATE TABLE profiles(id uuid PRIMARY KEY);
      ALTER TABLE stock_locations ADD COLUMN is_main boolean DEFAULT false;
      ALTER TABLE stock_items ADD COLUMN sku text;

      CREATE TABLE recipes(
        id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,
        name text,status text,version integer,
        yield_quantity numeric,yield_unit text,
        output_stock_item_id uuid,station_id uuid
      );

      CREATE TABLE production_batches(
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL,
        branch_id uuid,
        station_id uuid,
        recipe_id uuid,
        batch_number text NOT NULL,
        planned_quantity numeric NOT NULL,
        actual_quantity numeric,
        unit text NOT NULL,
        prepared_at timestamptz,
        use_by timestamptz,
        chef_id uuid,
        yield_variance numeric,
        waste_quantity numeric,
        status text NOT NULL,
        notes text,
        created_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        output_location_id uuid,
        posted_at timestamptz,
        posted_by uuid,
        posted_cost numeric,
        consumed_quantity numeric NOT NULL DEFAULT 0,
        remaining_quantity numeric
      );
      CREATE FUNCTION touch_updated_at()
      RETURNS trigger LANGUAGE plpgsql SET search_path TO public
      AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
      CREATE TRIGGER set_updated_at_production_batches
      BEFORE UPDATE ON production_batches
      FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
      CREATE TABLE fixture_recipe_inputs(
        stock_item_id uuid,quantity numeric,unit text
      );
      CREATE TABLE audit_logs(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid,branch_id uuid,user_id uuid,
        action text,module text,record_id text,new_value jsonb,
        created_at timestamptz DEFAULT now()
      );
      CREATE FUNCTION has_permission(text,text,text)
      RETURNS boolean LANGUAGE sql STABLE AS $$
        SELECT has_permission($1,$2)
      $$;
      CREATE FUNCTION recipe_expand_to_stock(uuid,numeric,uuid)
      RETURNS TABLE(stock_item_id uuid,quantity numeric,unit text)
      LANGUAGE sql AS $$
        SELECT i.stock_item_id,i.quantity*$2,i.unit
        FROM fixture_recipe_inputs i
      $$;
      CREATE FUNCTION neo_station_consumption_location(uuid,uuid,uuid)
      RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT '${mini}'::uuid
      $$;
      CREATE FUNCTION neo_evaluate_low_stock(uuid,uuid,uuid,text,uuid)
      RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;

      INSERT INTO uom_units VALUES
        (null,'kg','kg',1),(null,'g','kg',0.001),
        (null,'l','l',1),(null,'ml','l',0.001);
    `);
    // production_live_receipt_boundary_v1
    await db.exec("\nDO $seed$\nDECLARE\n  d text;\nBEGIN\n  d:=pg_get_functiondef(\n    'public.inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)'::regprocedure\n  );\n  EXECUTE replace(\n    d,\n    'FUNCTION public.inventory_apply_movement(',\n    'FUNCTION public.fixture_stock_seed_movement('\n  );\nEND $seed$;\n\nALTER TABLE stock_movements\nDROP COLUMN batch_allocations;\n");
    await db.exec(migration("20261128210000_measured_production_cost_model.sql"));
    await db.exec(migration("20261128211500_production_inventory_movement.sql"));
    await db.exec("\nCREATE OR REPLACE FUNCTION public.inventory_apply_movement(\n  _item uuid,\n  _location uuid,\n  _quantity numeric,\n  _unit text,\n  _movement_type text,\n  _unit_cost numeric DEFAULT NULL::numeric,\n  _reference_type text DEFAULT NULL::text,\n  _reference_id uuid DEFAULT NULL::uuid,\n  _reason text DEFAULT NULL::text,\n  _idempotency_key text DEFAULT NULL::text,\n  _batch_number text DEFAULT NULL::text,\n  _expiry date DEFAULT NULL::date\n)\nRETURNS uuid\nLANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path TO 'public','pg_temp'\nAS $function$\nBEGIN\n  IF (\n      lower(btrim(coalesce(_movement_type,'')))='receipt'\n      AND NOT (\n        lower(btrim(coalesce(_reference_type,'')))='direct-receipt'\n        AND public.has_permission(\n          'inventory','stock','manage'\n        ) IS TRUE\n      )\n    )\n    OR lower(btrim(coalesce(_reference_type,'')))='goods_receipt'\n    OR lower(coalesce(_idempotency_key,'')) LIKE 'grn:%'\n  THEN\n    RAISE EXCEPTION\n      'Receipt stock movements must use receipt posting'\n      USING ERRCODE='42501';\n  END IF;\n\n  RETURN public.neo_receiving_movement_internal(\n    _item,_location,_quantity,_unit,_movement_type,\n    _unit_cost,_reference_type,_reference_id,_reason,\n    _idempotency_key,_batch_number,_expiry\n  );\nEND;\n$function$;\n");
    await db.exec(migration("20261128213000_measured_production_posting.sql"));
    await db.exec(migration("20261128230000_production_measurement_workflow.sql"));

    // prepared_sale_execution_v1
    await db.exec(`
      ALTER TABLE recipes ADD COLUMN menu_item_id uuid;
      CREATE TABLE menu_items(
        id uuid PRIMARY KEY,organization_id uuid,name text,station_id uuid
      );
      CREATE TABLE pos_orders(
        id uuid PRIMARY KEY,organization_id uuid,branch_id uuid,
        status text,order_number text
      );
      CREATE TABLE pos_order_items(
        id uuid PRIMARY KEY,organization_id uuid,order_id uuid,
        menu_item_id uuid,station_id uuid,quantity numeric,status text
      );
      CREATE TABLE inventory_posting_events(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid,branch_id uuid,
        order_id uuid,order_item_id uuid,
        recipe_id uuid,recipe_version integer,
        posting_type text,idempotency_key text,status text,
        cost_snapshot numeric,payload jsonb,
        created_at timestamptz DEFAULT now(),
        UNIQUE(organization_id,idempotency_key)
      );
    `);

    // prepared_full_core_execution_v1
    await db.exec("\nALTER TABLE pos_orders ADD COLUMN order_type text DEFAULT 'dine-in';\nALTER TABLE menu_items\n  ADD COLUMN consumption_mode text DEFAULT 'batch',\n  ADD COLUMN consumption_channels text[],\n  ADD COLUMN stock_quantity_per_sale numeric DEFAULT 0.25,\n  ADD COLUMN stock_unit text DEFAULT 'l';\nALTER TABLE recipes ADD COLUMN recipe_type text DEFAULT 'menu_item';\n\n-- Detect any accidental fall-through into raw recipe expansion at sale.\nCREATE FUNCTION recipe_expand_to_stock_kinds(uuid,numeric,uuid)\nRETURNS TABLE(stock_item_id uuid,quantity numeric,unit text,kind text)\nLANGUAGE plpgsql AS $$\nBEGIN\n  RAISE EXCEPTION 'Unexpected raw recipe expansion after prepared-output allocation';\nEND $$;\n");



    // production_finance_execution_v1
    await db.exec("\nCREATE FUNCTION is_active_staff()\nRETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;\n\nCREATE FUNCTION neo_assert_capability(text,text,text)\nRETURNS void LANGUAGE plpgsql AS $$\nBEGIN RAISE EXCEPTION 'Not permitted'; END $$;\n\nCREATE FUNCTION neo_fact_currency(uuid,uuid)\nRETURNS text LANGUAGE sql STABLE AS $$ SELECT 'KES' $$;\n\nCREATE FUNCTION neo_fact_timezone(uuid,uuid)\nRETURNS text LANGUAGE sql STABLE AS $$ SELECT 'Africa/Nairobi' $$;\n\nCREATE OR REPLACE FUNCTION neo_system_posting()\nRETURNS boolean LANGUAGE sql STABLE AS $$\n  SELECT coalesce(current_setting('neo.system_posting',true),'off')='on'\n$$;\n\nCREATE TABLE procurement_matching_policies(\n  inventory_account_code text,cost_of_sales_account_code text\n);\nINSERT INTO procurement_matching_policies VALUES('1100','5000');\n\nCREATE FUNCTION neo_matching_policy(uuid,uuid)\nRETURNS procurement_matching_policies LANGUAGE sql STABLE AS $$\n  SELECT * FROM procurement_matching_policies LIMIT 1\n$$;\n\nCREATE TABLE chart_of_accounts(\n  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  organization_id uuid,code text,\n  active boolean DEFAULT true,postable boolean DEFAULT true,\n  is_header boolean DEFAULT false,\n  UNIQUE(organization_id,code)\n);\nCREATE TABLE accounting_periods(\n  id uuid PRIMARY KEY,organization_id uuid,name text,status text\n);\nINSERT INTO accounting_periods\nVALUES(gen_random_uuid(),'__ORG__','Production test period','open');\n\nCREATE TABLE journal_entries(\n  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  organization_id uuid,branch_id uuid,journal_number text,\n  journal_type text,accounting_date date,period_id uuid,\n  source_module text,source_document_type text,source_document_id uuid,\n  idempotency_key text,description text,currency text,status text,\n  created_by uuid,reverses_journal_id uuid,reversed_by_journal_id uuid,\n  total_debit numeric,total_credit numeric,\n  posted_by uuid,posted_at timestamptz,created_at timestamptz DEFAULT now()\n);\nCREATE TABLE journal_entry_lines(\n  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  organization_id uuid,journal_id uuid,line_number integer,\n  account_id uuid,description text,debit numeric,credit numeric,\n  branch_id uuid,customer_id uuid\n);\n\nCREATE FUNCTION neo_gl_period(uuid,date)\nRETURNS uuid LANGUAGE sql STABLE AS $$\n  SELECT id FROM accounting_periods WHERE organization_id=$1 LIMIT 1\n$$;\nCREATE FUNCTION fin_period_for(uuid,date)\nRETURNS accounting_periods LANGUAGE sql STABLE AS $$\n  SELECT * FROM accounting_periods WHERE organization_id=$1 LIMIT 1\n$$;\nCREATE FUNCTION neo_gl_acct(uuid,text)\nRETURNS uuid LANGUAGE sql STABLE AS $$\n  SELECT id FROM chart_of_accounts\n  WHERE organization_id=$1 AND code=$2\n    AND active AND postable AND NOT is_header\n$$;\nCREATE FUNCTION neo_finance_ensure_account(uuid,text,text,text,text)\nRETURNS void LANGUAGE sql AS $$\n  INSERT INTO chart_of_accounts(organization_id,code)\n  VALUES($1,$2) ON CONFLICT(organization_id,code) DO NOTHING\n$$;\n\nALTER TABLE inventory_posting_events\n  ADD COLUMN finance_posting_status text,\n  ADD COLUMN finance_posting_error text,\n  ADD COLUMN finance_attempt_count integer NOT NULL DEFAULT 0,\n  ADD COLUMN finance_journal_id uuid,\n  ADD COLUMN finance_posted_at timestamptz;\n".replaceAll("__ORG__",org));
    await db.exec(extract(
      "supabase/migrations/20261114013000_shared_workspace_workflows.sql",
      "neo_gl_post"
    ));
    await db.exec(extract(
      "supabase/migrations/20260824061411_4a5ea0a9-50b0-432e-9dfa-20e867f53f07.sql",
      "fin_post_journal"
    ));

    // prepared_sale_finance_execution_v1
    await db.exec(extract(
      "supabase/migrations/20261125165000_inventory_cogs_finance_engine.sql",
      "neo_inventory_post_consumption_finance"
    ));
    await db.exec(
      "REVOKE ALL ON FUNCTION neo_inventory_post_consumption_finance(uuid) "+
      "FROM PUBLIC,anon,authenticated,service_role"
    );



    // prepared_verified_live_core_v1
    await db.exec("\nALTER TABLE pos_order_items\n  ADD COLUMN selection_modifiers jsonb DEFAULT '[]'::jsonb;\nCREATE TABLE neo_pos_ingredient_snapshots(\n  order_item_id uuid,organization_id uuid,branch_id uuid,\n  order_id uuid,snapshot_version integer,menu_item_id uuid,\n  station_id uuid,order_quantity numeric,selected_modifiers jsonb,\n  ingredient_requirements jsonb,ingredient_hash text\n);\nCREATE TABLE neo_modifier_stock_effects(\n  modifier_option_id uuid,organization_id uuid,active boolean\n);");
    await db.exec(read("scripts/fixtures/measured-production/live-core-before-release.sql"));
    await db.exec(migration(
      "20261128220000_prepared_batch_sale_consumption.sql"
    ));

    await db.exec(migration("20261128223000_measured_production_finance.sql"));

    await db.exec(`
      ALTER TABLE stock_movements ADD COLUMN created_at timestamptz DEFAULT now();
      ALTER TABLE inventory_posting_events ADD COLUMN updated_at timestamptz DEFAULT now();
      ALTER TABLE pos_order_items
        ADD COLUMN item_name text DEFAULT 'Mango Juice',
        ADD COLUMN sent_at timestamptz,
        ADD COLUMN ready_at timestamptz,
        ADD COLUMN served_at timestamptz;
      ALTER TABLE audit_logs ADD COLUMN station_id uuid, ADD COLUMN user_name text,
        ADD COLUMN reason text;
      CREATE TABLE stock_container_events (
        organization_id uuid, stock_movement_id uuid, reference_type text,
        reference_id uuid, event_type text, volume_delta_ml numeric
      );
      CREATE TABLE station_tickets (
        id uuid PRIMARY KEY, organization_id uuid, order_id uuid,
        ticket_number text, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE station_ticket_items (
        ticket_id uuid, organization_id uuid, order_item_id uuid,
        status text, preparing_at timestamptz
      );
      CREATE TABLE pos_void_requests (
        organization_id uuid, branch_id uuid, order_id uuid, order_item_id uuid,
        request_kind text, status text, preparation_status text
      );
      CREATE TABLE waste_records (
        organization_id uuid, branch_id uuid, station_id uuid, waste_number text,
        occurred_at timestamptz, menu_item_id uuid, order_item_id uuid, quantity numeric,
        unit text, estimated_cost numeric, category text, reason text, status text,
        inventory_adjustment_status text, recorded_by uuid,
        UNIQUE (organization_id,waste_number)
      );
      CREATE TABLE operational_stations (id uuid PRIMARY KEY, name text);
      ALTER TABLE profiles ADD COLUMN full_name text, ADD COLUMN email text;
      ALTER TABLE stock_items ADD COLUMN tracking_method text DEFAULT 'whole',
        ADD COLUMN container_volume_ml numeric;
    `);
    // Use the last full checked-in void definition. The historical November
    // source guard expects a different installed definition, which is not
    // reconstructed here. Replay the independent schema and evidence helper.
    const historicalVoid = migration("20261005123000_batch_operational_consumption.sql").match(
      /CREATE OR REPLACE FUNCTION public\.neo_pos_item_void_effect\(\)[\s\S]*?\$\$[\s\S]*?\$\$;/,
    )![0];
    await db.exec(historicalVoid);
    await db.exec(
      migration("20261125181000_inventory_operational_reversal_integration.sql")
        .split("DO $patch$")[0] + "\nCOMMIT;",
    );
    await db.exec(
      migration("20261126000000_pos_cancellation_preparation_evidence.sql")
        .split("DO $migration$")[0] + "\nCOMMIT;",
    );
    for (const sql of [
      "20261125171000_inventory_finance_reversal_evidence.sql",
      "20261125172000_inventory_finance_reversal_calculation.sql",
      "20261125173000_inventory_reversal_movement_validation.sql",
      "20261125174000_inventory_cogs_journal_validation.sql",
      "20261125175000_inventory_compensating_journal_engine.sql",
      "20261129100000_prepared_output_cancellation.sql",
    ]) {
      await db.exec(migration(sql));
    }
    await db.exec(`CREATE FUNCTION current_access_scope()
      RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'organization'::text $$`);
    await db.exec(
      migration("20261125234000_inventory_controlled_accounting_recovery.sql")
        .split("-- Reuse the existing authorized inventory recovery RPC.")[0] + "\nCOMMIT;",
    );
    await db.exec(`CREATE TRIGGER neo_pos_item_void_effect_trg
      AFTER UPDATE OF status ON public.pos_order_items
      FOR EACH ROW EXECUTE FUNCTION public.neo_pos_item_void_effect()`);

    await db.exec(`
      DROP FUNCTION neo_evaluate_low_stock(uuid,uuid,uuid,text,uuid);

CREATE OR REPLACE FUNCTION public.neo_inventory_movement_convert_v1(
  _item uuid,_quantity numeric,_unit text
)
RETURNS numeric LANGUAGE plpgsql SET search_path TO public
AS $identity$
DECLARE base text;
BEGIN
  SELECT base_unit INTO STRICT base
  FROM public.stock_items
  WHERE id=_item AND organization_id=current_org_id();

  IF _unit IS NULL
     OR lower(btrim(_unit))=lower(btrim(base))
  THEN
    RETURN _quantity;
  END IF;

  RAISE EXCEPTION
    'Legacy reproduction is restricted to base-unit identity';
END $identity$;

CREATE OR REPLACE FUNCTION public.neo_receiving_movement_internal(
  _item uuid,
  _location uuid,
  _quantity numeric,
  _unit text,
  _movement_type text,
  _unit_cost numeric DEFAULT NULL::numeric,
  _reference_type text DEFAULT NULL::text,
  _reference_id uuid DEFAULT NULL::uuid,
  _reason text DEFAULT NULL::text,
  _idempotency_key text DEFAULT NULL::text,
  _batch_number text DEFAULT NULL::text,
  _expiry date DEFAULT NULL::date
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE
  v_org uuid:=current_org_id();
  v_item record;
  v_qty_base numeric;
  v_cost numeric;
  v_level record;
  v_batch uuid;
  v_movement uuid;
  v_existing uuid;
  v_available numeric;
  v_store text;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'No active organization';
  END IF;

  IF NOT public.neo_system_posting()
     AND NOT (
       has_permission('inventory','stock.manage')
       OR has_permission('procurement','receiving.manage')
     )
  THEN
    RAISE EXCEPTION 'Not permitted to move stock';
  END IF;

  IF _idempotency_key IS NOT NULL THEN
    SELECT id INTO v_existing
    FROM stock_movements
    WHERE organization_id=v_org
      AND idempotency_key=_idempotency_key;

    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  SELECT * INTO v_item
  FROM stock_items
  WHERE id=_item AND organization_id=v_org;

  IF v_item IS NULL THEN
    RAISE EXCEPTION 'Unknown stock item';
  END IF;

  v_qty_base:=public.neo_inventory_movement_convert_v1(
    _item,_quantity,COALESCE(_unit,v_item.base_unit)
  );
  v_cost:=COALESCE(_unit_cost,v_item.average_cost);

  INSERT INTO stock_levels(
    organization_id,stock_item_id,location_id,
    quantity_on_hand,last_movement_at
  )
  VALUES(v_org,_item,_location,0,now())
  ON CONFLICT(stock_item_id,location_id) DO NOTHING;

  SELECT * INTO v_level
  FROM stock_levels
  WHERE stock_item_id=_item AND location_id=_location
  FOR UPDATE;

  IF v_qty_base<0
     AND COALESCE(v_level.quantity_on_hand,0)+v_qty_base<0
     AND lower(COALESCE(_movement_type,'')) NOT IN (
       'count','stock_take','stock-take','adjustment',
       'opening','opening_balance','variance','recount','correction'
     )
     AND NOT public.neo_inventory_allows_negative(v_org,v_item.branch_id)
  THEN
    SELECT sl.name INTO v_store
    FROM stock_locations sl WHERE sl.id=_location;

    v_available:=round(COALESCE(v_level.quantity_on_hand,0),4);

    RAISE EXCEPTION
      'Not enough %: % % available in %, % % requested',
      v_item.name,
      trim(to_char(GREATEST(v_available,0),'FM999999990.###')),
      v_item.base_unit,
      COALESCE(v_store,'this store'),
      trim(to_char(abs(v_qty_base),'FM999999990.###')),
      v_item.base_unit
      USING ERRCODE='check_violation';
  END IF;

  IF v_qty_base>0
     AND (
       v_item.track_batches
       OR _batch_number IS NOT NULL
       OR _expiry IS NOT NULL
     )
  THEN
    INSERT INTO stock_batches(
      organization_id,stock_item_id,location_id,
      batch_number,expiry_date,quantity,unit_cost
    )
    VALUES(
      v_org,_item,_location,_batch_number,_expiry,v_qty_base,v_cost
    )
    RETURNING id INTO v_batch;

  ELSIF v_qty_base<0 THEN
    SELECT id INTO v_batch
    FROM stock_batches
    WHERE stock_item_id=_item AND location_id=_location
      AND quantity>0 AND status='active'
    ORDER BY expiry_date NULLS LAST,received_at
    LIMIT 1;

    IF v_batch IS NOT NULL THEN
      UPDATE stock_batches
      SET quantity=GREATEST(0,quantity+v_qty_base)
      WHERE id=v_batch;
    END IF;
  END IF;

  UPDATE stock_levels
  SET quantity_on_hand=quantity_on_hand+v_qty_base,
      opening_balance=opening_balance+
        CASE WHEN lower(COALESCE(_movement_type,''))='opening'
             THEN v_qty_base ELSE 0 END,
      quantity_damaged=quantity_damaged+
        CASE WHEN _movement_type='damage'
             THEN abs(v_qty_base) ELSE 0 END,
      quantity_expired=quantity_expired+
        CASE WHEN _movement_type='expiry'
             THEN abs(v_qty_base) ELSE 0 END,
      last_movement_at=now()
  WHERE id=v_level.id;

  IF v_qty_base>0 AND _unit_cost IS NOT NULL THEN
    UPDATE stock_items
    SET last_cost=v_cost,
        average_cost=CASE
          WHEN COALESCE(v_level.quantity_on_hand,0)+v_qty_base<=0
          THEN v_cost
          ELSE (
            GREATEST(v_level.quantity_on_hand,0)*average_cost
            + v_qty_base*v_cost
          ) / (GREATEST(v_level.quantity_on_hand,0)+v_qty_base)
        END
    WHERE id=_item;
  END IF;

  INSERT INTO stock_movements(
    organization_id,branch_id,stock_item_id,location_id,
    batch_id,movement_type,quantity,unit,unit_cost,value,
    balance_after,reference_type,reference_id,
    reason,idempotency_key,performed_by
  )
  VALUES(
    v_org,v_item.branch_id,_item,_location,
    v_batch,_movement_type,v_qty_base,v_item.base_unit,
    v_cost,v_qty_base*v_cost,
    (SELECT quantity_on_hand FROM stock_levels WHERE id=v_level.id),
    _reference_type,_reference_id,_reason,_idempotency_key,auth.uid()
  )
  RETURNING id INTO v_movement;

  RETURN v_movement;
END;
$function$;

REVOKE ALL
ON FUNCTION public.neo_receiving_movement_internal(
  uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date
)
FROM PUBLIC,anon,authenticated,service_role;

REVOKE ALL
ON FUNCTION public.neo_inventory_movement_convert_v1(uuid,numeric,text)
FROM PUBLIC,anon,authenticated,service_role;

      ALTER TABLE stock_items ADD COLUMN track_expiry boolean DEFAULT false,
        ADD COLUMN min_level numeric DEFAULT 0, ADD COLUMN max_level numeric,
        ADD COLUMN reorder_point numeric, ADD COLUMN par_level numeric, ADD COLUMN reorder_quantity numeric;
      ALTER TABLE procurement_matching_policies
        ADD COLUMN opening_equity_account_code text DEFAULT '3000',
        ADD COLUMN grni_account_code text DEFAULT '2000';
      CREATE FUNCTION in_my_config_scope(uuid,uuid) RETURNS boolean
        LANGUAGE sql AS $$ SELECT $1=current_org_id() AND neo_branch_in_scope($2) $$;
      CREATE FUNCTION neo_local_today(uuid) RETURNS date LANGUAGE sql AS $$ SELECT current_date $$;
    `);
    const originalVoidMigration = migration("20260830070604_4cd99a30-05f9-4df7-ba87-a0246a5d0de8.sql");
    await db.exec(originalVoidMigration.slice(
      originalVoidMigration.indexOf("-- 2. Low-stock replenishment"),
      originalVoidMigration.indexOf("-- 3. Batch products"),
    ));
    const initialImport = migration("20260814132512_47daec0d-fc41-43e4-a9d0-660dfe9f12c8.sql");
    await db.exec(initialImport.slice(
      initialImport.indexOf("CREATE TABLE public.data_migration_batches"),
      initialImport.indexOf("CREATE TABLE public.test_suites"),
    ));
    await db.exec(migration("20260919121122_27c86b8e-93c6-4123-8765-28c39781e1ac.sql"));
    await db.exec(`
      GRANT SELECT ON data_migration_batches,data_migration_rows TO authenticated;
      ALTER TABLE data_migration_batches ENABLE ROW LEVEL SECURITY;
      ALTER TABLE data_migration_rows ENABLE ROW LEVEL SECURITY;
      CREATE POLICY fixture_batch_read ON data_migration_batches TO authenticated
        USING (organization_id = current_org_id());
      CREATE POLICY fixture_row_read ON data_migration_rows TO authenticated
        USING (organization_id = current_org_id());
    `);
    await db.exec(migration("20260909120907_fbd4d248-3a5b-47f7-a2f3-5e49b3263d5e.sql"));
    const receivingFinance = migration("20261123122000_supplier_receiving_finance_guards.sql");
    for (const name of ["neo_stock_movement_accrual","neo_stock_movement_finance_trigger"]) {
      await db.exec(receivingFinance.match(new RegExp(
        `CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?END \\$\\$;`,
      ))![0]);
    }
    await db.exec(`CREATE TRIGGER neo_stock_movement_finance AFTER INSERT ON stock_movements
      FOR EACH ROW WHEN (NEW.movement_type = 'opening')
      EXECUTE FUNCTION neo_stock_movement_finance_trigger()`);
    await db.exec("CREATE FUNCTION can_read_stock() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$");
    await db.exec(migration("20261129113000_inventory_onboarding.sql"));
    await db.exec(migration("20261129120000_opening_stock_movement_compatibility.sql"));
    // Install every new onboarding/scoping migration in order. PMS composite
    // types are boundary fixtures here; stock movement and Finance execute
    // the actual engines installed above.
    await db.exec(`
      CREATE TABLE rooms(id uuid,organization_id uuid,branch_id uuid,room_type_id uuid,status text);
      CREATE TABLE rate_plans(id uuid,organization_id uuid,branch_id uuid,room_type_id uuid,
        meal_plan_id uuid,status text,currency text);
      ALTER TABLE audit_logs ADD COLUMN old_value jsonb;
    `);
    for (const sql of [
      "20261129123000_operational_record_prerequisite.sql",
      "20261129130000_commercial_onboarding.sql",
      "20261129133000_onboarding_failed_row_correction.sql",
      "20261129140000_scoped_reorder_suggestions.sql",
      "20261129143000_inventory_metrics_property_scope.sql",
    ]) await db.exec(migration(sql));
    await db.exec(migration("20261130090000_store_threshold_import.sql"));
    await db.exec(migration("20261130110000_inventory_import_row_recovery.sql"));

  },60000);

  afterAll(async()=>{await db?.close();});

  beforeEach(async()=>{
    await db.exec(`
      SELECT set_config('test.allowed','true',false),
             set_config('test.finance_failed','false',false);
      TRUNCATE inventory_posting_events,pos_order_items,pos_orders,menu_items,
        waste_records,station_ticket_items,station_tickets,stock_container_events,pos_void_requests,
        data_migration_batches,data_migration_rows,stock_branch_thresholds,stock_replenishment_recommendations,
        production_batch_cost_snapshots,
        production_batch_input_measurements,production_batches,
        fixture_recipe_inputs,recipes,audit_logs,
        stock_movements,stock_batches,stock_levels,stock_items,stock_locations,
        organizations,branches,profiles CASCADE;
      INSERT INTO organizations VALUES('${org}');
      INSERT INTO branches VALUES('${branch}');
      INSERT INTO profiles VALUES('${actor}');
      INSERT INTO stock_locations(
        id,organization_id,branch_id,active,name,is_main
      ) VALUES
        ('${main}','${org}','${branch}',true,'Main',true),
        ('${mini}','${org}','${branch}',true,'Kitchen',false);
      INSERT INTO stock_items(
        id,organization_id,branch_id,name,base_unit,
        average_cost,last_cost,track_batches,active,sku
      ) VALUES
        ('${item}','${org}',null,'Mango','kg',0,0,true,true,'MANGO'),
        ('${output}','${org}',null,'Prepared Juice','l',0,0,true,true,'JUICE');
      INSERT INTO recipes VALUES(
        '${recipe}','${org}','${branch}','Mango Juice',
        'active',1,8,'l','${output}','${id(104)}'
      );
      INSERT INTO fixture_recipe_inputs VALUES('${item}',10,'kg');
      INSERT INTO production_batches(
        id,organization_id,branch_id,recipe_id,station_id,
        batch_number,planned_quantity,unit,status
      ) VALUES(
        '${batch}','${org}','${branch}','${recipe}','${id(104)}',
        'PROD-TEST',8,'l','planned'
      );
    `);
  });

  async function rawReceipt(
    quantity=20,cost=100,key="raw-opening",lot="RAW-1",expiry="2027-01-01"
  ){
    await db.query<Record<string, unknown>>(
      `SELECT fixture_stock_seed_movement(
        $1,$2,$3,'kg','receipt',$4,'test',$5,
        'Production test raw stock',$6,$7,$8::date
      )`,
      [item,mini,quantity,cost,order,key,lot,expiry],
    );
  }

  async function record(unit="kg", batchId=batch){
    const grams=unit==="g";
    const inputs=[{
      stock_item_id:item,issued_quantity:grams?10000:10,
      input_waste_quantity:grams?3000:3,unit,
    }];
    return (await db.query<{result:any}>(
      `SELECT neo_production_measurements_record(
        $1,8,0.5,now(),now()+interval '2 days',0.25,'l',$2::jsonb
      ) result`,
      [batchId,JSON.stringify(inputs)],
    )).rows[0]!.result;
  }

  async function post(location:string|null=null, batchId=batch){
    return (await db.query<{result:any}>(
      "SELECT neo_production_batch_post($1,$2) result",[batchId,location],
    )).rows[0]!.result;
  }

  async function balance(stock:string){
    return Number((await db.query<{quantity:any}>(
      `SELECT coalesce(sum(quantity_on_hand),0) quantity
       FROM stock_levels WHERE stock_item_id=$1 AND location_id=$2`,
      [stock,mini],
    )).rows[0]!.quantity);
  }

  async function stageInventoryImport(domain: string, rows: Record<string,unknown>[]) {
    const batchId = id(300);
    await db.query<Record<string, unknown>>(
      "INSERT INTO data_migration_batches(id,organization_id,branch_id,reference,data_type,stage,row_count) "+
      "VALUES($1,$2,$3,'IMPORT-TEST',$4,'ready',$5)",
      [batchId,org,branch,domain,rows.length],
    );
    await db.query<Record<string, unknown>>(
      "INSERT INTO data_migration_rows(organization_id,batch_id,row_number,action,status,normalized_values) "+
      "SELECT $1,$2,ordinality,'create','valid',value FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY",
      [org,batchId,JSON.stringify(rows)],
    );
    return batchId;
  }

  async function runInventoryImport(batchId: string, after = 0) {
    return (await db.query<Record<string, unknown>>(
      "SELECT neo_run_inventory_onboarding($1,$2) AS result",[batchId,after],
    )).rows[0]?.["result"];
  }

  it("imports opening stock to the Main Store and a departmental store with actual ledger adjustments",async()=>{
    const opening = { quantity:500, unit:"g", unit_cost:0.1, batch_number:"OPENING-01" };
    const importId = await stageInventoryImport("opening_stock",[
      { ...opening, _resolved:{ stock_item:item,store:main } },
      { ...opening, _resolved:{ stock_item:item,store:mini } },
      { ...opening, _resolved:{ stock_item:item,store:id(998) } },
    ]);
    const imported = await runInventoryImport(importId);
    const errors = (await db.query<Record<string, unknown>>(
      "SELECT error_message FROM data_migration_rows WHERE row_number <= 2 ORDER BY row_number",
    )).rows;
    expect(errors).toEqual([{error_message:null},{error_message:null}]);
    expect(imported).toMatchObject({imported:2,failed:1,remaining:1,more:false});
    expect(await runInventoryImport(importId)).toMatchObject({imported:2,failed:1,remaining:1,more:false});
    expect((await db.query<Record<string, unknown>>(
      "SELECT location_id,quantity_on_hand::float8,opening_balance::float8 FROM stock_levels ORDER BY location_id",
    )).rows).toEqual([
      {location_id:main,quantity_on_hand:0.5,opening_balance:0.5},
      {location_id:mini,quantity_on_hand:0.5,opening_balance:0.5},
    ]);
    expect((await db.query<Record<string, unknown>>("SELECT value::float8 FROM stock_movements ORDER BY location_id")).rows)
      .toEqual([{value:50},{value:50}]);
    expect(await count("journal_entries")).toBe(2);
  });

  it("corrects only failed inventory rows and resumes without reimporting successful stock", async () => {
    const firstValues = {quantity:1,unit:"kg",unit_cost:100,batch_number:"CORRECT-MAIN",
      _resolved:{stock_item:item,store:main}};
    const failedValues = {...firstValues,batch_number:"CORRECT-DEPT",_resolved:{stock_item:item,store:id(998)}};
    const batchId = await stageInventoryImport("opening_stock",[firstValues,failedValues]);
    expect(await runInventoryImport(batchId)).toMatchObject({imported:1,failed:1});
    const failed = (await db.query<{id:string;normalized_values:unknown}>(
      "SELECT id,normalized_values FROM data_migration_rows WHERE batch_id=$1 AND status='failed'",[batchId],
    )).rows[0]!;
    const corrected = {...failedValues,_resolved:{stock_item:item,store:mini}};
    await db.query("SELECT neo_correct_inventory_import_row($1,$2::jsonb,$3::jsonb,'Correct destination store')",
      [failed.id,JSON.stringify(failed.normalized_values),JSON.stringify(corrected)]);
    await expect(db.query("SELECT neo_correct_inventory_import_row($1,$2::jsonb,$3::jsonb,'Stale correction')",
      [failed.id,JSON.stringify(failed.normalized_values),JSON.stringify(corrected)]))
      .rejects.toThrow(/row changed/);
    expect(await runInventoryImport(batchId)).toMatchObject({imported:2,failed:0,remaining:0});
    expect(await runInventoryImport(batchId)).toMatchObject({imported:2,failed:0,remaining:0});
    expect(await count("stock_movements")).toBe(2);
    expect(await count("journal_entries")).toBe(2);
    expect((await db.query<{history:unknown[]}>(
      "SELECT correction_history history FROM data_migration_rows WHERE id=$1",[failed.id],
    )).rows[0]!.history).toHaveLength(1);
    await expect(db.query("UPDATE data_migration_rows SET normalized_values='{}'::jsonb WHERE id=$1",[failed.id]))
      .rejects.toThrow(/Imported source evidence is immutable/);
    await expect(db.query("DELETE FROM data_migration_rows WHERE id=$1",[failed.id]))
      .rejects.toThrow(/Imported source evidence is immutable/);
  });

  it("imports five thousand independent stock/store threshold combinations", async () => {
    // Allow pending Vitest worker messages to be processed.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stores = [main,mini,id(401),id(402),id(403)];
    await db.query("INSERT INTO stock_locations(id,organization_id,branch_id,active,name) "+
      "SELECT id,$1,$2,true,'Department store' FROM unnest($3::uuid[]) id",[org,branch,stores.slice(2)]);
    const stock = (await db.query<{id:string}>(
      "INSERT INTO stock_items(id,organization_id,name,base_unit,average_cost,track_batches) "+
      "SELECT gen_random_uuid(),$1,'Bulk item '||n,'kg',0,false FROM generate_series(1,1000)n RETURNING id",[org],
    )).rows;
    const values = stock.flatMap(({id}) => stores.map((store) => ({
      min_level:1,reorder_point:2,par_level:5,max_level:10,base_unit:"kg",
      _resolved:{stock_item:id,store},
    })));
    const batchId=await stageInventoryImport("stock_thresholds",values);
    for (let after=0;after<5000;after+=100) {
      expect(await runInventoryImport(batchId,after)).toMatchObject({imported:after+100,failed:0});
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(await count("stock_location_thresholds")).toBe(5000);
    expect(await runInventoryImport(batchId)).toMatchObject({imported:5000,remaining:0,failed:0});
    expect(await count("stock_location_thresholds")).toBe(5000);
  },180000);

  it("imports and resumes over one thousand opening lots with exact inventory and journal totals", async () => {
    const values=Array.from({length:1001},(_,index)=>({
      quantity:1,unit:"kg",unit_cost:2,batch_number:"OPEN-"+index,
      _resolved:{stock_item:item,store:index%2===0?main:mini},
    }));
    const batchId=await stageInventoryImport("opening_stock",values);
    expect(await runInventoryImport(batchId)).toMatchObject({imported:100,remaining:901});
    // A resumed browser starts from zero. Imported rows are skipped durably.
    for (let after=0;after<1000;after+=100) await runInventoryImport(batchId,after);
    await runInventoryImport(batchId,1000);
    expect(await runInventoryImport(batchId)).toMatchObject({imported:1001,failed:0,remaining:0});
    expect(await count("stock_movements")).toBe(1001);
    expect(await count("stock_batches")).toBe(1001);
    expect(await count("journal_entries")).toBe(1001);
    expect((await db.query(
      "SELECT sum(quantity)::float8 AS quantity,sum(value)::float8 AS value FROM stock_movements",
    )).rows).toEqual([{quantity:1001,value:2002}]);
    expect((await db.query(
      "SELECT sum(total_debit)::float8 AS debit,sum(total_credit)::float8 AS credit FROM journal_entries",
    )).rows).toEqual([{debit:2002,credit:2002}]);
  },90000);

  it("applies scoped threshold imports in chunks and uses only property stock for replenishment",async()=>{
    const otherBranch = id(301);
    const otherStore = id(302);
    await db.query<Record<string, unknown>>("INSERT INTO branches VALUES($1)",[otherBranch]);
    await db.query<Record<string, unknown>>(
      "INSERT INTO stock_locations(id,organization_id,branch_id,active,name) VALUES($1,$2,$3,true,'Other hotel')",
      [otherStore,org,otherBranch],
    );
    await db.query<Record<string, unknown>>(
      "INSERT INTO stock_levels(organization_id,stock_item_id,location_id,quantity_on_hand) VALUES($1,$2,$3,500)",
      [org,item,otherStore],
    );
    const settings = {min_level:5,max_level:20,par_level:15,reorder_point:8,
      _resolved:{stock_item:item}};
    const additional = (await db.query<{id:string}>(
      "INSERT INTO stock_items(id,organization_id,name,base_unit,average_cost,track_batches) "+
      "SELECT gen_random_uuid(),$1,'Imported item '||i,'kg',0,false FROM generate_series(1,1000) i RETURNING id",
      [org],
    )).rows;
    const importId = await stageInventoryImport("stock_thresholds",[
      settings, ...additional.map(({id}) => ({...settings,_resolved:{stock_item:id}})),
    ]);
    for (let after = 0; after < 1000; after += 100) {
      expect(await runInventoryImport(importId,after)).toMatchObject({
        imported:after+100,remaining:901-after,next_row:after+100,more:true,
      });
    }
    expect(await runInventoryImport(importId,1000)).toMatchObject({imported:1001,remaining:0,more:false});
    expect((await db.query<Record<string, unknown>>(
      "SELECT branch_id, on_hand::float8, threshold::float8, recommended_quantity::float8 "+
      "FROM stock_replenishment_recommendations WHERE status='recommended' AND stock_item_id=$1",[item],
    )).rows).toEqual([{branch_id:branch,on_hand:0,threshold:8,recommended_quantity:15}]);
    await rawReceipt();
    expect((await db.query<Record<string, unknown>>("SELECT status FROM stock_replenishment_recommendations WHERE stock_item_id=$1",[item])).rows)
      .toEqual([{status:"dismissed"}]);
  },30000);

  it("filters other properties from inventory onboarding and checks execute permission",async()=>{
    const importId = await stageInventoryImport("stock_thresholds",[]);
    const foreign = id(311);
    await db.query<Record<string, unknown>>("INSERT INTO branches VALUES($1)",[foreign]);
    await db.query<Record<string, unknown>>(
      "UPDATE data_migration_batches SET branch_id=$1,row_count=1 WHERE id=$2",[foreign,importId],
    );
    await db.query<Record<string, unknown>>(
      "INSERT INTO data_migration_rows(organization_id,batch_id,row_number) VALUES($1,$2,1)",[org,importId],
    );
    await db.query<Record<string, unknown>>(
      "INSERT INTO stock_replenishment_recommendations(organization_id,branch_id,stock_item_id) VALUES($1,$2,$3)",
      [org,foreign,item],
    );
    await db.exec("SET ROLE authenticated");
    try {
      expect(await count("data_migration_batches")).toBe(0);
      expect(await count("data_migration_rows")).toBe(0);
      expect(await count("stock_replenishment_recommendations")).toBe(0);
      await expect(runInventoryImport(importId)).rejects.toThrow(/permission was denied/);
    } finally {
      await db.exec("RESET ROLE");
    }
  });

  async function row(){
    return (await db.query<Record<string,any>>(
      "SELECT * FROM production_batches WHERE id=$1",[batch],
    )).rows[0]!;
  }

  async function count(table:string){
    return Number((await db.query<{n:number}>(
      "SELECT count(*)::int n FROM "+table,
    )).rows[0]!.n);
  }

  it("deducts raw inputs once, receives saleable output and preserves mango costs",async()=>{
    await rawReceipt(); await record();
    expect(await post()).toMatchObject({ok:true});
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.5);
    const saved=await row();
    expect(Number(saved["actual_input_cost"])).toBe(1000);
    expect(Number(saved["input_waste_cost"])).toBe(300);
    expect(Number(saved["output_waste_cost"])).toBe(43.75);
    expect(Number(saved["finished_inventory_cost"])).toBe(656.25);
    expect(Number(saved["actual_unit_cost"])).toBe(87.5);
    expect(Number(saved["available_servings"])).toBe(30);
    const snapshot=(await db.query<Record<string,any>>(
      "SELECT * FROM production_batch_cost_snapshots",
    )).rows[0]!;
    expect(Number(snapshot["actual_cost_per_serving"])).toBe(21.875);
    expect(await count("stock_movements")).toBe(3);
  });

  it("does not create additional movements or snapshots on posting retry",async()=>{
    await rawReceipt(); await record(); await post();
    const previous=await row();
    expect(await post()).toMatchObject({ok:true,reason:"already_posted"});
    expect(await row()).toEqual(previous);
    expect(await count("stock_movements")).toBe(3);
    expect(await count("production_batch_cost_snapshots")).toBe(1);
  });

  it("converts gram measurements before costing and deducting raw stock",async()=>{
    await rawReceipt(); await record("g");
    expect(await post()).toMatchObject({ok:true});
    expect(await balance(item)).toBe(10);
    expect(Number((await row())["actual_input_cost"])).toBe(1000);
    expect(Number((await row())["finished_inventory_cost"])).toBe(656.25);
  });

  it("rolls back all production effects when raw stock is insufficient",async()=>{
    await rawReceipt(5); await record();
    const previous=await row();
    await expect(post()).rejects.toThrow();
    expect(await row()).toEqual(previous);
    expect(await balance(item)).toBe(5);
    expect(await balance(output)).toBe(0);
    expect(await count("production_batch_cost_snapshots")).toBe(0);
    expect(await count("stock_movements")).toBe(1);
    const measured=(await db.query<{posted_at:unknown}>(
      "SELECT posted_at FROM production_batch_input_measurements",
    )).rows[0]!;
    expect(measured.posted_at).toBeNull();
  });

  it("refuses missing measurements without moving stock",async()=>{
    await rawReceipt(); await record();
    await db.exec("DELETE FROM production_batch_input_measurements");
    expect(await post()).toMatchObject({
      ok:false,reason:"input_measurements_required",
    });
    expect(await balance(item)).toBe(20);
    expect(await balance(output)).toBe(0);
  });

  it("refuses changed recipe versions before moving stock",async()=>{
    await rawReceipt(); await record();
    await db.exec("UPDATE recipes SET version=2");
    expect(await post()).toMatchObject({
      ok:false,reason:"recipe_changed_since_measurement",
    });
    expect(await count("stock_movements")).toBe(1);
  });

  it("refuses a main-store override",async()=>{
    await rawReceipt(); await record();
    expect(await post(main)).toMatchObject({
      ok:false,reason:"department_store_required",
    });
    expect(await count("stock_movements")).toBe(1);
  });

  it("retains production permission denial",async()=>{
    await rawReceipt(); await record();
    await db.exec("SELECT set_config('test.allowed','false',false)");
    expect(await post()).toMatchObject({ok:false,reason:"not_permitted"});
    expect(await count("stock_movements")).toBe(1);
  });

  it("values litre output correctly when finished stock is held in millilitres",async()=>{
    await db.query<Record<string, unknown>>("UPDATE stock_items SET base_unit='ml' WHERE id=$1",[output]);
    await rawReceipt(); await record();
    expect(await post()).toMatchObject({ok:true});
    expect(await balance(output)).toBe(7500);
    const movement=(await db.query<Record<string,any>>(
      `SELECT * FROM stock_movements
       WHERE idempotency_key=$1`,["production-output:"+batch],
    )).rows[0]!;
    expect(Number(movement["value"])).toBeCloseTo(656.25,6);
    expect(Number(movement["unit_cost"])).toBeCloseTo(0.0875,8);
  });

  it("uses the actual FEFO input allocation cost rather than the current weighted average",async()=>{
    await rawReceipt(10,100,"early","EARLY","2027-01-01");
    await rawReceipt(10,200,"late","LATE","2027-02-01");
    await record();
    expect(await post()).toMatchObject({ok:true});
    const movement=(await db.query<Record<string,any>>(
      "SELECT * FROM stock_movements WHERE idempotency_key=$1",
      ["production-input:"+batch+":"+item],
    )).rows[0]!;
    const allocations=movement["batch_allocations"];

    expect(Array.isArray(allocations)).toBe(true);
    const sourceLots=(await db.query<{id:string;unit_cost:string}>(
      "SELECT id,unit_cost FROM stock_batches WHERE stock_item_id=$1",
      [item],
    )).rows;
    const costs=new Map(sourceLots.map(lot=>[lot.id,Number(lot.unit_cost)]));
    const actualCost=allocations.reduce(
      (sum:number,a:any)=>sum+Math.abs(Number(a.quantity))*Number(costs.get(a.batch_id)),
      0,
    );
    expect(Number(movement["unit_cost"])).toBeCloseTo(100,6);
    expect(Number(movement["value"])).toBeCloseTo(-1000,6);
    expect(actualCost).toBeCloseTo(1000,6);
    expect(Number((await row())["actual_input_cost"])).toBeCloseTo(actualCost,6);
    expect(Number((await row())["finished_inventory_cost"])).toBeCloseTo(656.25,6);
  });

  it("reconciles an input issue spanning two differently priced FEFO lots",async()=>{
    await rawReceipt(4,100,"early","EARLY","2027-01-01");
    await rawReceipt(16,200,"late","LATE","2027-02-01");
    await record();
    expect(await post()).toMatchObject({ok:true});
    const saved=await row();
    expect(Number(saved["actual_input_cost"])).toBeCloseTo(1600,6);
    expect(Number(saved["input_waste_cost"])).toBeCloseTo(480,6);
    expect(Number(saved["finished_inventory_cost"])).toBeCloseTo(1050,6);

    const movement=(await db.query<Record<string,any>>(
      "SELECT * FROM stock_movements WHERE idempotency_key=$1",
      ["production-input:"+batch+":"+item],
    )).rows[0]!;
    expect(movement["batch_allocations"].map((a:any)=>Number(a.quantity)))
      .toEqual([-4,-6]);
    expect(Number(movement["unit_cost"])).toBeCloseTo(160,6);
    expect(Number(movement["value"])).toBeCloseTo(-1600,6);
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.5);
  });

  it("refuses a non-finite source-lot cost without partial production",async()=>{
    await rawReceipt(); await record();
    const previous=await row();
    await db.query<Record<string, unknown>>(
      "UPDATE stock_batches SET unit_cost='NaN'::numeric WHERE stock_item_id=$1",
      [item],
    );
    await expect(post()).rejects.toThrow(/cost or quantity needs reconciliation/);
    expect(await row()).toEqual(previous);
    expect(await balance(item)).toBe(20);
    expect(await balance(output)).toBe(0);
    expect(await count("stock_movements")).toBe(1);
    expect(await count("production_batch_cost_snapshots")).toBe(0);
  });


  beforeEach(async()=>{
    await db.query<Record<string, unknown>>("UPDATE recipes SET menu_item_id=$1",[id(110)]);
    await db.query<Record<string, unknown>>(
      "INSERT INTO menu_items VALUES($1,$2,'Mango Juice',$3)",
      [id(110),org,id(104)],
    );
    await db.query<Record<string, unknown>>(
      "INSERT INTO pos_orders VALUES($1,$2,$3,'open','POS-PRODUCTION-TEST')",
      [order,org,branch],
    );
    await db.query<Record<string, unknown>>(
      "INSERT INTO pos_order_items VALUES($1,$2,$3,$4,$5,1,'sent')",
      [orderLine,org,order,id(110),id(104)],
    );
  });

  async function sale(quantity=0.25,unit="l"){
    return (await db.query<{result:any}>(
      "SELECT neo_consume_prepared_batch($1,$2,$3,$4,$5) result",
      [recipe,branch,quantity,unit,orderLine],
    )).rows[0]!.result;
  }

  async function cancelPreparedSale(status = "cancelled") {
    await db.query<Record<string, unknown>>("UPDATE pos_order_items SET status=$1 WHERE id=$2", [status, orderLine]);
  }

  async function queueBeforePreparation() {
    await db.query<Record<string, unknown>>("UPDATE pos_order_items SET status='queued' WHERE id=$1", [orderLine]);
  }

  it("restores the original lot, production counters and sale COGS once through the void trigger", async () => {
    await rawReceipt(); await record(); await post();
    await coreSale();
    await queueBeforePreparation();
    const [original] = (await db.query<Record<string, unknown>>(
      "SELECT id,batch_id,unit,unit_cost FROM stock_movements WHERE idempotency_key LIKE 'prepared-sale:%'",
    )).rows;
    await cancelPreparedSale();
    await cancelPreparedSale("voided");
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.5);
    expect(await row()).toMatchObject({status: "completed"});
    expect(Number((await row())["remaining_quantity"])).toBe(7.5);
    expect(Number((await row())["consumed_quantity"])).toBe(0);
    expect((await db.query<Record<string, unknown>>(
      "SELECT batch_id,unit,unit_cost,quantity::float8,value::float8 FROM stock_movements WHERE idempotency_key=$1",
      ["reverse:" + orderLine + ":" + original!["id"]],
    )).rows).toEqual([{
      batch_id: original!["batch_id"], unit: original!["unit"], unit_cost: original!["unit_cost"],
      quantity: 0.25, value: 21.875,
    }]);
    expect((await db.query<Record<string, unknown>>(
      "SELECT status,reversed_amount::float8 FROM neo_inventory_finance_reversals",
    )).rows).toEqual([{status: "posted", reversed_amount: 21.88}]);
    expect(await count("stock_batches")).toBe(2);
    expect(await count("journal_entries")).toBe(3);
  });

  it.each(["prior-status", "void-request", "ticket-status", "ticket-timestamp", "historical-sent", "pour"])(
    "retains finished consumption and records review-only waste for %s",
    async (evidence) => {
      await rawReceipt(); await record(); await post(); await sale();
      if (evidence === "prior-status") {
        await db.query<Record<string, unknown>>("UPDATE pos_order_items SET status='preparing' WHERE id=$1", [orderLine]);
      } else if (evidence === "void-request") {
        await db.query<Record<string, unknown>>("UPDATE pos_order_items SET status='cancel-pending' WHERE id=$1", [orderLine]);
        await db.query<Record<string, unknown>>("INSERT INTO pos_void_requests VALUES($1,$2,$3,$4,'item','pending','preparing')",
          [org,branch,order,orderLine]);
      } else if (evidence === "historical-sent") {
        await db.query<Record<string, unknown>>("UPDATE pos_order_items SET sent_at=now() WHERE id=$1", [orderLine]);
      } else if (evidence === "pour") {
        await db.query<Record<string, unknown>>(
          "INSERT INTO stock_container_events(organization_id,reference_type,reference_id,event_type,volume_delta_ml) "+
          "VALUES($1,'pos_order_item',$2,'pour',-250)", [org, orderLine],
        );
      } else {
        await db.query<Record<string, unknown>>("INSERT INTO station_tickets VALUES($1,$2,$3)", [id(200), org, order]);
        await db.query<Record<string, unknown>>(
          "INSERT INTO station_ticket_items VALUES($1,$2,$3,$4,CASE WHEN $5 THEN now() END)",
          [id(200), org, orderLine, evidence === "ticket-status" ? "collected" : "queued",
            evidence === "ticket-timestamp"],
        );
      }
      await cancelPreparedSale();
      expect(await balance(output)).toBe(7.25);
      expect(await count("stock_movements")).toBe(4);
      expect((await db.query<Record<string, unknown>>(
        "SELECT status,inventory_adjustment_status FROM waste_records",
      )).rows).toEqual([{status: "pending-review", inventory_adjustment_status: "not-applicable"}]);
    },
  );

  it("rolls back cancellation on altered store evidence", async () => {
    await rawReceipt(); await record(); await post(); await sale();
    await queueBeforePreparation();
    await db.query<Record<string, unknown>>("UPDATE stock_movements SET location_id=$1 WHERE idempotency_key LIKE 'prepared-sale:%'", [main]);
    await expect(cancelPreparedSale()).rejects.toThrow();
    expect(await balance(output)).toBe(7.25);
    expect(Number((await row())["remaining_quantity"])).toBe(7.25);
    expect(await count("stock_movements")).toBe(4);
    expect((await db.query<Record<string, unknown>>("SELECT status FROM pos_order_items")).rows).toEqual([{status: "queued"}]);
  });

  it("restores millilitre inventory with no journals for zero-cost production", async () => {
    await db.query<Record<string, unknown>>("UPDATE stock_items SET base_unit='ml' WHERE id=$1", [output]);
    await rawReceipt(20,0); await record(); await post(); await sale(250,"ml");
    await queueBeforePreparation();
    await cancelPreparedSale();
    expect(await balance(output)).toBe(7500);
    expect(Number((await row())["remaining_quantity"])).toBe(7.5);
    expect((await db.query<Record<string, unknown>>(
      "SELECT status,restored_quantity::float8,restored_value::float8 FROM neo_inventory_finance_reversals",
    )).rows).toEqual([{status: "zero-value", restored_quantity: 250, restored_value: 0}]);
    expect(await count("journal_entries")).toBe(0);
  });

  it("keeps physical restoration and recovers unresolved original COGS with its compensating journal", async () => {
    await rawReceipt(); await record(); await post();
    await db.exec("UPDATE accounting_periods SET status='closed'");
    await sale();
    await queueBeforePreparation();
    await cancelPreparedSale();
    const event = await saleEvent();
    expect(event).toMatchObject({status: "reversed", finance_posting_status: "failed"});
    expect((await db.query<Record<string, unknown>>("SELECT status FROM neo_inventory_finance_reversals")).rows)
      .toEqual([{status: "unverified"}]);
    expect(await balance(output)).toBe(7.5);
    expect(await count("journal_entries")).toBe(1);
    await db.exec("UPDATE accounting_periods SET status='open'");
    expect((await db.query<Record<string, unknown>>(
      "SELECT neo_inventory_recover_reversed_accounting($1) AS result", [event["id"]],
    )).rows[0]?.["result"]).toMatchObject({
      status: "recovered", restorations_reconciled: 1, physical_stock_unchanged: true,
    });
    await cancelPreparedSale("voided");
    expect(await balance(output)).toBe(7.5);
    expect(await count("journal_entries")).toBe(3);
    expect(await count("stock_movements")).toBe(5);
  });

  it.each([false,true])("uses older approved output across allocations and rolls back on altered evidence (%s)", async (altered) => {
    const nextRecipe = id(201);
    const nextBatch = id(202);
    await rawReceipt(10);
    await rawReceipt(20,200,"next-raw","RAW-2");
    await record(); await post();
    await db.query<Record<string, unknown>>("UPDATE recipes SET status='archived' WHERE id=$1", [recipe]);
    await db.query<Record<string, unknown>>(
      "INSERT INTO recipes(id,organization_id,branch_id,name,status,version,yield_quantity,yield_unit,"+
      "output_stock_item_id,station_id,menu_item_id,recipe_type) "+
      "SELECT $1,organization_id,branch_id,name,'active',2,yield_quantity,yield_unit,"+
      "output_stock_item_id,station_id,menu_item_id,recipe_type FROM recipes WHERE id=$2",
      [nextRecipe,recipe],
    );
    await db.query<Record<string, unknown>>(
      "INSERT INTO production_batches(id,organization_id,branch_id,recipe_id,station_id,batch_number,planned_quantity,unit,status) "+
      "SELECT $1,organization_id,branch_id,$2,station_id,'PROD-NEXT',planned_quantity,unit,'planned' "+
      "FROM production_batches WHERE id=$3", [nextBatch,nextRecipe,batch],
    );
    await record("kg",nextBatch); await post(null,nextBatch);
    const result = (await db.query<Record<string, unknown>>(
      "SELECT neo_consume_prepared_batch($1,$2,8,'l',$3) AS result", [nextRecipe,branch,orderLine],
    )).rows[0]?.["result"];
    expect(result).toMatchObject({status:"posted",lines:2});
    await queueBeforePreparation();
    if (altered) {
      await db.query<Record<string, unknown>>("UPDATE stock_movements SET value=value-1 WHERE idempotency_key=$1",
        ["prepared-sale:"+orderLine+":"+nextBatch]);
      await expect(cancelPreparedSale()).rejects.toThrow(/evidence conflicts/);
      expect(await balance(output)).toBe(7);
      expect(await count("neo_inventory_finance_reversals")).toBe(0);
      expect(Number((await row())["remaining_quantity"])).toBe(0);
    } else {
      await cancelPreparedSale();
      expect(await balance(output)).toBe(15);
      expect((await db.query<Record<string, unknown>>(
        "SELECT batch_number,quantity::float8 FROM stock_batches WHERE stock_item_id=$1 ORDER BY batch_number",[output],
      )).rows).toEqual([
        {batch_number:"PROD-NEXT",quantity:7.5},{batch_number:"PROD-TEST",quantity:7.5},
      ]);
      expect(await count("neo_inventory_finance_reversals")).toBe(2);
      const average = (await db.query<{cost:number}>(
        "SELECT average_cost::float8 AS cost FROM stock_items WHERE id=$1",[output],
      )).rows[0]?.cost;
      expect(average).toBeCloseTo(131.25,8);
    }
    expect(await balance(item)).toBe(10);
  });

  it("denies cross-property cancellation while preserving original finished stock evidence", async () => {
    await rawReceipt(); await record(); await post(); await sale();
    await queueBeforePreparation();
    await db.query<Record<string, unknown>>("UPDATE pos_orders SET branch_id=$1 WHERE id=$2",[id(909),order]);
    await expect(cancelPreparedSale()).rejects.toThrow(/outside its original sale scope/);
    expect(await balance(output)).toBe(7.25);
    expect(await count("neo_inventory_finance_reversals")).toBe(0);
  });

  it("sells prepared output without deducting raw ingredients again",async()=>{
    await rawReceipt(); await record(); await post();
    const result=await sale();
    expect(result).toMatchObject({ok:true,status:"posted"});
    expect(Number(result.cost)).toBeCloseTo(21.875,6);
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.25);
    expect(Number((await row())["remaining_quantity"])).toBe(7.25);
    expect(Number((await row())["consumed_quantity"])).toBe(0.25);
    expect(await count("stock_movements")).toBe(4);
    expect(await count("inventory_posting_events")).toBe(1);
    const movement=(await db.query<Record<string,any>>(
      "SELECT * FROM stock_movements WHERE idempotency_key=$1",
      ["prepared-sale:"+orderLine+":"+batch],
    )).rows[0]!;
    expect(movement["stock_item_id"]).toBe(output);
    expect(Number(movement["value"])).toBeCloseTo(-21.875,6);
  });

  it("cuts and accounts for the exact final prepared quantity",async()=>{
    await db.exec("UPDATE menu_items SET stock_quantity_per_sale=7500,stock_unit='ml'");
    await rawReceipt(); await record(); await post();
    const result=await coreSale();
    expect(result).toMatchObject({ok:true,status:"posted"});
    expect(result["finance_posting"]).toMatchObject({status:"posted",amount:656.25});
    expect(Number(result.cost)).toBeCloseTo(656.25,6);
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(0);
    expect(Number((await row())["remaining_quantity"])).toBe(0);
    expect(Number((await row())["consumed_quantity"])).toBe(7.5);
    expect((await row())["status"]).toBe("fully-used");
    expect(await count("inventory_posting_events")).toBe(1);
    expect(await coreSale()).toMatchObject({status:"already-posted"});
    expect(await balance(output)).toBe(0);
    expect(await count("journal_entries")).toBe(2);
  });

  it("replays a prepared sale without another stock deduction or receipt",async()=>{
    await rawReceipt(); await record(); await post(); await sale();
    const previous=await row();
    expect(await sale()).toMatchObject({ok:true,status:"already-posted"});
    expect(await row()).toEqual(previous);
    expect(await balance(output)).toBe(7.25);
    expect(await count("stock_movements")).toBe(4);
    expect(await count("inventory_posting_events")).toBe(1);
  });

  it("rolls back every allocation when prepared stock cannot cover the sale",async()=>{
    await rawReceipt(); await record(); await post();
    const previous=await row();
    await expect(sale(8)).rejects.toThrow(/Insufficient prepared batch/);
    expect(await row()).toEqual(previous);
    expect(await balance(output)).toBe(7.5);
    expect(await balance(item)).toBe(10);
    expect(await count("stock_movements")).toBe(3);
    expect(await count("inventory_posting_events")).toBe(0);
    expect((await db.query<Record<string, unknown>>(
      "SELECT id FROM audit_logs WHERE action='batch.operational.consumed'",
    )).rows).toHaveLength(0);
  });

  it.each(["draft","cancelled","voided","cancel-pending"])(
    "refuses prepared-stock consumption for an item with status %s",async(status)=>{
      await rawReceipt(); await record(); await post();
      await db.query<Record<string, unknown>>("UPDATE pos_order_items SET status=$1",[status]);
      await expect(sale()).rejects.toThrow(/Cancelled or draft/);
      expect(await balance(output)).toBe(7.5);
      expect(await count("inventory_posting_events")).toBe(0);
    },
  );

  it("refuses a sale belonging to another property",async()=>{
    await rawReceipt(); await record(); await post();
    await db.query<Record<string, unknown>>("UPDATE pos_orders SET branch_id=$1",[id(999)]);
    await expect(sale()).rejects.toThrow(/unavailable/);
    expect(await balance(output)).toBe(7.5);
  });

  it("values prepared sales correctly when stock is held in millilitres",async()=>{
    await db.query<Record<string, unknown>>("UPDATE stock_items SET base_unit='ml' WHERE id=$1",[output]);
    await rawReceipt(); await record(); await post();
    const result=await sale();
    expect(Number(result.cost)).toBeCloseTo(21.875,6);
    expect(await balance(output)).toBe(7250);
    const movement=(await db.query<Record<string,any>>(
      "SELECT * FROM stock_movements WHERE idempotency_key=$1",
      ["prepared-sale:"+orderLine+":"+batch],
    )).rows[0]!;
    expect(Number(movement["quantity"])).toBe(-250);
    expect(Number(movement["unit_cost"])).toBeCloseTo(0.0875,8);
    expect(Number(movement["value"])).toBeCloseTo(-21.875,6);
  });

  it("consumes the physical lot belonging to its selected production batch",async()=>{
    await rawReceipt(); await record(); await post();
    await db.query<Record<string, unknown>>(
      `SELECT fixture_stock_seed_movement(
        $1,$2,1,'l','receipt',50,'test',$3,
        'Different prepared lot','different-output-lot','OTHER-OUTPUT',
        current_date+1
      )`,
      [output,mini,order],
    );
    await sale();
    const movement=(await db.query<Record<string,any>>(
      "SELECT * FROM stock_movements WHERE idempotency_key=$1",
      ["prepared-sale:"+orderLine+":"+batch],
    )).rows[0]!;
    expect(movement["batch_allocations"]).toHaveLength(1);
    expect(movement["batch_allocations"][0].batch_number).toBe("PROD-TEST");
    const other=(await db.query<{quantity:string}>(
      "SELECT quantity FROM stock_batches WHERE batch_number='OTHER-OUTPUT'",
    )).rows[0]!;
    expect(Number(other.quantity)).toBe(1);
  });




  it("refuses missing production receipt evidence without consuming stock",async()=>{
    await rawReceipt(); await record(); await post();
    await db.exec(
      "UPDATE stock_movements SET reference_type='fixture-corrupt' WHERE idempotency_key LIKE 'production-output:%'"
    );
    await expect(sale()).rejects.toThrow(/Verified production output lot/);
    expect(await balance(output)).toBe(7.5);
    expect(await count("stock_movements")).toBe(3);
    expect(await count("inventory_posting_events")).toBe(0);
  });

  it("keeps exact-lot movement internal to trusted SQL workflows",async()=>{
    const signature=
      "public.neo_inventory_apply_exact_batch_movement(uuid,uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)";
    for(const role of ["anon","authenticated","service_role"]){
      const result=(await db.query<{allowed:boolean}>(
        "SELECT has_function_privilege($1,$2,'EXECUTE') allowed",
        [role,signature],
      )).rows[0]!;
      expect(result.allowed).toBe(false);
    }
  });


  it("retains rejection of changed movement code",async()=>{
    const signature=
      "public.neo_production_inventory_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)";
    const definition=(await db.query<{definition:string}>(
      "SELECT pg_get_functiondef($1::regprocedure) definition",[signature],
    )).rows[0]!.definition;
    const text=migration("20261128220000_prepared_batch_sale_consumption.sql");
    const prefix=text.slice(
      text.indexOf("BEGIN;")+6,
      text.indexOf("CREATE OR REPLACE FUNCTION public.neo_consume_prepared_batch("),
    );
    await db.exec(prefix);
    const changed=definition.replace(
      "Not permitted to move stock","Unreviewed permission message"
    );
    if(changed===definition) throw new Error("Drift test anchor missing");
    await db.exec(changed);
    try {
      await expect(db.exec(prefix)).rejects.toThrow(
        /differs from reviewed exact-lot source/
      );
    } finally {
      await db.exec(definition);
    }
  });


  beforeEach(async()=>{
    await db.exec(
      "DELETE FROM journal_entry_lines; DELETE FROM journal_entries; "+
      "DELETE FROM chart_of_accounts; "+
      "UPDATE accounting_periods SET status='open'; "+
      "UPDATE procurement_matching_policies SET "+
      "inventory_account_code='1100',production_waste_account_code='5090'; "+
      "SELECT set_config('neo.system_posting','off',false)"
    );
    await db.query<Record<string, unknown>>(
      "INSERT INTO chart_of_accounts(organization_id,code) VALUES($1,'1100'),($1,'5000')",
      [org],
    );
  });

  async function productionFinance(){
    return (await db.query<{result:any}>(
      "SELECT neo_production_post_finance($1) result",[batch],
    )).rows[0]!.result;
  }

  it("validates saved production journal lines when Finance retries",async()=>{
    await rawReceipt(); await record(); await post();
    await db.exec("UPDATE journal_entry_lines SET debit=debit+1 WHERE description='Saleable finished production'");
    expect(await productionFinance()).toMatchObject({status:"unverified",reason:"journal_evidence_invalid"});
    expect((await row())["production_finance_error"]).toBe("Recorded production journal no longer reconciles");
    expect(await count("journal_entries")).toBe(1);
    expect(await balance(output)).toBe(7.5);
  });

  it("lets only an authorised caller retry production accounting without moving stock",async()=>{
    await rawReceipt(); await record();
    await db.exec("UPDATE accounting_periods SET status='closed'");
    await post();
    await db.exec("UPDATE accounting_periods SET status='open'; SET test.allowed='false'; SET ROLE authenticated");
    try {
      await expect(db.query<Record<string, unknown>>("SELECT neo_retry_production_finance($1)",[batch]))
        .rejects.toThrow(/requires Finance approval/);
      await db.exec("SET test.allowed='true'");
      expect((await db.query<Record<string, unknown>>("SELECT neo_retry_production_finance($1) AS result",[batch])).rows[0]?.["result"])
        .toMatchObject({status:"posted"});
      await expect(db.query<Record<string, unknown>>("SELECT neo_restore_prepared_output($1)",[id(999)]))
        .rejects.toThrow(/permission denied/);
    } finally {
      await db.exec("RESET ROLE");
    }
    expect(await balance(output)).toBe(7.5);
    expect(await count("journal_entries")).toBe(1);
  });

  it("posts the actual balanced raw-input, finished-output and waste journal",async()=>{
    await rawReceipt(); await record();
    const result=await post();
    expect(result["finance_posting"]).toMatchObject({status:"posted"});
    const saved=await row();
    expect(saved["production_finance_status"]).toBe("posted");
    expect(saved["production_journal_id"]).toBeTruthy();

    const journal=(await db.query<Record<string, unknown>>(
      "SELECT status,source_document_type,source_document_id,branch_id,currency,"+
      "total_debit::float8 debit,total_credit::float8 credit "+
      "FROM journal_entries",
    )).rows[0];
    expect(journal).toEqual({
      status:"posted",
      source_document_type:"production_batch:measured_production",
      source_document_id:batch,branch_id:branch,currency:"KES",
      debit:1000,credit:1000,
    });

    const lines=(await db.query<Record<string, unknown>>(
      "SELECT a.code,l.debit::float8 debit,l.credit::float8 credit "+
      "FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id=l.account_id "+
      "ORDER BY l.line_number",
    )).rows;
    expect(lines).toEqual([
      {code:"1100",debit:656.25,credit:0},
      {code:"5090",debit:343.75,credit:0},
      {code:"1100",debit:0,credit:1000},
    ]);
  });

  it("does not duplicate production journals or physical movements on finance retry",async()=>{
    await rawReceipt(); await record(); await post();
    const saved=await row();
    expect(await productionFinance()).toMatchObject({
      status:"posted",duplicate_prevented:true,
      journal_id:saved["production_journal_id"],
    });
    expect(await count("journal_entries")).toBe(1);
    expect(await count("stock_movements")).toBe(3);
  });

  it("preserves posted stock when the accounting period is closed, then retries finance once",async()=>{
    await rawReceipt(); await record();
    await db.exec("UPDATE accounting_periods SET status='hard_closed'");
    const result=await post();
    expect(result).toMatchObject({ok:true});
    expect(result["finance_posting"]).toMatchObject({status:"failed"});
    expect((await row())["production_finance_status"]).toBe("failed");
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.5);
    expect(await count("journal_entries")).toBe(0);
    expect(await count("stock_movements")).toBe(3);

    await db.exec("UPDATE accounting_periods SET status='open'");
    expect(await productionFinance()).toMatchObject({status:"posted"});
    expect(await count("journal_entries")).toBe(1);
    expect(await count("stock_movements")).toBe(3);
    expect(Number((await row())["production_finance_attempt_count"])).toBe(2);
    expect(await productionFinance()).toMatchObject({duplicate_prevented:true});
    expect(await count("journal_entries")).toBe(1);
  });

  it("records zero-cost production without inventing a journal",async()=>{
    await rawReceipt(20,0); await record();
    const result=await post();
    expect(result["finance_posting"]).toMatchObject({status:"zero-value"});
    expect(await balance(output)).toBe(7.5);
    expect(await count("journal_entries")).toBe(0);
    expect(await productionFinance()).toMatchObject({
      status:"zero-value",duplicate_prevented:true,
    });
  });

  it("records a finance failure when inventory and waste accounts collide",async()=>{
    await rawReceipt(); await record();
    await db.exec(
      "UPDATE procurement_matching_policies SET inventory_account_code='5090'"
    );
    const result=await post();
    expect(result).toMatchObject({ok:true});
    expect(result["finance_posting"]).toMatchObject({status:"failed"});
    expect(await count("journal_entries")).toBe(0);
    expect(await balance(output)).toBe(7.5);
  });

  it("retains historical production amounts after current purchase cost changes",async()=>{
    await rawReceipt(); await record(); await post();
    const saved=await row();
    await db.query<Record<string, unknown>>(
      "UPDATE stock_items SET average_cost=999,last_cost=999 WHERE id=$1",[item],
    );
    expect(await productionFinance()).toMatchObject({duplicate_prevented:true});
    expect((await row())["finished_inventory_cost"])
      .toBe(saved["finished_inventory_cost"]);
    expect((await db.query<Record<string, unknown>>(
      "SELECT total_debit::float8 debit,total_credit::float8 credit FROM journal_entries",
    )).rows[0]).toEqual({debit:1000,credit:1000});
  });

  it("keeps production finance posting inaccessible as a staff RPC",async()=>{
    for(const role of ["anon","authenticated"]){
      const result=(await db.query<{allowed:boolean}>(
        "SELECT has_function_privilege($1,'public.neo_production_post_finance(uuid)','EXECUTE') allowed",
        [role],
      )).rows[0]!;
      expect(result.allowed).toBe(false);
    }
  });


  async function saleEvent(){
    return (await db.query<Record<string,unknown>>(
      "SELECT * FROM inventory_posting_events WHERE order_item_id=$1",
      [orderLine],
    )).rows[0]!;
  }

  async function saleFinance(eventId:unknown){
    return (await db.query<{result:any}>(
      "SELECT neo_inventory_post_consumption_finance($1) result",[eventId],
    )).rows[0]!.result;
  }

  it("posts actual prepared-sale COGS with the original inventory event identity",async()=>{
    await rawReceipt(); await record(); await post();
    const result=await sale();
    expect(result["finance_posting"]).toMatchObject({
      status:"posted",amount:21.88,
    });
    const event=await saleEvent();
    expect(Number(event["cost_snapshot"])).toBeCloseTo(21.875,6);
    expect(event["finance_posting_status"]).toBe("posted");

    const journal=(await db.query<Record<string, unknown>>(
      "SELECT status,source_document_type,source_document_id,branch_id,currency,"+
      "total_debit::float8 debit,total_credit::float8 credit "+
      "FROM journal_entries WHERE id=$1",
      [event["finance_journal_id"]],
    )).rows[0];
    expect(journal).toEqual({
      status:"posted",
      source_document_type:"inventory_posting_event:consumption_cogs",
      source_document_id:event["id"],branch_id:branch,currency:"KES",
      debit:21.88,credit:21.88,
    });

    const lines=(await db.query<Record<string, unknown>>(
      "SELECT a.code,l.debit::float8 debit,l.credit::float8 credit "+
      "FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id=l.account_id "+
      "WHERE l.journal_id=$1 ORDER BY l.line_number",
      [event["finance_journal_id"]],
    )).rows;
    expect(lines).toEqual([
      {code:"5000",debit:21.88,credit:0},
      {code:"1100",debit:0,credit:21.88},
    ]);
    expect(await count("journal_entries")).toBe(2);
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.25);
  });

  it("replays sale and COGS retries without duplicate journals or stock movements",async()=>{
    await rawReceipt(); await record(); await post(); await sale();
    const event=await saleEvent();
    expect(await sale()).toMatchObject({status:"already-posted"});
    expect(await saleFinance(event["id"])).toMatchObject({
      status:"posted",duplicate_prevented:true,
      journal_id:event["finance_journal_id"],
    });
    expect(await count("journal_entries")).toBe(2);
    expect(await count("stock_movements")).toBe(4);
    expect(await count("inventory_posting_events")).toBe(1);
  });

  it("retains sale stock deductions through a finance failure and retries using the event accounting date",async()=>{
    await rawReceipt(); await record(); await post();
    await db.exec("UPDATE accounting_periods SET status='hard_closed'");
    const result=await sale();
    expect(result).toMatchObject({ok:true});
    expect(result["finance_posting"]).toMatchObject({status:"failed"});
    let event=await saleEvent();
    expect(event["finance_posting_status"]).toBe("failed");
    expect(await count("journal_entries")).toBe(1);
    expect(await count("stock_movements")).toBe(4);
    expect(await balance(output)).toBe(7.25);

    // Simulate a delayed retry of an event from this Nairobi accounting date.
    await db.query<Record<string, unknown>>(
      "UPDATE inventory_posting_events SET created_at=$1::timestamptz WHERE id=$2",
      ["2026-11-15T22:30:00Z",event["id"]],
    );
    await db.exec("UPDATE accounting_periods SET status='open'");
    expect(await saleFinance(event["id"])).toMatchObject({
      status:"posted",amount:21.88,
    });
    event=await saleEvent();
    expect(Number(event["finance_attempt_count"])).toBe(2);
    expect((await db.query<Record<string, unknown>>(
      "SELECT accounting_date::text AS accounting_day FROM journal_entries WHERE id=$1",
      [event["finance_journal_id"]],
    )).rows[0]).toEqual({accounting_day:"2026-11-16"});
    expect(await count("journal_entries")).toBe(2);
    expect(await count("stock_movements")).toBe(4);
    expect(await saleFinance(event["id"])).toMatchObject({
      duplicate_prevented:true,
    });
  });

  it("keeps millilitre movement valuation and sale COGS consistent",async()=>{
    await db.query<Record<string, unknown>>("UPDATE stock_items SET base_unit='ml' WHERE id=$1",[output]);
    await rawReceipt(); await record(); await post();
    const result=await sale();
    expect(result["finance_posting"]).toMatchObject({
      status:"posted",amount:21.88,
    });
    const movement=(await db.query<Record<string,unknown>>(
      "SELECT * FROM stock_movements WHERE idempotency_key=$1",
      ["prepared-sale:"+orderLine+":"+batch],
    )).rows[0]!;
    expect(Number(movement["quantity"])).toBe(-250);
    expect(Number(movement["value"])).toBeCloseTo(-21.875,6);
    expect(Number((await saleEvent())["cost_snapshot"])).toBeCloseTo(21.875,6);
    expect(await balance(output)).toBe(7250);
  });

  it("records verified zero-cost sales without inventing COGS journals",async()=>{
    await rawReceipt(20,0); await record(); await post();
    const result=await sale();
    expect(result["finance_posting"]).toMatchObject({status:"zero-value"});
    const event=await saleEvent();
    expect(event["finance_posting_status"]).toBe("zero-value");
    expect(Number(event["cost_snapshot"])).toBe(0);
    expect(await count("journal_entries")).toBe(0);
    expect(await saleFinance(event["id"])).toMatchObject({
      status:"zero-value",duplicate_prevented:true,
    });
    expect(await count("stock_movements")).toBe(4);
  });


  async function coreSale(){
    return (await db.query<{result:any}>(
      "SELECT inventory_consume_order_item_core($1) result",[orderLine],
    )).rows[0]!.result;
  }

  it("executes a prepared sale through the actual inventory core without raw expansion",async()=>{
    await rawReceipt(); await record(); await post();
    const result=await coreSale();
    expect(result).toMatchObject({ok:true,status:"posted"});
    expect(result["finance_posting"]).toMatchObject({
      status:"posted",amount:21.88,
    });
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.25);
    expect(await count("stock_movements")).toBe(4);
    expect(await count("inventory_posting_events")).toBe(1);
    expect(await count("journal_entries")).toBe(2);
  });

  it("converts the POS serving unit before core allocation and COGS posting",async()=>{
    await db.exec(
      "UPDATE menu_items SET stock_quantity_per_sale=250,stock_unit='ml'"
    );
    await rawReceipt(); await record(); await post();
    const result=await coreSale();
    expect(result).toMatchObject({ok:true,status:"posted"});
    expect(Number(result["consumed"])).toBeCloseTo(0.25,8);
    expect(Number(result["cost"])).toBeCloseTo(21.875,6);
    expect(await balance(output)).toBe(7.25);
    expect(await balance(item)).toBe(10);
  });

  it("uses sold menu quantity when allocating prepared output through the core",async()=>{
    await db.exec("UPDATE pos_order_items SET quantity=3");
    await rawReceipt(); await record(); await post();
    const result=await coreSale();
    expect(Number(result["consumed"])).toBeCloseTo(0.75,8);
    expect(Number(result["cost"])).toBeCloseTo(65.625,6);
    expect(result["finance_posting"]).toMatchObject({
      status:"posted",amount:65.63,
    });
    expect(await balance(output)).toBe(6.75);
    expect(await balance(item)).toBe(10);
  });

  it("prevents duplicate stock and journals through a core-level sale retry",async()=>{
    await rawReceipt(); await record(); await post(); await coreSale();
    expect(await coreSale()).toMatchObject({status:"already-posted"});
    expect(await count("stock_movements")).toBe(4);
    expect(await count("inventory_posting_events")).toBe(1);
    expect(await count("journal_entries")).toBe(2);
    expect(await balance(output)).toBe(7.25);
  });

  it("rolls back a core-level prepared-stock shortage without a partial receipt",async()=>{
    await db.exec("UPDATE pos_order_items SET quantity=40");
    await rawReceipt(); await record(); await post();
    const previous=await row();
    await expect(coreSale()).rejects.toThrow(/Insufficient prepared batch/);
    expect(await row()).toEqual(previous);
    expect(await count("stock_movements")).toBe(3);
    expect(await count("inventory_posting_events")).toBe(0);
    expect(await count("journal_entries")).toBe(1);
    expect(await balance(output)).toBe(7.5);
  });


  it("retains prior recipe scoping, actual valuation and COGS bridge patches",async()=>{
    const definition=(await db.query<{definition:string}>(
      "SELECT pg_get_functiondef("+
      "'public.inventory_consume_order_item_core(uuid)'::regprocedure) definition",
    )).rows[0]!.definition;
    expect(definition).toContain("branch_id IS NULL OR branch_id = v_branch");
    expect(definition).toContain("v_cost := v_cost + v_actual_value");
    expect(definition).toContain("actual-movement-and-container-value");
    expect(definition).toContain("v_finance_event_id");
    expect(definition).toContain("neo_batch_allocation_result_required_v1");
    expect(definition).toContain("neo_batch_finished_inventory_short_circuit_v1");
  });


  beforeEach(async()=>{
    await db.exec(
      "TRUNCATE neo_pos_ingredient_snapshots,neo_modifier_stock_effects"
    );
  });

  async function captureRecipeSnapshot(version=2){
    const requirements=[{
      schema_version:2,
      item_id:item,
      stock_item_id:item,
      qty:"0.3125",
      unit:"kg",
      kind:"use",
      location_id:mini,
      recipe_id:recipe,
      recipe_version:1,
    }];
    await db.query<Record<string, unknown>>(
      "INSERT INTO neo_pos_ingredient_snapshots("+
      "order_item_id,organization_id,branch_id,order_id,snapshot_version,"+
      "menu_item_id,station_id,order_quantity,selected_modifiers,"+
      "ingredient_requirements,ingredient_hash"+
      ") VALUES($1,$2,$3,$4,$5,$6,$7,1,'[]'::jsonb,$8::jsonb,'')",
      [orderLine,org,branch,order,version,id(110),id(104),
       JSON.stringify(requirements)],
    );
    await db.exec(
      "UPDATE neo_pos_ingredient_snapshots SET ingredient_hash=md5("+
      "ingredient_requirements::text||'|'||selected_modifiers::text||'|'||"+
      "order_quantity::text)"
    );
  }

  it("keeps a captured batch item on prepared-output consumption",async()=>{
    await rawReceipt(); await record(); await post();
    await captureRecipeSnapshot();
    const result=await coreSale();
    expect(result).toMatchObject({ok:true,status:"posted"});
    expect(Number(result["cost"])).toBeCloseTo(21.875,6);
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.25);
    expect(await count("stock_movements")).toBe(4);
  });

  it("consumes the frozen standard recipe after another revision is activated",async()=>{
    await rawReceipt();
    await captureRecipeSnapshot();
    await db.exec("UPDATE menu_items SET consumption_mode='recipe'; UPDATE recipes SET status='archived'");
    await db.query<Record<string, unknown>>(
      "INSERT INTO recipes(id,organization_id,branch_id,name,status,version,yield_quantity,yield_unit,"+
      "output_stock_item_id,station_id,menu_item_id,recipe_type) "+
      "SELECT $1,organization_id,branch_id,name,'active',2,yield_quantity,yield_unit,"+
      "output_stock_item_id,station_id,menu_item_id,recipe_type FROM recipes WHERE id=$2",
      [id(304),recipe],
    );
    await expect(coreSale()).resolves.toMatchObject({status:"posted"});
    expect(await balance(item)).toBe(19.6875);
    expect(await saleEvent()).toMatchObject({recipe_id:recipe,recipe_version:1});
  });

  it.each([false,true])("blocks stock-affecting prepared modifiers through the %s core path",async (throughCore)=>{
    await rawReceipt(); await record(); await post();
    const modifier = id(212);
    await db.query<Record<string, unknown>>("INSERT INTO neo_modifier_stock_effects VALUES($1,$2,true)",[modifier,org]);
    await db.query<Record<string, unknown>>(
      "UPDATE pos_order_items SET selection_modifiers=jsonb_build_array(jsonb_build_object('option_id',$1::text))",
      [modifier],
    );
    await expect(throughCore ? coreSale() : sale()).rejects.toThrow(/Ingredient-changing modifiers/);
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.5);
    expect(await count("inventory_posting_events")).toBe(0);
    await db.query<Record<string, unknown>>("UPDATE neo_modifier_stock_effects SET active=false");
    await expect(coreSale()).resolves.toMatchObject({status:"posted"});
  });

  it("does not redirect batch consumption because an older snapshot exists",async()=>{
    await rawReceipt(); await record(); await post();
    await captureRecipeSnapshot(1);
    expect(await coreSale()).toMatchObject({ok:true,status:"posted"});
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.25);
  });

  it("does not let a remake receipt suppress the original sale",async()=>{
    await rawReceipt(); await record(); await post();
    await db.query<Record<string, unknown>>(
      "INSERT INTO inventory_posting_events("+
      "organization_id,branch_id,order_id,order_item_id,"+
      "posting_type,idempotency_key,status,cost_snapshot,payload"+
      ") VALUES($1,$2,$3,$4,'remake',$5,'posted',0,'{}'::jsonb)",
      [org,branch,order,orderLine,"remake:"+orderLine],
    );
    expect(await coreSale()).toMatchObject({ok:true,status:"posted"});
    expect(await count("inventory_posting_events")).toBe(2);
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.25);
    expect(await count("journal_entries")).toBe(2);
  });

  it("preserves the service-only prepared-consumption RPC boundary",async()=>{
    const signature=
      "public.neo_consume_prepared_batch(uuid,uuid,numeric,text,uuid)";
    for(const role of ["anon","authenticated","service_role"]){
      const result=(await db.query<{allowed:boolean}>(
        "SELECT has_function_privilege($1,$2,'EXECUTE') allowed",
        [role,signature],
      )).rows[0]!;
      expect(result.allowed).toBe(role==="service_role");
    }
  });


  it.each([
    ["gross output","UPDATE production_batches SET actual_quantity=9"],
    ["input cost","UPDATE production_batches SET actual_input_cost=999"],
    ["recipe identity","UPDATE production_batches SET recipe_version_snapshot=2"],
    ["posting timestamp","UPDATE production_batches SET posted_at=NULL"],
    ["input measurement",
     "UPDATE production_batch_input_measurements SET issued_quantity=11,usable_quantity=8"],
    ["input deletion","DELETE FROM production_batch_input_measurements"],
    ["cost snapshot",
     "UPDATE production_batch_cost_snapshots SET finished_inventory_cost=1"],
    ["snapshot deletion","DELETE FROM production_batch_cost_snapshots"],
  ])("protects posted %s evidence",async(_label,statement)=>{
    await rawReceipt(); await record(); await post();
    const previous=await row();
    await expect(db.exec(statement)).rejects.toThrow(/immutable/);
    expect(await row()).toEqual(previous);
    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.5);
    expect(await count("stock_movements")).toBe(3);
    expect(await count("journal_entries")).toBe(1);
  });

  it("keeps the public receipt guard while posting measured production privately",async()=>{
    const definition=(await db.query<{definition:string}>(
      "SELECT pg_get_functiondef("+
      "'public.inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)'"+
      "::regprocedure) definition"
    )).rows[0]!.definition;

    await expect(db.query<Record<string, unknown>>(
      "SELECT inventory_apply_movement("+
      "$1,$2,1,'l','receipt',1,'production_batch',$3)",
      [output,mini,batch],
    )).rejects.toThrow(
      /Receipt stock movements must use receipt posting/
    );

    await rawReceipt(); await record(); await post();

    expect(await balance(item)).toBe(10);
    expect(await balance(output)).toBe(7.5);
    expect(await count("stock_movements")).toBe(3);

    const unchanged=(await db.query<{definition:string}>(
      "SELECT pg_get_functiondef("+
      "'public.inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)'"+
      "::regprocedure) definition"
    )).rows[0]!.definition;

    expect(unchanged).toBe(definition);
  });

  it("rejects a private input movement that disagrees with recorded measurements",async()=>{
    await rawReceipt(); await record();

    await expect(db.query<Record<string, unknown>>(
      "SELECT neo_production_inventory_movement("+
      "$1,$2,-1,'kg','consumption',100,"+
      "'production_batch',$3,'Invalid issue',$4)",
      [
        item,mini,batch,
        "production-input:"+batch+":"+item
      ],
    )).rejects.toThrow(/disagrees with its measurement/);

    expect(await balance(item)).toBe(20);
    expect(await count("stock_movements")).toBe(1);
  });

  it("keeps the private production mover inaccessible to API roles",async()=>{
    for(const role of ["anon","authenticated","service_role"]){
      const result=(await db.query<{allowed:boolean}>(
        "SELECT has_function_privilege($1,$2,'EXECUTE') allowed",
        [
          role,
          "public.neo_production_inventory_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)"
        ],
      )).rows[0]!;

      expect(result.allowed).toBe(false);
    }
  });

  it("reproduces the inspected receiving engine's NULL branch for a shared item",async()=>{
    await db.exec("BEGIN; ALTER TABLE stock_movements DISABLE TRIGGER neo_stock_movement_finance");
    try {
      const movement=(await db.query<{id:string}>(
        "SELECT inventory_apply_movement($1,$2,1,'kg','opening',100,'test',$3,'Branch reproduction','legacy-branch','LEGACY',NULL) id",
        [item,main,order],
      )).rows[0]!.id;

      const saved=(await db.query<{branch_id:string|null}>(
        "SELECT branch_id FROM stock_movements WHERE id=$1",[movement],
      )).rows[0]!;

      expect(saved.branch_id).toBeNull();
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it.each(["shared","property"])("imports %s stock into Main Store and departmental stock with property journals",async(scope)=>{
    await db.query<Record<string, unknown>>(
      "UPDATE stock_items SET branch_id=$1 WHERE id=$2",
      [scope==="shared"?null:branch,item],
    );

    const batchId=await stageInventoryImport("opening_stock",[
      {
        quantity:500,unit:"g",unit_cost:0.1,batch_number:"MAIN-OPEN",
        _resolved:{stock_item:item,store:main}
      },
      {
        quantity:500,unit:"g",unit_cost:0.1,batch_number:"DEPT-OPEN",
        _resolved:{stock_item:item,store:mini}
      },
    ]);

    expect(await runInventoryImport(batchId)).toMatchObject({
      imported:2,failed:0,remaining:0,more:false
    });
    expect(await runInventoryImport(batchId)).toMatchObject({
      imported:2,failed:0,remaining:0,more:false
    });

    const movements=(await db.query<{
      branch_id:string,quantity:number,value:number
    }>(
      "SELECT branch_id,quantity::float8,value::float8 FROM stock_movements ORDER BY location_id",
    )).rows;

    expect(movements).toEqual([
      {branch_id:branch,quantity:0.5,value:50},
      {branch_id:branch,quantity:0.5,value:50},
    ]);

    expect((await db.query<{branch_id:string}>(
      "SELECT branch_id FROM journal_entries",
    )).rows).toEqual([
      {branch_id:branch},{branch_id:branch}
    ]);

    expect(await count("stock_batches")).toBe(2);
  });

  it("corrects a failed opening row and retries without duplicate movements or journals",async()=>{
    const batchId=await stageInventoryImport("opening_stock",[
      {
        quantity:1,unit:"kg",unit_cost:100,batch_number:"CORRECTED",
        _resolved:{stock_item:item,store:id(999)}
      },
    ]);

    expect(await runInventoryImport(batchId)).toMatchObject({
      imported:0,failed:1,remaining:1,more:false
    });
    expect(await count("stock_movements")).toBe(0);

    await db.query<Record<string, unknown>>(
      "UPDATE data_migration_rows SET normalized_values=jsonb_set(normalized_values,'{_resolved,store}',to_jsonb($1::text)) WHERE batch_id=$2",
      [mini,batchId],
    );

    expect(await runInventoryImport(batchId)).toMatchObject({
      imported:1,failed:0,remaining:0,more:false
    });

    await runInventoryImport(batchId);

    expect(await count("stock_movements")).toBe(1);
    expect(await count("journal_entries")).toBe(1);
  });

  it("rolls opening stock back when accounting cannot post and retries once the period opens",async()=>{
    const batchId=await stageInventoryImport("opening_stock",[
      {
        quantity:1,unit:"kg",unit_cost:100,batch_number:"PERIOD-OPEN",
        _resolved:{stock_item:item,store:main}
      },
    ]);

    await db.exec("UPDATE accounting_periods SET status='closed'");

    expect(await runInventoryImport(batchId)).toMatchObject({
      imported:0,failed:1
    });
    expect(await count("stock_movements")).toBe(0);
    expect(await count("stock_batches")).toBe(0);
    expect(await count("journal_entries")).toBe(0);

    await db.exec("UPDATE accounting_periods SET status='open'");

    expect(await runInventoryImport(batchId)).toMatchObject({
      imported:1,failed:0,remaining:0
    });

    await runInventoryImport(batchId);

    expect(await count("stock_movements")).toBe(1);
    expect(await count("journal_entries")).toBe(1);
  });

  it("keeps the opening mover private and preserves the public receiving definitions",async()=>{
    const query=
      "SELECT pg_get_functiondef(oid) definition FROM pg_proc WHERE oid IN "+
      "('public.inventory_apply_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)'::regprocedure,"+
      "'public.neo_receiving_movement_internal(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)'::regprocedure) ORDER BY oid";

    const before=(await db.query<{definition:string}>(query)).rows;

    await db.exec(migration(
      "20261129120000_opening_stock_movement_compatibility.sql"
    ));

    const after=(await db.query<{definition:string}>(query)).rows;
    expect(after).toEqual(before);

    for(const role of ["anon","authenticated","service_role"]){
      const result=(await db.query<{allowed:boolean}>(
        "SELECT has_function_privilege($1,'public.neo_opening_stock_movement(uuid,uuid,numeric,text,text,numeric,text,uuid,text,text,text,date)','EXECUTE') allowed",
        [role],
      )).rows[0]!;

      expect(result.allowed).toBe(false);
    }
  });

  it("requires opening lot/expiry evidence, preserves zero cost, and refuses a duplicate upload",async()=>{
    await db.query("UPDATE stock_items SET track_expiry=true WHERE id=$1",[item]);
    const base={quantity:1,unit:"kg",unit_cost:0,_resolved:{stock_item:item,store:mini}};
    const importId=await stageInventoryImport("opening_stock",[
      {...base,expiry_date:"2027-12-31"},
      {...base,batch_number:"OPEN-ZERO"},
      {...base,batch_number:"OPEN-ZERO",expiry_date:"2027-12-31"},
    ]);
    expect(await runInventoryImport(importId)).toMatchObject({imported:1,failed:2});
    expect((await db.query<{batch_number:string,expiry_date:string,quantity:number,unit_cost:number}>(
      "SELECT batch_number,expiry_date::text,quantity::float8,unit_cost::float8 FROM stock_batches",
    )).rows).toEqual([{batch_number:"OPEN-ZERO",expiry_date:"2027-12-31",quantity:1,unit_cost:0}]);
    expect(await count("journal_entries")).toBe(0);
    await db.query("INSERT INTO data_migration_batches(id,organization_id,branch_id,reference,data_type,stage,row_count) VALUES($1,$2,$3,'DUPLICATE-OPENING','opening_stock','ready',1)",[id(990),org,branch]);
    await db.query("INSERT INTO data_migration_rows(organization_id,batch_id,row_number,action,status,normalized_values) VALUES($1,$2,1,'create','valid',$3::jsonb)",
      [org,id(990),JSON.stringify({...base,batch_number:"OPEN-ZERO",expiry_date:"2027-12-31"})]);
    expect(await runInventoryImport(id(990))).toMatchObject({imported:0,failed:1});
    expect(await count("stock_movements")).toBe(1);
    expect(await count("stock_batches")).toBe(1);
  });

  it("imports 1001 opening lots into Main and departmental stores with balanced accounting and no retry duplicates",async()=>{
    const source=Array.from({length:1001},(_,i)=>({quantity:1,unit:"kg",unit_cost:1,
      batch_number:`BULK-OPEN-${i+1}`,_resolved:{stock_item:item,store:i%2===0 ? main : mini}}));
    const importId=await stageInventoryImport("opening_stock",source);
    for(let after=0;after<1000;after+=100){
      expect(await runInventoryImport(importId,after)).toMatchObject({imported:after+100,next_row:after+100,more:true});
    }
    expect(await runInventoryImport(importId,1000)).toMatchObject({imported:1001,failed:0,remaining:0,more:false});
    await runInventoryImport(importId);
    expect((await db.query<{location_id:string,quantity:number}>(
      "SELECT location_id,quantity_on_hand::float8 quantity FROM stock_levels ORDER BY location_id",
    )).rows).toEqual([{location_id:main,quantity:501},{location_id:mini,quantity:500}]);
    expect(await count("stock_movements")).toBe(1001);
    expect(await count("stock_batches")).toBe(1001);
    expect(await count("journal_entries")).toBe(1001);
    expect((await db.query<{debit:number,credit:number}>(
      "SELECT sum(total_debit)::float8 debit,sum(total_credit)::float8 credit FROM journal_entries WHERE status='posted'",
    )).rows).toEqual([{debit:1001,credit:1001}]);
  },60000);

});
