import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Maximize, Minimize, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { pairSharedDisplay } from "@/lib/shared-production-display";
import { useAuth } from "@/lib/auth";
import { useSession } from "@/lib/session";
import { pathPermitted } from "@/lib/capabilities";
import { useActivePropertyFilter } from "@/lib/branch-filter";
import { useBranchScope } from "@/lib/branches";
import { AccessDeniedPanel } from "@/components/common/AccessState";
import { PageHeader } from "@/components/common/DataDisplay";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { TicketCard } from "@/components/kitchen/TicketCard";
import { TicketAuditSheet } from "@/components/kitchen/TicketAuditSheet";
import { QueryState, EmptyState } from "@/components/kitchen/KitchenShared";
import {
  DISPLAY_LABELS,
  DISPLAY_ROUTES,
  combinedDisplayLabel,
  displayStations,
  selectedDisplayStation,
  stationDepartment,
  type DisplayDepartment,
} from "@/lib/production-displays";
import {
  KITCHEN_TICKETS_QUERY_KEY,
  useKitchenTickets,
  useScopedStations,
  useKitchenTicketRealtime,
  useKitchenTicketTransition,
  useKitchenTicketDelay,
  useStationAuthority,
  type KitchenTicket,
} from "@/lib/kitchen-tickets";

export function ProductionDisplay({
  department,
  requestedStation,
  requestedProperty,
  requestedStations,
}: {
  department: DisplayDepartment;
  requestedStation?: string | undefined;
  requestedProperty?: string | undefined;
  requestedStations?: string | undefined;
}) {
  const { can, loading } = useAuth();
  if (loading) return <Skeleton className="h-64" />;
  if (!pathPermitted(can, DISPLAY_ROUTES[department]))
    return <AccessDeniedPanel subject={DISPLAY_LABELS[department]} />;
  const display = (
    <ScopedDisplay
      key={`${requestedProperty ?? ""}:${department}:${requestedStation ?? ""}:${requestedStations ?? ""}`}
      department={department}
      requestedStation={requestedStation}
      requestedProperty={requestedProperty}
      requestedStations={requestedStations}
    />
  );
  return requestedProperty ? <DisplayPropertyGate propertyId={requestedProperty}>{display}</DisplayPropertyGate> : display;
}

function DisplayPropertyGate({ propertyId, children }: { propertyId: string; children: React.ReactNode }) {
  const { activeBranchId, branches, failed, loading, setActiveBranchId } = useBranchScope();
  const permitted = branches.some((branch) => branch.id === propertyId && branch.active);

  useEffect(() => {
    if (!loading && !failed && permitted && activeBranchId !== propertyId) setActiveBranchId(propertyId);
  }, [activeBranchId, failed, loading, permitted, propertyId, setActiveBranchId]);

  if (failed) return <AccessDeniedPanel reason="setup" subject="the linked property" detail="Reload to verify the property for this display." />;
  if (loading) return <Skeleton className="h-64" />;
  if (!permitted) return <AccessDeniedPanel reason="scope" subject="the linked property" />;
  return activeBranchId === propertyId ? children : <Skeleton className="h-64" />;
}

function ScopedDisplay({
  department,
  requestedStation,
  requestedProperty,
  requestedStations,
}: {
  department: DisplayDepartment;
  requestedStation?: string | undefined;
  requestedProperty?: string | undefined;
  requestedStations?: string | undefined;
}) {
  const scope = useScopedStations();
  const { branchId } = useActivePropertyFilter();
  const { property } = useSession();
  if (!branchId)
    return (
      <AccessDeniedPanel
        reason="setup"
        subject="a station display"
        detail="Choose one property before opening a production display."
      />
    );
  if (scope.isLoading) return <Skeleton className="h-64" />;
  if (scope.error)
    return (
      <QueryState isLoading={false} error={scope.error} isEmpty={false} empty={null}>
        <span />
      </QueryState>
    );
  const combinedIds = requestedStations?.split(",").filter(Boolean) ?? [];
  const combined = combinedIds.length > 1;
  const productionStations = scope.stations.filter((station) => stationDepartment(station));
  const stations = combined
    ? productionStations.filter((station) => combinedIds.includes(station.id))
    : displayStations(scope.stations, department);
  if (requestedStations && (combinedIds.length > 16 ||
      new Set(combinedIds).size !== combinedIds.length ||
      combinedIds.some((id) => !productionStations.some((station) => station.id === id)))) {
    return <AccessDeniedPanel reason="scope" subject="the combined display stations" />;
  }
  if (!stations.length)
    return (
      <AccessDeniedPanel
        reason="setup"
        subject={DISPLAY_LABELS[department]}
        detail="No active stations for this display are available in your property and access scope."
      />
    );
  const selected = selectedDisplayStation(stations, requestedStation);
  if (!selected) return <AccessDeniedPanel reason="scope" subject="the bookmarked station" />;
  return (
    <DisplayBoard
      key={`${branchId}:${selected.id}`}
      department={department}
      combined={combined}
      stationId={selected.id}
      stations={stations}
      pairableStations={displayStations(scope.stations, "overview")}
      propertyName={property.name}
      requestedProperty={requestedProperty}
    />
  );
}

