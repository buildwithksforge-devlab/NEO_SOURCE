import { assertQuotationSubmitted, quotationBlockReason } from "@/lib/supplier-quotation-workflow";
import { SupplierAvailabilityForm } from "@/components/partner/SupplierAvailabilityForm";
import { SupplierRfqMessages } from "@/components/partner/SupplierRfqMessages";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { guardedRpc } from "@/lib/rpc-guard";
import { supabase } from "@/integrations/supabase/client";

type RequestedLine = { id: string; description: string; quantity: number; unit: string };
type SupplierRfq = {
  id: string;
  rfq_number: string;
  title: string | null;
  notes: string | null;
  closes_at: string | null;
  currency: string | null;
  lines: RequestedLine[];
  response_state?: string;
  dispatch_state?: string;
  response: { number: string; total: number; status: string; submitted_at: string } | null;
};
type Price = { unit_price: string; tax_rate: string; lead_time_days: string; notes: string };

export function SupplierRfqs({ branchId, relationshipId, userId }: { branchId: string; relationshipId: string; userId: string }) {
  const qc = useQueryClient();
  const attempts = useRef(new Map<string, { fingerprint: string; id: string }>());
  const queryKey = ["partner-supplier-rfqs", branchId, relationshipId, userId];
  const rfqs = useQuery({
    queryKey,
    retry: false,
    staleTime: 10_000,
    refetchInterval: 20_000,
    refetchIntervalInBackground: false,
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_partner_supplier_rfqs", {
        _branch: branchId, _relationship: relationshipId,
      });
      if (error) throw new Error(error.message);
      if (!Array.isArray(data) || data.some((row: unknown) => !row || typeof row !== "object" || !("lines" in row) || !Array.isArray(row.lines)))
        throw new Error("Supplier invitations could not be verified. Refresh and try again.");
      return data as SupplierRfq[];
    },
  });
  const submit = useMutation({
    mutationFn: async (input: { rfq: SupplierRfq; prices: Record<string, Price>; terms: string }) => {
      const blocked = quotationBlockReason(input.rfq);
      if (blocked) throw new Error(blocked);
      const lines = input.rfq.lines.map((line) => {
        const p = input.prices[line.id];
        if (!p || p.unit_price.trim() === "" || !Number.isFinite(Number(p.unit_price)) || Number(p.unit_price) < 0 || Number(p.unit_price) > 100000000)
          throw new Error(`Enter a valid unit price for ${line.description}`);
        const tax = p.tax_rate.trim() === "" ? 0 : Number(p.tax_rate);
        const lead = p.lead_time_days.trim() === "" ? null : Number(p.lead_time_days);
        if (!Number.isFinite(tax) || tax < 0 || tax > 100 ||
          (lead !== null && (!Number.isInteger(lead) || lead < 0 || lead > 3650)))
          throw new Error(`Check the tax rate and lead time for ${line.description}`);
        return { request_line_id: line.id, unit_price: Number(p.unit_price), tax_rate: tax,
          lead_time_days: lead, notes: p.notes.trim() || null };
      });
      const fingerprint = JSON.stringify({ branchId, relationshipId, rfq: input.rfq.id, lines, terms: input.terms.trim() });
      const key = `${branchId}:${relationshipId}:${input.rfq.id}`;
      let attempt = attempts.current.get(key);
      if (!attempt || attempt.fingerprint !== fingerprint) {
        attempt = { fingerprint, id: crypto.randomUUID() };
        attempts.current.set(key, attempt);
      }
      const { data, error } = await guardedRpc(supabase, "neo_partner_supplier_quote_submit", {
        _branch: branchId, _relationship: relationshipId, _rfq: input.rfq.id,
        _lines: lines, _notes: input.terms.trim() || null, _attempt: attempt.id,
      });
      if (error) throw new Error(error.message);
      return assertQuotationSubmitted(data);
    },
    onSuccess: (_result, input) => {
      attempts.current.delete(`${branchId}:${relationshipId}:${input.rfq.id}`);
      void qc.invalidateQueries({ queryKey });
    },
  });

  if (rfqs.isLoading) return <p className="mt-4 text-sm text-white/70">Loading invitations…</p>;
  if (rfqs.error) return <div className="mt-4 text-sm text-white/80">
    <p role="alert">Could not verify supplier invitations. Retry to see the latest status.</p>
    <button type="button" className="neo-commerce-primary mt-3" onClick={() => void rfqs.refetch()}>Retry invitations</button>
  </div>;
  if (!rfqs.data?.length) return <p className="mt-4 text-sm text-white/70">No RFQs have been addressed to your business at this property.</p>;
  return <div className="mt-4 space-y-4">{rfqs.data.map((rfq) =>
    <div key={`${branchId}:${relationshipId}:${rfq.id}`}>
          <SupplierRfqForm
            rfq={rfq}
            onSubmit={(prices, terms) =>
              submit.mutateAsync({ rfq, prices, terms })
            }
          />
          <SupplierAvailabilityForm
            branchId={branchId}
            relationshipId={relationshipId}
            rfq={rfq}
          />
          <SupplierRfqMessages
            rfqId={rfq.id}
            branchId={branchId}
            relationshipId={relationshipId}
          />
        </div>
  )}</div>;
}

