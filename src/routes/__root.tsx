import { buildInfo } from "@/lib/build-info";
import {
  AppInstallationProvider,
  APP_INSTALL_CAPTURE_SCRIPT,
} from "@/components/app/AppInstallation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  useRouterState,
  HeadContent,
  Scripts,
} from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";

import appCss from "../styles.css?url";
import { reportLovableError } from "../lib/lovable-error-reporting";
import { productIdentity } from "../lib/product-identity";
import { TenantProvider } from "../lib/tenant";
import { SessionProvider } from "../lib/session";
import { AuthProvider, useAuth } from "../lib/auth";
import { completeLaunch, markLaunch, setLaunchState } from "../lib/launch-state";
import { Toaster } from "../components/ui/sonner";
import { BRAND_BOOT_SCRIPT } from "../lib/brand-cache";
import {
  LAUNCH_SPLASH_MARKUP,
  LAUNCH_SPLASH_SCRIPT,
  LAUNCH_SPLASH_STYLES,
} from "../lib/launch-splash";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Page not found</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: unknown; reset: () => void }) {
  console.error(error);
  const router = useRouter();
  useEffect(() => {
    reportLovableError(error, { boundary: "tanstack_root_error_component" });
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          This page didn't load
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Something went wrong on our end. You can try refreshing or head back home.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Try again
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Go home
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "neo-build-id", content: buildInfo.sourceId },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: `${productIdentity.name} — ${productIdentity.descriptor}` },
      {
        name: "description",
        content:
          "White-label hospitality operating system for hotels, lodges, resorts, restaurants and conference centres.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      // Private by default. Search visibility is opt-in: a public route sets
      // its own robots directive, which replaces this one by meta name.
      { name: "robots", content: "noindex, nofollow" },
      // Keep the browser chrome aligned with the selected product identity.
      { name: "theme-color", content: productIdentity.themeColor },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-status-bar-style", content: "black-translucent" },
      { name: "apple-mobile-web-app-title", content: productIdentity.shortName },
      { name: "mobile-web-app-capable", content: "yes" },
      { name: "application-name", content: productIdentity.name },
      {
        name: "google-site-verification",
        content: "vPzfK-w5RUIk1CxKYHj5F36QkcAyjO3zcgN1KMyerJs",
      },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      ...(productIdentity.brand === "enzua"
        ? [
            { rel: "icon", href: `${productIdentity.faviconIco}?build=${buildInfo.sourceId}`, sizes: "any" },
            { rel: "icon", type: "image/svg+xml", href: `${productIdentity.favicon}?build=${buildInfo.sourceId}` },
            { rel: "icon", type: "image/png", sizes: "48x48", href: `${productIdentity.faviconPng48}?build=${buildInfo.sourceId}` },
            { rel: "icon", type: "image/png", sizes: "32x32", href: `${productIdentity.faviconPng32}?build=${buildInfo.sourceId}` },
            { rel: "icon", type: "image/png", sizes: "16x16", href: `${productIdentity.faviconPng16}?build=${buildInfo.sourceId}` },
            { rel: "apple-touch-icon", sizes: "180x180", href: `${productIdentity.touchIcon}?build=${buildInfo.sourceId}` },
          ]
        : [
            { rel: "icon", href: "/favicon.ico?v=neo-3", sizes: "any" },
            { rel: "icon", type: "image/svg+xml", href: "/favicon.svg?v=neo-3" },
            { rel: "icon", type: "image/png", sizes: "32x32", href: "/favicon-32x32.png?v=neo-3" },
            { rel: "icon", type: "image/png", sizes: "16x16", href: "/favicon-16x16.png?v=neo-3" },
            { rel: "apple-touch-icon", sizes: "180x180", href: `${productIdentity.touchIcon}?build=${buildInfo.sourceId}` },
          ]),
      { rel: "manifest", href: `${productIdentity.manifest}?build=${buildInfo.sourceId}` },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  return (
    <html lang="en" data-product-brand={productIdentity.brand}>
      <head>
        <HeadContent />
        <script dangerouslySetInnerHTML={{ __html: APP_INSTALL_CAPTURE_SCRIPT }} />
        {/* Applies the cached tenant palette before the first paint. */}
        <script dangerouslySetInnerHTML={{ __html: BRAND_BOOT_SCRIPT }} />
        <style dangerouslySetInnerHTML={{ __html: LAUNCH_SPLASH_STYLES }} />
      </head>
      <body>
        {/* NEØ Pulse launch frame: part of the first server-rendered paint, so
            there is never a blank white frame before the application. */}
        <div dangerouslySetInnerHTML={{ __html: LAUNCH_SPLASH_MARKUP }} />
        <script dangerouslySetInnerHTML={{ __html: LAUNCH_SPLASH_SCRIPT }} />
        {children}
        <Scripts />
      </body>
    </html>
  );
}

/** Route titles are authored by many modules; keep their product suffix on the
 * selected deployment identity without touching tenant data or page content. */
function ProductMetadataBridge() {
  useEffect(() => {
    if (productIdentity.brand !== "enzua") return;
    const update = () => {
      if (document.title) {
        const nextTitle = document.title.replaceAll("NEØ", productIdentity.name).replaceAll("NEO Kilele", productIdentity.name);
        if (nextTitle !== document.title) document.title = nextTitle;
      }
      document.head.querySelectorAll<HTMLMetaElement>("meta[content]").forEach((meta) => {
        const content = meta.content;
        if (content.includes("NEØ") || content.includes("NEO Kilele")) {
          meta.content = content.replaceAll("NEØ", productIdentity.name).replaceAll("NEO Kilele", productIdentity.name);
        }
      });
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["content"] });
    return () => observer.disconnect();
  }, []);
  return null;
}

/**
 * The route owns its loading and error UI. Dismiss the launch frame when
 * that route paints, even if background staff-session resolution is pending.
 */
function LaunchGate() {
  const { loading } = useAuth();
  const routerStatus = useRouterState({ select: (s) => s.status });
  const destination = useRouterState({ select: (s) => s.location.pathname });

  useEffect(() => {
    markLaunch({
      appMountedAt: Math.round(performance.now()),
      offlineState: typeof navigator !== "undefined" ? !navigator.onLine : false,
      coldOrWarmStart:
        (window as unknown as { __neoWarmStart?: boolean }).__neoWarmStart === true
          ? "warm"
          : "cold",
    });
  }, []);

  useEffect(() => {
    if (!loading) markLaunch({ sessionResolvedAt: Math.round(performance.now()) });
  }, [loading]);

  useEffect(() => {
    if (routerStatus !== "idle") {
      setLaunchState("resolving-context");
      return;
    }
    markLaunch({ contextResolvedAt: Math.round(performance.now()) });
    // Two frames: the destination has committed and the browser has painted it
    // underneath the launch shell before the cross-fade starts.
    let painted: number | undefined;
    const frame = requestAnimationFrame(() => {
      painted = requestAnimationFrame(() => completeLaunch(destination));
    });
    return () => {
      cancelAnimationFrame(frame);
      if (painted !== undefined) cancelAnimationFrame(painted);
    };
  }, [routerStatus, destination]);

  return null;
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();

  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <TenantProvider>
          <SessionProvider>
            <AppInstallationProvider>
              <ProductMetadataBridge />
              <LaunchGate />
              {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
              <Outlet />
              <Toaster richColors position="top-right" />
            </AppInstallationProvider>
          </SessionProvider>
        </TenantProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}