function DisplayBoard({
  department,
  stationId,
  stations,
  pairableStations,
  propertyName,
  requestedProperty,
  combined = false,
}: {
  department: DisplayDepartment;
  stationId: string;
  stations: { id: string; name: string }[];
  pairableStations: { id: string; name: string }[];
  propertyName: string;
  requestedProperty?: string | undefined;
  combined?: boolean;
}) {
  const qc = useQueryClient();
  const { user, can, canExact } = useAuth();
  const { branchId } = useActivePropertyFilter();
  const [pairing, setPairing] = useState(false);
  const [pairStationIds, setPairStationIds] =
    useState<string[]>(() => combined ? stations.map((station) => station.id) : [stationId]);

  const permittedPairStationIds = pairStationIds.filter(
    (id) => pairableStations.some((station) => station.id === id),
  );

  const selectedPairStations = pairableStations.filter(
    (station) => permittedPairStationIds.includes(station.id),
  );
  const canPair =
    canExact("kitchen", "production.manage") ||
    canExact("kitchen", "chef.assign") ||
    canExact("bar", "queue", "assign");
  const { canWorkStation } = useStationAuthority();
  const queue = useKitchenTickets(department === "overview" || combined ? "all" : stationId, "live");
  const transition = useKitchenTicketTransition();
  const delay = useKitchenTicketDelay();
  useKitchenTicketRealtime();
  const [audit, setAudit] = useState<KitchenTicket | null>(null);
  const [full, setFull] = useState(false);
  const [fullscreenError, setFullscreenError] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  // Poll as a recovery path when the realtime connection drops; no offline writes.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (navigator.onLine) void qc.invalidateQueries({ queryKey: KITCHEN_TICKETS_QUERY_KEY });
    }, 15000);
    const changed = () => setFull(document.fullscreenElement === panel.current);
    document.addEventListener("fullscreenchange", changed);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("fullscreenchange", changed);
    };
  }, [qc]);
  const allowedIds = new Set(stations.map((s) => s.id));
  const tickets = queue.tickets.filter(
    (t) =>
      t.station_id &&
      allowedIds.has(t.station_id) &&
      (department === "overview" || combined || t.station_id === stationId),
  );
  const readOnly = department === "overview";
  return (
    <div ref={panel} className="space-y-4 bg-background p-4 fullscreen:overflow-auto">
      <PageHeader
        title={combined ? combinedDisplayLabel(propertyName) : DISPLAY_LABELS[department]}
        eyebrow={propertyName}
        description={
          readOnly
            ? "Live progress across your permitted stations."
            : `Personal session: ${user?.email ?? "signed-in staff"}. Actions are recorded against this account.`
        }
        actions={
          <div className="flex flex-wrap gap-2">
            {pathPermitted(can, "/staff-display-code") ? (
              <Link to="/staff-display-code" className="rounded-md border px-3 py-2 text-sm">
                My display PIN
              </Link>
            ) : null}
            {canPair ? (
              <>
                <Link to="/production-displays" className="rounded-md border px-3 py-2 text-sm">
                  Shared screen controls
                </Link>
                <Button
                  disabled={
                    pairing ||
                    !branchId ||
                    (
                      department !== "overview" &&
                      permittedPairStationIds.length === 0
                    )
                  }
                  onClick={async () => {
                    if (!branchId) return;

                    if (
                      department !== "overview" &&
                      permittedPairStationIds.length === 0
                    ) {
                      toast.error("Select at least one production station.");
                      return;
                    }
                    setPairing(true);
                    try {
                      await pairSharedDisplay(
                        branchId,
                        department === "overview"
                          ? [stationId]
                          : permittedPairStationIds,
                        department === "overview"
                          ? `${propertyName} - Production Overview`
                          : permittedPairStationIds.length > 1
                            ? combinedDisplayLabel(propertyName)
                            : `${propertyName} - ${selectedPairStations.map((station) => station.name).join(" + ")}`,
                        department === "overview",
                      );
                    } catch (error) {
                      toast.error(
                        error instanceof Error ? error.message : "Could not pair this display.",
                      );
                      setPairing(false);
                    }
                  }}
                >
                  {pairing ? "Pairing…" : "Pair this station for staff PIN operation"}
                </Button>
              </>
            ) : null}
            <Button
              variant="outline"
              onClick={() => void qc.invalidateQueries({ queryKey: KITCHEN_TICKETS_QUERY_KEY })}
            >
              <RefreshCw className="mr-2 size-4" />
              Refresh
            </Button>
            <Button
              variant="outline"
              onClick={async () => {
                try {
                  setFullscreenError("");
                  if (document.fullscreenElement) await document.exitFullscreen();
                  else await panel.current?.requestFullscreen();
                } catch {
                  setFullscreenError(
                    "Fullscreen is unavailable in this browser. The display remains usable here.",
                  );
                }
              }}
            >
              {full ? <Minimize className="mr-2 size-4" /> : <Maximize className="mr-2 size-4" />}
              {full ? "Exit fullscreen" : "Fullscreen"}
            </Button>
          </div>
        }
      />

      {canPair && !readOnly && (
        <section className="rounded-lg border p-4 space-y-3">
          <div>
            <h3 className="font-medium">Shared production screen configuration</h3>
            <p className="text-sm text-muted-foreground">
              Select the production stations that this PIN-operated screen
              should display. Staff retain their individual station permissions.
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            {pairableStations.map((station) => (
              <Button
                key={station.id}
                type="button"
                size="sm"
                disabled={pairing}
                variant={
                  permittedPairStationIds.includes(station.id)
                    ? "default"
                    : "outline"
                }
                aria-pressed={permittedPairStationIds.includes(station.id)}
                onClick={() => {
                  setPairStationIds((previous) =>
                    previous.includes(station.id)
                      ? previous.filter((id) => id !== station.id)
                      : [...previous, station.id],
                  );
                }}
              >
                {station.name}
              </Button>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pairing}
              onClick={() => setPairStationIds([stationId])}
            >
              This station only
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pairing}
              onClick={() =>
                setPairStationIds(
                  pairableStations.map((station) => station.id),
                )
              }
            >
              All permitted production stations
            </Button>
          </div>

          <p className="text-sm">
            Selected stations: {
              selectedPairStations.length
                ? selectedPairStations.map((station) => station.name).join(", ")
                : "None selected"
            }
          </p>
        </section>
      )}

      {fullscreenError ? (
        <p role="status" className="text-sm">
          {fullscreenError}
        </p>
      ) : null}
      {!readOnly ? (
        <nav aria-label="Display stations" className="flex flex-wrap gap-2">
          {stations.map((s) => (
            <Link
              key={s.id}
              to={DISPLAY_ROUTES[department]}
              search={{ station: s.id, property: requestedProperty }}
              className={`rounded-lg border px-4 py-3 ${s.id === stationId ? "bg-primary text-primary-foreground" : ""}`}
              aria-current={s.id === stationId ? "page" : undefined}
            >
              {s.name}
            </Link>
          ))}
        </nav>
      ) : null}
      <QueryState
        isLoading={queue.isLoading}
        error={queue.error}
        isEmpty={!queue.isLoading && !queue.error && tickets.length === 0}
        empty={
          <EmptyState
            title="No live tickets"
            description="Orders appear here when sent to this station."
          />
        }
      >
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {tickets.map((t) => (
            <TicketCard
              key={t.ticket_id}
              ticket={t}
              busy={transition.isPending || delay.isPending}
              stationAuthority={!readOnly && canWorkStation(t.station_id)}
              readOnly={readOnly}
              pendingTo={
                transition.isPending && transition.variables?.ticketId === t.ticket_id
                  ? transition.variables.to
                  : null
              }
              onOpenAudit={() => setAudit(t)}
              onTransition={(to, needsReason) => {
                if (readOnly) return;
                const reason = needsReason ? window.prompt("Reason") : null;
                if (needsReason && !reason?.trim()) return;
                transition.mutate({ ticketId: t.ticket_id, to, ...(reason ? { reason } : {}) });
              }}
              onDelay={() => {
                if (readOnly || !canWorkStation(t.station_id)) return;
                const reason = window.prompt("Reason for delay");
                if (reason?.trim()) delay.mutate({ ticketId: t.ticket_id, reason });
              }}
            />
          ))}
        </div>
      </QueryState>
      <TicketAuditSheet
        ticket={audit}
        onOpenChange={(open) => {
          if (!open) setAudit(null);
        }}
      />
    </div>
  );
}
