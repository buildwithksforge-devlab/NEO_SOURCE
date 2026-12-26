import { cn } from "@/lib/utils";
import { productIdentity } from "@/lib/product-identity";

export type BrandLogoVariant = "full" | "wordmark" | "symbol" | "micro";
export type BrandLogoSurface = "auto" | "light" | "dark" | "mono-black" | "mono-white";

const enzuaAssets = {
  full: {
    light: "/brand/enzua/v0.9/master/enzua-logo-full-light.svg",
    dark: "/brand/enzua/v0.9/master/enzua-logo-full-dark.svg",
    "mono-black": "/brand/enzua/v0.9/master/enzua-logo-full-mono-black.svg",
    "mono-white": "/brand/enzua/v0.9/master/enzua-logo-full-mono-white.svg",
  },
  wordmark: {
    light: "/brand/enzua/v0.9/master/enzua-wordmark-light.svg",
    dark: "/brand/enzua/v0.9/master/enzua-wordmark-dark.svg",
    "mono-black": "/brand/enzua/v0.9/master/enzua-wordmark-mono-black.svg",
    "mono-white": "/brand/enzua/v0.9/master/enzua-wordmark-mono-white.svg",
  },
  symbol: {
    light: "/brand/enzua/v0.9/master/enzua-symbol-light.svg",
    dark: "/brand/enzua/v0.9/master/enzua-symbol-dark.svg",
    "mono-black": "/brand/enzua/v0.9/master/enzua-symbol-mono-black.svg",
    "mono-white": "/brand/enzua/v0.9/master/enzua-symbol-mono-white.svg",
  },
  micro: {
    light: "/brand/enzua/v0.9/icons/favicon.svg",
    dark: "/brand/enzua/v0.9/icons/favicon.svg",
    "mono-black": "/brand/enzua/v0.9/icons/favicon.svg",
    "mono-white": "/brand/enzua/v0.9/icons/favicon.svg",
  },
} as const;

const enzuaUnionUAssets = {
  light: "/brand/enzua/v0.9/master/enzua-union-u-wordmark.svg",
  dark: "/brand/enzua/v0.9/master/enzua-union-u-wordmark.svg",
  "mono-black": "/brand/enzua/v0.9/master/enzua-union-u-mono-black.svg",
  "mono-white": "/brand/enzua/v0.9/master/enzua-union-u-mono-white.svg",
} as const;

function EnzuaUnionULetter({ surface }: { surface: BrandLogoSurface }) {
  if (surface === "auto") {
    return (
      <span className="enzua-union-u-auto" aria-hidden>
        <img src={enzuaUnionUAssets.light} alt="" className="enzua-union-u-auto__light" draggable={false} />
        <img src={enzuaUnionUAssets.dark} alt="" className="enzua-union-u-auto__dark" draggable={false} />
      </span>
    );
  }

  return <img src={enzuaUnionUAssets[surface]} alt="" aria-hidden className="enzua-lower-wordmark__union-u" draggable={false} />;
}

/**
 * Shared platform identity renderer. Enzua paths point to the supplied v0.9
 * package verbatim; the component never redraws, recolours, or stretches art.
 * `auto` follows the app's resolved light/dark theme, while explicit surfaces
 * are available for local dark panels inside a light application.
 */
export function BrandLogo({
  variant = "wordmark",
  surface = "auto",
  className,
  decorative = false,
  alt = productIdentity.name,
}: {
  variant?: BrandLogoVariant;
  surface?: BrandLogoSurface;
  className?: string;
  decorative?: boolean;
  alt?: string;
}) {
  if (productIdentity.brand === "neo") {
    const src = variant === "symbol" || variant === "micro" ? productIdentity.symbol : productIdentity.wordmark;
    return <img src={src} alt={decorative ? "" : alt} aria-hidden={decorative || undefined} className={cn("w-auto object-contain", className)} draggable={false} />;
  }

  // Keep the founder's lowercase UI treatment, but render the distinctive U
  // from the supplied Union U vector. Do not substitute an ordinary typed u.
  if (variant === "wordmark") {
    const mono = surface === "mono-black" || surface === "mono-white";
    return (
      <span
        className={cn(
          "enzua-lower-wordmark",
          surface === "dark" && "enzua-lower-wordmark--inverse",
          surface === "light" && "enzua-lower-wordmark--light",
          surface === "mono-white" && "enzua-lower-wordmark--white",
          surface === "mono-black" && "enzua-lower-wordmark--black",
          className,
        )}
        role={decorative ? undefined : "img"}
        aria-label={decorative ? undefined : alt}
        aria-hidden={decorative || undefined}
        data-monochrome={mono || undefined}
      >
        <span>enz</span><EnzuaUnionULetter surface={surface} /><span>a</span>
      </span>
    );
  }

  const assets = enzuaAssets[variant];
  if (surface !== "auto") {
    return <img src={assets[surface]} alt={decorative ? "" : alt} aria-hidden={decorative || undefined} className={cn("w-auto object-contain", className)} draggable={false} />;
  }

  return (
    <span className="enzua-logo-auto" role={decorative ? undefined : "img"} aria-label={decorative ? undefined : alt}>
      <img src={assets.light} alt="" aria-hidden className={cn("enzua-logo-auto__light w-auto object-contain", className)} draggable={false} />
      <img src={assets.dark} alt="" aria-hidden className={cn("enzua-logo-auto__dark w-auto object-contain", className)} draggable={false} />
    </span>
  );
}

