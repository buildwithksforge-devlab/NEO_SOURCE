import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Monitor, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { resolveWorkHome } from "@/lib/work-home";
import { canAccessPath } from "@/lib/nav-permissions";
import { DashboardFrame } from "@/components/dashboard/DashboardFrame";
import { WorkplaceSetupNotice } from "@/components/dashboard/WorkplaceSetupNotice";
import { ClockDock } from "@/components/hr/ClockDock";
import { useAuth } from "@/lib/auth";
import { useBranchScope } from "@/lib/branches";
import {
  DEFAULT_SCOPE,
  useDashboardRealtime,
  useMyDashboards,
  type DashboardScope,
} from "@/lib/dashboard-data";
import { dashboardSpec } from "@/lib/dashboards";
import { greetingFor } from "@/lib/greeting";
import { MobileWorkToday } from "@/components/layout/MobileWorkToday";
import { AccessDeniedPanel } from "@/components/common/AccessState";
import { PageHeader } from "@/components/common/DataDisplay";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import {
  displayStations,
  DISPLAY_LABELS,
  DISPLAY_ROUTES,
  combinedDisplayLabel,
  stationAccountSignInPath,
  stationDepartment,
  type DisplayDepartment,
} from "@/lib/production-displays";
import { supabase } from "@/integrations/supabase/client";
import { useScopedStations } from "@/lib/kitchen-tickets";
import { issueSharedDisplayActivation, pairSharedDisplay } from "@/lib/shared-production-display";
import {
  readTrustedStaffDevice,
  type TrustedStaffDevice,
  pairTrustedStaffDevice,
  revokeTrustedStaffDevice,
} from "@/lib/staff-pin-login";

type WorkspaceSearch = {
  home?: "1";
  property?: string;
  setup?: "display";
};

const DISPLAY_DEPARTMENTS = ["kitchen", "coffee", "bar", "pastry"] as const;

type DisplayChoice = {
  department: Exclude<DisplayDepartment, "overview">;
  label: string;
  route: string;
};

