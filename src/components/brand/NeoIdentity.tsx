import { cn } from "@/lib/utils";
import neoSymbolSrc from "@/assets/neo-symbol.png";
import { productIdentity } from "@/lib/product-identity";
import { BrandLogo, type BrandLogoSurface } from "@/components/brand/BrandLogo";

/**
 * NEØ canonical brand assets.
 *
 * The logo and the standalone Ø are the supplied, approved artwork — they are
 * never redrawn in code. Everything here simply places those two files.
 *
 * - `NeoSymbol`  — standalone Ø mark (app icon, favicon, compact use)
 * - `NeoWordmark`— full NEØ logo
 * - `NeoLockup`  — logo + "NEXT-GENERATION ENTERPRISE OPERATIONS" + tagline
 */

export const NEO_WORDMARK_SRC = productIdentity.wordmark;
export const NEO_WORDMARK_LIGHT_SRC = productIdentity.brand === "enzua"
  ? productIdentity.wordmark
  : productIdentity.wordmark;
export const NEO_SYMBOL_SRC = productIdentity.brand === "neo" ? neoSymbolSrc : productIdentity.symbol;

export function NeoSymbol({
  className,
  animate = false,
  title = productIdentity.name,
  surface = "auto",
  decorative = false,
}: {
  className?: string;
  animate?: boolean;
  title?: string;
  surface?: BrandLogoSurface;
  decorative?: boolean;
}) {
  if (productIdentity.brand === "enzua") {
    return (
      <BrandLogo
        variant="symbol"
        surface={surface}
        alt={title}
        decorative={decorative}
        className={cn("size-12 object-contain", animate && "neo-seq-ring", className)}
      />
    );
  }
  return (
    <img
      src={NEO_SYMBOL_SRC}
      alt={title}
      className={cn("size-12 object-contain", animate && "neo-seq-ring", className)}
      draggable={false}
    />
  );
}

export function NeoWordmark({
  className,
  animate = false,
  surface = "auto",
}: {
  className?: string;
  animate?: boolean;
  surface?: BrandLogoSurface;
}) {
  if (productIdentity.brand === "enzua") {
    return (
      <BrandLogo
        variant="wordmark"
        surface={surface}
        className={cn("h-[1em] w-auto object-contain", animate && "neo-seq-letters", className)}
      />
    );
  }
  return (
    <img
      src={NEO_WORDMARK_LIGHT_SRC}
      alt={productIdentity.name}
      className={cn("h-[1em] w-auto object-contain", animate && "neo-seq-letters", className)}
      draggable={false}
    />
  );
}

export function NeoLockup({
  className,
  animate = false,
  size = "lg",
  surface = "auto",
}: {
  className?: string;
  animate?: boolean;
  size?: "sm" | "lg";
  surface?: BrandLogoSurface;
}) {
  if (productIdentity.brand === "enzua") {
    return (
      <div className={cn("flex flex-col items-center text-center", animate && "neo-seq-letters", className)}>
        <BrandLogo
          variant="symbol"
          surface={surface}
          className={cn("h-24 w-auto max-w-full object-contain", size === "sm" && "h-14")}
        />
        <BrandLogo variant="wordmark" surface={surface} className={cn("mt-2 text-5xl sm:text-6xl", size === "sm" && "text-3xl")} />
        <p className={cn("mt-2 text-xs font-semibold tracking-[0.22em]", surface === "dark" || surface === "mono-white" ? "text-[#FFF8E7]" : "text-[#000000]")}>A new era.</p>
      </div>
    );
  }
  return (
    <div className={cn("flex flex-col items-center text-center", className)}>
      <div className="relative">
        <div
          aria-hidden
          className={cn(
            "absolute -inset-10 rounded-full blur-3xl",
            animate ? "neo-seq-glow" : "opacity-40",
          )}
          style={{ background: "radial-gradient(circle, rgba(24,196,200,0.55) 0%, transparent 70%)" }}
        />
        <NeoWordmark
          animate={animate}
          className={cn("relative", size === "lg" ? "h-24 sm:h-28" : "h-14")}
        />
      </div>

      <p
        className={cn(
          "mt-6 text-[0.6rem] font-medium uppercase tracking-[0.32em] text-neo-mist/85 sm:text-[0.72rem]",
          animate && "neo-seq-line1",
        )}
      >
        {productIdentity.descriptor}
      </p>

      <div className={cn("mt-4 flex items-center gap-3", animate && "neo-seq-line2")}>
        <span className="h-px w-8 bg-gradient-to-r from-transparent to-neo-gold/70" />
        <p className="text-[0.58rem] uppercase tracking-[0.28em] text-neo-gold sm:text-[0.68rem]">
          {productIdentity.tagline}
        </p>
        <span className="h-px w-8 bg-gradient-to-l from-transparent to-neo-gold/70" />
      </div>
    </div>
  );
}

/**
 * Platform signature: "Powered by" + the platform wordmark (never the glyph
 * alone). The wordmark sits directly on the footer background — no chip or
 * rectangle — with a subtle dark drop shadow so the light artwork stays
 * legible on light surfaces.
 */
export function PoweredByNeoSignature({
  className,
  height = "h-4",
}: {
  className?: string;
  height?: string;
}) {
  return (
    <span className={cn("inline-flex flex-wrap items-center gap-x-2 gap-y-1", className)}>
      <span className={cn(
        "text-[0.62rem] uppercase tracking-[0.22em] text-muted-foreground",
        productIdentity.brand === "enzua" && "font-semibold text-[#000000]",
      )}>
        Powered by
      </span>
      {productIdentity.brand === "enzua" ? (
        <span className="inline-flex shrink-0 items-center rounded-md bg-white px-2 py-1">
          <img src="/imarvo-wordmark.svg" alt={productIdentity.poweredBy} className={cn("w-auto object-contain brightness-0", height)} draggable={false} />
        </span>
      ) : (
        <img
          src={NEO_WORDMARK_SRC}
          alt={productIdentity.poweredBy}
          className={cn("w-auto shrink-0 object-contain", height)}
          style={{ filter: "drop-shadow(0 1px 1.5px rgba(2,10,28,0.55)) drop-shadow(0 0 1px rgba(2,10,28,0.35))" }}
          draggable={false}
        />
      )}
    </span>
  );
}


export const CREATOR_URL =
  "https://www.instagram.com/aidataandmarketingwithwambui?igsh=MThybzBzenhmNzgzdg%3D%3D&utm_source=qr";