function SupplierRfqForm({ rfq, onSubmit }: {
  rfq: SupplierRfq;
  onSubmit: (prices: Record<string, Price>, terms: string) => Promise<unknown>;
}) {
  const [prices, setPrices] = useState<Record<string, Price>>({});
  const [terms, setTerms] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const blocked = quotationBlockReason(rfq);
  const submitting = useRef(false);
  useEffect(() => { setPrices({}); setTerms(""); }, [rfq.id]);
  const change = (id: string, field: keyof Price, value: string) =>
    setPrices((current) => ({ ...current, [id]: {
      unit_price: "", tax_rate: "", lead_time_days: "", notes: "", ...current[id], [field]: value,
    } }));
  const estimate = rfq.lines.reduce((sum, line) => {
    const p = prices[line.id];
    return sum + (Number(line.quantity) * Number(p?.unit_price || 0) * (1 + Number(p?.tax_rate || 0) / 100));
  }, 0);
  return <section className="neo-pub-card min-w-0 p-5" aria-label={`RFQ ${rfq.rfq_number}`}>
    <h2 className="text-base font-semibold text-white">{rfq.rfq_number} · {rfq.title || "Request for quotation"}</h2>
    <p className="mt-1 text-xs text-white/65">{rfq.closes_at ? `Closes ${new Date(rfq.closes_at).toLocaleString()}` : "No closing date set"}</p>
    {rfq.notes && <p className="mt-2 whitespace-pre-wrap text-sm text-white/75">{rfq.notes}</p>}
    {rfq.response && <p className="mt-3 text-sm text-white/80">Your {rfq.response.status} quote: {rfq.response.number} · {Number(rfq.response.total).toLocaleString()} {rfq.currency ?? ""}</p>}
    <div className="mt-4 space-y-3">{rfq.lines.map((line) => <div key={line.id} className="rounded-xl border border-white/15 p-3">
      <p className="text-sm font-medium text-white">{line.description} · {line.quantity} {line.unit}</p>
      <p className="mt-1 text-xs text-white/60">Quote your price for one {line.unit || "unit"}, before tax. Check the unit and quantity before submitting.</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-3">
        <label className="text-xs text-white/70">Unit price ({rfq.currency ?? "property currency"})<input aria-label={`${line.description} unit price`} type="number" min="0" step="0.01" inputMode="decimal" disabled={Boolean(blocked) || pending} value={prices[line.id]?.unit_price ?? ""} onChange={(e) => change(line.id, "unit_price", e.target.value)} className="mt-1 w-full rounded-lg border border-white/20 bg-white/10 p-2 text-white" /></label>
        <label className="text-xs text-white/70">Tax rate (%)<input aria-label={`${line.description} tax rate`} type="number" min="0" max="100" step="0.01" disabled={Boolean(blocked) || pending} value={prices[line.id]?.tax_rate ?? ""} onChange={(e) => change(line.id, "tax_rate", e.target.value)} className="mt-1 w-full rounded-lg border border-white/20 bg-white/10 p-2 text-white" /></label>
        <label className="text-xs text-white/70">Lead time (days)<input aria-label={`${line.description} lead time`} type="number" min="0" step="1" disabled={Boolean(blocked) || pending} value={prices[line.id]?.lead_time_days ?? ""} onChange={(e) => change(line.id, "lead_time_days", e.target.value)} className="mt-1 w-full rounded-lg border border-white/20 bg-white/10 p-2 text-white" /></label>
      </div>
      <input aria-label={`${line.description} notes`} placeholder="Item specification or availability (optional)" disabled={Boolean(blocked) || pending} value={prices[line.id]?.notes ?? ""} onChange={(e) => change(line.id, "notes", e.target.value)} className="mt-2 w-full rounded-lg border border-white/20 bg-white/10 p-2 text-sm text-white placeholder:text-white/50" />
    </div>)}</div>
    {!blocked && rfq.lines.length > 0 && <div className="mt-4">
      <label className="text-xs text-white/70">Payment and delivery terms<textarea value={terms} onChange={(e) => setTerms(e.target.value)} rows={2} className="mt-1 w-full rounded-lg border border-white/20 bg-white/10 p-2 text-sm text-white" /></label>
      <p className="mt-2 text-sm text-white/80">Estimated quote including entered tax: {estimate.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {rfq.currency ?? ""}</p>
      {rfq.response && <p className="mt-1 text-xs text-white/65">Submitting revised prices preserves your previous quotation in the audit history.</p>}
      <button type="button" disabled={pending} onClick={async () => { if (submitting.current) return; submitting.current = true; setPending(true); setMessage(""); try {
        const result = await onSubmit(prices, terms) as { quotation_number: string };
        setMessage(`Quotation ${result.quotation_number} submitted to Procurement.`);
      } catch (error) { setMessage(error instanceof Error ? error.message : "Could not submit the quotation."); }
      finally { submitting.current = false; setPending(false); } }} className="mt-3 rounded-lg bg-white px-4 py-2 text-sm font-semibold text-[#020A1C] disabled:opacity-50">{pending ? "Submitting…" : rfq.response ? "Submit revised quote" : "Submit quotation"}</button>
    </div>}
    {blocked && <p className="mt-3 text-sm text-white/70">{blocked}</p>}
    {message && <p role="status" className="mt-3 text-sm text-white">{message}</p>}
  </section>;
}