export const Route = createFileRoute("/_shell/workspace")({
  validateSearch: (search: Record<string, unknown>): WorkspaceSearch => {
    const home = String(search["home"] ?? "") === "1" ? "1" : undefined;
    const property =
      typeof search["property"] === "string" && search["property"].trim()
        ? search["property"].trim()
        : undefined;

    return {
      ...(home ? { home } : {}),
      ...(property ? { property } : {}),
      ...(search["setup"] === "display" ? { setup: "display" as const } : {}),
    };
  },
  head: () => ({
    meta: [
      { title: "Operations Dashboard — NEØ Hospitality Platform" },
      {
        name: "description",
        content:
          "Personalised, role-based operational dashboards with live tasks, approvals, alerts and KPIs across your hospitality organisation.",
      },
      {
        property: "og:title",
        content: "Operations Dashboard — NEØ Hospitality Platform",
      },
      {
        property: "og:description",
        content:
          "Personalised, role-based operational dashboards with live tasks, approvals, alerts and KPIs.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Dashboard,
});

export { greetingFor } from "@/lib/greeting";

function Dashboard() {
  const { profile, organizationId, user, access, canModule, can, canExact, phase, isAdmin } =
    useAuth();
  const {
    branches,
    activeBranchId,
    loading: branchesLoading,
    failed: branchesFailed,
    refetch: reloadBranches,
    setActiveBranchId,
  } = useBranchScope();
  const navigate = useNavigate();
  const search = Route.useSearch();
  const askedForHome = search.home === "1";
  const displaySetupOnly = search.setup === "display";
  const requestedProperty = search.property ?? null;
  const [authorizingDevice, setAuthorizingDevice] = useState(false);
  const [trustedDevice] = useState(readTrustedStaffDevice);

  const canAuthorizeDevice =
    isAdmin ||
    can("administration", "users", "manage") ||
    can("administration", "users", "invite") ||
    can("administration", "users", "assign_roles");

  const canPairDisplay =
    isAdmin ||
    canExact("kitchen", "production.manage") ||
    canExact("kitchen", "chef.assign") ||
    canExact("bar", "queue", "assign");

  const requestedBranch = useMemo(
    () =>
      requestedProperty
        ? (branches.find((branch) => branch.id === requestedProperty) ?? null)
        : null,
    [branches, requestedProperty],
  );

  useEffect(() => {
    if (
      !askedForHome ||
      branchesLoading ||
      !requestedBranch ||
      activeBranchId === requestedBranch.id
    ) {
      return;
    }

    setActiveBranchId(requestedBranch.id);
  }, [activeBranchId, askedForHome, branchesLoading, requestedBranch, setActiveBranchId]);

  const activeBranch = useMemo(() => {
    if (requestedBranch) return requestedBranch;
    if (!activeBranchId || activeBranchId === "all") return null;
    return branches.find((branch) => branch.id === activeBranchId) ?? null;
  }, [activeBranchId, branches, requestedBranch]);

  const workHome = useMemo(
    () =>
      resolveWorkHome({
        accessScope: access.accessScope,
        dashboardKey: access.dashboardKey,
        canModule,
        canOpen: (route) => canAccessPath(can, route),
      }),
    [access.accessScope, access.dashboardKey, canModule, can],
  );

  const displayChoices = useMemo<DisplayChoice[]>(() => {
    if (!canPairDisplay) return [];

    return DISPLAY_DEPARTMENTS.map((department) => ({
      department,
      label: DISPLAY_LABELS[department],
      route: DISPLAY_ROUTES[department],
    })).filter((choice) => canAccessPath(can, choice.route));
  }, [can, canPairDisplay]);

  const applyingRequestedProperty = Boolean(
    requestedBranch && activeBranchId !== requestedBranch.id,
  );

  const workEntryTarget =
    askedForHome &&
    !displaySetupOnly &&
    phase === "ready" &&
    !branchesLoading &&
    !applyingRequestedProperty &&
    activeBranch && (!requestedProperty || requestedBranch)
      ? workHome.route
      : null;

  useEffect(() => {
    if (!workEntryTarget) return;
    void navigate({ href: workEntryTarget, replace: true });
  }, [navigate, workEntryTarget]);

  async function authorizeThisDevice() {
    if (!activeBranch || authorizingDevice || trustedDevice?.branchId === activeBranch.id) return;

    const confirmed = window.confirm(
      `Authorise this browser for staff PIN sign-in at ${activeBranch.name}? ` +
        "Your administrator account will be signed out when authorisation succeeds.",
    );

    if (!confirmed) return;

    setAuthorizingDevice(true);

    try {
      await pairTrustedStaffDevice(activeBranch.id, `${activeBranch.name} shared staff device`);

      const { error } = await supabase.auth.signOut({
        scope: "local",
      });

      if (error) {
        await revokeTrustedStaffDevice().catch(() => undefined);
        throw error;
      }

      window.location.replace("/auth?mode=pin");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "This device could not be authorised.");
      setAuthorizingDevice(false);
    }
  }

  if (branchesFailed && branches.length === 0) {
    return (
      <section className="mx-auto mt-8 max-w-2xl rounded-xl border border-border p-6" aria-label="Property loading error">
        <p role="status">Your properties could not load.</p>
        <Button className="mt-4" variant="outline" onClick={() => void reloadBranches()}>
          Retry properties
        </Button>
      </section>
    );
  }

  if (askedForHome) {
    if (
      phase !== "ready" ||
      branchesLoading ||
      applyingRequestedProperty ||
      Boolean(workEntryTarget)
    ) {
      return <Skeleton className="mx-auto mt-8 h-72 w-full max-w-5xl" />;
    }

    if (requestedProperty && !requestedBranch) {
      return (
        <AccessDeniedPanel
          reason="scope"
          subject="the selected property"
          detail="This property is not available within your current staff access."
        />
      );
    }

    if (!activeBranch) {
      return (
        <AccessDeniedPanel
          reason="setup"
          subject="a work property"
          detail="Choose one property from the property selector before opening NEØ or a station display."
        />
      );
    }

    if (!displayChoices.length) {
      return <AccessDeniedPanel subject="production display setup" />;
    }

    return (
      <WorkspaceEntrance
        propertyId={activeBranch.id}
        propertyName={activeBranch.name}
        displays={displayChoices}
        canAuthorizeDevice={canAuthorizeDevice}
        authorizingDevice={authorizingDevice}
        onAuthorizeDevice={authorizeThisDevice}
        trustedDevice={trustedDevice}
      />
    );
  }

  return <OperationsDashboard />;
}

function OperationsDashboard() {
  const { organizationId, user, profile } = useAuth();
  const dashboards = useMyDashboards(organizationId, user?.id ?? null);
  useDashboardRealtime(Boolean(organizationId));

  const [scope, setScope] = useState<DashboardScope>(() => ({
    ...DEFAULT_SCOPE,
    branchId: null,
  }));

  const list = dashboards.data ?? [];
  const activeKey = list[0]?.key ?? "staff";
  const spec = useMemo(() => dashboardSpec(activeKey), [activeKey]);

  return (
    <>
      <WorkplaceSetupNotice />
      <DashboardFrame
        spec={spec}
        scope={scope}
        onScopeChange={setScope}
        userId={user?.id ?? null}
        organizationId={organizationId}
        greeting={greetingFor(profile?.full_name ?? "there")}
        dashboards={list.map((dashboard) => ({
          key: dashboard.key,
          name: dashboard.name,
        }))}
        activeKey={activeKey}
        shiftOverview={<><ClockDock /><MobileWorkToday /></>}
      />
    </>
  );
}

function WorkspaceEntrance({
  propertyId,
  propertyName,
  displays,
  canAuthorizeDevice,
  authorizingDevice,
  onAuthorizeDevice,
  trustedDevice,
}: {
  propertyId: string;
  propertyName: string;
  displays: DisplayChoice[];
  canAuthorizeDevice: boolean;
  authorizingDevice: boolean;
  onAuthorizeDevice: () => void;
  trustedDevice: TrustedStaffDevice | null;
}) {
  const stationScope = useScopedStations(propertyId);
  const alreadyAuthorized = trustedDevice?.branchId === propertyId;
  const [selectedDisplay, setSelectedDisplay] = useState<DisplayChoice | null>(null);
  const [selectedStationIds, setSelectedStationIds] = useState<string[]>([]);
  const [displayDepartments, setDisplayDepartments] = useState<DisplayChoice["department"][]>([]);
  const [customDisplayLabel, setCustomDisplayLabel] = useState<string | null>(null);
  const [pairingDisplay, setPairingDisplay] = useState(false);
  const [displayActivation, setDisplayActivation] = useState<{ code: string; expires_at: string } | null>(null);
  const combinedDisplay = selectedStationIds.length > 1;
  const defaultDisplayLabel = combinedDisplay
    ? combinedDisplayLabel(propertyName)
    : `${selectedDisplay?.label ?? "Production display"} · ${propertyName}`.slice(0, 80);
  const displayLabel = customDisplayLabel ?? defaultDisplayLabel;

  const availableStations = useMemo(
    () =>
      selectedDisplay ? stationScope.stations.filter((station) =>
        displayDepartments.includes(stationDepartment(station) as DisplayChoice["department"])) : [],
    [selectedDisplay, displayDepartments, stationScope.stations],
  );

  function openDisplaySetup(display: DisplayChoice) {
    if (stationScope.isLoading) {
      toast.info("Loading the stations available at this property.");
      return;
    }

    if (stationScope.error) {
      toast.error(stationScope.error.message);
      return;
    }

    const stations = displayStations(stationScope.stations, display.department);

    if (!stations.length) {
      toast.error(
        `No active ${display.label.toLowerCase()} stations are available at this property.`,
      );
      return;
    }

    setSelectedDisplay(display);
    setDisplayDepartments([display.department]);
    setDisplayActivation(null);
    setSelectedStationIds(stations.length === 1 && stations[0] ? [stations[0].id] : []);
    setCustomDisplayLabel(null);
  }

  async function copyStationSignInLink() {
    const stationId = selectedStationIds[0];
    if (!selectedDisplay || selectedStationIds.length !== 1 || !stationId || !availableStations.some((station) => station.id === stationId)) return;
    const department = stationDepartment(availableStations.find((station) => station.id === stationId)!);
    if (!department) return;
    const path = stationAccountSignInPath(department, propertyId, stationId);
    try {
      await navigator.clipboard.writeText(new URL(path, window.location.origin).href);
      toast.success("Station sign-in link copied.");
    } catch {
      toast.error("Could not copy the station sign-in link. Check clipboard access and try again.");
    }
  }

  function toggleStation(stationId: string) {
    setDisplayActivation(null);
    setSelectedStationIds((current) => {
      if (current.includes(stationId)) {
        return current.filter((id) => id !== stationId);
      }

      if (current.length >= 16) {
        toast.error("A display can contain at most 16 stations.");
        return current;
      }

      return [...current, stationId];
    });
  }

  async function pairDisplayDevice(issueCode = false) {
    if (!selectedDisplay || !selectedStationIds.length || pairingDisplay) {
      return;
    }

    const permittedIds = new Set(availableStations.map((station) => station.id));

    if (selectedStationIds.some((stationId) => !permittedIds.has(stationId))) {
      toast.error("Choose stations from the selected display departments.");
      return;
    }

    const label = displayLabel.trim();

    if (label.length < 2 || label.length > 80) {
      toast.error("Enter a display name between 2 and 80 characters.");
      return;
    }

    setPairingDisplay(true);
    setDisplayActivation(null);

    try {
      if (issueCode) {
        setDisplayActivation(await issueSharedDisplayActivation(propertyId, selectedStationIds, label));
        setPairingDisplay(false);
      } else {
        await pairSharedDisplay(propertyId, selectedStationIds, label, false);
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "This production display could not be paired.",
      );
      setPairingDisplay(false);
    }
  }
  return (
    <main data-neo-workspace-entry className="mx-auto w-full max-w-5xl space-y-6 p-4 sm:p-6">
      <PageHeader
        eyebrow={propertyName}
        title="Set up a production display"
        description="Choose a department and stations for this property's display."
      />

      <section
        aria-label="Available display departments"
        className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3"
      >
        {displays.map((display) => (
          <button
            key={display.department}
            type="button"
            disabled={stationScope.isLoading}
            onClick={() => openDisplaySetup(display)}
            className="group flex min-h-48 flex-col items-start rounded-2xl border border-border bg-card p-6 text-left shadow-sm transition hover:border-primary/60 hover:shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <span className="grid size-11 place-items-center rounded-xl bg-neo-turquoise/15 text-neo-aqua">
              <Monitor className="size-5" aria-hidden />
            </span>
            <span className="mt-5 text-lg font-semibold text-foreground">
              Set up {display.label}
            </span>
            <span className="mt-2 text-sm leading-relaxed text-muted-foreground">
              Select the relevant stations and pair this computer as an independent 12-hour
              production screen.
            </span>
          </button>
        ))}
      </section>

      {selectedDisplay ? (
        <section
          data-neo-display-device-setup
          className="space-y-5 rounded-2xl border border-neo-turquoise/30 bg-card p-5 shadow-sm"
        >
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-neo-aqua">
              Standalone production screen
            </p>
            <h2 className="mt-1 text-lg font-semibold text-foreground">
              {combinedDisplay ? "Configure combined display" : `Configure ${selectedDisplay.label}`}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              This device will be restricted to the selected property and stations. The supervisor
              account signs out when pairing succeeds.
            </p>
            <p className="mt-2 text-sm text-muted-foreground">
              Before pairing, set the display PIN for an eligible staff account in{" "}
              <Link to="/staff-display-code" search={{ property: propertyId, stations: selectedStationIds }}
                className="font-medium text-primary underline">Display sign-in setup</Link>.
              Staff use their own personal PIN for ticket actions.
            </p>
          </div>

          <label className="block space-y-2">
            <span className="text-sm font-medium text-foreground">Device name</span>
            <input
              value={displayLabel}
              maxLength={80}
              disabled={pairingDisplay}
              onChange={(event) => {
                setCustomDisplayLabel(event.target.value);
                setDisplayActivation(null);
              }}
              className="min-h-11 w-full rounded-xl border border-border bg-background px-4 text-foreground outline-none focus:border-neo-turquoise focus:ring-2 focus:ring-neo-turquoise/20"
            />
          </label>

          <div className="space-y-2">
            <p className="text-sm font-medium">Departments sharing this screen</p>
            <div className="flex flex-wrap gap-2">
              {displays.map((display) => (
                <Button key={display.department} type="button" variant="outline"
                  disabled={pairingDisplay}
                  aria-pressed={displayDepartments.includes(display.department)}
                  onClick={() => {
                    const next = displayDepartments.includes(display.department)
                      ? displayDepartments.filter((entry) => entry !== display.department)
                      : [...displayDepartments, display.department];
                    if (!next.length) return;
                    setDisplayActivation(null);
                    setDisplayDepartments(next);
                    setSelectedStationIds((ids) => ids.filter((id) => stationScope.stations.some((station) =>
                      station.id === id && next.includes(stationDepartment(station) as DisplayChoice["department"]))));
                  }}>
                  {display.label}
                </Button>
              ))}
            </div>
            <p className="text-sm font-medium text-foreground">Stations shown on this display</p>

            <div className="grid gap-2 sm:grid-cols-2">
              {availableStations.map((station) => {
                const selected = selectedStationIds.includes(station.id);

                return (
                  <button
                    key={station.id}
                    type="button"
                    disabled={pairingDisplay}
                    aria-pressed={selected}
                    onClick={() => toggleStation(station.id)}
                    className={`min-h-11 rounded-xl border px-4 text-left text-sm font-medium transition ${
                      selected
                        ? "border-neo-turquoise bg-neo-turquoise/10 text-foreground"
                        : "border-border bg-background text-muted-foreground hover:border-neo-turquoise/60"
                    }`}
                  >
                    {station.name}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap justify-end gap-3">
            <button
              type="button"
              disabled={pairingDisplay}
              onClick={() => {
                setSelectedDisplay(null);
                setSelectedStationIds([]);
                setCustomDisplayLabel(null);
                setDisplayActivation(null);
              }}
              className="min-h-11 rounded-xl border border-border px-5 text-sm font-semibold text-foreground"
            >
              Cancel
            </button>

            <button type="button" disabled={pairingDisplay || !selectedStationIds.length || displayLabel.trim().length < 2}
              onClick={() => void pairDisplayDevice(true)}
              className="min-h-11 rounded-xl border border-border px-5 text-sm font-semibold">
              Create activation code
            </button>
            <button
              type="button"
              disabled={
                pairingDisplay || !selectedStationIds.length || displayLabel.trim().length < 2
              }
              onClick={() => void pairDisplayDevice()}
              className="min-h-11 rounded-xl bg-neo-turquoise px-5 text-sm font-semibold text-neo-midnight disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pairingDisplay ? "Pairing display…" : "Pair and open display"}
            </button>
          </div>
          <div className="space-y-2 border-t border-border pt-4">
            <button type="button" disabled={pairingDisplay || selectedStationIds.length !== 1}
              onClick={() => void copyStationSignInLink()}
              className="min-h-11 rounded-xl border border-border px-5 text-sm font-semibold disabled:opacity-50">
              Copy station sign-in link
            </button>
            <p className="text-sm text-muted-foreground">Select one station. Staff can use their PIN on an authorised device or choose Account to sign in by email.</p>
          </div>
          {displayActivation ? (
            <aside className="space-y-2 rounded-xl border p-4" role="status">
              <p className="font-semibold">One-use station activation code</p>
              <code className="block select-all break-all">{displayActivation.code}</code>
              <p className="text-sm">On the new device, open{" "}
                <Link to="/auth" search={{ mode: "pin" }} className="font-medium text-primary underline">Staff PIN sign-in</Link>
                {" "}and choose Enter an activation code. Keep the full code, including its prefix.
                It expires at {new Date(displayActivation.expires_at).toLocaleTimeString()}.
              </p>
              <p className="text-sm">If the paired screen asks for a display PIN, use the six-digit PIN saved under Display sign-in setup.</p>
            </aside>
          ) : null}
        </section>
      ) : null}

      {canAuthorizeDevice ? (
        <section
          data-neo-trusted-device-setup
          className="rounded-2xl border border-neo-turquoise/30 bg-neo-turquoise/5 p-5"
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-neo-turquoise/15 text-neo-aqua">
                <ShieldCheck className="size-5" aria-hidden />
              </span>

              <div>
                <h2 className="font-semibold text-foreground">Staff PIN sign-in for this device</h2>
                <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
                  {alreadyAuthorized
                    ? `This browser already recognises its staff PIN authorisation for ${propertyName}. Manage or revoke it through Device Authorisation.`
                    : `Authorise this browser for ${propertyName}. When setup succeeds, your administrator account signs out and the PIN login opens.`}
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={authorizingDevice || alreadyAuthorized}
              onClick={onAuthorizeDevice}
              className="min-h-11 shrink-0 rounded-xl bg-neo-turquoise px-5 text-sm font-semibold text-neo-midnight transition hover:bg-neo-aqua hover:text-neo-white disabled:cursor-wait disabled:opacity-60"
            >
              {alreadyAuthorized
                ? "Device authorised"
                : authorizingDevice
                  ? "Authorising…"
                  : "Authorise this device"}
            </button>
          </div>
        </section>
      ) : null}

      <p className="text-sm text-muted-foreground">
        Display choices are filtered by your permissions. Station scope and every
        ticket action are checked again by the server.
      </p>
    </main>
  );
}
