import { parsePublicMenuImagePath, isScopedMenuImage } from "./public-menu-media";
import { guardedRpc } from "./rpc-guard";

const MANAGED_ORIGIN = "https://horizon-prime-os.lovable.app";
const BUCKET = "menu-images";

export async function servePublicMenuImage(request: Request, bindings: Record<string, unknown>): Promise<Response> {
  const url = new URL(request.url);
  const scope = parsePublicMenuImagePath(url.pathname);
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
  if (!scope || url.search) return new Response(null, { status: 404 });
  if (url.origin !== MANAGED_ORIGIN &&
      (bindings["NEO_LOVABLE_BRIDGE_ENABLED"] ?? process.env["NEO_LOVABLE_BRIDGE_ENABLED"]) === "true") {
    return Response.redirect(`${MANAGED_ORIGIN}${url.pathname}`, 307);
  }
  try {
    const { supabase } = await import("@/integrations/supabase/client");
    const { data, error } = await guardedRpc<{ id: string; image_url: string | null }[]>(
      supabase, "neo_public_menu_catalogue", {
        _org: scope.organizationId, _branch: scope.branchId,
        _fulfilment: scope.channel, _item: scope.itemId,
      },
    );
    if (error) return new Response(null, { status: 503 });
    const path = data?.find((row) => row.id === scope.itemId)?.image_url;
    if (!isScopedMenuImage(path, scope.organizationId)) return new Response(null, { status: 404 });
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const signed = await supabaseAdmin.storage.from(BUCKET).createSignedUrl(path, 300);
    if (signed.error || !signed.data?.signedUrl) return new Response(null, { status: 404 });
    return Response.redirect(signed.data.signedUrl, 302);
  } catch {
    return new Response(null, { status: 503 });
  }
}
