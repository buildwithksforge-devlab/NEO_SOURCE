import { invalidateSupplyViews } from "@/lib/supply-view-refresh";
/**
 * Stores ↔ Procurement lifecycle.
 *
 * Requisition → approval → purchase order → receipt → stock, plus store issues
 * and returns. Every write goes through one transactional database routine that
 * checks capability and property scope itself, and every submission carries a
 * fresh attempt key so a retry replays the original outcome instead of creating
 * a second document or a second stock movement.
 */
import { guardedRpc } from "@/lib/rpc-guard";
import { requireSavedRecord } from "@/lib/durable-command-result";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth";
import { useActivePropertyFilter } from "@/lib/branch-filter";

// The procurement trail spans many generated table types; call sites narrow.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

export type LifecycleResult = Record<string, unknown>;

/** One key per user submission, not per attempt — retries must reuse it. */
export function newAttemptKey(): string {
  return crypto.randomUUID();
}

export type IssueLineInput = { stock_item_id: string; quantity: number; unit?: string };

function useLifecycleInvalidate() {
  const qc = useQueryClient();
  return (...keys: string[]) => invalidateSupplyViews(qc, keys);
}

function replayNote(data: LifecycleResult, message: string) {
  if (data["replayed"] === true) toast.info("Already recorded — showing the original result.");
  else toast.success(message);
}

/* ------------------------------ requisitions ------------------------------ */

