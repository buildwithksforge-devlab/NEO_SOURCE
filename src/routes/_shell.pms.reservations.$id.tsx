import {useReservationCollectionPosition} from "@/lib/reservation-collections";
import {ReservationCollections} from "@/components/pms/ReservationCollections";
import {selectReservationFolio} from '@/lib/reservation-folios';
import {useCheckoutPosition} from '@/lib/checkout-position';
import {ReservationMoneySummary} from '@/components/pms/ReservationMoneySummary';
import {Select,SelectContent,SelectItem,SelectTrigger,SelectValue} from '@/components/ui/select';
import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ReceiptText } from "lucide-react";
import { toast } from "sonner";
import { PageHeader, SectionCard, TableScroll } from "@/components/common/DataDisplay";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { formatDate, formatDateTime, money, moneyWithCode, titleCase } from "@/lib/pms";
import { canCheckInReservationStatus, canCheckOutReservationStatus } from "@/lib/checkin-lifecycle";
import { useReservation, useReservationFolios, useReservationHistory } from "@/lib/pms-data";
import {
  EmptyState,
  FolioStatusBadge,
  PmsGuard,
  QueryState,
  ReservationStatusBadge,
} from "@/components/pms/PmsShared";
import {
  AssignRoomDialog,
  CheckInDialog,
  CheckOutDialog,
  PostChargeDialog,
  RecordPaymentDialog,
  FolioMpesaVerifyButton,
} from "@/components/pms/ReservationActions";
import { MpesaPromptDialog } from "@/components/payments/MpesaPromptDialog";
import { DepositPanel } from "@/components/pms/DepositPanel";
import { DocumentPrintButton } from "@/components/common/DocumentPrintButton";
import type { ReservationRow } from "@/components/pms/MovementBoard";

