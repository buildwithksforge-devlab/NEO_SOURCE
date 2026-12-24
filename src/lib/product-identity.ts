/**
 * Product identity is selected at build time so two deployments can share this
 * code and the same operational backend while keeping their public identities
 * separate. Existing NEØ deployments remain the default until a dedicated
 * Enzua deployment is provisioned.
 */
export type ProductBrand = "neo" | "enzua";

export function resolveProductBrand(value: unknown): ProductBrand {
  return value === "enzua" ? "enzua" : "neo";
}

export const PRODUCT_BRAND: ProductBrand = resolveProductBrand(import.meta.env["VITE_PRODUCT_BRAND"]);

export const productIdentity = PRODUCT_BRAND === "enzua"
  ? {
      brand: "enzua" as const,
      name: "Enzua",
      shortName: "Enzua",
      tagline: "A new era.",
      descriptor: "Enterprise Technology | Hospitality Ecosystem",
      poweredBy: "IMARVO",
      wordmark: "/enzua-wordmark.svg",
      symbol: "/enzua-symbol.svg",
      favicon: "/enzua-symbol.svg",
      touchIcon: "/enzua-touch-icon.png",
      manifest: "/enzua.webmanifest",
      themeColor: "#FBF5E8",
    }
  : {
      brand: "neo" as const,
      name: "NEØ",
      shortName: "NEØ",
      tagline: "One System. Endless Solutions.",
      descriptor: "Next-Generation Enterprise Operations",
      poweredBy: "NEØ",
      wordmark: "/neo-wordmark.png",
      symbol: "/neo-splash-mark.png",
      favicon: "/favicon.svg",
      touchIcon: "/apple-touch-icon.png",
      manifest: "/site.webmanifest",
      themeColor: "#0B0D0F",
    };

export function isEnzuaBrand(): boolean {
  return PRODUCT_BRAND === "enzua";
}
