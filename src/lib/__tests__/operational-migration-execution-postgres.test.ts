import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const ORG = "00000000-0000-0000-0000-000000000001";
const BRANCH = "00000000-0000-0000-0000-000000000002";
const USER = "00000000-0000-0000-0000-000000000003";
const CUSTOMER = "00000000-0000-0000-0000-000000000004";
const ROOM = "00000000-0000-0000-0000-000000000005";
const TYPE = "00000000-0000-0000-0000-000000000006";
const RATE = "00000000-0000-0000-0000-000000000007";
const FOREIGN = "00000000-0000-0000-0000-000000000008";

let db: PGlite;

const fixture = `
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE SCHEMA auth;

CREATE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS
$$ SELECT '${USER}'::uuid $$;

CREATE FUNCTION public.current_org_id() RETURNS uuid
LANGUAGE sql STABLE AS
$$ SELECT '${ORG}'::uuid $$;

CREATE FUNCTION public.current_access_scope() RETURNS text
LANGUAGE sql STABLE AS
$$ SELECT 'branch'::text $$;

CREATE FUNCTION public.neo_branch_in_scope(p uuid)
RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT p='${BRANCH}'::uuid $$;

CREATE FUNCTION public.has_permission(m text,a text)
RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT coalesce(current_setting('test.deny',true),'') <> m || ':' || a $$;

CREATE TABLE public.data_migration_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  branch_id uuid,
  data_type text NOT NULL,
  stage text NOT NULL DEFAULT 'ready',
  status text,
  row_count integer NOT NULL,
  reversed_at timestamptz,
  imported_rows integer DEFAULT 0,
  failed_rows integer DEFAULT 0,
  processed_rows integer DEFAULT 0,
  import_summary jsonb
);

CREATE TABLE public.data_migration_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  row_number integer NOT NULL,
  normalized_values jsonb,
  action text DEFAULT 'create',
  status text,
  severity text,
  error_message text,
  imported_record_id uuid,
  imported_at timestamptz
);

CREATE TABLE public.customers (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL
);

CREATE TABLE public.rooms (
  id uuid PRIMARY KEY,
  organization_id uuid,
  branch_id uuid,
  room_type_id uuid
);

CREATE TABLE public.rate_plans (
  id uuid PRIMARY KEY,
  organization_id uuid,
  branch_id uuid
);

CREATE TABLE public.reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid,
  branch_id uuid,
  external_reference text,
  payload jsonb
);

CREATE TABLE public.chart_of_accounts (
  organization_id uuid,
  code text
);

CREATE TABLE public.journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid,
  branch_id uuid,
  accounting_date date,
  currency text,
  source_document_id uuid,
  source_document_type text,
  status text,
  reversed_by_journal_id uuid,
  total_debit numeric,
  total_credit numeric
);

INSERT INTO public.customers VALUES
('${CUSTOMER}','${ORG}');

INSERT INTO public.rooms VALUES
('${ROOM}','${ORG}','${BRANCH}','${TYPE}');

INSERT INTO public.rate_plans VALUES
('${RATE}','${ORG}','${BRANCH}');

INSERT INTO public.chart_of_accounts VALUES
('${ORG}','1010'),
('${ORG}','3000');

-- Contract fixture: the real reservation command is
-- verified separately in the canonical PMS suites.
CREATE FUNCTION public.neo_reservation_create(
  _payload jsonb,_key text
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  IF _payload->>'special_requests'='reject' THEN
    RAISE EXCEPTION 'Reservation rejected by engine';
  END IF;

  INSERT INTO public.reservations(
    organization_id,branch_id,external_reference,payload
  )
  VALUES (
    '${ORG}',(_payload->>'branch_id')::uuid,
    _payload->>'external_reference',_payload
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('ok',true,'id',v_id);
END;
$$;

-- Contract fixture: preserves the canonical GL signature.
CREATE FUNCTION public.neo_gl_post(
  _org uuid,_branch uuid,_module text,
  _source_type text,_source_id uuid,
  _posting_type text,_date date,
  _currency text,_desc text,_lines jsonb,
  _customer uuid DEFAULT NULL,
  _reverses uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_id uuid;
  d numeric;
  c numeric;
BEGIN

  SELECT sum((x->>'debit')::numeric),
         sum((x->>'credit')::numeric)
  INTO d,c FROM jsonb_array_elements(_lines) x;

  IF d<>c OR d<=0 THEN
    RAISE EXCEPTION 'Unbalanced journal';
  END IF;

  INSERT INTO public.journal_entries(
    organization_id,branch_id,accounting_date,
    currency,source_document_id,source_document_type,
    status,total_debit,total_credit
  ) VALUES (
    _org,_branch,_date,_currency,_source_id,
    _source_type||':'||_posting_type,
    'posted',d,c
  ) RETURNING id INTO v_id;

  IF current_setting('test.gl_fail',true)='yes' THEN
    RAISE EXCEPTION 'Simulated posting failure';
  END IF;

  RETURN jsonb_build_object('ok',true,'journal_id',v_id);
END;
$$;
`;

async function batch(
  domain:string,
  rows:Record<string,unknown>[],
  branch=BRANCH
) {
  const inserted = await db.query<{id:string}>(
    "INSERT INTO public.data_migration_batches(organization_id,branch_id,data_type,row_count) VALUES($1,$2,$3,$4) RETURNING id",
    [ORG,branch,domain,rows.length]
  );
  const id=inserted.rows[0]!.id;

  for(let i=0;i<rows.length;i++){
    await db.query(
      "INSERT INTO public.data_migration_rows(batch_id,organization_id,row_number,normalized_values) VALUES($1,$2,$3,$4::jsonb)",
      [id,ORG,i+1,JSON.stringify(rows[i])]
    );
  }
  return id;
}

