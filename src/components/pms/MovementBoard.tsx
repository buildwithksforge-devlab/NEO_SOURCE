import { PermittedLink } from "@/components/common/PermittedLink";
import { useEffect, useState } from "react";
import { useActivePropertyFilter } from "@/lib/branch-filter";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, BedDouble, CalendarCheck2 } from "lucide-react";
import { Atomic, RowActions, SectionCard, TableScroll } from "@/components/common/DataDisplay";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NeoDatePicker } from "@/components/common/DatePicker";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth";
import { formatDate, money, titleCase, today } from "@/lib/pms";
import { useReservationDirectory } from "@/lib/pms-data";
import { reservationFolioIndex } from "@/lib/reservation-folio-index";
import { EmptyState, QueryState, ReservationStatusBadge } from "@/components/pms/PmsShared";
import { RevertCheckInDialog } from "@/components/pms/RevertCheckInDialog";
import {
  AssignRoomDialog,
  CheckInDialog,
  CheckOutDialog,
  PostChargeDialog,
  RecordPaymentDialog,
} from "@/components/pms/ReservationActions";

type Scope = "arrivals" | "departures" | "in-house";

/** Open folio navigation; checkout independently reloads every canonical folio position. */
function useOpenFolioIndex(reservationIds: string[]) {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pms", "folio-index", organizationId, filterKey, reservationIds],
    enabled: Boolean(organizationId && reservationIds.length),
    queryFn: async () => {
      if (!organizationId || reservationIds.length === 0) return {};
      const { data, error } = await applyTo(supabase.from("folios").select("id, reservation_id, folio_type, currency, balance, status"), "folios")
        .in("reservation_id", reservationIds)
        .in("status", ["open", "under-review", "reopened"]);
      if (error) throw error;
      return reservationFolioIndex(data ?? []);
    },
  });
}

