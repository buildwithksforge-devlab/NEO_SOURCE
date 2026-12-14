import { SharedDisplayTools } from "@/components/kitchen/SharedDisplayTools";
import { clearSharedDisplayToken } from "@/lib/shared-production-display";
import { useNeoSignOut } from "@/lib/session-exit";
import { useEffect, useRef, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { TicketCard } from "@/components/kitchen/TicketCard";
import {
  ensureSharedScreenSignedOut,
  readSharedDisplayToken,
  readSharedDisplay,
  actOnSharedDisplay,
  approveSharedDisplayControl,
  sharedDisplayEntry,
  productionActions,
  type SharedDisplayAction,
} from "@/lib/shared-production-display";
import { titleCase } from "@/lib/kitchen";
import { sharedDisplayHeading } from "@/lib/production-displays";

export const Route = createFileRoute("/station-screen")({
  beforeLoad: ensureSharedScreenSignedOut,
  ssr: false,
  component: SharedScreen,
});
function SharedScreen() {
  const qc = useQueryClient();
  const signOut = useNeoSignOut();
  const [compact, setCompact] = useState(() => {
    try {
      return localStorage.getItem("neo.display.compact.v1") === "1";
    } catch {
      return false;
    }
  });
  function changeCompact(value: boolean) {
    setCompact(value);
    try {
      localStorage.setItem("neo.display.compact.v1", value ? "1" : "0");
    } catch {}
  }
  function logoutDisplay() {
    if (action.isPending) return;
    clearSharedDisplayToken();
    void signOut({ to: "/auth", scope: "local" });
  }
  const [token] = useState(() => readSharedDisplayToken());
  const [online, setOnline] = useState(() => navigator.onLine);
  const [selected, setSelected] = useState<SharedDisplayAction | null>(null);

  const [pin, setPin] = useState("");
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [station, setStation] = useState("all");
  const [entryPin, setEntryPin] = useState("");
  const [pollOffset] = useState(() => Math.floor(Math.random() * 2_000));
  const panel = useRef<HTMLDivElement>(null);
  const entry = useQuery({
    queryKey: ["shared-production-entry"],
    queryFn: ({ signal }) => sharedDisplayEntry(token, undefined, signal),
    enabled: Boolean(token), retry: false, gcTime: 0,
    refetchInterval: (query) => (query.state.data?.ready ? 15_000 : 5_000) + pollOffset,
  });
  const enter = useMutation({
    mutationFn: async () => {
      const result = await sharedDisplayEntry(token, entryPin);
      if (result?.ready === true) return "opened";
      return result?.message === "Too many attempts. Try again later." ? "blocked" : "refused";
    },
    onSuccess: (result) => {
      if (result === "opened") void entry.refetch();
    },
    onSettled: () => setEntryPin(""),
  });
  const snapshot = useQuery({
    queryKey: ["shared-production-display"],
    queryFn: ({ signal }) => readSharedDisplay(token, signal),
    enabled: entry.data?.ready === true && !entry.isError,
    retry: false,
    gcTime: 0,
    // Keep retrying after transient network/server failures. Stopping polling on
    // the first error stranded an otherwise active station until manual refresh.
    refetchInterval: 5_000 + pollOffset,
    refetchOnWindowFocus: true,
  });
  useEffect(() => {
    const update = () => {
      setOnline(navigator.onLine);
      if (navigator.onLine && token) void entry.refetch();
    };
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, [entry.refetch, token]);
  const close = () => {
    setSelected(null);
    setPin("");
    setReason("");
    setMessage("");
  };
  const action = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!online || !selected) throw new Error("Reconnect before submitting an action.");
      return actOnSharedDisplay(token, pin, { ...selected, reason });
    },
    onSettled: () => {
      setPin("");
    },
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["shared-production-display"] });
      if (!result.ok) {
        setMessage(result.message ?? "Action refused. Refresh and review the ticket.");
        return;
      }
      toast.success(
        `${result.idempotent ? "Already recorded" : "Recorded"} · ${result.actor_name ?? "Staff member"}`,
      );
      close();
    },
    onError: (error: Error) => {
      setMessage(
        `The action could not be recorded. Your PIN has been cleared. Check the connection and enter it again.`,
      );
    },
  });
  const data = snapshot.data;
  const disabled =
    !online ||
    Boolean(snapshot.error) ||
    action.isPending ||
    !data ||
    Date.parse(data.expires_at) <= Date.now();
  if (!token)
    return (
      <main className="mx-auto max-w-lg p-8">
        <h1 className="text-2xl font-semibold">Screen not paired</h1>
        <p className="my-4">
          A production supervisor must sign in, choose a property and station display, then pair
          this screen.
        </p>
        <div className="flex flex-wrap gap-4">
          <Link to="/auth" search={{ mode: "pin" }} className="text-primary underline">Use an activation code</Link>
          <Link to="/auth" search={{ redirect: "/production-displays" }}>Supervisor sign in</Link>
        </div>
      </main>
    );
  if (entry.isError || (entry.isPending && !entry.data)) return (
    <main className="mx-auto max-w-lg space-y-4 p-8">
      <h1 className="text-2xl font-semibold">Station display</h1>
      {entry.isError ? <><p role="alert">The paired display could not be checked.</p>
        <Button onClick={() => void entry.refetch()}>Retry display access</Button>
        <Button asChild variant="outline"><Link to="/auth" search={{ redirect: "/production-displays" }}>Supervisor sign in</Link></Button>
      </> : <p role="status">Checking the paired screen…</p>}
    </main>
  );
  if (entry.data?.ready !== true) return (
    <main className="mx-auto max-w-lg space-y-4 p-8">
      <h1 className="text-2xl font-semibold">Open station display</h1>
      <p className="text-sm text-muted-foreground">
        Enter the six-digit display PIN saved for this property. Ask a supervisor to set it up if you were given only an activation code.
      </p>
      <form className="space-y-3" onSubmit={(event) => {
        event.preventDefault();
        if (entryPin.length === 6 && !enter.isPending && online) enter.mutate();
      }}>
        <Label htmlFor="station-display-entry-pin">Display PIN</Label>
        <Input id="station-display-entry-pin" type="password" inputMode="numeric" autoComplete="off"
          value={entryPin} maxLength={6} disabled={enter.isPending} onChange={(event) => {
            enter.reset();
            setEntryPin(event.target.value.replace(/\D/g, ""));
          }} />
        {enter.isError ? <p role="alert">Display access could not be checked. Reconnect and try again.</p> : null}
        {enter.data === "blocked" ? <p role="alert">Too many attempts. Try again later.</p> : null}
        {enter.data === "refused" ? <p role="alert">Display PIN not accepted. Check the PIN saved for this property.</p> : null}
        <Button type="submit" disabled={enter.isPending || !online || entryPin.length !== 6}>Open display</Button>
      </form>
    </main>
  );
  return (
    <main
      ref={panel}
      className={`min-h-screen bg-background text-foreground fullscreen:overflow-auto ${compact ? "space-y-3 p-2" : "space-y-5 p-4"}`}
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-sm text-muted-foreground">{data?.property ?? "Production"}</p>
          <h1 className="text-2xl font-semibold">{sharedDisplayHeading(data)}</h1>
          <p className="text-sm">
            {data?.read_only ? "View only" : "Enter your personal PIN for every production action."}
          </p>
          {data ? (
            <p className="text-xs text-muted-foreground">
              Screen access expires {new Date(data.expires_at).toLocaleString()}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() => void snapshot.refetch()}
            disabled={snapshot.isFetching}
          >
            Refresh
          </Button>
          <Button
            variant="outline"
            onClick={async () => {
              try {
                if (document.fullscreenElement) await document.exitFullscreen();
                else await panel.current?.requestFullscreen();
              } catch {
                toast.error("Fullscreen is unavailable. Continue using this display here.");
              }
            }}
          >
            Toggle fullscreen
          </Button>
          <SharedDisplayTools
            stations={data?.stations ?? []}
            station={station}
            onStationChange={(id) => {
              if (id === "all" || data?.stations.some((item) => item.id === id)) setStation(id);
            }}
            compact={compact}
            onCompactChange={changeCompact}
            onApprove={(pin, mode) => approveSharedDisplayControl(token, pin, mode)}
            onLogout={logoutDisplay}
            busy={action.isPending}
          />
        </div>
      </header>
      {!online ? (
        <p role="alert" className="rounded-lg border p-3">
          Offline — tickets may be out of date. Actions are disabled until reconnected.
        </p>
      ) : null}
      {snapshot.error ? (
        <p role="alert" className="rounded-lg border border-destructive p-3">
          The station display could not refresh. Check the connection and try again.
        </p>
      ) : null}
      {snapshot.isLoading ? <p role="status">Loading station tickets…</p> : null}
      {data ? (
        <>
          <nav aria-label="Shared display stations" className="flex flex-wrap gap-2">
            <Button
              variant={station === "all" ? "default" : "outline"}
              onClick={() => setStation("all")}
            >
              All paired stations
            </Button>
            {data.stations.map((s) => (
              <Button
                key={s.id}
                variant={station === s.id ? "default" : "outline"}
                onClick={() => setStation(s.id)}
              >
                {s.name}
              </Button>
            ))}
          </nav>
          {!data.tickets.length && !snapshot.error ? (
            <p className="rounded-lg border p-6">
              No live tickets. New orders appear here automatically.
            </p>
          ) : null}
          <div className={`grid md:grid-cols-2 xl:grid-cols-3 ${compact ? "gap-2" : "gap-4"}`}>
            {data.tickets
              .filter((t) => station === "all" || t.station_id === station)
              .map((t) => (
                <TicketCard
                  key={t.ticket_id}
                  ticket={t}
                  readOnly={data.read_only}
                  allowedActions={productionActions(t.status)}
                  stationAuthority={!data.read_only}
                  busy={disabled}
                  onTransition={(to) => {
                    setSelected({
                      ticketId: t.ticket_id,
                      to,
                      expected: t.status,
                      requestId: crypto.randomUUID(),
                      reason: "",
                    });
                    setMessage("");
                  }}
                  onDelay={() => {
                    setSelected({
                      ticketId: t.ticket_id,
                      to: "delay",
                      expected: t.status,
                      requestId: crypto.randomUUID(),
                      reason: "",
                    });
                    setMessage("");
                  }}
                  footer={
                    <p className="w-full text-xs text-muted-foreground">
                      {t.claimed_by ? `Claimed by ${t.claimed_by}` : "Not yet claimed"}
                      {t.accepted_at
                        ? ` · accepted ${new Date(t.accepted_at).toLocaleTimeString()}`
                        : ""}
                    </p>
                  }
                />
              ))}
          </div>
        </>
      ) : null}
      <Dialog
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open && !action.isPending) close();
        }}
      >
        <DialogContent
          onEscapeKeyDown={(e) => {
            if (action.isPending) e.preventDefault();
          }}
          onPointerDownOutside={(e) => {
            if (action.isPending) e.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {selected?.to === "delay"
                ? "Report delay"
                : titleCase(selected?.to ?? "Staff action")}
            </DialogTitle>
            <DialogDescription>
              Enter your unique six-digit PIN. NEØ identifies you and checks your station
              permissions.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              action.mutate();
            }}
          >
            <div>
              <Label htmlFor="display-pin">Personal PIN</Label>
              <Input
                id="display-pin"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                value={pin}
                maxLength={6}
                pattern="[0-9]{6}"
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
                disabled={action.isPending}
                required
              />
            </div>
            <div className="mx-auto max-w-xs space-y-3">
              <p className="text-center text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Enter your personal PIN
              </p>
              <div className="grid grid-cols-3 gap-3">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((digit) => (
                  <Button
                    key={digit}
                    type="button"
                    variant="outline"
                    className="h-14 text-xl font-semibold"
                    disabled={action.isPending}
                    onClick={() => setPin((value) => (value + digit).slice(0, 6))}
                  >
                    {digit}
                  </Button>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  className="h-14"
                  disabled={action.isPending}
                  onClick={() => setPin((value) => value.slice(0, -1))}
                >
                  Delete
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="h-14 text-xl font-semibold"
                  disabled={action.isPending}
                  onClick={() => setPin((value) => (value + "0").slice(0, 6))}
                >
                  0
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="h-14"
                  disabled={action.isPending}
                  onClick={() => setPin("")}
                >
                  Clear
                </Button>
              </div>
            </div>
            {selected?.to === "delay" ? (
              <div>
                <Label htmlFor="display-reason">Reason for delay</Label>
                <Input
                  id="display-reason"
                  value={reason}
                  minLength={3}
                  maxLength={500}
                  required
                  onChange={(e) => setReason(e.target.value)}
                  disabled={action.isPending}
                />
              </div>
            ) : null}
            {message ? (
              <p role="alert" className="text-sm text-destructive">
                {message}
              </p>
            ) : null}
            <Button type="submit" disabled={disabled || pin.length !== 6}>
              {action.isPending ? "Recording…" : "Confirm staff action"}
            </Button>
          </form>
        </DialogContent>
      </Dialog>
    </main>
  );
}
