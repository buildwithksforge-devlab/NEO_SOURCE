import {AppInstallButton} from '@/components/app/AppInstallation';
import type { ReactNode } from "react";
import { ExternalLink, Instagram } from "lucide-react";
import { CREATOR_URL, NeoLockup, NeoSymbol, PoweredByNeoSignature } from "@/components/brand/NeoIdentity";
import { cn } from "@/lib/utils";
import { productIdentity } from "@/lib/product-identity";

function CreatorCredit({ className }: { className?: string }) {
  return (
    <a
      href={CREATOR_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Built by AI, Data and Marketing by Wambui — opens Instagram in a new tab"
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-neo-steel transition-colors hover:text-neo-turquoise focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neo-turquoise",
        productIdentity.brand === "enzua" && "text-[#FFF8E7]/85 hover:text-[#FFF8E7] focus-visible:outline-[#E32636]",
        className,
      )}
    >
      <Instagram className="size-3.5" aria-hidden />
      <span>
        Built by <span className={productIdentity.brand === "enzua" ? "text-[#FFF8E7]" : "text-neo-turquoise/85"}>AI, Data &amp; Marketing by Wambui</span>
      </span>
      <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

const brandBackground = {
  backgroundColor: productIdentity.brand === "enzua" ? "#141414" : "#020a1c",
  backgroundImage: productIdentity.brand === "enzua"
    ? "radial-gradient(ellipse 80% 60% at 50% 12%, rgba(7,63,64,0.32), transparent 70%), radial-gradient(ellipse 60% 50% at 100% 100%, rgba(227,38,54,0.12), transparent 72%), linear-gradient(180deg, #292929 0%, #141414 100%)"
    : "radial-gradient(ellipse 80% 60% at 50% 12%, rgba(24,196,200,0.16), transparent 70%), linear-gradient(180deg, #020a1c 0%, #07142d 100%)",
};

/** Left (desktop) / top (mobile) panel for the selected product identity. */
function BrandPanel({ compact = false }: { compact?: boolean }) {
  return (
    <div
      className={cn(
        "relative flex h-full flex-col items-center justify-center overflow-hidden lg:min-h-screen",
        compact ? "px-6 pb-16 pt-10" : "px-10 py-14",
      )}
      style={brandBackground}
    >
      <NeoSymbol
        aria-hidden
        surface="dark"
        className={cn(
          "pointer-events-none absolute -right-16 top-1/2 size-[520px] -translate-y-1/2",
          productIdentity.brand === "enzua" ? "opacity-[0.055]" : "opacity-[0.035]",
        )}
      />
      {compact ? (
        <>
          <NeoSymbol animate surface="dark" className="size-14" />
          <NeoLockup animate size="sm" surface="dark" className="mt-4" />
        </>
      ) : (
        <>
          <NeoLockup animate surface="dark" className={cn("relative", productIdentity.brand === "enzua" && "scale-[1.08]")} />
          <CreatorCredit className="absolute bottom-6" />
        </>
      )}
    </div>
  );
}

/**
 * Product authentication shell.
 * Desktop: 48% brand / 52% authentication. Phone: vertical brand band with a
 * floating white panel beneath it.
 */
export function AuthLayout({
  title,
  subtitle,
  children,
  footer,
  header,
  wide = false,
}: {
  title?: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  header?: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className="min-h-dvh w-full overflow-x-hidden bg-neo-midnight lg:grid lg:min-h-screen lg:grid-cols-[48fr_52fr]">
      <div className="hidden lg:block lg:h-screen">
        <BrandPanel />
      </div>
      <div className="lg:hidden">
        <BrandPanel compact />
      </div>

      {/* The form sits on a soft tinted field rather than flat white, so the
          card carrying it reads as a real object with an edge and a shadow. */}
      <div className={cn("relative -mt-8 flex flex-1 flex-col items-center rounded-t-[28px] px-4 pb-[max(2rem,env(safe-area-inset-bottom))] pt-8 shadow-[0_-18px_40px_-24px_rgba(2,10,28,0.6)] sm:px-6 lg:mt-0 lg:justify-center lg:rounded-none lg:px-10 lg:py-12 lg:shadow-none", productIdentity.brand === "enzua" ? "bg-[#FFF8E7]" : "bg-[#eef2f8]")}>
        <div className={cn("w-full", wide ? "max-w-[780px]" : "max-w-[520px]")}>
          <div className="rounded-3xl border border-neo-mist bg-neo-white p-6 shadow-[0_28px_60px_-32px_rgba(2,10,28,0.45)] sm:p-8">
            {header}
            {title ? (
              <h1 className="font-display text-[1.75rem] leading-tight tracking-tight text-neo-midnight sm:text-[2.1rem]">
                {title}
              </h1>
            ) : null}
            {subtitle ? (
              <p className="mt-2.5 text-[0.9375rem] leading-relaxed text-neo-steel">{subtitle}</p>
            ) : null}
            <div className="mt-7 text-neo-midnight">{children}</div>
            <div className="mt-5 flex flex-wrap justify-center"><AppInstallButton/></div>
            {footer ? (
              <div className="mt-7 border-t border-neo-mist pt-5 text-[0.8125rem] leading-relaxed text-neo-steel">
                {footer}
              </div>
            ) : null}
          </div>

          <div className="mt-8 flex flex-col items-center gap-2 lg:hidden">
            <PoweredByNeoSignature />
            <CreatorCredit className="opacity-100" />
          </div>
        </div>
      </div>
    </div>
  );
}
