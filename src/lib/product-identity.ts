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
      // Lowercase product spelling is used in interface copy and install
      // labels. The supplied vector wordmark remains authoritative artwork.
      name: "enzua",
      shortName: "enzua",
      tagline: "A new era.",
      descriptor: "Enterprise Technology | Hospitality Ecosystem",
      poweredBy: "IMARVO",
      wordmark: "/brand/enzua/v0.9/master/enzua-wordmark-light.svg",
      darkWordmark: "/brand/enzua/v0.9/master/enzua-wordmark-dark.svg",
      fullLockup: "/brand/enzua/v0.9/master/enzua-logo-full-light.svg",
      darkFullLockup: "/brand/enzua/v0.9/master/enzua-logo-full-dark.svg",
      symbol: "/brand/enzua/v0.9/master/enzua-symbol-light.svg",
      darkSymbol: "/brand/enzua/v0.9/master/enzua-symbol-dark.svg",
      // The root route adds the build-id query parameter to every identity
      // link. Keep these paths query-free so cache busting remains one URL.
      favicon: "/brand/enzua/v0.9/icons/favicon.svg",
      faviconIco: "/brand/enzua/v0.9/icons/favicon.ico",
      faviconPng16: "/brand/enzua/v0.9/icons/favicon-16.png",
      faviconPng32: "/brand/enzua/v0.9/icons/favicon-32.png",
      faviconPng48: "/brand/enzua/v0.9/icons/favicon-48.png",
      touchIcon: "/brand/enzua/v0.9/icons/apple-touch-icon.png",
      appIcon192: "/brand/enzua/v0.9/icons/enzua-app-icon-light-192.png",
      appIcon512: "/brand/enzua/v0.9/icons/enzua-app-icon-light-512.png",
      maskableIcon192: "/brand/enzua/v0.9/icons/enzua-maskable-light-192.png",
      maskableIcon512: "/brand/enzua/v0.9/icons/enzua-maskable-light-512.png",
      manifest: "/enzua.webmanifest",
      themeColor: "#FFF8E7",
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