export const Route = createFileRoute("/_shell/pms/reservations/$id")({
  head: () => ({
    meta: [
      { title: "Reservation Detail — NEØ" },
      {
        name: "description",
        content:
          "Stay details, folio, charges, payments and the full change history for one booking.",
      },
      { property: "og:title", content: "Reservation Detail — NEØ" },
      {
        property: "og:description",
        content:
          "Stay details, folio, charges, payments and the full change history for one booking.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: () => (
    <PmsGuard action="reservations.view">
      <ReservationDetail />
    </PmsGuard>
  ),
});

export function ReservationDetail() {
  const { id } = Route.useParams();
  const { organizationId, user, profile, can } = useAuth();
  const qc = useQueryClient();
  const reservation = useReservation(id);
  const collections=useReservationCollectionPosition(id);
  const folios = useReservationFolios(id);
  const postedPosition = useCheckoutPosition(id, Boolean(folios.data?.length));
  const [selectedFolioId, setSelectedFolioId] = useState<string | null>(null);
  const history = useReservationHistory(id);
  const [cancelReason, setCancelReason] = useState("");

  const r = reservation.data as unknown as
    | (ReservationRow & {
        special_requests: string;
        guarantee_method: string;
        reservation_type: string;
        deposit_required: number;
        nightly_rate: number;
        payment_status: string;
        currency: string;
        meal_plans: { code: string } | null;
        rate_plans: { name: string } | null;
        corporate_accounts: { legal_name: string; trading_name: string | null } | null;
        group_bookings: { name: string; reference: string } | null;
      })
    | null;

  const cancel = useMutation({
    mutationFn: async (nextStatus: "cancelled" | "no-show") => {
      if (!organizationId || !r) throw new Error("Reservation not loaded");
      if (!canCheckInReservationStatus(r.status)) throw new Error("Cancellation and no-show apply to pre-arrival reservations. Review an active or completed stay through its stay workflow.");
      if (!cancelReason.trim()) throw new Error("A reason is required");
      const { data: saved, error } = await supabase
        .from("reservations")
        .update({
          status: nextStatus,
          cancellation_reason: cancelReason.trim(),
          cancelled_at: new Date().toISOString(),
          cancelled_by: user?.id ?? null,
        })
        .eq("id", r.id)
        .eq("organization_id", organizationId)
        .eq("status", r.status)
        .select("id")
        .maybeSingle();
      if (error) throw error;
      if (!saved || saved.id !== r.id) throw new Error("The reservation changed or was not saved. Refresh before changing its status.");
      await supabase.from("reservation_history").insert({
        organization_id: organizationId,
        reservation_id: r.id,
        action: nextStatus,
        previous_value: { status: r.status } as never,
        new_value: { status: nextStatus } as never,
        reason: cancelReason.trim(),
        changed_by: user?.id ?? null,
      });
      await logAudit({
        organizationId,
        userId: user?.id ?? null,
        userName: profile?.full_name,
        action: `pms.reservation.${nextStatus}`,
        module: "front-office",
        recordId: r.id,
        reason: cancelReason.trim(),
      });
    },
    onSuccess: () => {
      toast.success("Reservation updated");
      setCancelReason("");
      void qc.invalidateQueries({ queryKey: ["pms"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (reservation.isLoading)
    return <p className="text-sm text-muted-foreground">Loading reservation…</p>;
  if (reservation.error) return <EmptyState title="Could not load reservation" description={reservation.error instanceof Error ? reservation.error.message : "Refresh before using this reservation."} />;
  if (!r) {
    return (
      <EmptyState
        title="Reservation not found"
        description="It may have been removed, or it belongs to another property."
        action={
          <Button asChild size="sm" variant="outline">
            <Link to="/pms/reservations">Back to reservations</Link>
          </Button>
        }
      />
    );
  }

  const linkedFolios = (folios.data ?? []) as unknown as FolioWithLines[];
  const folio = selectReservationFolio(linkedFolios, selectedFolioId);
  const canonicalFolio = postedPosition.data?.folios.find(item => item.id === folio?.id);
  const moneyReady = collections.isSuccess && !collections.error && postedPosition.isSuccess
    && !postedPosition.isError && !postedPosition.data?.mixedCurrency
    && Boolean(canonicalFolio && canonicalFolio.currency === collections.data?.currency);
  const canWriteFolio = moneyReady && !folios.isLoading && !folios.isError && Boolean(folio && ["open", "under-review", "reopened"].includes(folio.status));

  return (
    <div>
      <PageHeader
        eyebrow={`Reservation · ${titleCase(r.reservation_type)}`}
        title={r.confirmation_number}
        description={`${r.customers?.full_name ?? "Unnamed guest"} · ${formatDate(r.arrival_date)} → ${formatDate(r.departure_date)}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="ghost" size="sm">
              <Link to="/pms/reservations">
                <ArrowLeft className="mr-1 size-4" /> All reservations
              </Link>
            </Button>
            {canCheckOutReservationStatus(r.status) ? (
              <>
                <AssignRoomDialog reservation={r} label="Move room" transfer />
                <CheckOutDialog reservation={r} />
              </>
            ) : canCheckInReservationStatus(r.status) ? (
              <>
                <AssignRoomDialog
                  reservation={r}
                  label={r.room_id ? "Change room" : "Assign room"}
                />
                <CheckInDialog reservation={r} />
              </>
            ) : null}
            <DocumentPrintButton type="reservation_confirmation" id={r.id} label="Confirmation" />
            <DocumentPrintButton type="guest_registration" id={r.id} label="Registration card" />
          </div>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        <Tabs defaultValue="stay">
          <TabsList>
            <TabsTrigger value="stay">Stay</TabsTrigger>
            <TabsTrigger value="folio">Folio</TabsTrigger>
            <TabsTrigger value="payments">Payments</TabsTrigger>
            <TabsTrigger value="history">History</TabsTrigger>
            <TabsTrigger value="manage">Manage</TabsTrigger>
          </TabsList>

          <TabsContent value="stay" className="mt-4">
            <SectionCard title="Stay details" description="">
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                <Row label="Status" value={<ReservationStatusBadge status={r.status} />} />
                <Row label="Room" value={r.rooms?.room_number ?? "Unassigned"} />
                <Row label="Room type" value={r.room_types?.name ?? "—"} />
                <Row label="Rate plan" value={r.rate_plans?.name ?? "—"} />
                <Row label="Meal plan" value={r.meal_plans?.code ?? "—"} />
                <Row label="Nights" value={String(r.nights)} />
                <Row label="Party" value={`${r.adults} adult(s), ${r.children} child(ren)`} />
                <Row label="Source" value={titleCase(r.booking_source)} />
                <Row label="Guarantee" value={titleCase(r.guarantee_method)} />
                <Row label="Quoted nightly rate" value={moneyWithCode(r.nightly_rate, r.currency)} />
                <Row label="Original booking quote" value={moneyWithCode(r.total_amount, r.currency)} />
                <Row label="Required advance deposit" value={moneyWithCode(r.deposit_required, r.currency)} />
                {r.corporate_accounts ? (
                  <Row
                    label="Corporate"
                    value={r.corporate_accounts.trading_name ?? r.corporate_accounts.legal_name}
                  />
                ) : null}
                {r.group_bookings ? <Row label="Group" value={r.group_bookings.name} /> : null}
              </dl>
              <div className="mt-4">
                <DepositPanel reservationId={r.id} branchId={r.branch_id} />
              </div>
              {r.special_requests ? (
                <div className="mt-4 rounded-lg border border-border/70 p-3 text-sm">
                  <p className="font-medium">Special requests</p>
                  <p className="mt-1 text-muted-foreground">{r.special_requests}</p>
                </div>
              ) : null}
            </SectionCard>
          </TabsContent>

          <TabsContent value="folio" className="mt-4">
            <SectionCard
              title={folio ? `Folio ${folio.folio_number}` : "Folio"}
              description="Charges post here from every module. The folio opens automatically at check-in."
              actions={
                folio ? (
                  <div className="flex flex-wrap gap-2">
                    <Button asChild variant="outline" size="sm">
                      {/* The folio number opens the folio itself, not the list. */}
                      <Link to="/pms/folios/$id" params={{ id: folio.id }}>
                        <ReceiptText className="mr-2 size-4" /> Open folio
                      </Link>
                    </Button>
                    {canWriteFolio ? <PostChargeDialog folioId={folio.id} /> : null}
                    {canWriteFolio && collections.data && collections.data.headroom > 0 ? <RecordPaymentDialog folioId={folio.id} balance={collections.data.headroom} balanceLabel="Available to collect for the whole booking (pending requests excluded)" /> : null}
                    {canWriteFolio && canonicalFolio && collections.data && Math.min(Math.max(canonicalFolio.outstanding, 0), collections.data.headroom) > 0 ? (
                      <MpesaPromptDialog
                        sourceModule="folio"
                        sourceRecordId={folio.id}
                        balance={Math.min(Math.max(canonicalFolio.outstanding, 0), collections.data.headroom)}

                        description={`Folio ${folio.folio_number}`}
                      />
                    ) : null}
                    {canWriteFolio && r.branch_id && folio.currency === "KES" && canonicalFolio && collections.data &&
                      Math.min(canonicalFolio.outstanding, collections.data.headroom) > 0 ? (
                      <FolioMpesaVerifyButton key={folio.id} folioId={folio.id} folioNumber={folio.folio_number}
                        branchId={r.branch_id} balance={Math.min(canonicalFolio.outstanding, collections.data.headroom)} />
                    ) : null}
                  </div>
                ) : null
              }
            >
              {linkedFolios.length > 1 ? <div className="mb-4 space-y-2">
                <Label htmlFor="reservation-folio">Linked folio</Label>
                <Select value={folio?.id ?? ""} onValueChange={setSelectedFolioId}>
                  <SelectTrigger id="reservation-folio"><SelectValue placeholder="Choose a linked folio" /></SelectTrigger>
                  <SelectContent>{linkedFolios.map(item => <SelectItem key={item.id} value={item.id}>{item.folio_number} · {titleCase(item.status)} · {item.currency}</SelectItem>)}</SelectContent>
                </Select>
              </div> : null}
              {folios.isLoading ? <p className="text-sm text-muted-foreground">Loading linked folios…</p> : folios.isError ? <p role="alert" className="text-sm text-destructive">Could not verify linked folios. Refresh before recording a charge or payment.</p> : !folio ? (
                <EmptyState
                  icon={ReceiptText}
                  title="No folio yet"
                  description="A folio is created automatically when the guest checks in."
                />
              ) : (
                <>
                  <div className="mb-4 flex flex-wrap items-center gap-3">
                    <FolioStatusBadge status={folio.status} />
                    {canonicalFolio && !postedPosition.isError ? <>
                      <Badge variant="secondary">Posted charges {moneyWithCode(canonicalFolio.charges, canonicalFolio.currency)}</Badge>
                      <Badge variant="secondary">Money applied to this folio {moneyWithCode(canonicalFolio.collected, canonicalFolio.currency)}</Badge>
                      <Badge>{canonicalFolio.outstanding < 0 ? "Folio credit" : "Posted folio amount due"} {moneyWithCode(Math.abs(canonicalFolio.outstanding), canonicalFolio.currency)}</Badge>
                    </> : <p role="alert" className="text-sm text-destructive">{postedPosition.isPending ? "Reading posted folio amounts…" : "Posted folio totals could not be verified. Refresh before recording a payment."}</p>}
                  </div>
                  <p className="mb-4 text-xs text-muted-foreground">These totals cover this folio’s posted charges only. New booking payments are saved on {folio.folio_number} and checked against the whole booking’s available collection amount. Deposit application does not receive new money.</p>
                  <TableScroll>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Date</TableHead>
                          <TableHead>Description</TableHead>
                          <TableHead>Category</TableHead>
                          <TableHead>Type / status</TableHead>
                          <TableHead className="text-right">Saved line total</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {(folio.folio_lines ?? []).length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={5} className="text-sm text-muted-foreground">
                              No charges posted yet.
                            </TableCell>
                          </TableRow>
                        ) : (
                          [...(folio.folio_lines ?? [])]
                            .sort((a, b) => a.posting_date.localeCompare(b.posting_date))
                            .map((line) => (
                              <TableRow key={line.id}>
                                <TableCell className="text-sm">
                                  {formatDateTime(line.posting_date)}
                                </TableCell>
                                <TableCell className="text-sm">{line.description}</TableCell>
                                <TableCell className="text-sm">
                                  {titleCase(line.category)}
                                </TableCell>
                                <TableCell className="text-sm">{titleCase(line.line_type ?? "charge")} · {titleCase(line.status ?? "posted")}</TableCell>
                                <TableCell className="text-right font-medium">
                                  {money(line.net_amount, folio.currency)}
                                </TableCell>
                              </TableRow>
                            ))
                        )}
                      </TableBody>
                    </Table>
                  </TableScroll>

                  <h3 className="mt-6 mb-2 text-sm font-semibold">Deposits & payments</h3>
                  <ReservationCollections reservationId={r.id} folioIds={linkedFolios.map(f=>f.id)} />
                </>
              )}
            </SectionCard>
          </TabsContent>

          <TabsContent value="payments" className="mt-4"><SectionCard title="Deposits & payments" description="Saved collections for this reservation, including deposits received before check-in."><ReservationCollections reservationId={r.id} folioIds={linkedFolios.map(f=>f.id)} /></SectionCard></TabsContent>

          <TabsContent value="history" className="mt-4">
            <SectionCard
              title="Change history"
              description="Every modification is recorded and cannot be edited."
            >
              <QueryState
                isLoading={history.isLoading}
                error={history.error}
                isEmpty={(history.data ?? []).length === 0}
                empty={
                  <EmptyState
                    title="No changes recorded"
                    description="Modifications will appear here."
                  />
                }
              >
                <ul className="space-y-3">
                  {(history.data ?? []).map((h) => (
                    <li key={h.id} className="rounded-lg border border-border/70 p-3 text-sm">
                      <div className="flex items-center justify-between">
                        <span className="font-medium">{titleCase(h.action)}</span>
                        <span className="text-xs text-muted-foreground">
                          {formatDateTime(h.created_at)}
                        </span>
                      </div>
                      {h.reason ? <p className="mt-1 text-muted-foreground">{h.reason}</p> : null}
                    </li>
                  ))}
                </ul>
              </QueryState>
            </SectionCard>
          </TabsContent>

          <TabsContent value="manage" className="mt-4">
            <SectionCard
              title="Cancellation & no-show"
              description="Both actions require a reason and are written to the audit trail."
            >
              {can("pms", "reservations.cancel") || can("pms", "reservations.edit") ? (
                <div className="space-y-3">
                  {!canCheckInReservationStatus(r.status) ? <p role="alert" className="text-sm text-muted-foreground">This is not a pre-arrival reservation. Cancellation and no-show are unavailable here; use the stay’s authorized correction or departure workflow.</p> : null}
                  <div className="space-y-2">
                    <Label>Reason</Label>
                    <Textarea
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      rows={3}
                    />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {can("pms", "reservations.cancel") ? (
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={!canCheckInReservationStatus(r.status) || !cancelReason.trim() || cancel.isPending}
                        onClick={() => cancel.mutate("cancelled")}
                      >
                        Cancel reservation
                      </Button>
                    ) : null}
                    {can("pms", "reservations.edit") ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!canCheckInReservationStatus(r.status) || !cancelReason.trim() || cancel.isPending}
                        onClick={() => cancel.mutate("no-show")}
                      >
                        Mark as no-show
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  You do not have permission to cancel this reservation.
                </p>
              )}
            </SectionCard>
          </TabsContent>
        </Tabs>

        <div className="space-y-6">
        <SectionCard title="Guest" description="">
          <dl className="space-y-3 text-sm">
            <Row label="Name" value={r.customers?.full_name ?? "—"} />
            <Row label="VIP" value={r.is_vip ? "Yes" : "No"} />
          </dl>
        </SectionCard>
        {collections.data && !collections.error ? <ReservationMoneySummary position={collections.data} /> : <SectionCard title="Booking money" description="">
          <p role={collections.isPending ? "status" : "alert"}>{collections.isPending ? "Reading booking charges and collections…" : "Could not verify booking money. Refresh and review the saved payments before collecting again."}</p>
        </SectionCard>}
        {linkedFolios.length > 0 ? <SectionCard title="Posted folios" description="Charges posted so far, across this stay’s folios. This is separate from the full booking quote.">
          {postedPosition.data && !postedPosition.isError ? <dl className="space-y-3 text-sm">
            <Row label="Folios reviewed" value={postedPosition.data.folios.length} />
            {postedPosition.data.mixedCurrency ? <p role="alert">Review mixed folio currencies separately.</p> : <>
              <Row label="Unpaid posted charges" value={moneyWithCode(postedPosition.data.amountDue, postedPosition.data.currency!)} />
              <Row label="Credits to reconcile separately" value={moneyWithCode(postedPosition.data.creditDue, postedPosition.data.currency!)} />
            </>}
            {canonicalFolio ? <Row label={`${folio?.folio_number}: ${canonicalFolio.outstanding < 0 ? "credit" : "amount due"}`} value={moneyWithCode(Math.abs(canonicalFolio.outstanding), canonicalFolio.currency)} /> : null}
          </dl> : <p role={postedPosition.isPending ? "status" : "alert"}>{postedPosition.isPending ? "Reading posted folios…" : "Posted totals could not be verified."}</p>}
        </SectionCard> : null}
        </div>
      </div>
    </div>
  );
}

type FolioWithLines = {
  id: string;
  folio_number: string;
  status: string;
  currency: string;
  balance: number;
  total_charges: number;
  total_payments: number;
  folio_lines: {
    id: string;
    posting_date: string;
    description: string;
    category: string;
    line_type?: string | null;
    status?: string | null;
    net_amount: number;
  }[];
  payments: {
    id: string;
    receipt_number: string;
    method: string;
    paid_at: string;
    amount: number;
  }[];
};

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-border/50 pb-2 last:border-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium text-foreground">{value}</dd>
    </div>
  );
}
