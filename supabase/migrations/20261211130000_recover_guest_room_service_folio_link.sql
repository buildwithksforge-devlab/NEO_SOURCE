BEGIN;

DO $migration$
DECLARE
  definition text := pg_get_functiondef(to_regprocedure('public.neo_guest_place_room_service(uuid,text)'));
  saved_charge text := $anchor$'folio_line_id', NULL,$anchor$;
  return_saved text := $anchor$IF _q IS NOT NULL THEN RETURN _q; END IF;$anchor$;
BEGIN
  IF definition IS NULL THEN
    RAISE EXCEPTION 'The existing Guest room-service command is required';
  END IF;

  IF strpos(definition, 'guest_room_service_replay_folio_v1') > 0 THEN RETURN; END IF;
  IF length(definition) - length(replace(definition, saved_charge, '')) <> length(saved_charge)
     OR length(definition) - length(replace(definition, return_saved, '')) <> length(return_saved) THEN
    RAISE EXCEPTION 'The room-service replay differs from the reviewed command';
  END IF;

  definition := replace(definition, saved_charge, $change$'folio_line_id', (
        -- guest_room_service_replay_folio_v1
        SELECT fl.id
          FROM public.pos_orders pos
          JOIN public.folio_lines fl ON fl.folio_id = pos.folio_id
           AND fl.organization_id = pos.organization_id AND fl.branch_id = pos.branch_id
           AND fl.source_record_uuid = pos.id AND fl.source_module = 'pos_order'
           AND fl.idempotency_key = 'guest_room_service:' || pos.id::text
         WHERE d.payment_method = 'room-charge' AND pos.id = d.pos_order_id
           AND pos.organization_id = c2.organization_id AND pos.branch_id = c2.branch_id
           AND pos.customer_id = owner.id AND d.branch_id = c2.branch_id
      ),$change$);
  definition := replace(definition, return_saved, $change$IF _q IS NOT NULL THEN
      IF (_q->>'charged_to_room')::boolean AND _q->>'folio_line_id' IS NULL THEN
        RAISE EXCEPTION 'The saved order has no matching room-bill charge. Ask the property to review it.';
      END IF;
      RETURN _q;
    END IF;$change$);
  EXECUTE definition;
END;
$migration$;

COMMIT;
