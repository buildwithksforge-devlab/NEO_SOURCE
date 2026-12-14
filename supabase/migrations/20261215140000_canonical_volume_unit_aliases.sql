-- Accept common spellings for the canonical litre and millilitre units.
-- Quantities are converted through the existing global UOM catalogue so
-- opening stock, direct receipts, recipes, and GRN valuation agree.
CREATE OR REPLACE FUNCTION public.inventory_convert_strict(_qty numeric, _from text, _to text)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  f record;
  t record;
  v_from text;
  v_to text;
BEGIN
  IF _from IS NULL OR _to IS NULL THEN
    RETURN _qty;
  END IF;

  v_from := CASE lower(btrim(_from))
    WHEN 'litre' THEN 'l' WHEN 'litres' THEN 'l'
    WHEN 'liter' THEN 'l' WHEN 'liters' THEN 'l'
    WHEN 'millilitre' THEN 'ml' WHEN 'millilitres' THEN 'ml'
    WHEN 'milliliter' THEN 'ml' WHEN 'milliliters' THEN 'ml'
    ELSE lower(btrim(_from))
  END;
  v_to := CASE lower(btrim(_to))
    WHEN 'litre' THEN 'l' WHEN 'litres' THEN 'l'
    WHEN 'liter' THEN 'l' WHEN 'liters' THEN 'l'
    WHEN 'millilitre' THEN 'ml' WHEN 'millilitres' THEN 'ml'
    WHEN 'milliliter' THEN 'ml' WHEN 'milliliters' THEN 'ml'
    ELSE lower(btrim(_to))
  END;

  IF v_from = v_to THEN
    RETURN _qty;
  END IF;

  SELECT * INTO f FROM public.uom_units
   WHERE lower(code) = v_from
     AND (organization_id IS NULL OR organization_id = public.current_org_id())
   ORDER BY organization_id NULLS LAST LIMIT 1;
  SELECT * INTO t FROM public.uom_units
   WHERE lower(code) = v_to
     AND (organization_id IS NULL OR organization_id = public.current_org_id())
   ORDER BY organization_id NULLS LAST LIMIT 1;

  IF f IS NULL OR t IS NULL OR f.base_code <> t.base_code
     OR coalesce(t.factor_to_base, 0) = 0 THEN
    RAISE EXCEPTION 'No unit conversion from % to %', _from, _to
      USING ERRCODE = 'data_exception';
  END IF;
  RETURN _qty * f.factor_to_base / t.factor_to_base;
END;
$function$;

REVOKE ALL ON FUNCTION public.inventory_convert_strict(numeric,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inventory_convert_strict(numeric,text,text) TO authenticated;