export function useSubmitRequisition() {
  const invalidate = useLifecycleInvalidate();
  return useMutation({
    mutationFn: async ({ requestId, attemptKey }: { requestId: string; attemptKey: string }) => {
      const { data, error } = await guardedRpc(db, "neo_procurement_request_submit", {
        _request: requestId,
        _attempt: attemptKey,
      });
      if (error) throw new Error(error.message);
      return (data ?? {}) as LifecycleResult;
    },
    onSuccess: (data) => {
      const refresh = invalidate();
      replayNote(data, `Requisition ${String(data["request_number"] ?? "")} sent for approval`);
      return refresh;
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export function useDecideRequisition() {
  const invalidate = useLifecycleInvalidate();
  return useMutation({
    mutationFn: async ({
      requestId,
      decision,
      reason,
    }: {
      requestId: string;
      decision: "approve" | "reject";
      reason?: string;
    }) => {
      const { data, error } = await guardedRpc(db, "neo_procurement_request_decide", {
        _request: requestId,
        _decision: decision,
        _reason: reason ?? null,
      });
      if (error) throw new Error(error.message);
      return (data ?? {}) as LifecycleResult;
    },
    onSuccess: (data) => {
      const refresh = invalidate();
      toast.success(`Requisition ${String(data["status"] ?? "updated")}`);
      return refresh;
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export function useCreateOrderFromRequest() {
  const invalidate = useLifecycleInvalidate();
  return useMutation({
    mutationFn: async (input: {
      requestId: string;
      supplierId: string;
      expectedDate?: string | null;
      locationId?: string | null;
      attemptKey: string;
    }) => {
      const { data, error } = await guardedRpc(db, "neo_procurement_order_from_request", {
        _request: input.requestId,
        _supplier: input.supplierId,
        _expected: input.expectedDate ?? null,
        _attempt: input.attemptKey,
        _location: input.locationId ?? null,
      });
      if (error) throw new Error(error.message);
      return (data ?? {}) as LifecycleResult;
    },
    onSuccess: (data) => {
      const refresh = invalidate();
      replayNote(data, `Purchase order ${String(data["order_number"] ?? "")} raised`);
      return refresh;
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export function useApproveOrder() {
  const invalidate = useLifecycleInvalidate();
  return useMutation({
    mutationFn: async ({ orderId, reason }: { orderId: string; reason?: string }) => {
      const { data, error } = await guardedRpc(db, "neo_procurement_order_approve", {
        _order: orderId,
        _reason: reason ?? null,
      });
      if (error) throw new Error(error.message);
      return (data ?? {}) as LifecycleResult;
    },
    onSuccess: () => {
      const refresh = invalidate();
      toast.success("Purchase order approved");
      return refresh;
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/**
 * Procurement prices a requested line before the request goes for approval.
 * The request total is recalculated by the database, never by the screen.
 */
export function useSetRequestLinePrice() {
  const invalidate = useLifecycleInvalidate();
  return useMutation({
    mutationFn: async ({ lineId, unitPrice }: { lineId: string; unitPrice: number }) => {
      const { data, error } = await guardedRpc(db, "neo_procurement_request_price_line", {
        _line: lineId,
        _price: unitPrice,
      });
      if (error) throw new Error(error.message);
      return (data ?? {}) as LifecycleResult;
    },
    onSuccess: () => {
      const refresh = invalidate();
      toast.success("Estimated price saved");
      return refresh;
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/* --------------------------- issues and returns --------------------------- */

export function useStoreIssue() {
  const invalidate = useLifecycleInvalidate();
  return useMutation({
    mutationFn: async (input: {
      locationId: string;
      lines: IssueLineInput[];
      attemptKey: string;
      departmentId?: string | null;
      reason: string;
      direction: "issue" | "return";
    }) => {
      if (!input.locationId?.trim() || !input.attemptKey?.trim() || !input.reason?.trim())
        throw new Error("Choose a store, provide a reason and retain the submission reference.");
      if (!["issue", "return"].includes(input.direction))
        throw new Error("Choose issue or return.");
      if (
        !input.lines.length ||
        input.lines.some(
          (line) =>
            !line.stock_item_id?.trim() || !Number.isFinite(line.quantity) || line.quantity <= 0,
        )
      )
        throw new Error("Every stock line needs an item and finite positive quantity.");
      const { data, error } = await guardedRpc(db, "neo_stores_issue", {
        _location: input.locationId,
        _lines: input.lines,
        _attempt: input.attemptKey,
        _department: input.departmentId ?? null,
        _reason: input.reason,
        _direction: input.direction,
      });
      if (error) throw new Error(error.message);
      const saved = requireSavedRecord(
        data,
        ["direction", "location_id"],
        "The stock movement was not confirmed.",
      );
      if (
        saved["ok"] !== true ||
        saved["direction"] !== input.direction ||
        saved["location_id"] !== input.locationId ||
        saved["lines"] !== input.lines.length ||
        !Array.isArray(saved["movements"]) ||
        saved["movements"].length !== input.lines.length ||
        saved["movements"].some(
          (id) =>
            typeof id !== "string" ||
            !id.trim() ||
            ["null", "undefined"].includes(id.trim().toLowerCase()),
        )
      )
        throw new Error("The server did not confirm all requested stock movements.");
      return saved;
    },
    onSuccess: (data) => {
      const refresh = invalidate();
      if (
        Number(data["value"]) > 0 &&
        (typeof data["journal_id"] !== "string" || !data["journal_id"])
      )
        toast.warning("Stock movement saved; Finance journal still needs attention.");
      else
        replayNote(
          data,
          data["direction"] === "return" ? "Return posted to stock" : "Issue posted from stock",
        );
      return refresh;
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/* ------------------------------- low stock -------------------------------- */

export function useLowStockScan() {
  const { branchId } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useMutation({
    mutationFn: async () => {
      const { data, error } = await guardedRpc(db, "neo_stores_low_stock_scan", {
        _branch: branchId ?? null,
      });
      if (error) throw new Error(error.message);
      return (data ?? {}) as LifecycleResult;
    },
    onSuccess: (data) => {
      const found = Number(data["items_below_minimum"] ?? 0);
      if (found === 0) toast.success("Nothing is below its minimum level");
      else
        toast.warning(`${found} item${found === 1 ? "" : "s"} below minimum — buyers notified`);
    },
    onError: (e: Error) => toast.error(e.message),
    meta: { organizationId },
  });
}

/* --------------------------------- reads ---------------------------------- */

/** Purchase orders that are open for receiving, with their outstanding lines. */
export function useReceivableOrders() {
  const { organizationId } = useAuth();
  const { branchId, filterKey } = useActivePropertyFilter();

  return useQuery({
    queryKey: ["procurement", "blind-receiving", organizationId, filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      const { data, error } = await guardedRpc(db, "neo_blind_receiving_orders", {});

      if (error) throw new Error(error.message);

      const rows = Array.isArray(data) ? data : [];

      return rows
        .filter((order: any) => !branchId || order.branch_id === branchId)
        .map((order: any) => ({
          id: order.id,
          order_number: order.order_number,
          supplier_name: order.supplier_name,
          branch_id: order.branch_id,
          deliver_to_location_id: order.deliver_to_location_id,
          has_selected_quotation: order.has_selected_quotation === true,
          items: Array.isArray(order.items) ? order.items : [],
        }));
    },
  });
}

export function outstandingOf(line: Record<string, unknown>): number {
  const ordered = Number(line["quantity"] ?? 0);
  const cancelled = Number(line["cancelled_quantity"] ?? 0);
  // Physical deliveries include goods that were rejected. Only accepted goods
  // fulfil the order; rejected goods may still need replacing by the supplier.
  const accepted = Number(
    line["accepted_quantity"] ??
      Math.max(
        Number(line["received_quantity"] ?? 0) -
          Number(line["rejected_quantity"] ?? 0) -
          Number(line["damaged_quantity"] ?? 0) -
          Number(line["returned_quantity"] ?? 0),
        0,
      ),
  );
  return Math.max(ordered - cancelled - accepted, 0);
}
