import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const org = id(1);
const visible = id(2);
const hidden = id(3);
const publicDish = id(4);
const draftDish = id(5);
const privateDish = id(6);
const deliveryOnly = id(7);

describe("public menu and app identity", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
        SELECT nullif(current_setting('test.uid',true),'')::uuid $$;
      CREATE TABLE public.branches(id uuid, organization_id uuid, active boolean);
      CREATE TABLE public.neo_public_experience(branch_id uuid, organization_id uuid, public_slug text, media jsonb DEFAULT '{}'::jsonb);
      CREATE TABLE public.public_workspaces(branch_id uuid, organization_id uuid, app_key text, published boolean);
      CREATE TABLE public.organization_settings(organization_id uuid, brand jsonb);
      CREATE TABLE public.menu_categories(id uuid, organization_id uuid, name text);
      CREATE TABLE public.menu_items(
        id uuid, organization_id uuid, branch_id uuid, name text, description text DEFAULT NULL,
        base_price numeric DEFAULT 300, tax_rate numeric DEFAULT 0, image_url text, prep_minutes integer DEFAULT 4,
        category_id uuid DEFAULT NULL, availability text DEFAULT 'available', publish_status text,
        active_from date DEFAULT NULL, active_to date DEFAULT NULL, display_order integer DEFAULT 0,
        available_room_service boolean DEFAULT true, available_takeaway boolean DEFAULT true,
        available_delivery boolean DEFAULT true
      );
      CREATE FUNCTION public.neo_platform_tenant_active(uuid) RETURNS boolean LANGUAGE sql AS $$SELECT true$$;
      CREATE FUNCTION public.neo_public_property(_slug text) RETURNS jsonb LANGUAGE sql AS $$
        SELECT jsonb_build_object('branch_id',branch_id,'publicly_listed',public_slug='published')
        FROM public.neo_public_experience WHERE public_slug=_slug $$;
      CREATE FUNCTION public.neo_relationship_property(_key text) RETURNS jsonb LANGUAGE sql AS $$
        SELECT CASE WHEN auth.uid()='${id(8)}' THEN jsonb_build_object('branch_id',_key) END $$;
      INSERT INTO branches VALUES ('${visible}','${org}',true),('${hidden}','${org}',true),('${deliveryOnly}','${org}',true);
      INSERT INTO neo_public_experience(branch_id,organization_id,public_slug)
      VALUES ('${visible}','${org}','published'),('${hidden}','${org}','private');
      INSERT INTO public_workspaces VALUES ('${deliveryOnly}','${org}','delivery',true);
      INSERT INTO organization_settings VALUES ('${org}',
        '{"primary":"#486060","accent":"#ffb41f","logoLight":"https://hotel.example/logo.png","receiptTill":"private","receiptBankAccountNumber":"private"}');
      INSERT INTO menu_items(id,organization_id,branch_id,name,image_url,publish_status)
      VALUES ('${publicDish}','${org}','${visible}','Published','${org}/${id(9)}.webp','published'),
             ('${draftDish}','${org}','${visible}','Draft','${org}/${id(10)}.png','draft'),
             ('${privateDish}','${org}','${hidden}','Private','${org}/${id(11)}.png','published');
    `);
    await db.exec(readFileSync("supabase/migrations/20261210190000_public_app_catalogue_and_brand.sql", "utf8"));
  }, 30_000);
  afterAll(async () => db?.close());

  it("only returns the published item for the matching property and channel", async () => {
    await db.exec("SET ROLE anon");
    const menu = (branch: string, dish: string | null, tenant = org, mode = "pickup") =>
      db.query("SELECT id,image_url FROM public.neo_public_menu_catalogue($1,$2,$3,$4)", [tenant, branch, mode, dish]);
    expect((await menu(visible, publicDish)).rows).toEqual([{ id: publicDish, image_url: org + "/" + id(9) + ".webp" }]);
    expect((await menu(visible, draftDish)).rows).toEqual([]);
    expect((await menu(hidden, null)).rows).toEqual([]);
    expect((await menu(visible, publicDish, id(99))).rows).toEqual([]);
    expect((await menu(deliveryOnly, null, org, "room-service")).rows).toEqual([]);
    await db.exec("RESET ROLE");
  });

  it("projects only brand values and checks relationships for unlisted properties", async () => {
    const brand = async (branch: string) => (await db.query<{ brand: unknown }>(
      "SELECT public.neo_app_property_brand($1) AS brand", [branch],
    )).rows[0]?.brand;
    await db.exec("SET ROLE anon");
    expect(await brand(visible)).toEqual({
      primary: "#486060", accent: "#ffb41f", logo_light: "https://hotel.example/logo.png",
    });
    expect(await brand(hidden)).toBeNull();
    await db.exec("RESET ROLE");
    await db.query("SELECT set_config('test.uid',$1,false)", [id(8)]);
    await db.exec("SET ROLE authenticated");
    expect(await brand(hidden)).toMatchObject({ primary: "#486060" });
    await db.exec("RESET ROLE");
  });
});
