import { describe, expect, it } from "vitest";
import { PRODUCT_BRAND, productIdentity, resolveProductBrand } from "../product-identity";

describe("deployment product identity", () => {
  it("keeps the legacy identity unless a deployment explicitly opts into Enzua", () => {
    expect(resolveProductBrand(undefined)).toBe("neo");
    expect(resolveProductBrand("neo")).toBe("neo");
    expect(resolveProductBrand("unknown")).toBe("neo");
    expect(resolveProductBrand("enzua")).toBe("enzua");
  });

  it("maps the current build to one internally consistent identity", () => {
    if (PRODUCT_BRAND === "enzua") {
      expect(productIdentity).toMatchObject({
        name: "enzua",
        poweredBy: "IMARVO",
        wordmark: "/brand/enzua/v0.9/master/enzua-wordmark-light.svg",
        symbol: "/brand/enzua/v0.9/master/enzua-symbol-light.svg",
        touchIcon: "/brand/enzua/v0.9/icons/apple-touch-icon.png",
        manifest: "/enzua.webmanifest",
      });
    } else {
      expect(productIdentity).toMatchObject({
        name: "NEØ",
        poweredBy: "NEØ",
        wordmark: "/neo-wordmark.png",
        touchIcon: "/apple-touch-icon.png",
        manifest: "/site.webmanifest",
      });
    }
  });
});
