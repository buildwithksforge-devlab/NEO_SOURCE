/**
 * The canonical cashier queue.
 *
 * One conveyor, two stages. **Awaiting collection** is money a department has
 * billed but nobody has taken yet; **awaiting posting** is money taken but not
 * yet recognised in the ledger. `/finance/collections` redirects here so the
 * two stages can never disagree about the same transaction.
 *
 * The posting stage is read from `neo_finance_posting_queue`, so its status is
 * held in the database, not in this page — it survives a refresh, a reopen and
 * a new sign-in. Posting is repeat-safe: retrying a row already recognised
 * returns the same journal instead of writing a second one.
 */
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/common/DataDisplay";
import { SummaryStrip, type SummaryFigure } from "@/components/common/SummaryStrip";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useMpesaReceiptReviewQueue, useDecideMpesaReceiptReview } from "@/lib/pos-data";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DataTable,
  FinanceEmpty,
  FinanceGuard,
  FinanceQueryState,
  FinStatus,
  financeHead,
} from "@/components/finance/FinanceShared";
import { CollectionStage } from "@/components/finance/CollectionStage";
import { money, shortDate, titleCase } from "@/lib/finance";
import { useAuth } from "@/lib/auth";
import { useFinanceFactScope } from "@/lib/finance-data";
import { usePostEligible, usePostSource, usePostingQueue } from "@/lib/finance-posting";
import { supabase } from "@/integrations/supabase/client";
import { guardedRpc } from "@/lib/rpc-guard";

type QueueSearch = { stage?: "collect" | "post" | undefined };

export const Route = createFileRoute("/_shell/finance/queue")({
  validateSearch: (search: Record<string, unknown>): QueueSearch => ({
    stage: search["stage"] === "collect" ? "collect" : search["stage"] === "post" ? "post" : undefined,
  }),
  head: financeHead(
    "Cashier Queue",
    "One queue for money awaiting collection and money awaiting recognition in Finance, with posting status, blockers and a safe retry.",
  ),
  component: () => (
    <FinanceGuard feature="collections" action="view">
      <PaymentQueuePage />
    </FinanceGuard>
  ),
});


const CASHIER_SOURCES = [
  { value: "payment", label: "Till & folio payments" },
  { value: "deposit", label: "Pre-arrival deposits" },
  { value: "pos", label: "Point-of-sale bills" },
  { value: "folio", label: "Room charges" },
  { value: "laundry", label: "Guest laundry" },
  { value: "events", label: "Event bills" },
] as const;

const MODULE_LABEL: Record<string, string> = {
  payment: "Till / folio payment",
  deposit: "Pre-arrival deposit",
  pos: "Point-of-sale bill",
  folio: "Room charge",
  laundry: "Guest laundry",
  events: "Event bill",
};

