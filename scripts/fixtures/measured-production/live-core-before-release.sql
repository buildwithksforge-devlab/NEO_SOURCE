CREATE OR REPLACE FUNCTION public.inventory_consume_order_item_core(_order_item uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item record;
  v_menu record;
  v_recipe record;
  v_comp record;
  v_stock record;

  v_location uuid;
  v_station_location uuid;
  v_line_location uuid;

  v_batches numeric;
  v_cost numeric := 0;
  v_actual_movement uuid;
  v_actual_value numeric;
  v_volume_result jsonb;
  v_volume_cost numeric;
  v_unverified_volume_lines integer := 0;
  v_finance_event_id uuid;
  v_finance_result jsonb;
  v_finance_error text;
  v_finance_sqlstate text;
  v_lines integer := 0;
  v_group_lines integer := 0;
  v_volume_lines integer := 0;
  v_waste_lines integer := 0;
  v_ml numeric;

  v_org uuid;
  v_branch uuid;
  v_station uuid;
  v_mode text;

  v_order_number text;
  v_menu_name text;
  v_station_name text;
  v_ticket_number text;
  v_actor text;
  v_store_name text;
  v_note text;
  v_channel text;

  v_components jsonb := '[]'::jsonb;
  v_kind text;
  v_movement_type text;
  v_key text;

  v_batch_use numeric;
  v_batch_use_recipe numeric;
  v_batch_unit text;
BEGIN
  SELECT oi.*, o.branch_id, o.organization_id AS org, o.status AS order_status
    INTO v_item
    FROM public.pos_order_items oi
    JOIN public.pos_orders o ON o.id = oi.order_id
   WHERE oi.id = _order_item;

  IF v_item IS NULL THEN
    RETURN jsonb_build_object('status', 'no-item');
  END IF;

  v_org := v_item.org;
  v_branch := v_item.branch_id;

  IF v_item.order_status IN ('cancelled','voided','void-pending')
     OR v_item.status IN ('draft','cancelled','voided','cancel-pending') THEN

    INSERT INTO public.inventory_posting_events (
      organization_id, branch_id, order_id, order_item_id,
      posting_type, idempotency_key, status, payload
    )
    VALUES (
      v_org, v_branch, v_item.order_id, _order_item,
      'consumption',
      'skip:' || _order_item::text,
      'skipped',
      jsonb_build_object(
        'reason','lifecycle',
        'order_status',v_item.order_status,
        'item_status',v_item.status
      )
    )
    ON CONFLICT DO NOTHING;

    RETURN jsonb_build_object(
      'status','skipped-lifecycle',
      'order_status',v_item.order_status
    );
  END IF;

    IF public.current_org_id() IS DISTINCT FROM v_org OR NOT coalesce(public.neo_branch_in_scope(v_branch),false) THEN
      RAISE EXCEPTION 'Sold item is outside the current organization or property scope' USING ERRCODE='42501';
    END IF;
    -- Serialize all replay paths for this sold item before checking its receipt.
    PERFORM pg_advisory_xact_lock(hashtextextended('pos-consume:'||_order_item::text,0));
    IF v_item.organization_id IS DISTINCT FROM v_org THEN
      RAISE EXCEPTION 'Sold item belongs to a different organization' USING ERRCODE='23514';
    END IF;
    IF v_item.quantity IS NULL OR v_item.quantity<=0 OR v_item.quantity::text IN ('NaN','Infinity','-Infinity') THEN
      RAISE EXCEPTION 'Sold quantity must be finite and positive' USING ERRCODE='22023';
    END IF;

  -- neo_original_remake_consumption_separation_v1
  --
  -- Only original-sale consumption can satisfy the
  -- original-sale idempotency check.
  --
  -- Approved remake consumption will use a separate
  -- posting_type and its own unique posting identity.

  IF EXISTS (
    SELECT 1
      FROM public.inventory_posting_events
     WHERE order_item_id = _order_item
       AND posting_type = 'consumption'
       AND status = 'posted'
  ) THEN
    RETURN jsonb_build_object('status','already-posted');
  END IF;

  SELECT o.order_number,
         replace(lower(COALESCE(o.order_type,'')), '_', '-')
    INTO v_order_number, v_channel
    FROM public.pos_orders o
   WHERE o.id = v_item.order_id;

  SELECT *
    INTO v_menu
    FROM public.menu_items
   WHERE id = v_item.menu_item_id;

  IF (v_menu IS NULL OR v_menu.organization_id IS DISTINCT FROM v_org) THEN
    RAISE EXCEPTION 'Menu item is missing or belongs to a different organization' USING ERRCODE='23514';
  END IF;
  v_menu_name := v_menu.name;

  SELECT *
    INTO v_recipe
    FROM public.recipes
   WHERE organization_id = v_org
     AND menu_item_id = v_item.menu_item_id
     AND (branch_id IS NULL OR branch_id = v_branch)
     AND recipe_type IN ('menu_item','direct_sale')
     AND status = 'active'
   ORDER BY (branch_id IS NOT NULL) DESC, (recipe_type = 'menu_item') DESC, version DESC, id
   LIMIT 1;



  -- ========================================================
  -- neo_frozen_recipe_precedence_v1
  --
  -- Resolve the recipe recorded at order acceptance
  -- before applying normal recipe-consumption logic.
  --
  -- A later recipe activation, deactivation or replacement
  -- must not redirect an accepted standard-recipe order
  -- to a different recipe.
  --
  -- Preserve direct-stock and batch consumption.
  -- ========================================================

  IF COALESCE(v_menu.consumption_mode, 'none')
     IN ('none', 'recipe')

     AND EXISTS (

         SELECT 1

         FROM public.neo_pos_ingredient_snapshots s

         WHERE s.order_item_id = _order_item

           AND s.organization_id = v_org

           AND s.snapshot_version = 2

     )

  THEN

      -- Reject an incompatible or altered snapshot.

      IF NOT EXISTS (

          SELECT 1

          FROM public.neo_pos_ingredient_snapshots s

          WHERE s.order_item_id = _order_item

            AND s.organization_id = v_org

            AND s.branch_id = v_branch

            AND s.order_id = v_item.order_id

            AND s.snapshot_version = 2

            AND s.menu_item_id = v_item.menu_item_id

            AND s.order_quantity = v_item.quantity

            AND s.selected_modifiers =
                COALESCE(
                    v_item.selection_modifiers,
                    '[]'::jsonb
                )

            AND JSONB_TYPEOF(
                s.ingredient_requirements
            ) = 'array'

            AND JSONB_ARRAY_LENGTH(
                s.ingredient_requirements
            ) > 0

            AND s.ingredient_hash = MD5(
                s.ingredient_requirements::text
                || '|'
                || s.selected_modifiers::text
                || '|'
                || s.order_quantity::text
            )

      )

      THEN

          RAISE EXCEPTION
              'NEO_FROZEN_RECIPE_INTEGRITY_FAILURE: Item % has an incompatible snapshot',
              _order_item

              USING ERRCODE = '23514';

      END IF;

      -- Resolve the original recipe identity.
      -- Do not require the recipe to remain active.

      SELECT r.*

      INTO v_recipe

      FROM public.recipes r

      JOIN public.neo_pos_ingredient_snapshots s

        ON s.order_item_id = _order_item

       AND s.organization_id = v_org

       AND s.snapshot_version = 2

      WHERE r.organization_id = v_org

        AND r.id = CASE

            WHEN (
                s.ingredient_requirements
                -> 0
                ->> 'recipe_id'
            ) ~*
            '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

            THEN (
                s.ingredient_requirements
                -> 0
                ->> 'recipe_id'
            )::uuid

            ELSE NULL

        END

        AND r.menu_item_id = v_item.menu_item_id

        AND r.recipe_type = 'menu_item'

        AND (
            r.branch_id IS NULL
            OR r.branch_id = v_branch
        )

      LIMIT 1;

      IF v_recipe.id IS NULL THEN

          RAISE EXCEPTION
              'NEO_FROZEN_RECIPE_MISSING: Original recipe for item % is unavailable',
              _order_item

              USING ERRCODE = '23514';

      END IF;

  END IF;


  v_mode := COALESCE(v_menu.consumption_mode, 'none');

  IF v_mode = 'none' AND v_recipe.id IS NOT NULL THEN
    v_mode :=
      CASE
        WHEN v_recipe.recipe_type = 'direct_sale'
          THEN 'direct_stock'
        ELSE 'recipe'
      END;
  END IF;



    -- neo_batch6c_frozen_recipe_identity
    --
    -- Preserve the recipe associated with the
    -- accepted ingredient snapshot.

    IF EXISTS (
        SELECT 1

        FROM public.neo_pos_ingredient_snapshots s

        WHERE s.order_item_id = _order_item
          AND s.organization_id = v_org
          AND s.snapshot_version = 2
    )
    THEN

        SELECT r.*
        INTO v_recipe

        FROM public.recipes r

        WHERE r.id = (
            SELECT (
                s.ingredient_requirements
                -> 0
                ->> 'recipe_id'
            )::uuid

            FROM public.neo_pos_ingredient_snapshots s

            WHERE s.order_item_id = _order_item
              AND s.organization_id = v_org
        )

        AND r.organization_id = v_org;

        IF v_recipe.id IS NULL THEN
            RAISE EXCEPTION
                'Captured recipe identity no longer exists'
                USING ERRCODE = '23514';
        END IF;

        v_mode := 'recipe';

    END IF;

  IF v_mode NOT IN ('none','recipe','batch','direct_stock') THEN
    RAISE EXCEPTION 'Unknown menu consumption mode' USING ERRCODE='22023';
  END IF;
  IF v_mode = 'none' THEN
    RETURN jsonb_build_object(
      'status','no-consumption',
      'menu_item',v_menu_name
    );
  END IF;

  IF v_menu.consumption_channels IS NOT NULL
     AND array_length(v_menu.consumption_channels, 1) > 0
     AND NOT (v_channel = ANY (v_menu.consumption_channels)) THEN
    RETURN jsonb_build_object(
      'status','channel-excluded',
      'order_channel',v_channel
    );
  END IF;

  v_station := COALESCE(
    v_item.station_id,
    v_menu.station_id,
    v_recipe.station_id
  );

  /*
   * POS consumption is owned by the production station's explicitly mapped
   * departmental store. Menu overrides, item defaults and Main Store fallbacks
   * must never redirect an operational sale.
   */
  v_location :=
    public.neo_station_consumption_location(
      v_org,
      v_station,
      v_branch
    );

  IF v_location IS NULL THEN
    RETURN jsonb_build_object(
      'status','no-location',
      'branch_id',v_branch,
      'station_id',v_station
    );
  END IF;

  IF v_mode IN ('direct_stock','batch') AND
     (v_menu.stock_quantity_per_sale IS NULL OR v_menu.stock_quantity_per_sale<=0 OR v_menu.stock_quantity_per_sale::text IN ('NaN','Infinity','-Infinity')) THEN
    RAISE EXCEPTION 'Per-sale stock quantity must be finite and positive' USING ERRCODE='22023';
  END IF;
  IF v_mode<>'direct_stock' AND v_recipe.id IS NOT NULL AND
     (v_recipe.yield_quantity IS NULL OR v_recipe.yield_quantity<=0 OR v_recipe.yield_quantity::text IN ('NaN','Infinity','-Infinity')) THEN
    RAISE EXCEPTION 'Recipe yield must be finite and positive' USING ERRCODE='22023';
  END IF;
  -- Direct-stock products consume their linked inventory item.
  -- Only recipe and batch modes require an active recipe.
  IF v_mode <> 'direct_stock' AND v_recipe IS NULL THEN
    RETURN jsonb_build_object('status','no-recipe');
  END IF;

  IF v_mode <> 'direct_stock'
     AND COALESCE(v_recipe.yield_quantity, 0) <= 0 THEN
    RAISE EXCEPTION
      'Recipe % has no usable yield quantity',
      v_recipe.id
      USING ERRCODE = 'data_exception';
  END IF;

  /*
   * batch_operational_consumption
   *
   * Batch mode now means:
   * - reserve/use prepared container quantity operationally
   * - then continue through the canonical recipe expansion below.
   *
   * stock_quantity_per_sale is the amount removed from the prepared
   * container for one sold menu quantity.
   */
  IF v_mode = 'batch' THEN
    v_batch_use :=
      COALESCE(NULLIF(v_menu.stock_quantity_per_sale, 0), 1)
      * COALESCE(v_item.quantity, 1);

    v_batch_unit := COALESCE(
      NULLIF(trim(v_menu.stock_unit), ''),
      NULLIF(trim(v_recipe.yield_unit), '')
    );

    IF v_batch_unit IS NULL THEN
      RAISE EXCEPTION
        'Batch menu item % has no usable consumption unit',
        v_menu.id
        USING ERRCODE = 'data_exception';
    END IF;

    /*
     * Convert the amount used by the sale into the recipe's yield unit.
     *
     * Example:
     *   sale uses 250 ml
     *   recipe yields 10 L
     *   250 ml -> 0.25 L
     *   canonical recipe fraction = 0.25 / 10 = 0.025
     */
    v_batch_use_recipe :=
      public.inventory_convert_strict(
        v_batch_use,
        v_batch_unit,
        v_recipe.yield_unit
      );

    PERFORM public.neo_consume_prepared_batch(
      v_recipe.id,
      v_branch,
      v_batch_use_recipe,
      v_recipe.yield_unit,
      _order_item
    );
  END IF;

  /*
   * Direct-stock products remain direct-stock.
   * Recipe and batch products both consume their canonical recipe here.
   */
  IF v_mode = 'direct_stock' THEN
    IF v_menu.stock_item_id IS NULL THEN
      RETURN jsonb_build_object(
        'status','no-stock-item',
        'menu_item',v_menu_name
      );
    END IF;

    v_components := jsonb_build_array(
      jsonb_build_object(
        'item_id', v_menu.stock_item_id,
        'qty',
          public.inventory_round_for_item(
            COALESCE(NULLIF(v_menu.stock_quantity_per_sale,0),1)
              * COALESCE(v_item.quantity,1),
            COALESCE(NULLIF(v_menu.stock_unit,''),'unit'),
            v_menu.stock_item_id
          ),
        'unit', COALESCE(NULLIF(v_menu.stock_unit,''),'unit'),
        'kind','use'
      )
    );

    v_batches := COALESCE(v_item.quantity, 1);

  ELSE
    -- batch_canonical_recipe_consumption
    --
    -- A normal recipe menu item is driven by menu quantity.
    -- A prepared batch item is driven by the actual amount removed
    -- from the prepared container, converted to recipe-yield units.
    v_batches :=
      CASE
        WHEN v_mode = 'batch'
          THEN v_batch_use_recipe / v_recipe.yield_quantity
        ELSE COALESCE(v_item.quantity, 1) / v_recipe.yield_quantity
      END;

    SELECT COALESCE(
             jsonb_agg(
               jsonb_build_object(
                 'item_id', x.stock_item_id,
                 'qty', x.qty,
                 'unit', x.unit,
                 'kind', x.kind
               )
             ),
             '[]'::jsonb
           )
      INTO v_components
      FROM (
        SELECT
          e.stock_item_id,
          e.kind,
          sum(e.quantity) AS qty,
          min(e.unit) AS unit
        FROM public.recipe_expand_to_stock_kinds(
          v_recipe.id,
          v_batches,
          v_branch
        ) e
        GROUP BY e.stock_item_id, e.kind
      ) x;
  END IF;



    -- neo_batch6c_authoritative_components
    --
    -- Use frozen components for compatible standard
    -- recipe snapshots.
    --
    -- Preserve batch, direct-stock and volume paths.

    IF v_mode = 'recipe'

       AND EXISTS (
           SELECT 1

           FROM public.neo_pos_ingredient_snapshots s

           WHERE s.order_item_id = _order_item
             AND s.organization_id = v_org
       )

    THEN

        -- Require a compatible, intact snapshot.

        IF NOT EXISTS (
            SELECT 1

            FROM public.neo_pos_ingredient_snapshots s

            WHERE s.order_item_id = _order_item
              AND s.organization_id = v_org

              AND s.snapshot_version = 2

              AND s.menu_item_id = v_item.menu_item_id

              AND s.station_id
                  IS NOT DISTINCT FROM v_station

              AND s.order_quantity = v_item.quantity

              AND s.selected_modifiers =
                  COALESCE(
                      v_item.selection_modifiers,
                      '[]'::jsonb
                  )

              AND s.ingredient_hash = MD5(
                  s.ingredient_requirements::text
                  || '|'
                  || s.selected_modifiers::text
                  || '|'
                  || s.order_quantity::text
              )

              AND JSONB_TYPEOF(
                  s.ingredient_requirements
              ) = 'array'

              AND JSONB_ARRAY_LENGTH(
                  s.ingredient_requirements
              ) > 0
        )
        THEN
            RAISE EXCEPTION
                'Snapshot integrity failure for order item %',
                _order_item
                USING ERRCODE = '23514';
        END IF;

        -- Load frozen ingredient components.

        SELECT s.ingredient_requirements
        INTO v_components

        FROM public.neo_pos_ingredient_snapshots s

        WHERE s.order_item_id = _order_item
          AND s.organization_id = v_org;

        -- Validate frozen components.

        IF EXISTS (
            SELECT 1

            FROM JSONB_ARRAY_ELEMENTS(v_components) c

            WHERE c->>'schema_version'
                  IS DISTINCT FROM '2'

               OR c->>'item_id' IS NULL

               OR c->>'kind' NOT IN (
                   'use',
                   'waste'
               )

               OR c->>'unit' IS NULL

               OR c->>'location_id'
                  IS DISTINCT FROM v_location::text

               OR c->>'qty' IS NULL

               OR (c->>'qty')::numeric <= 0
        )
        THEN
            RAISE EXCEPTION
                'Snapshot has invalid stock components'
                USING ERRCODE = '23514';
        END IF;

    END IF;



  -- neo_modifier_snapshot_required_v1
  --
  -- An item with active ingredient-changing modifiers
  -- must have a compatible frozen ingredient snapshot.
  --
  -- Never silently fall back to an unmodified recipe.

  IF EXISTS (

      SELECT 1

      FROM JSONB_ARRAY_ELEMENTS(
          COALESCE(
              v_item.selection_modifiers,
              '[]'::jsonb
          )
      ) selected

      JOIN public.neo_modifier_stock_effects e

        ON e.modifier_option_id =
           CASE
             WHEN selected->>'option_id' ~*
               '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN (selected->>'option_id')::uuid
             ELSE NULL
           END

       AND e.organization_id = v_org
       AND e.active IS TRUE

  )

  AND NOT EXISTS (

      SELECT 1

      FROM public.neo_pos_ingredient_snapshots s

      WHERE s.order_item_id = _order_item

        AND s.organization_id = v_org

        AND s.snapshot_version = 2

        AND s.menu_item_id = v_item.menu_item_id

        AND s.station_id
            IS NOT DISTINCT FROM v_station

        AND s.order_quantity = v_item.quantity

        AND s.selected_modifiers =
            COALESCE(
                v_item.selection_modifiers,
                '[]'::jsonb
            )

        AND s.ingredient_hash = MD5(
            s.ingredient_requirements::text
            || '|'
            || s.selected_modifiers::text
            || '|'
            || s.order_quantity::text
        )

  )

  THEN

      RAISE EXCEPTION
          'NEO_MODIFIER_SNAPSHOT_REQUIRED: Item % contains stock-affecting modifiers without a compatible frozen ingredient snapshot',
          _order_item

          USING ERRCODE = '23514';

  END IF;




  -- ==========================================================
  -- neo_frozen_component_integrity_v1
  --
  -- Validate frozen ingredients before existing movement
  -- creation.
  --
  -- A movement identity must represent one aggregated
  -- stock item and one consumption kind.
  -- ==========================================================

  IF v_mode = 'recipe'

     AND EXISTS (
         SELECT 1

         FROM public.neo_pos_ingredient_snapshots s

         WHERE s.order_item_id = _order_item

           AND s.organization_id = v_org

           AND s.snapshot_version = 2
     )

  THEN

      -- The frozen component list must exist.

      IF v_components IS NULL

         OR JSONB_TYPEOF(v_components) <> 'array'

         OR JSONB_ARRAY_LENGTH(v_components) = 0

      THEN

          RAISE EXCEPTION
              'NEO_INVALID_SNAPSHOT: Empty or invalid ingredient plan for item %',
              _order_item

              USING ERRCODE = '23514';

      END IF;


      -- Reject missing quantities, units, stock IDs,
      -- unsupported consumption kinds and locations.

      IF EXISTS (

          SELECT 1

          FROM JSONB_ARRAY_ELEMENTS(v_components) c

          WHERE c->>'schema_version' IS DISTINCT FROM '2'

             OR c->>'item_id' IS NULL

             OR c->>'stock_item_id' IS NULL

             OR c->>'item_id'
                IS DISTINCT FROM c->>'stock_item_id'

             OR c->>'unit' IS NULL

             OR BTRIM(c->>'unit') = ''

             OR c->>'kind' NOT IN (
                 'use',
                 'waste'
             )

             OR c->>'location_id'
                IS DISTINCT FROM v_location::text

             OR c->>'qty' IS NULL

             OR c->>'qty' !~
                '^[0-9]+(\.[0-9]+)?$'

      )

      THEN

          RAISE EXCEPTION
              'NEO_INVALID_SNAPSHOT: Invalid ingredient component for item %',
              _order_item

              USING ERRCODE = '23514';

      END IF;


      -- Reject zero and negative quantities.

      IF EXISTS (

          SELECT 1

          FROM JSONB_ARRAY_ELEMENTS(v_components) c

          WHERE (c->>'qty')::numeric <= 0

      )

      THEN

          RAISE EXCEPTION
              'NEO_INVALID_SNAPSHOT: Ingredient quantity must be positive for item %',
              _order_item

              USING ERRCODE = '23514';

      END IF;


      -- One movement identity must not represent
      -- multiple separately stored components.
      --
      -- USE and WASTE remain separate movement kinds.

      IF EXISTS (

          SELECT 1

          FROM JSONB_ARRAY_ELEMENTS(v_components) c

          GROUP BY
              c->>'item_id',
              c->>'kind'

          HAVING COUNT(*) > 1

      )

      THEN

          RAISE EXCEPTION
              'NEO_DUPLICATE_INGREDIENT: Snapshot contains duplicate stock components for item %',
              _order_item

              USING ERRCODE = '23514';

      END IF;


      -- Prevent cross-organization stock references.

      IF EXISTS (

          SELECT 1

          FROM JSONB_ARRAY_ELEMENTS(v_components) c

          LEFT JOIN public.stock_items si

            ON si.id = CASE

                WHEN c->>'item_id' ~*
                  '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

                THEN (c->>'item_id')::uuid

                ELSE NULL

            END

           AND si.organization_id = v_org

          WHERE si.id IS NULL

      )

      THEN

          RAISE EXCEPTION
              'NEO_INVALID_SNAPSHOT: Ingredient references unavailable stock for item %',
              _order_item

              USING ERRCODE = '23514';

      END IF;


      -- Every component must belong to one frozen
      -- source recipe.

      IF EXISTS (

          SELECT 1

          FROM JSONB_ARRAY_ELEMENTS(v_components) c

          WHERE c->>'recipe_id'
                IS DISTINCT FROM v_recipe.id::text

             OR c->>'recipe_version'
                IS DISTINCT FROM v_recipe.version::text

      )

      THEN

          RAISE EXCEPTION
              'NEO_RECIPE_MISMATCH: Frozen ingredient components have inconsistent recipe identity for item %',
              _order_item

              USING ERRCODE = '23514';

      END IF;

  END IF;


  IF jsonb_array_length(v_components)=0 THEN
    RAISE EXCEPTION 'Configured consumption produced no stock components' USING ERRCODE='23514';
  END IF;
  IF v_station IS NOT NULL THEN
    SELECT s.name
      INTO v_station_name
      FROM public.operational_stations s
     WHERE s.id = v_station;
  END IF;

  SELECT t.ticket_number
    INTO v_ticket_number
    FROM public.station_ticket_items ti
    JOIN public.station_tickets t ON t.id = ti.ticket_id
   WHERE ti.order_item_id = _order_item
   ORDER BY t.created_at DESC
   LIMIT 1;

  SELECT COALESCE(p.full_name, p.email)
    INTO v_actor
    FROM public.profiles p
   WHERE p.id = auth.uid();

  FOR v_comp IN
    SELECT
      (e->>'item_id')::uuid AS item_id,
      (e->>'qty')::numeric AS qty,
      e->>'unit' AS unit,
      COALESCE(e->>'kind','use') AS kind
    FROM jsonb_array_elements(v_components) e
  LOOP
    IF (v_comp.item_id IS NULL OR v_comp.qty IS NULL OR v_comp.qty<=0
       OR v_comp.qty::text IN ('NaN','Infinity','-Infinity') OR nullif(btrim(v_comp.unit),'') IS NULL
       OR v_comp.kind NOT IN ('use','waste')) THEN
      RAISE EXCEPTION 'Stock component requires an item, finite positive quantity, unit and valid kind' USING ERRCODE='22023';
    END IF;
    v_kind := v_comp.kind;

    /*
     * Every component of this sold item leaves the same departmental store
     * selected for its production station.
     */
    v_line_location := v_location;

    SELECT sl.name
      INTO v_store_name
      FROM public.stock_locations sl
     WHERE sl.id = v_line_location;

    SELECT si.*
      INTO v_stock
      FROM public.stock_items si
     WHERE si.id = v_comp.item_id;

    IF (v_stock IS NULL OR v_stock.organization_id IS DISTINCT FROM v_org) THEN
      RAISE EXCEPTION 'Stock component is missing or belongs to a different organization' USING ERRCODE='23514';
    END IF;
    v_note :=
      CASE
        WHEN v_kind = 'waste'
          THEN 'Wastage allowance Ãƒâ€šÃ‚Â· order '
        ELSE 'Sale consumption Ãƒâ€šÃ‚Â· order '
      END
      || COALESCE(v_order_number, v_item.order_id::text)
      || ' Ãƒâ€šÃ‚Â· ' || COALESCE(v_menu_name, 'menu item')
      || ' (' || v_mode || ')';

    IF lower(COALESCE(v_comp.unit,'')) IN (
         'ml','millilitre','millilitres','cl','l','litre','litres'
       )
       AND COALESCE(v_stock.tracking_method,'whole') IN ('volume','both')
       AND COALESCE(v_stock.container_volume_ml,0) > 0 THEN

      v_ml :=
        v_comp.qty *
        CASE lower(v_comp.unit)
          WHEN 'cl' THEN 10
          WHEN 'l' THEN 1000
          WHEN 'litre' THEN 1000
          WHEN 'litres' THEN 1000
          ELSE 1
        END;

      v_volume_result := public.inventory_consume_volume(
        v_comp.item_id,
        v_line_location,
        v_ml,
        v_note,
        CASE WHEN v_kind = 'waste' THEN 'wastage' ELSE 'pour' END,
        'pos_order_item',
        _order_item,
        CASE WHEN v_kind = 'waste' THEN 'pour-waste:' ELSE 'pour:' END
          || _order_item::text || ':' || v_comp.item_id::text
      );

      IF v_volume_result IS NULL
         OR (
             v_volume_result->>'status'
             IN ('poured','already-recorded')
         ) IS NOT TRUE
      THEN
          RAISE EXCEPTION
              'Measured consumption returned invalid evidence'
              USING ERRCODE = '23514';
      END IF;

      IF NOT (v_volume_result ? 'consumed_value') THEN
          RAISE EXCEPTION
              'Measured consumption valuation evidence missing'
              USING ERRCODE = '23514';
      END IF;

      v_volume_cost :=
          (v_volume_result->>'consumed_value')::numeric;

      IF v_volume_cost IS NULL THEN

          v_unverified_volume_lines :=
              v_unverified_volume_lines + 1;

      ELSE

          IF v_volume_cost < 0
             OR v_volume_cost::text
                IN ('NaN','Infinity','-Infinity')
          THEN
              RAISE EXCEPTION
                  'Invalid measured consumption monetary value'
                  USING ERRCODE = '23514';
          END IF;

          v_cost := v_cost + v_volume_cost;

      END IF;

      v_volume_lines := v_volume_lines + 1;

      IF v_kind = 'waste' THEN
        v_waste_lines := v_waste_lines + 1;
      END IF;

      v_lines := v_lines + 1;

      PERFORM public.neo_evaluate_low_stock(
        v_org,
        v_branch,
        v_comp.item_id,
        'consumption',
        _order_item
      );

      CONTINUE;
    END IF;

    v_movement_type :=
      CASE
        WHEN v_kind = 'waste' THEN 'wastage'
        ELSE 'consumption'
      END;

    v_key :=
      CASE
        WHEN v_kind = 'waste' THEN 'waste:'
        ELSE 'consume:'
      END
      || _order_item::text
      || ':'
      || v_comp.item_id::text;

    v_actual_movement := public.inventory_apply_movement(
      v_comp.item_id,
      v_line_location,
      -v_comp.qty,
      v_comp.unit,
      v_movement_type,
      COALESCE(v_stock.average_cost, 0),
      'pos_order_item',
      _order_item,
      v_note,
      v_key,
      NULL,
      NULL
    );

    SELECT abs(m.value)
      INTO STRICT v_actual_value
      FROM public.stock_movements m
     WHERE m.id = v_actual_movement
       AND m.organization_id = v_org
       AND m.stock_item_id = v_comp.item_id
       AND m.location_id = v_line_location
       AND m.reference_type = 'pos_order_item'
       AND m.reference_id = _order_item
       AND m.movement_type = v_movement_type
       AND m.idempotency_key = v_key
       AND m.quantity < 0;

    IF v_actual_value IS NULL
       OR v_actual_value::text IN ('NaN','Infinity','-Infinity')
    THEN
      RAISE EXCEPTION 'Invalid recorded inventory consumption value'
        USING ERRCODE = '23514';
    END IF;

    v_cost := v_cost + v_actual_value;

    v_lines := v_lines + 1;

    IF v_kind = 'waste' THEN
      v_waste_lines := v_waste_lines + 1;
    END IF;

    PERFORM public.neo_evaluate_low_stock(
      v_org,
      v_branch,
      v_comp.item_id,
      'consumption',
      _order_item
    );
  END LOOP;

  INSERT INTO public.inventory_posting_events (
    organization_id,
    branch_id,
    order_id,
    order_item_id,
    recipe_id,
    recipe_version,
    posting_type,
    idempotency_key,
    status,
    cost_snapshot,
    payload,
    finance_posting_status
  )
  VALUES (
    v_org,
    v_branch,
    v_item.order_id,
    _order_item,
    CASE
      WHEN v_mode IN ('recipe','batch') THEN v_recipe.id
      ELSE NULL
    END,
    CASE
      WHEN v_mode IN ('recipe','batch') THEN v_recipe.version
      ELSE NULL
    END,
    'consumption',
    'consume:' || _order_item::text,
    'posted',
    v_cost,
    jsonb_build_object(
      'lines', v_lines,
      'costing', 'actual-movement-and-container-value',
      'valuation_status',
        CASE
          WHEN v_unverified_volume_lines > 0
          THEN 'unverified'
          ELSE 'verified'
        END,
      'unverified_volume_lines', v_unverified_volume_lines,
      'verified_partial_cost', v_cost,
      'consumption_mode', v_mode,
      'components', v_components,
      'batch_operational_quantity',
        CASE WHEN v_mode = 'batch' THEN v_batch_use ELSE NULL END,
      'batch_operational_unit',
        CASE WHEN v_mode = 'batch' THEN v_batch_unit ELSE NULL END,
      'batch_recipe_quantity',
        CASE WHEN v_mode = 'batch' THEN v_batch_use_recipe ELSE NULL END,
      'batch_recipe_unit',
        CASE WHEN v_mode = 'batch' THEN v_recipe.yield_unit ELSE NULL END,
      'inventory_policy',
        CASE
          WHEN v_mode = 'batch'
            THEN 'batch_canonical_recipe_consumption'
          ELSE v_mode
        END,
      'order_number', v_order_number,
      'menu_item', v_menu_name,
      'ticket_number', v_ticket_number,
      'station_name', v_station_name
    ),
    'pending'
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_finance_event_id;

  -- Only newly inserted events enter this financial pathway.
  -- Do not automatically backfill historical events.

  IF v_finance_event_id IS NOT NULL THEN

      BEGIN

          v_finance_result :=
              public.neo_inventory_post_consumption_finance(
                  v_finance_event_id
              );

      EXCEPTION WHEN OTHERS THEN

          GET STACKED DIAGNOSTICS
              v_finance_error = MESSAGE_TEXT,
              v_finance_sqlstate = RETURNED_SQLSTATE;

          UPDATE public.inventory_posting_events
             SET finance_posting_status = 'failed',
                 finance_posting_error = left(
                     v_finance_sqlstate
                     || ': '
                     || v_finance_error,
                     1000
                 ),
                 finance_attempt_count =
                     finance_attempt_count + 1
           WHERE id = v_finance_event_id
             AND organization_id = v_org
             AND finance_posting_status = 'pending';

          v_finance_result := jsonb_build_object(
              'status','failed',
              'event_id',v_finance_event_id,
              'sqlstate',v_finance_sqlstate
          );

      END;

  END IF;

  RETURN jsonb_build_object(
    'status','posted',
    'lines',v_lines,
    'cost',
      CASE
        WHEN v_unverified_volume_lines > 0 THEN NULL
        ELSE v_cost
      END,
    'valuation_status',
      CASE
        WHEN v_unverified_volume_lines > 0
        THEN 'unverified'
        ELSE 'verified'
      END,
    'verified_partial_cost',v_cost,
    'unverified_volume_lines',v_unverified_volume_lines,
    'finance_posting',v_finance_result,
    'finance_event_id',v_finance_event_id,
    'consumption_mode',v_mode,
    'batch_operational_quantity',
      CASE WHEN v_mode = 'batch' THEN v_batch_use ELSE NULL END,
    'batch_operational_unit',
      CASE WHEN v_mode = 'batch' THEN v_batch_unit ELSE NULL END,
    'batch_recipe_quantity',
      CASE WHEN v_mode = 'batch' THEN v_batch_use_recipe ELSE NULL END,
    'batch_recipe_unit',
      CASE WHEN v_mode = 'batch' THEN v_recipe.yield_unit ELSE NULL END
  );
END;
$function$
