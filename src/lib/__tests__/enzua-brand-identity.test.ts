import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PRODUCT_BRAND, productIdentity } from "@/lib/product-identity";

const read = (path: string) => readFileSync(path, "utf8");

describe("Enzua Horizon U preview identity", () => {
  it("selects the lowercase product label and versioned supplied icon assets", () => {
    if (PRODUCT_BRAND !== "enzua") return;
    expect(productIdentity.name).toBe("enzua");
    expect(productIdentity.shortName).toBe("enzua");
    expect(productIdentity.favicon).toBe("/brand/enzua/v0.9/icons/favicon.svg?v=20261226-union-u");
    expect(productIdentity.appIcon192).toBe("/brand/enzua/v0.9/icons/enzua-app-icon-light-192.png?v=20261226-union-u");
  });

  it("uses the exact supplied Horizon symbol in the shared launch and UI logo component", () => {
    const symbol = "public/brand/enzua/v0.9/master/enzua-symbol-light.svg";
    const darkSymbol = "public/brand/enzua/v0.9/master/enzua-symbol-dark.svg";
    expect(read(symbol)).toContain("Enzua symbol");
    expect(read(darkSymbol)).toContain("Enzua symbol");
    expect(read("src/components/brand/BrandLogo.tsx")).toContain("enzua-symbol-light.svg");
    expect(read("src/components/brand/BrandLogo.tsx")).toContain("enzua-symbol-dark.svg");
    expect(read("src/lib/launch-splash.ts")).toContain("${productIdentity.symbol}");
  });

  it("uses the supplied custom Union U in the lowercase wordmark and launch lockup", () => {
    const unionU = "public/brand/enzua/v0.9/master/enzua-union-u-wordmark.svg";
    expect(read(unionU)).toContain("Enzua union-u");
    expect(read("src/components/brand/BrandLogo.tsx")).toContain("enzua-union-u-wordmark.svg");
    expect(read("src/components/brand/BrandLogo.tsx")).toContain("EnzuaUnionULetter");
    expect(read("src/lib/launch-splash.ts")).toContain("enzua-union-u-wordmark.svg");
    expect(read("src/lib/launch-splash.ts")).not.toContain('<span class="neo-launch__u">u</span>');
  });

  it("keeps the approved palette and real favicon/PWA icon sizes in sync", () => {
    const css = read("src/styles.css");
    const manifest = JSON.parse(read("public/enzua.webmanifest")) as {
      name: string;
      short_name: string;
      icons: Array<{ src: string; sizes: string; purpose: string }>;
    };
    expect(css).toContain("--enzua-teal: #073F40");
    expect(css).toContain("--enzua-red: #E32636");
    expect(css).toContain("--enzua-cream: #FFF8E7");
    expect(manifest.name).toContain("enzua");
    expect(manifest.short_name).toBe("enzua");
    expect(manifest.icons.map(({ sizes }) => sizes)).toContain("192x192");
    expect(manifest.icons.map(({ sizes }) => sizes)).toContain("512x512");
    for (const icon of manifest.icons) {
      expect(icon.src.startsWith("/brand/enzua/v0.9/icons/")).toBe(true);
    }
  });
});