function PaymentQueuePage() {
  const { can } = useAuth();
  const scope = useFinanceFactScope();
  const postOne = usePostSource();
  const postBatch = usePostEligible();
  const [filter, setFilter] = useState("all");

  /** Recognising money is a separate authority from collecting it. */
  const maySeePosting = can("finance", "reconciliation", "view") || can("finance", "gl", "view");
  const mayPost = can("finance", "reconciliation", "edit") || can("finance", "gl", "post");
  const queue = usePostingQueue(scope, maySeePosting);
  const postModule = CASHIER_SOURCES.find((source) => source.value === filter)?.value;

  const rows = useMemo(() => {
    const all = (maySeePosting ? queue.data ?? [] : []).filter((r) =>
      CASHIER_SOURCES.some((source) => source.value === r.source_module),
    );
    return filter === "all" ? all : all.filter((r) => r.source_module === filter);
  }, [queue.data, filter, maySeePosting]);

  const eligible = rows.filter((r) => r.eligible);
  const blocked = rows.filter((r) => !r.eligible);
  const failed = rows.filter((r) => r.posting_status === "failed");
  const value = eligible.reduce((s, r) => s + Number(r.amount ?? 0), 0);

  const lead: SummaryFigure = {
    id: "queued",
    label: "Waiting to post",
    value: queue.isLoading ? "…" : rows.length,
    hint: "Held in the database — the status survives a refresh",
  };
  const figures: SummaryFigure[] = [
    { id: "eligible", label: "Ready to post", value: queue.isLoading ? "…" : eligible.length },
    { id: "value", label: "Value ready", value: queue.isLoading ? "…" : money(value) },
    {
      id: "blocked",
      label: "Blocked",
      value: queue.isLoading ? "…" : blocked.length,
      tone: blocked.length ? "warning" : "success",
    },
    {
      id: "failed",
      label: "Failed",
      value: queue.isLoading ? "…" : failed.length,
      tone: failed.length ? "destructive" : "success",
    },
  ];

  const search = Route.useSearch();
  const [stage, setStage] = useState<string>(search.stage ?? "collect");

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Finance"
        title="Cashier queue"
        description="One queue, two stages: bills a department has raised and nobody has collected yet, then money taken but not yet recognised in the ledger. Nothing is posted twice, and End of Day reads the same queue."
        actions={
          maySeePosting && mayPost && stage === "post" ? (
            <Button
              disabled={!postModule || eligible.length === 0 || postBatch.isPending}
              onClick={() => {
                if (!postModule) return;
                postBatch.mutate({
                  scope,
                  module: postModule,
                  limit: 50,
                });
              }}
            >
              <RefreshCw className="mr-2 size-4" />
              {postModule ? `Post up to ${Math.min(eligible.length, 50)} ready` : "Select a source to post"}
            </Button>
          ) : null
        }
      />

      <Tabs value={maySeePosting ? stage : "collect"} onValueChange={setStage} className="space-y-4">
        <TabsList>
          <TabsTrigger value="collect">Awaiting collection</TabsTrigger>
          {maySeePosting ? (
            <TabsTrigger value="post">
              Awaiting posting{rows.length ? ` (${rows.length})` : ""}
            </TabsTrigger>
          ) : null}
        </TabsList>

        <TabsContent value="collect">
          <MpesaReceiptReviews branchId={scope.branchId} />
          <CollectionStage />
        </TabsContent>

        <TabsContent value="post" className="space-y-6">
      <SummaryStrip lead={lead} figures={figures} />

      <div className="grid gap-1.5 rounded-xl border border-border/70 bg-card p-4 sm:max-w-xs">

        <Label htmlFor="queue-filter">Source</Label>
        <Select value={filter} onValueChange={setFilter}>
          <SelectTrigger id="queue-filter" aria-label="Filter the queue by source">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All cashier sources</SelectItem>
            {CASHIER_SOURCES.map((f) => (
              <SelectItem key={f.value} value={f.value}>
                {f.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="rounded-xl border border-border/70 bg-card p-4">
        <FinanceQueryState
          isLoading={queue.isLoading}
          error={queue.error}
          isEmpty={rows.length === 0}
          empty={
            <FinanceEmpty
              title="Nothing waiting"
              description="Every cashier payment, deposit, room charge and point-of-sale bill in this period has been recognised in the ledger."
            />
          }
        >
          <DataTable
            unit="queued postings"
            head={[
              "Source",
              "Reference",
              "Date",
              "Amount",
              "Record status",
              "Posting",
              "What it needs",
              "",
            ]}
          >
            {rows.map((r) => (
              <tr key={`${r.source_module}:${r.source_id}`}>
                <td className="py-2 pr-4">
                  {MODULE_LABEL[r.source_module] ?? titleCase(r.source_module)}
                </td>
                <td className="py-2 pr-4 font-mono text-xs">{r.reference ?? "—"}</td>
                <td className="py-2 pr-4 whitespace-nowrap">
                  {r.occurred_on ? shortDate(r.occurred_on) : "—"}
                </td>
                <td className="py-2 pr-4 text-right">{money(r.amount)}</td>
                <td className="py-2 pr-4">{titleCase(String(r.source_status ?? "—"))}</td>
                <td className="py-2 pr-4">
                  <FinStatus value={r.posting_status === "unposted" ? "draft" : r.posting_status} />
                </td>
                <td className="py-2 pr-4 text-muted-foreground">
                  {r.last_error ?? r.required_action}
                </td>
                <td className="py-2 pr-4 text-right">
                  {r.eligible && mayPost ? (
                    <Button
                      size="sm"
                      variant={r.posting_status === "failed" ? "default" : "ghost"}
                      disabled={postOne.isPending}
                      onClick={() =>
                        postOne.mutate({ module: r.source_module, sourceId: r.source_id })
                      }
                    >
                      {r.posting_status === "failed" ? "Retry posting" : "Post"}
                    </Button>
                  ) : (
                    <Link
                      to={r.drill_to}
                      className="text-xs font-medium text-primary underline-offset-4 hover:underline"
                    >
                      Open record
                    </Link>
                  )}
                </td>
              </tr>
            ))}
          </DataTable>
        </FinanceQueryState>
      </div>

      <p className="text-xs text-muted-foreground">
        Recognised payments appear on the{" "}
        <Link to="/finance/general-ledger" className="underline underline-offset-4">
          general ledger
        </Link>{" "}
        with their journal, and End of Day refuses to close the business day while anything here is
        still blocked or failed.
      </p>
        </TabsContent>
      </Tabs>
    </div>

  );
}

function MpesaReceiptReviews({ branchId }: { branchId: string | null }) {
  const queue = useMpesaReceiptReviewQueue(branchId);
  const decide = useDecideMpesaReceiptReview();
  const { organizationId, user } = useAuth();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const rows = (queue.data ?? []).filter((r) =>
    ["pending_approval", "execution_failed"].includes(r.status));
  const notices = useQuery({
    queryKey: ["mpesa-direct-matches", organizationId, user?.id, branchId],
    enabled: Boolean(organizationId && user && rows.some((row) => row.can_approve)),
    queryFn: async () => {
      const { data, error } = await guardedRpc<{
        request_id: string; channel_type: "paybill" | "till" | "legacy";
        transaction_at: string | null; received_at: string;
        payer_name: string | null; account_name: string | null;
      }[]>(
        supabase, "neo_mpesa_direct_notice_matches", { _branch: branchId },
      );
      if (error) throw error;
      return data ?? [];
    },
    refetchInterval: 15_000,
  });

  return (
    <section className="mb-6 space-y-3 rounded-2xl border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">M-Pesa receipt reviews</h2>
          <p className="text-sm text-muted-foreground">
            Match the code and amount against the actual Paybill or Till transaction for the receiving account. A typed receipt code is a claim. Reject it if you cannot match it to money received.
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={queue.isFetching || notices.isFetching}
          onClick={() => {
            void queue.refetch();
            if (rows.some((row) => row.can_approve)) void notices.refetch();
          }}>Refresh reviews</Button>
      </div>
      {queue.isPending ? <p className="text-sm text-muted-foreground">Loading receipt reviews…</p> : null}
      {queue.isError ? (
        <p role="alert" className="text-sm text-destructive">
          Receipt reviews could not be loaded. Refresh before acting.
        </p>
      ) : null}
      {notices.isError ? <p role="status" className="text-sm text-muted-foreground">
        Automatic Paybill/Till matching is unavailable. Check the receiving account before deciding.
      </p> : null}
      {!queue.isPending && !queue.isError && rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No receipts awaiting review in your scope.</p>
      ) : null}
      {!queue.isError ? rows.map((row) => {
        const notice = notices.data?.find((entry) => entry.request_id === row.request_id);
        return (
        <article key={row.request_id} className="space-y-3 rounded-xl border border-border p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="font-semibold">{row.receipt}</h3>
              <p className="text-sm">{row.currency} {row.amount.toFixed(2)}</p>
            </div>
            <span className="text-xs text-muted-foreground">
              {titleCase(row.status.replaceAll("_", " "))}
            </span>
          </div>
          <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{row.evidence}</p>
          {notice ? (
            <div className="space-y-1 text-sm">
              <p>Safaricom status — {notice.channel_type === "paybill" ? "Paybill receipt and bill reference matched" :
                notice.channel_type === "till" ? "Till receipt matched" : "Receipt matched to an unclassified channel"}</p>
              {notice.account_name ? <p>Receiving account — {notice.account_name}</p> : null}
              {notice.transaction_at || notice.received_at ? <p>
                {notice.transaction_at ? "Safaricom transaction time" : "Notice received"} — {new Intl.DateTimeFormat("en-KE", {
                  dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Nairobi",
                }).format(new Date(notice.transaction_at ?? notice.received_at))}
              </p> : null}
              {notice.payer_name ? <p>Payer name from Safaricom — {notice.payer_name}</p> : null}
              <p>NEØ posting — awaiting independent review.</p>
            </div>
          ) : !notices.isPending && !notices.isError && row.can_approve ? (
            <p className="text-sm text-muted-foreground">No matching Safaricom confirmation. Check the receiving account evidence.</p>
          ) : null}
          {row.execution_error ? (
            <p className="text-sm text-destructive">{row.execution_error}</p>
          ) : null}
          {row.can_approve ? (
            <div className="space-y-3">
              <Label htmlFor={`receipt-note-${row.request_id}`}>Your decision evidence</Label>
              <Textarea id={`receipt-note-${row.request_id}`}
                value={notes[row.request_id] ?? ""} maxLength={1500}
                placeholder="Record what you checked in the receiving account."
                onChange={(e) => setNotes((old) => ({
                  ...old, [row.request_id]: e.target.value,
                }))} />
              <div className="flex flex-wrap gap-2">
                {([
                  ["approved", row.status === "execution_failed" ? "Retry confirmation" : "Approve receipt"],
                  ["returned", "Return for correction"],
                  ["rejected", "Reject receipt"],
                ] as const).map(([action, label]) => (
                  <Button key={action} size="sm"
                    variant={action === "approved" ? "default" : "outline"}
                    disabled={decide.isPending || (notes[row.request_id]?.trim().length ?? 0) < 10}
                    onClick={() => decide.mutate({
                      requestId: row.request_id, paymentId: row.payment_id,
                      action, note: notes[row.request_id] ?? "",
                    })}>
                    {label}
                  </Button>
                ))}
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Awaiting cashier or authorized supervisor review.</p>
          )}
        </article>
        );
      }) : null}
    </section>
  );
}
