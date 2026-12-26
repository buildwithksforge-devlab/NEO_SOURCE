import { productIdentity } from "./product-identity";

const LEGACY_HOST = "neo-preview.neo-hospitality.workers.dev";
const configuredBrandHost = (() => {
  const configured = (import.meta.env["VITE_PUBLIC_SITE_URL"] ?? "").trim();
  if (productIdentity.brand !== "enzua" || !configured) return null;
  try {
    const url = new URL(configured);
    return url.protocol === "https:" && !url.username && !url.password ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
})();

/** Current public origin's exact host, with the existing Worker retained as
 * the legacy default. Enzua builds fail closed until their HTTPS origin is set. */
export const PUBLIC_APP_HOST = productIdentity.brand === "enzua"
  ? configuredBrandHost ?? "enzua.invalid"
  : LEGACY_HOST;
export const NEO_PREVIEW_HOST = PUBLIC_APP_HOST;
export const PUBLIC_SIGNUP_PATH = "/api/public/signup";
export const SIGNUP_READINESS_PATH = "/api/public/signup-readiness";
