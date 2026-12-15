import {canVerifyRegisterRow,isDepositRegisterRow,paymentEvidenceLabel} from '@/lib/payment-register-contract';
﻿/**
 * The payment register — every collection, whatever module took it.
 *
 * Rows come from one source (`neo_payment_register`), which the database keeps
 * in step with folio payments, till payments, event payments and M-Pesa
 * requests. Nothing here is inferred in the browser: a payment shows the stage
 * the record itself has reached, so a request that was merely sent can never
 * read as money received.
 */
import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";
import { PageHeader } from "@/components/common/DataDisplay";
import { SummaryStrip, type SummaryFigure } from "@/components/common/SummaryStrip";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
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
import { shortDate, titleCase } from "@/lib/finance";
import { formatFigureExact, formatMoneyExact } from "@/lib/money-format";
import { useFinanceFactScope } from "@/lib/finance-data";
import { useAuth } from "@/lib/auth";
import { usePaymentLifecycle, type PaymentLifecycleRow } from "@/lib/payment-lifecycle";
import { DeliveryTillVerification } from "@/components/finance/DeliveryTillVerification";
import {
  PAYMENT_STATES,
  PAYMENT_REGISTER_LIMIT,
  PAYMENT_STATE_HINT,
  PAYMENT_STATE_LABEL,
  registerCurrency,
  summarisePaymentRegisterByCurrency,
  usePaymentRegister,
  useVerifyManualTender,
  type PaymentAttempt,
  type PaymentState,
  type PaymentRegisterTotals,
} from "@/lib/payment-register";

export const Route = createFileRoute("/_shell/finance/payments")({
  head: financeHead(
    "Payment Register",
    "Every payment taken across rooms, restaurants, events and M-Pesa, with the exact stage each one has reached.",
  ),
  component: () => (
    <FinanceGuard feature="collections">
      <PaymentsPage />
    </FinanceGuard>
  ),
});

const MODULE_LABEL: Record<string, string> = {
  pms: "Rooms & folios",
  deposit: "Reservation deposits",
  pos: "Restaurant & bar",
  events: "Events",
  mpesa: "M-Pesa",
  finance: "Finance",
};

