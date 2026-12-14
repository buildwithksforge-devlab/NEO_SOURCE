import { createFileRoute, redirect } from "@tanstack/react-router";
import { AppShell } from "@/components/layout/AppShell";
import { supabase } from "@/integrations/supabase/client";
import { withStartupDeadline } from "@/lib/startup-deadline";
import { WorkspaceShellSkeleton } from "@/components/common/ShellSkeleton";

function WorkspacePending() {
  return <WorkspaceShellSkeleton label="Opening your workspace…" />;
}

export const Route = createFileRoute("/_shell")({
  // Sessions live in browser storage, so the gate runs client-side only.
  ssr: false,
  pendingMs: 200,
  pendingMinMs: 0,
  pendingComponent: WorkspacePending,
  beforeLoad: async ({ location }) => {
    const { data, error } = await withStartupDeadline(supabase.auth.getUser());
    if (error && (error.name === "AuthRetryableFetchError" || (error.status ?? 0) >= 500)) {
      throw new Error("NEØ could not check your session. Try again.");
    }
    if (error || !data.user) {
      // This gate only covers deliberate workspace addresses. The NEØ root "/"
      // is a public route outside this shell, so a signed-out visitor never
      // reaches sign-in just by opening the platform.
      throw redirect({ to: "/auth", search: { redirect: location.href } });
    }
    return { user: data.user };
  },
  component: AppShell,
});
