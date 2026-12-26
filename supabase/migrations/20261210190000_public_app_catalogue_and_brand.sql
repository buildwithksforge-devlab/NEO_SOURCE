BEGIN;

-- A display-only projection. The stock overlay and the checkout guard still
-- use the department stock engine. An item filter lets the media endpoint
-- check one published item without calculating stock for the whole menu.
CREATE OR REPLACE FUNCTION public.neo_public_menu_catalogue(
  _org uuid, _branch uuid, _fulfilment text, _item uuid DEFAULT NULL
)
RETURNS TABLE(
  id uuid,name text,description text,base_price numeric,tax_rate numeric,image_url text,
  prep_minutes integer,category_id uuid,category_name text,availability text,branch_id uuid
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp
AS $catalogue$
  WITH property AS MATERIALIZED (
    SELECT b.id,b.organization_id
    FROM public.branches b
    WHERE b.id=_branch AND b.organization_id=_org AND b.active IS TRUE
      AND public.neo_platform_tenant_active(b.organization_id)
      AND _fulfilment IN ('delivery','pickup','room-service')
      AND (
        EXISTS (
          SELECT 1 FROM public.neo_public_experience e
          CROSS JOIN LATERAL (SELECT public.neo_public_property(e.public_slug) AS p) publication
          WHERE e.branch_id=b.id AND e.organization_id=b.organization_id
            AND publication.p->>'branch_id'=b.id::text
            AND publication.p->>'publicly_listed'='true'
            AND publication.p#>>'{doors,stay_dine}' IS DISTINCT FROM 'false'
        ) OR (_fulfilment<>'room-service' AND EXISTS (
          SELECT 1 FROM public.public_workspaces w
          WHERE w.branch_id=b.id AND w.organization_id=b.organization_id
            AND w.app_key='delivery' AND w.published IS TRUE
        ))
      )
  )
  SELECT m.id,m.name,m.description,m.base_price,m.tax_rate,m.image_url,
    m.prep_minutes,m.category_id,c.name,m.availability,m.branch_id
  FROM property p JOIN public.menu_items m
    ON m.organization_id=p.organization_id AND (m.branch_id IS NULL OR m.branch_id=p.id)
  LEFT JOIN public.menu_categories c ON c.id=m.category_id AND c.organization_id=p.organization_id
  WHERE (_item IS NULL OR m.id=_item)
    AND m.publish_status='published' AND m.availability IN ('available','out-of-stock')
    AND (m.active_from IS NULL OR m.active_from<=current_date)
    AND (m.active_to IS NULL OR m.active_to>=current_date)
    AND CASE _fulfilment
      WHEN 'room-service' THEN m.available_room_service
      WHEN 'pickup' THEN m.available_takeaway
      WHEN 'delivery' THEN m.available_delivery
    END
  ORDER BY c.name NULLS LAST,m.display_order,m.name,m.id;
$catalogue$;

-- Read only the identity values suitable for an app. The staff settings also
-- carry banking and receipt configuration and must never be returned whole.
CREATE OR REPLACE FUNCTION public.neo_app_property_brand(_branch uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp
AS $brand$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'primary', s.brand->>'primary',
    'accent', s.brand->>'accent',
    'surface', s.brand->>'background',
    'ink', s.brand->>'foreground',
    'body_font', CASE s.brand->>'fontKey' WHEN 'jakarta' THEN 'plus-jakarta' ELSE s.brand->>'fontKey' END,
    'theme', CASE WHEN s.brand->>'theme' IN ('light','dark') THEN s.brand->>'theme' END,
    'logo_light', CASE WHEN s.brand->>'logoLight' ~* '^(https://|data:image/(png|jpeg|webp);base64,)'
      AND length(s.brand->>'logoLight') <= 400000 THEN s.brand->>'logoLight' END,
    'logo_dark', CASE WHEN s.brand->>'logoDark' ~* '^(https://|data:image/(png|jpeg|webp);base64,)'
      AND length(s.brand->>'logoDark') <= 400000 THEN s.brand->>'logoDark' END
  ))
  FROM public.branches b
  JOIN public.organization_settings s ON s.organization_id=b.organization_id
  WHERE b.id=_branch AND b.active IS TRUE AND public.neo_platform_tenant_active(b.organization_id)
    AND (
      EXISTS (
        SELECT 1 FROM public.neo_public_experience e
        CROSS JOIN LATERAL (SELECT public.neo_public_property(e.public_slug) AS p) published
        WHERE e.branch_id=b.id AND e.organization_id=b.organization_id
          AND published.p->>'branch_id'=b.id::text AND published.p->>'publicly_listed'='true'
      ) OR EXISTS (
        SELECT 1 FROM public.public_workspaces w
        WHERE w.branch_id=b.id AND w.organization_id=b.organization_id
          AND w.app_key='delivery' AND w.published IS TRUE
      ) OR (
        auth.uid() IS NOT NULL
        AND public.neo_relationship_property(b.id::text)->>'branch_id'=b.id::text
      )
    );
$brand$;

REVOKE ALL ON FUNCTION public.neo_public_menu_catalogue(uuid,uuid,text,uuid),
  public.neo_app_property_brand(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.neo_public_menu_catalogue(uuid,uuid,text,uuid),
  public.neo_app_property_brand(uuid) TO anon,authenticated;

-- The published Mawimbi logo pointed to the hotel's home page. Replace that
-- exact stale value with the verified logo from the same official site.
UPDATE public.neo_public_experience
SET media=jsonb_set(media,'{logo_url}',to_jsonb(
  'https://mawimbijikohotel.com/__l5e/assets-v1/3cf4d25d-33b2-4940-827a-56cd5181d226/logo-dark-header.png'::text
))
WHERE public_slug='mawimbi-jiko-hotel-and-restaurant-taveta'
  AND media->>'logo_url' IN ('https://mawimbijikohotel.com','https://mawimbijikohotel.com/');

NOTIFY pgrst,'reload schema';
COMMIT;
