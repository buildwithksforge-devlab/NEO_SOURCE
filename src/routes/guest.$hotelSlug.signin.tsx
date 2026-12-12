/**
 * The hotel's guest sign-in page — the single place the guest form exists.
 *
 * It returns the guest to the page they were trying to open, and only ever to
 * a path inside this site.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { GuestScreen } from "@/components/public/GuestScreen";
import { CustomerAuthPanel } from "@/components/public/CustomerAuthPanel";
import { useWorkspace } from "@/components/public/PublicAppShell";
import { ensureCustomerRecord, guestReturnPath, useCustomerSession } from "@/lib/public-session";

export const Route = createFileRoute("/guest/$hotelSlug/signin")({
  validateSearch: (search: Record<string, unknown>) => {
    return {
      next: guestReturnPath(search["next"]),
      mode: search["mode"] === "register" ? ("register" as const) : undefined,
    };
  },
  head: () => ({
    meta: [
      { title: "Sign in — NEØ Guest" },
      { name: "description", content: "Sign in to see your stay, orders and charges." },
      { property: "og:title", content: "Sign in — NEØ Guest" },
      { property: "og:description", content: "Sign in to see your stay, orders and charges." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: GuestSignInPage,
});

function GuestSignInPage() {
  const ws = useWorkspace();
  const { hotelSlug } = Route.useParams();
  const { next, mode } = Route.useSearch();
  const navigate = useNavigate();
  const { user, loading } = useCustomerSession();
  const submittedHere = useRef(false);
  const [profileError, setProfileError] = useState(false);
  const [retry, setRetry] = useState(0);
  const heading = mode === "register" ? "Create your guest account" : "Sign in to your stay";
  const finish = useCallback(() => {
    if (next) void navigate({ href: next, replace: true });
    else void navigate({ to: "/guest/$hotelSlug", params: { hotelSlug }, replace: true });
  }, [next, navigate, hotelSlug]);

  useEffect(() => {
    if (loading || !user || submittedHere.current) return;
    let active = true;
    void ensureCustomerRecord({
      organizationId: ws.organization_id, branchId: ws.branch_id, fullName: "", phone: "",
    }).then(() => { if (active) finish(); })
      .catch(() => { if (active) setProfileError(true); });
    return () => { active = false; };
  }, [loading, user, ws.organization_id, ws.branch_id, finish, retry]);

  return (
    <GuestScreen hotelSlug={hotelSlug} active="account">
      <div className="mx-auto w-full max-w-md py-6">
        <h1 className="text-2xl font-semibold" style={{ color: "var(--guest-text, #07142D)" }}>
          {heading}
        </h1>
        <p className="mt-2 text-sm" style={{ color: "var(--guest-muted, #52627A)" }}>
          Your stay, orders and charges with {ws.hotel_name} are kept private to your account.
        </p>
        <div className="neo-rider-card mt-5 p-5 sm:p-6">
          {profileError && user && !submittedHere.current ? (
            <div role="alert" className="space-y-3 text-sm">
              <p>Your guest profile could not be linked to this hotel.</p>
              <button type="button" className="min-h-11 font-semibold underline" onClick={() => {
                setProfileError(false);
                setRetry((count) => count + 1);
              }}>Retry profile setup</button>
            </div>
          ) : (
            <CustomerAuthPanel
              key={mode ?? "signin"}
              initialMode={mode === "register" ? "register" : "signin"}
              onSubmitStart={() => { submittedHere.current = true; }}
              onSignedIn={finish}
            />
          )}
        </div>
      </div>
    </GuestScreen>
  );
}