function PaymentsPage() {
  const scope = useFinanceFactScope();
  const { can } = useAuth();
  const [stateFilter, setStateFilter] = useState<"all" | PaymentState>("all");
  const [moduleFilter, setModuleFilter] = useState("all");
  const verify = useVerifyManualTender();

  const register = usePaymentRegister({
    branchId: scope.branchId,
    from: scope.from,
    to: scope.to,
  });

  const rows = useMemo(() => {
    const all = register.data ?? [];
    return all.filter(
      (r) =>
        (stateFilter === "all" || r.state === stateFilter) &&
        (moduleFilter === "all" || r.source_module === moduleFilter),
    );
  }, [register.data, stateFilter, moduleFilter]);

  const modules = useMemo(
    () => Array.from(new Set((register.data ?? []).map((r) => r.source_module))).sort(),
    [register.data],
  );

  // The canonical lifecycle decides whether money is in the ledger; the register
  // row only says what the collecting module recorded.
  const lifecycle = usePaymentLifecycle({
    branchId: scope.branchId,
    from: scope.from,
    to: scope.to,
  });
  const ledgerByPayment = useMemo(() => {
    const map = new Map<string, Pick<PaymentLifecycleRow, "stage" | "journalNumber">>();
    if (!lifecycle.error) {
      for (const l of lifecycle.data ?? []) {
        map.set(l.paymentId, { stage: l.stage, journalNumber: l.journalNumber });
      }
    }
    return map;
  }, [lifecycle.data, lifecycle.error]);

  const { summaries, unresolvedCurrencyCount } = useMemo(() => summarisePaymentRegisterByCurrency(rows), [rows]);
  const mayVerify = can("finance", "approve") || can("finance", "collections.approve");

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Finance"
        title="Payment register"
        description="Follow collections from request through confirmation and ledger posting. Check bank reconciliation for settlement."
      />

      {register.data && !register.error ? (
        <>
          {lifecycle.error ? (
            <p role="status" className="text-sm text-muted-foreground">
              Ledger details could not be loaded. Collection status comes from the Payment Register.
            </p>
          ) : lifecycle.isLoading ? (
            <p role="status" className="text-sm text-muted-foreground">Loading journal details…</p>
          ) : null}
          {register.data.length >= PAYMENT_REGISTER_LIMIT ? (
            <p role="status" className="text-sm text-muted-foreground">
              Totals cover the latest {PAYMENT_REGISTER_LIMIT.toLocaleString()} records returned. Narrow the date range for a complete view.
            </p>
          ) : null}
          {unresolvedCurrencyCount ? (
            <p role="status" className="text-sm text-muted-foreground">
              Currency totals exclude {unresolvedCurrencyCount} {unresolvedCurrencyCount === 1 ? "record" : "records"} with missing or invalid currency codes.
            </p>
          ) : null}
          {summaries.map(({ currency, totals }) => <CurrencySummary key={currency} currency={currency} totals={totals} />)}
        </>
      ) : null}

      {mayVerify ? <DeliveryTillVerification /> : null}

      <div className="flex flex-wrap items-end gap-4">
        <div>
          <Label className="text-xs text-muted-foreground">Stage</Label>
          <Select
            value={stateFilter}
            onValueChange={(v) => setStateFilter(v as typeof stateFilter)}
          >
            <SelectTrigger className="w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Any stage</SelectItem>
              {PAYMENT_STATES.map((s) => (
                <SelectItem key={s} value={s}>
                  {PAYMENT_STATE_LABEL[s]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label className="text-xs text-muted-foreground">Taken by</Label>
          <Select value={moduleFilter} onValueChange={setModuleFilter}>
            <SelectTrigger className="w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Everywhere</SelectItem>
              {modules.map((m) => (
                <SelectItem key={m} value={m}>
                  {MODULE_LABEL[m] ?? titleCase(m)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <p className="text-xs text-muted-foreground">
          {shortDate(scope.from)} – {shortDate(scope.to)}
        </p>
      </div>

      <FinanceQueryState
        isLoading={register.isLoading}
        error={register.error}
        isEmpty={rows.length === 0}
        empty={
          <FinanceEmpty
            title="No payments in this period"
            description="Payments appear here the moment a folio, till, event or M-Pesa collection is started."
          />
        }
      >
        <DataTable
          head={["Reference", "Taken by", "Method", "Stage", "Amount", "Verified", ""]}
          unit="payments"
        >
          {rows.map((r) => (
            <Row
              key={r.id}
              row={r}
              ledger={ledgerByPayment.get(r.payment_id) ?? null}
              mayVerify={mayVerify}
              onVerify={(id) => verify.mutate({ attemptId: id })}
              busy={verify.isPending}
            />
          ))}
        </DataTable>
      </FinanceQueryState>
    </div>
  );
}

function CurrencySummary({ currency, totals }: { currency: string; totals: PaymentRegisterTotals }) {
  const figures: SummaryFigure[] = [
    { id: "posted", label: "In the ledger", value: formatMoneyExact(totals.posted, currency) },
    {
      id: "awaiting",
      label: "Awaiting confirmation",
      value: formatMoneyExact(totals.awaiting, currency),
      hint: totals.awaitingCount ? `${totals.awaitingCount} waiting` : "Nothing waiting",
    },
    {
      id: "unsuccessful",
      label: "Failed, cancelled or timed out",
      value: formatMoneyExact(totals.unsuccessful, currency),
      hint: totals.unsuccessfulCount ? `${totals.unsuccessfulCount} attempts` : "None",
      tone: totals.unsuccessfulCount ? "destructive" : "default",
    },
    {
      id: "unverified",
      label: "Unverified tenders",
      value: String(totals.unverified),
      hint: totals.unverified ? "Outside evidence still needs checking" : "All checked",
      tone: totals.unverified ? "destructive" : "default",
    },
  ];
  return <SummaryStrip figures={figures} lead={{
    id: "received",
    label: "Confirmed collections",
    value: formatMoneyExact(totals.received, currency),
    hint: `${totals.receivedCount} ${totals.receivedCount === 1 ? "collection" : "collections"}`,
  }} />;
}

function Row({
  row,
  ledger,
  mayVerify,
  onVerify,
  busy,
}: {
  row: PaymentAttempt;
  ledger: Pick<PaymentLifecycleRow, "stage" | "journalNumber"> | null;
  mayVerify: boolean;
  onVerify: (id: string) => void;
  busy: boolean;
}) {
  const confirmed = row.state === "confirmed" || row.state === "posted";
  const displayState = confirmed && ledger?.stage === "in_ledger" ? "posted" : row.state;
  const needsVerification = row.manual_tender && confirmed && !row.verified_at;
  const currency = registerCurrency(row.currency);
  return (
    <tr>
      <td className="py-2 pr-4 font-medium">
        {row.reference ?? "—"}
        <span className="block text-xs text-muted-foreground">
          {shortDate(row.requested_at)}
          {row.environment ? ` · ${row.environment}` : ""}
        </span>
      </td>
      <td className="py-2 pr-4">
        {MODULE_LABEL[row.source_module] ?? titleCase(row.source_module)}
      </td>
      <td className="py-2 pr-4">
        {titleCase(row.method.replace(/-/g, " "))}
        <span className="block text-xs text-muted-foreground">{paymentEvidenceLabel(row)}</span>
      </td>
      <td className="py-2 pr-4">
        <FinStatus value={PAYMENT_STATE_LABEL[displayState]} />
        <span className="block text-xs text-muted-foreground">
          {ledger?.journalNumber ?? row.state_detail ?? PAYMENT_STATE_HINT[row.state]}
        </span>
      </td>
      <td className="py-2 pr-4 tabular-nums">
        {currency ? formatMoneyExact(row.amount, currency) : `${formatFigureExact(row.amount)} · Currency missing`}
        {row.change_due ? (
          <span className="block text-xs text-muted-foreground">
            Change {currency ? formatMoneyExact(row.change_due, currency) : formatFigureExact(row.change_due)}
          </span>
        ) : null}
      </td>
      <td className="py-2 pr-4 text-xs">
        {row.verified_at ? (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <ShieldCheck className="h-3.5 w-3.5" /> {shortDate(row.verified_at)}
          </span>
        ) : needsVerification ? (
          <span className="text-destructive">Not checked</span>
        ) : (
          "—"
        )}
      </td>
      <td className="py-2">
        {isDepositRegisterRow(row) && row.source_record_id ? <Link to="/pms/reservations/$id" params={{id:row.source_record_id}} className="text-sm underline">View reservation</Link> : null}
        {canVerifyRegisterRow(row) && mayVerify ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onVerify(row.id)}>
            Verify
          </Button>
        ) : null}
      </td>
    </tr>
  );
}