export function MovementBoard({ scope }: { scope: Scope }) {
  const [date, setDate] = useState(today());
  const [page, setPage] = useState(0);
  const pageSize = 100;
  const query = useReservationDirectory({ lens: scope, date, page, pageSize });
  const rows = query.data?.rows ?? [];
  const total = query.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const folios = useOpenFolioIndex(rows.map((row) => row.id));
  useEffect(() => {
    if (!query.isLoading && page >= pageCount) setPage(pageCount - 1);
  }, [page, pageCount, query.isLoading]);
  // Viewing the movement board needs `<scope>.view`; acting on a reservation
  // (assign, check in, take payment, check out) needs `<scope>.edit`. Actions
  // are withdrawn rather than shown as dead buttons.
  const { can, isAdmin } = useAuth();
  const mayAct = isAdmin || can("pms", `${scope}.edit`);

  const copy = {
    arrivals: {
      title: "Expected arrivals",
      description: "Assign a room, verify identity, then check the guest in.",
      empty: "No arrivals are expected on this date.",
    },
    departures: {
      title: "Expected departures",
      description: "Settle the folio before releasing the room for cleaning.",
      empty: "No departures are expected on this date.",
    },
    "in-house": {
      title: "In-house guests",
      description: "Guests currently staying, with live folio balances and room moves.",
      empty: "No guests are currently checked in.",
    },
  }[scope];

  return (
    <SectionCard
      title={copy.title}
      description={copy.description}
      actions={
        scope === "in-house" ? null : (
          <NeoDatePicker
            value={date}
            onChange={(v) => { setDate(v || today()); setPage(0); }}
            clearable={false}
            className="w-44"
            quick={["today", "tomorrow", "next-7", "this-month"]}
          />
        )
      }
    >
      <QueryState
        isLoading={query.isLoading}
        error={query.error}
        isEmpty={rows.length === 0}
        empty={
          <EmptyState
            icon={scope === "in-house" ? BedDouble : CalendarCheck2}
            title={copy.empty}
            description="Reservations appear here automatically once they are created with matching dates."
            action={
              <Button asChild size="sm" variant="outline">
                <PermittedLink to="/pms/reservations/new" hideWhenDenied>New reservation</PermittedLink>
              </Button>
            }
          />
        }
      >
        <TableScroll>
          <Table className="neo-list-rows">
            <TableHeader>
              <TableRow>
                <TableHead className="neo-sticky-col">Confirmation</TableHead>
                <TableHead>Guest</TableHead>
                <TableHead>Room</TableHead>
                <TableHead>Stay</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Balance</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => {
                const row = r as unknown as ReservationRow;
                const folio = folios.data?.[row.id];
                return (
                  <TableRow key={row.id}>
                    <TableCell className="neo-sticky-col whitespace-nowrap font-mono text-xs">
                      <PermittedLink to="/pms/reservations/$id" params={{ id: row.id }} className="text-primary hover:underline">
                        {row.confirmation_number}
                      </PermittedLink>
                    </TableCell>
                    <TableCell>
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="neo-line-1 max-w-[14rem] font-medium"
                          title={row.customers?.full_name ?? "Unnamed guest"}
                        >
                          {row.customers?.full_name ?? "Unnamed guest"}
                        </span>
                        {row.is_vip ? <Badge variant="vip">VIP</Badge> : null}
                      </div>
                      <p className="neo-line-1 text-xs text-muted-foreground">
                        {row.adults} adult{row.adults === 1 ? "" : "s"}
                        {row.children ? ` · ${row.children} child` : ""} · {titleCase(row.booking_source)}
                      </p>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {row.rooms?.room_number ? (
                        <span className="font-medium">{row.rooms.room_number}</span>
                      ) : (
                        <span className="text-xs text-on-tint-warning">Unassigned</span>
                      )}
                      <p className="neo-line-1 max-w-[10rem] text-xs text-muted-foreground">{row.room_types?.name ?? "—"}</p>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-sm">
                      {formatDate(row.arrival_date)} → {formatDate(row.departure_date)}
                      <p className="text-xs text-muted-foreground">
                        {row.nights} night{row.nights === 1 ? "" : "s"}
                      </p>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <ReservationStatusBadge status={row.status} />
                    </TableCell>
                    <TableCell className="text-right font-medium">
                      <Atomic>{folio ? folio.count > 1 ? `${folio.count} open folios` : folio.balance !== null ? money(folio.balance) : "Review balances" : "—"}</Atomic>
                    </TableCell>
                    <TableCell>
                      <RowActions>
                        {mayAct && scope === "arrivals" ? (
                          <>
                            <AssignRoomDialog
                              reservation={row}
                              label={row.room_id ? "Change room" : "Assign room"}
                            />
                            <CheckInDialog reservation={row} />
                          </>
                        ) : null}
                        {mayAct && scope === "in-house" ? (
                          <>
                            <AssignRoomDialog reservation={row} label="Move room" transfer />
                            {folio ? <PostChargeDialog folioId={folio.id} /> : null}
                            <RevertCheckInDialog
                              reservationId={row.id}
                              confirmation={row.confirmation_number}
                            />
                          </>
                        ) : null}
                        {mayAct && scope === "departures" ? (
                          <>
                            {folio?.count === 1 && folio.balance !== null && folio.balance > 0 ? <RecordPaymentDialog folioId={folio.id} balance={folio.balance} /> : null}
                            <CheckOutDialog reservation={row} />
                          </>
                        ) : null}
                      </RowActions>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableScroll>
        {total > pageSize ? (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t pt-3">
            <p className="text-sm text-muted-foreground" aria-live="polite">
              Showing {page * pageSize + 1}–{Math.min((page + 1) * pageSize, total)} of {total} reservations
            </p>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" disabled={page === 0 || query.isFetching} onClick={() => setPage((value) => Math.max(0, value - 1))}>
                <ArrowLeft className="mr-1 size-4" /> Previous
              </Button>
              <span className="min-w-20 text-center text-sm text-muted-foreground">Page {page + 1} of {pageCount}</span>
              <Button size="sm" variant="outline" disabled={page + 1 >= pageCount || query.isFetching} onClick={() => setPage((value) => Math.min(pageCount - 1, value + 1))}>
                Next <ArrowRight className="ml-1 size-4" />
              </Button>
            </div>
          </div>
        ) : null}
      </QueryState>
    </SectionCard>
  );
}

export type ReservationRow = {
  id: string;
  confirmation_number: string;
  status: string;
  booking_source: string;
  arrival_date: string;
  departure_date: string;
  nights: number;
  adults: number;
  children: number;
  is_vip: boolean;
  room_id: string | null;
  room_type_id: string | null;
  branch_id: string | null;
  total_amount: number;
  balance: number;
  customers: { full_name: string } | null;
  rooms: { room_number: string } | null;
  room_types: { name: string } | null;
};
