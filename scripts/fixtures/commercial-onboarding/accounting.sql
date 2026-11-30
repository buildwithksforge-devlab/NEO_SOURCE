CREATE TABLE chart_of_accounts(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid,code text,
  active boolean DEFAULT true,postable boolean DEFAULT true,
  is_header boolean DEFAULT false,
  UNIQUE(organization_id,code)
);
CREATE TABLE accounting_periods(
  id uuid PRIMARY KEY,organization_id uuid,name text,status text
);


CREATE TABLE journal_entries(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid,branch_id uuid,journal_number text,
  journal_type text,accounting_date date,period_id uuid,
  source_module text,source_document_type text,source_document_id uuid,
  idempotency_key text,description text,currency text,status text,
  created_by uuid,reverses_journal_id uuid,reversed_by_journal_id uuid,
  total_debit numeric,total_credit numeric,
  posted_by uuid,posted_at timestamptz,created_at timestamptz DEFAULT now()
);
CREATE TABLE journal_entry_lines(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid,journal_id uuid,line_number integer,
  account_id uuid,description text,debit numeric,credit numeric,
  branch_id uuid,customer_id uuid
);

CREATE FUNCTION neo_gl_period(uuid,date)
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT id FROM accounting_periods WHERE organization_id=$1 LIMIT 1
$$;
CREATE FUNCTION fin_period_for(uuid,date)
RETURNS accounting_periods LANGUAGE sql STABLE AS $$
  SELECT * FROM accounting_periods WHERE organization_id=$1 LIMIT 1
$$;
CREATE FUNCTION neo_gl_acct(uuid,text)
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT id FROM chart_of_accounts
  WHERE organization_id=$1 AND code=$2
    AND active AND postable AND NOT is_header
$$;