async function run(id:string){
  const r=await db.query<{result:Record<string,unknown>}>(
    "SELECT public.neo_run_operational_onboarding($1,0) AS result",
    [id]
  );
  return r.rows[0]!.result;
}

async function count(table:string){
  const r=await db.query<{n:number}>(
    "SELECT count(*)::integer AS n FROM public."+table
  );
  return r.rows[0]!.n;
}

function reservation(ref:string){
  return {
    legacy_reference:ref,
    arrival_date:"2099-12-01",
    departure_date:"2099-12-04",
    adults:2,
    children:0,
    nightly_rate:6500,
    total_amount:19500,
    status:"confirmed",
    _resolved:{
      customer:CUSTOMER,
      room:ROOM,
      room_type:TYPE,
      rate_plan:RATE
    }
  };
}

function journal(ref:string){
  return [
    {
      journal_reference:ref,
      opening_date:"2026-12-01",
      currency:"KES",
      account_code:"1010",
      debit:50000,
      credit:0
    },
    {
      journal_reference:ref,
      opening_date:"2026-12-01",
      currency:"KES",
      account_code:"3000",
      debit:0,
      credit:50000
    }
  ];
}

describe("operational migration executor",()=>{

  beforeAll(async()=>{
    db=new PGlite();
    await db.exec(fixture);
    await db.exec(readFileSync(
      "supabase/migrations/20261130120000_operational_migration_execution.sql",
      "utf8"
    ));
  },60000);

  afterAll(async()=>{
    await db?.close();
  });

  it("imports a future reservation",async()=>{
    const id=await batch("reservations",[reservation("R-001")]);
    expect(await run(id)).toMatchObject({imported:1,failed:0});
  });

  it("does not recreate a successfully imported reservation",async()=>{
    const before=await count("reservations");
    const id=await batch("reservations",[reservation("R-001")]);
    expect(await run(id)).toMatchObject({imported:1,failed:0});
    expect(await count("reservations")).toBe(before);
  });

  it("rejects conflicting reservation reference evidence",async()=>{
    const row={...reservation("R-001"),total_amount:20000};
    const id=await batch("reservations",[row]);
    expect(await run(id)).toMatchObject({imported:0,failed:1});
  });

  it("rejects a foreign property batch",async()=>{
    const id=await batch("reservations",[reservation("R-FOREIGN")],FOREIGN);
    await expect(run(id)).rejects.toThrow();
  });

  it("rejects a reservation without required permission",async()=>{
    const id=await batch("reservations",[reservation("R-DENIED")]);
    await db.exec("SET test.deny='pms:reservations.create'");
    try{
      await expect(run(id)).rejects.toThrow();
    }finally{
      await db.exec("RESET test.deny");
    }
  });

  it("rolls back rejected reservation evidence",async()=>{
    const before=await count("neo_operational_migration_receipts");
    const id=await batch("reservations",[
      {...reservation("R-REJECTED"),special_requests:"reject"}
    ]);
    expect(await run(id)).toMatchObject({imported:0,failed:1});
    expect(await count("neo_operational_migration_receipts")).toBe(before);
  });

  it("posts an entire balanced opening journal",async()=>{
    const id=await batch("opening_balances",journal("OB-001"));
    expect(await run(id)).toMatchObject({imported:2,failed:0});
  });

  it("does not post the same opening journal twice",async()=>{
    const before=await count("journal_entries");
    const id=await batch("opening_balances",journal("OB-001"));
    expect(await run(id)).toMatchObject({imported:2,failed:0});
    expect(await count("journal_entries")).toBe(before);
  });

  it("rejects an unbalanced journal",async()=>{
    const before=await count("journal_entries");
    const rows=journal("OB-UNBALANCED");
    rows[1]!.credit=40000;
    const id=await batch("opening_balances",rows);
    expect(await run(id)).toMatchObject({imported:0,failed:2});
    expect(await count("journal_entries")).toBe(before);
  });

  it("rejects negative financial values",async()=>{
    const rows=journal("OB-NEGATIVE");
    rows[0]!.debit=-1;
    const id=await batch("opening_balances",rows);
    expect(await run(id)).toMatchObject({imported:0,failed:2});
  });

  it("rolls back a journal when posting fails",async()=>{
    const before=await count("journal_entries");
    const receipts=await count("neo_operational_migration_receipts");
    const id=await batch("opening_balances",journal("OB-FAIL"));

    await db.exec("SET test.gl_fail='yes'");

    try{
      expect(await run(id)).toMatchObject({imported:0,failed:2});
      expect(await count("journal_entries")).toBe(before);
      expect(await count("neo_operational_migration_receipts")).toBe(receipts);
    }finally{
      await db.exec("RESET test.gl_fail");
    }

    expect(await run(id)).toMatchObject({imported:2,failed:0});
    expect(await count("journal_entries")).toBe(before+1);
  });

  it("keeps the candidate executor private",async()=>{
    const result=await db.query<{allowed:boolean}>(
      "SELECT has_function_privilege('authenticated','public.neo_run_operational_onboarding(uuid,integer)','EXECUTE') AS allowed"
    );
    expect(result.rows[0]!.allowed).toBe(false);
  });

});
