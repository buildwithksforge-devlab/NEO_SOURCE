import { beforeEach, describe, expect, it, vi } from "vitest";
import { publicMenuImageUrl } from "@/lib/public-menu-media";
import { servePublicMenuImage } from "@/lib/public-menu-media.server";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), sign: vi.fn() }));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: mocks.rpc }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { storage: { from: (bucket: string) => {
    expect(bucket).toBe("menu-images");
    return { createSignedUrl: mocks.sign };
  } } },
}));

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const org = id(1), branch = id(2), item = id(3);
const stored = org + "/" + id(4) + ".webp";
const imagePath = publicMenuImageUrl(stored, org, branch, "pickup", item);
const request = (suffix = "") => new Request("https://horizon-prime-os.lovable.app" + imagePath + suffix);

describe("public menu photo delivery", () => {
  beforeEach(() => {
    mocks.rpc.mockReset();
    mocks.sign.mockReset();
  });

  it("uses the fixed managed hostname from the Worker", async () => {
    const reply = await servePublicMenuImage(new Request("https://neo.example" + imagePath), {
      NEO_LOVABLE_BRIDGE_ENABLED: "true",
    });
    expect(reply.status).toBe(307);
    expect(reply.headers.get("location")).toBe(request().url);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("signs a published photo from the exact tenant, branch, channel and item", async () => {
    mocks.rpc.mockResolvedValue({ data: [{ id: item, image_url: stored }], error: null });
    mocks.sign.mockResolvedValue({ data: { signedUrl: "https://storage.example/signed" }, error: null });
    expect((await servePublicMenuImage(request(), {})).headers.get("location")).toBe("https://storage.example/signed");
    expect(mocks.rpc.mock.calls[0]?.slice(1)).toEqual(["neo_public_menu_catalogue", {
      _org: org, _branch: branch, _fulfilment: "pickup", _item: item,
    }]);
    expect(mocks.sign).toHaveBeenCalledExactlyOnceWith(stored, 300);
  });

  it("does not sign a missing, cross-tenant or caller-supplied object", async () => {
    expect((await servePublicMenuImage(request("?object=" + stored), {})).status).toBe(404);
    mocks.rpc.mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: [{ id: item, image_url: id(99) + "/" + id(4) + ".webp" }], error: null });
    expect((await servePublicMenuImage(request(), {})).status).toBe(404);
    expect((await servePublicMenuImage(request(), {})).status).toBe(404);
    expect(mocks.sign).not.toHaveBeenCalled();
  });
});
