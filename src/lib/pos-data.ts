import { isValidPosReportingDate } from "@/lib/pos-reporting-dates";
import { requireVoidResult } from "@/lib/pos-void-result";
import { rejectBusinessFailure, requireSavedRecord, requirePosPaymentResult, requireMpesaReceiptReviewResult } from "@/lib/durable-command-result";
import { invalidateSupplyViews } from "@/lib/supply-view-refresh";
import { invalidatePaymentViews } from "@/lib/payment-view-refresh";
import {POS_OPEN_FILTER} from '@/lib/pos-payment-display';
import { stableIdempotencyKey, stableIdempotencyUuid } from "@/lib/transaction-scope";
import { useScopedRealtime } from "@/lib/realtime-scope";
import { guardedRpc } from "@/lib/rpc-guard";
import { isHalt, settlementOutcome } from "@/lib/command-outcome";
import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth";
import { useBranchOptions } from "@/lib/branches";
import { useActivePropertyFilter, useWriteBranchId } from "@/lib/branch-filter";
import { useDataScope } from "@/lib/data-scope";
import {
  DEFAULT_POS_SETTINGS,
  ORDER_TRANSITIONS,
  allowedTransitions,
  generateOrderNumber,
  lineTotal,
  titleCase,
  type PosSettings,
} from "@/lib/pos";
import { withGuardCapture } from "@/lib/guard-violations";
import { savePosItemSelection } from "@/lib/pos-item-selection";
import { serveOrderProductionItem } from "@/lib/order-production-coverage";

const POS_COLLECTION_PAGE_SIZE = 500;
const POS_COLLECTION_MAX_ROWS = 50_000;

type PosCollectionPage<T> = {
  data: T[] | null;
  error: unknown;
  count: number | null;
};

/**
 * Read a bounded operational collection in stable pages. PostgREST applies a
 * configured row ceiling to a single response; silently accepting that first
 * response can hide active tickets, tables, or menu entries. Exact counts let
 * us fail visibly if the collection changes while its pages are being read.
 */
async function loadCompletePosCollection<T>(
  label: string,
  loadPage: (from: number, to: number) => PromiseLike<PosCollectionPage<T>>,
): Promise<T[]> {
  let expectedCount: number | null = null;
  const rows: T[] = [];

  for (let from = 0; from <= POS_COLLECTION_MAX_ROWS; from += POS_COLLECTION_PAGE_SIZE) {
    const { data, error, count } = await loadPage(from, from + POS_COLLECTION_PAGE_SIZE - 1);
    if (error) throw error;
    if (count === null) throw new Error(`${label} count could not be verified. Refresh before continuing.`);
    if (count > POS_COLLECTION_MAX_ROWS) {
      throw new Error(`${label} exceeds the safe display limit. Narrow the property or station scope.`);
    }
    if (expectedCount === null) expectedCount = count;
    else if (expectedCount !== count) {
      throw new Error(`${label} changed while loading. Refresh before continuing.`);
    }

    const page = data ?? [];
    rows.push(...page);
    if (rows.length === expectedCount) return rows;
    if (page.length < POS_COLLECTION_PAGE_SIZE || rows.length > expectedCount) {
      throw new Error(`${label} returned an incomplete page. Refresh before continuing.`);
    }
  }

  throw new Error(`${label} could not be loaded completely within the safe display limit.`);
}

/** Advisory only: the database stock gate still validates quantities when sending. */
export function usePosStockAvailability(branchId: string | null | undefined, channel?: string, allowed = true) {
  const { organizationId, user } = useAuth();
  const cache = useQueryClient();
  const options = {
    queryKey: ["pos", "stock-availability", organizationId, user?.id, branchId ?? "none", channel ?? "none"],
    enabled: Boolean(allowed && organizationId && user?.id && branchId),
    // The whole-menu read is expensive and the server already validates stock
    // when an order is sent. Keep one property/channel snapshot fresh through
    // most of the 30-second foreground polling window so item taps don't each
    // wait for another full-menu availability RPC.
    staleTime: 25_000,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    queryFn: async () => {
      type Availability = { menu_item_id: string; available: boolean; reason: string | null }[];
      const { data, error } = await guardedRpc<Availability>(supabase, "neo_pos_department_menu_availability", {
        _branch: branchId, _channel: channel ?? null,
      });
      if (error) throw error;
      if (!Array.isArray(data)) {
        throw new Error("Departmental stock availability could not be verified.");
      }
      const unavailable = new Map<string, string>();
      for (const row of data) {
        if (row.available === false) unavailable.set(row.menu_item_id, row.reason || "Out of stock");
      }
      return unavailable;
    },
  };
  const query = useQuery(options);
  return {
    ...query,
    checkItem: async (id: string) => {
      if (!options.enabled) throw new Error("Stock is unavailable for this order's property or access.");
      // An availability read checks the whole menu. Reuse a fresh result for
      // another click in the same session; the send command checks actual stock.
      return (await cache.fetchQuery(options)).get(id) ?? null;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Reference data
 * ------------------------------------------------------------------ */

export function useStations() {
  const { organizationId } = useAuth();
  const { branchId, filterKey } = useActivePropertyFilter();
  return useQuery({
    queryKey: ["pos", "stations", organizationId, branchId ?? "all", filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      return loadCompletePosCollection("Production stations", (from, to) => {
        let q = supabase
          .from("operational_stations")
          .select("id, name, code, station_type, department_id, branch_id, color, active", { count: "exact" })
          .eq("status", "active")
          .eq("active", true)
          .order("sort_order")
          .order("name")
          .order("id")
          .range(from, to);
        if (branchId) q = q.eq("branch_id", branchId);
        return q;
      });
    },
  });
}

/** POS property picker — projects the shared organisation-scoped list. */
export function useBranches() {
  return useBranchOptions();
}


/* ------------------------------------------------------------------ *
 * Floor: areas, tables, reservations
 * ------------------------------------------------------------------ */

/**
 * Floor areas the signed-in member of staff may actually work.
 *
 * The outlet scope is decided by the database (`public.neo_floor_areas`), from
 * the department the person belongs to: bar staff get bar areas, restaurant
 * staff get restaurant, coffee and room-service areas, and whole-house roles
 * get everything. The screen never widens that.
 */
export function useRestaurantAreas() {
  const { branchId, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "areas", organizationId, filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_floor_areas", branchId ? { _branch: branchId } : {});
      if (error) throw error;
      return (data ?? []) as unknown as { id: string; name: string; outlet: string }[];
    },
  });
}

/** Tables, limited to the floor areas the operator's outlet scope permits. */
export function useRestaurantTables() {
  const { applyTo, filterKey, branchId } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "tables", organizationId, filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      const [data, areas] = await Promise.all([
        loadCompletePosCollection("Restaurant tables", (from, to) =>
          applyTo(
            supabase.from("restaurant_tables").select("*, restaurant_areas(name)", { count: "exact" }),
            "restaurant_tables",
          )
            .order("code")
            .order("id")
            .range(from, to),
        ),
        guardedRpc(supabase, "neo_floor_areas", branchId ? { _branch: branchId } : {}),
      ]);
      if (areas.error) throw areas.error;
      const permitted = new Set(
        ((areas.data ?? []) as unknown as Record<string, unknown>[]).map((a) => String(a["id"])),
      );
      return data.filter((t) => {
        const area = (t as Record<string, unknown>)["area_id"];
        return !area || permitted.has(String(area));
      });
    },
  });
}

export function useTableReservations(fromIso?: string) {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "table-reservations", organizationId, fromIso ?? "all", filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      return loadCompletePosCollection("Table reservations", (from, to) => {
        let q = applyTo(
          supabase
            .from("table_reservations")
            .select("*, restaurant_tables(code, name), customers(full_name, phone)", { count: "exact" }),
          "table_reservations",
        )
          .order("reserved_from")
          .order("id")
          .range(from, to);
        if (fromIso) q = q.gte("reserved_from", fromIso);
        return q;
      });
    },
  });
}

/* ------------------------------------------------------------------ *
 * Menu
 * ------------------------------------------------------------------ */

export function useMenus() {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "menus", organizationId, filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      return loadCompletePosCollection("Menus", (from, to) =>
        applyTo(supabase.from("menus").select("*", { count: "exact" }), "menus")
          .order("display_order")
          .order("name")
          .order("id")
          .range(from, to),
      );
    },
  });
}

export function useMenuCategories() {
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "menu-categories", organizationId],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      return loadCompletePosCollection("Menu categories", (from, to) =>
        supabase
          .from("menu_categories")
          .select("*, menus(name)", { count: "exact" })
          .order("display_order")
          .order("name")
          .order("id")
          .range(from, to),
      );
    },
  });
}

export function useMenuItems() {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "menu-items", organizationId, filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      return loadCompletePosCollection("Menu items", (from, to) =>
        applyTo(
          supabase
            .from("menu_items")
            .select("*, menu_categories(name, menu_id), operational_stations(name, code)", { count: "exact" }),
          "menu_items",
        )
          .order("display_order")
          .order("name")
          .order("id")
          .range(from, to),
      );
    },
  });
}

export function useModifierGroups() {
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "modifier-groups", organizationId],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      return loadCompletePosCollection("Menu modifier groups", (from, to) =>
        supabase
          .from("modifier_groups")
          .select("*, modifier_options(*)", { count: "exact" })
          .order("display_order")
          .order("name")
          .order("id")
          .range(from, to),
      );
    },
  });
}

/**
 * The modifier groups configured for one menu item, with their options.
 * Used by the waiter's add-item dialog so choices and their extra charges are
 * priced from the catalogue rather than typed in.
 */
export function useItemModifierGroups(menuItemId: string | undefined) {
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "item-modifier-groups", organizationId, menuItemId],
    enabled: Boolean(organizationId && menuItemId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("menu_item_modifier_groups")
        .select(
          "display_order, modifier_groups(id, name, active, required, multi_select, min_select, max_select, modifier_options(id, name, extra_charge, active))",
        )
        .eq("menu_item_id", menuItemId as string)
        .order("display_order");
      if (error) throw error;
      return (data ?? [])
        .map((r) => (r as { modifier_groups: ModifierGroupWithOptions | null }).modifier_groups)
        .filter((g): g is ModifierGroupWithOptions => Boolean(g) && g?.active !== false);
    },
  });
}

export type ModifierGroupWithOptions = {
  active?: boolean;
  id: string;
  name: string;
  required: boolean | null;
  multi_select: boolean | null;
  min_select: number | null;
  max_select: number | null;
  modifier_options: { id: string; name: string; extra_charge: number | null; active: boolean | null }[];
};

/* ------------------------------------------------------------------ *
 * Orders
 * ------------------------------------------------------------------ */




export type PosCompletePeriodOrder = {
  id: string;
  order_number: string;
  order_type: string;
  status: string;
  closed_at: string | null;
  created_at: string;
  grand_total: number | null;
  discount_total: number | null;
  subtotal: number | null;
};

/**
 * Complete POS reporting source.
 *
 * Unlike usePosOrders(), this is not a terminal/order-list
 * preview query. It retrieves all matching authorized rows.
 *
 * Access continues to be enforced by applyScope and database
 * row-level security.
 *
 * The range includes the current and previous reporting
 * periods so comparative KPIs use the same source.
 *
 * Kenya operational reporting uses UTC+03:00.
 */
export function usePosCompletePeriodOrders(
  from: string,
  to: string,
  previousFrom: string,
  previousTo: string,
) {
  const { applyScope, scopeKey } = useDataScope();
  const { organizationId, user } = useAuth();

  return useQuery({
    queryKey: [
      "pos",
      "complete-period-orders",
      organizationId,
      user?.id,
      scopeKey,
      from,
      to,
      previousFrom,
      previousTo,
    ],

    enabled: Boolean(
      organizationId &&
      user?.id &&
      from &&
      to &&
      previousFrom &&
      previousTo,
    ),

    queryFn: async () => {
      const validDate = isValidPosReportingDate;

      const dates = [
        from,
        to,
        previousFrom,
        previousTo,
      ];

      if (!dates.every(validDate)) {
        throw new Error(
          "Invalid POS reporting date format.",
        );
      }

      const earliest =
        from < previousFrom ? from : previousFrom;

      const latest =
        to > previousTo ? to : previousTo;

      if (earliest > latest) {
        throw new Error(
          "Invalid POS reporting period.",
        );
      }

      const nextDay = new Date(
        Date.parse(`${latest}T00:00:00Z`) +
        86400000,
      )
        .toISOString()
        .slice(0, 10);

      const startAt = `${earliest}T00:00:00+03:00`;
      const endBefore = `${nextDay}T00:00:00+03:00`;

      const pageSize = 500;
      const maximumRows = 50000;

      const results: PosCompletePeriodOrder[] = [];
      let expectedCount: number | null = null;

      for (
        let offset = 0;
        offset <= maximumRows;
        offset += pageSize
      ) {
        const query = applyScope(
          supabase
            .from("pos_orders")
            .select(
              "id, order_number, order_type, status, closed_at, created_at, grand_total, discount_total, subtotal",
              { count: "exact" },
            ),
          "pos_orders",
        )
          .in("status", [
            "paid",
            "charged-to-room",
            "credit",
            "closed",
          ])
          .gte("closed_at", startAt)
          .lt("closed_at", endBefore)
          .order("closed_at", {
            ascending: false,
          })
          .order("id", {
            ascending: false,
          })
          .range(
            offset,
            offset + pageSize - 1,
          );

        const { data, error, count } = await query;

        if (error) throw error;

        if (count === null) {
          throw new Error(
            "POS reporting could not verify the record count.",
          );
        }

        if (expectedCount === null) {
          expectedCount = count;
        } else if (count !== expectedCount) {
          throw new Error(
            "POS reporting records changed during pagination. " +
            "Refresh the report.",
          );
        }

        const batch = (
          data ?? []
        ) as PosCompletePeriodOrder[];

        results.push(...batch);

        if (results.length === expectedCount) {
          return results;
        }

        if (
          results.length > expectedCount ||
          batch.length < pageSize
        ) {
          throw new Error(
            "POS reporting received an incomplete page. " +
            "The server may enforce a smaller row limit. " +
            "Financial exports are unavailable.",
          );
        }

        if (results.length >= maximumRows) {
          throw new Error(
            "POS reporting exceeds the verified " +
            "50,000-row retrieval limit. " +
            "Use database-side reporting or " +
            "a streamed export for this period.",
          );
        }
      }

      throw new Error(
        "POS reporting could not retrieve " +
        "the complete selected period.",
      );
    },
  });
}

export function usePosOrders(scope: "open" | "all" | "closed" = "open") {
  // Self scope means a waiter sees only their own bills: `applyScope` narrows by
  // property, then department for a supervisor, then to own/assigned rows.
  const { applyScope, scopeKey } = useDataScope();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "orders", organizationId, scopeKey, scope],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      let q = applyScope(supabase.from("pos_orders").select("*, restaurant_tables(code, name), customers(full_name), profiles!pos_orders_waiter_id_fkey(full_name)"), "pos_orders")
        .order("created_at", { ascending: false })
        .limit(200);
      if (scope === "open") q = q.or(POS_OPEN_FILTER);
      if (scope === "closed") q = q.in("status", ["paid", "charged-to-room", "credit", "closed", "voided", "cancelled"]);
      const { data, error } = await q;
      if (error) throw error;
      return data ?? [];
    },
  });
}

/**
 * Exact open bills for the currently visible restaurant tables. The floor must
 * not infer a free table from a recent-order preview: it pages the scoped rows
 * for these table IDs and rejects a changing or incomplete result.
 */
type PosTableOpenOrder = {
  id: string;
  order_number: string;
  table_id: string | null;
  guest_count: number | null;
  status: string;
  grand_total: number | null;
  paid_total: number | null;
  currency: string | null;
  created_at: string;
  profiles: { full_name?: string | null } | null;
};

export function usePosTableOpenOrders(tableIds: readonly string[]) {
  const { applyScope, scopeKey } = useDataScope();
  const { organizationId } = useAuth();
  const scopedTableIds = [...new Set(tableIds.filter(Boolean))].sort();

  return useQuery({
    queryKey: ["pos", "floor-open-orders", organizationId, scopeKey, scopedTableIds],
    enabled: Boolean(organizationId && scopedTableIds.length > 0),
    queryFn: () =>
      loadCompletePosCollection("Open restaurant bills", (from, to) => {
        let query = applyScope(
          supabase
            .from("pos_orders")
            .select(
              "id, order_number, table_id, guest_count, status, grand_total, paid_total, currency, created_at, profiles!pos_orders_waiter_id_fkey(full_name)",
              { count: "exact" },
            ),
          "pos_orders",
        )
          .in("table_id", scopedTableIds)
          .or(POS_OPEN_FILTER)
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to);
        return query;
      }),
  });
}

export type PosOrderHistoryFilters = {
  ownership?: "mine" | "team";
  search?: string;
  searchBy?: "order-number" | "menu-item";
  from?: string;
  to?: string;
};


export type EmployeePosPerformanceRow = {
  profile_id: string;
  employee_id: string | null;
  orders_created: number | string;
  orders_currently_assigned: number | string;
  created_orders_finalized: number | string;
  created_orders_cancelled: number | string;
  created_orders_voided: number | string;
  finalized_bill_value: number | string;
  assigned_orders_finalized: number | string;
};



export type PosCollectionEvidenceRow = {
  cashier_profile_id: string | null;
  employee_id: string | null;
  confirmed_payment_count: number | string;
  confirmed_collection_amount: number | string;
  processed_refund_count: number | string;
  processed_refund_amount: number | string;
};


export type PosFullPeriodFinancialEvidence = {
  finalized_order_count: number | string;
  finalized_bill_value: number | string;
  finalized_discount_value: number | string;
  confirmed_payment_count: number | string;
  confirmed_collection_value: number | string;
  room_charge_payment_count: number | string;
  room_charge_payment_value: number | string;
  processed_refund_count: number | string;
  processed_refund_value: number | string;
};

export function usePosFullPeriodFinancialEvidence(
  from: string,
  to: string,
) {
  const { organizationId, user } = useAuth();
  const { branchId, filterKey } = useActivePropertyFilter();

  return useQuery({
    queryKey: [
      "pos",
      "full-period-financial-evidence",
      organizationId,
      user?.id,
      filterKey,
      from,
      to,
    ],
    enabled: Boolean(
      organizationId &&
      user?.id &&
      from &&
      to,
    ),
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_pos_full_period_financial_evidence" as never, {
          _from: from,
          _to: to,
          _branch: branchId ?? null,
        } as never);

      if (error) throw error;

      const rows = (
        data ?? []
      ) as PosFullPeriodFinancialEvidence[];

      if (rows.length !== 1) {
        throw new Error(
          "Financial reporting returned an unexpected result.",
        );
      }

      return rows[0];
    },
  });
}


export type PosFinanceRoomTransferRow = {
  order_id: string;
  order_number: string;
  branch_id: string | null;
  currency: string;
  bill_value: number | string;
  room_transfer_paid_total: number | string;
  folio_line_id: string | null;
  folio_line_count: number;
  folio_net_amount: number | string | null;
  journal_id: string | null;
  journal_count: number;
  journal_debit: number | string | null;
  journal_credit: number | string | null;
  direct_pos_journal_count: number;
  reconciliation_status: string;
};

export function usePosFinanceRoomTransferRegister(
  from: string,
  to: string,
) {
  const { organizationId, user } = useAuth();
  const { branchId, filterKey } = useActivePropertyFilter();

  return useQuery({
    queryKey: [
      "pos",
      "finance-room-transfer-register",
      organizationId,
      user?.id,
      filterKey,
      from,
      to,
    ],

    enabled: Boolean(
      organizationId &&
      user?.id &&
      from &&
      to &&
      from <= to,
    ),

    queryFn: async () => {
      const pageSize = 200;
      const maximumRows = 20000;

      const results: PosFinanceRoomTransferRow[] = [];
      let expectedCount: number | null = null;

      for (
        let offset = 0;
        offset <= maximumRows;
        offset += pageSize
      ) {
        const { data, error, count } = await guardedRpc(supabase, "neo_pos_finance_room_transfer_register" as never, {
              _from: from,
              _to: to,
              _branch: branchId ?? null,
            } as never, { count: "exact" }, { from: offset, to: offset + pageSize - 1 });

        if (error) throw error;

        if (count === null) {
          throw new Error(
            "Reconciliation count could not be verified.",
          );
        }

        if (expectedCount === null) {
          expectedCount = count;

          if (expectedCount > maximumRows) {
            throw new Error(
              "Reconciliation exceeds 20,000 records. " +
              "Choose a shorter date range.",
            );
          }
        } else if (count !== expectedCount) {
          throw new Error(
            "Reconciliation records changed during retrieval.",
          );
        }

        const batch =
          (data ?? []) as PosFinanceRoomTransferRow[];

        results.push(...batch);

        if (results.length === expectedCount) {
          const ids = new Set(
            results.map((row) => row.order_id),
          );

          if (ids.size !== results.length) {
            throw new Error(
              "Duplicate reconciliation records detected.",
            );
          }

          return results;
        }

        if (
          results.length > expectedCount ||
          batch.length < pageSize
        ) {
          throw new Error(
            "Reconciliation returned an incomplete page.",
          );
        }
      }

      throw new Error(
        "Reconciliation retrieval exceeded its safe limit.",
      );
    },
  });
}

export function usePosCollectionEvidence(
  from: string,
  to: string,
) {
  const { organizationId, user } = useAuth();
  const { branchId, filterKey } = useActivePropertyFilter();

  return useQuery({
    queryKey: [
      "pos",
      "collection-evidence",
      organizationId,
      user?.id,
      filterKey,
      from,
      to,
    ],
    enabled: Boolean(
      organizationId &&
      user?.id &&
      from &&
      to,
    ),
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_employee_pos_collection_evidence" as never, {
          _from: from,
          _to: to,
          _branch: branchId ?? null,
        } as never);

      if (error) throw error;

      return (data ?? []) as PosCollectionEvidenceRow[];
    },
  });
}


/**
 * Resolves names for identities already returned by
 * authorized POS reporting functions.
 *
 * This uses the signed-in user's Supabase session and
 * does not bypass profile row-level security.
 */
export function usePosStaffDisplayNames(
  profileIds: readonly (string | null | undefined)[],
) {
  const { organizationId, user } = useAuth();

  const ids = [
    ...new Set(
      profileIds.filter(
        (id): id is string =>
          typeof id === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
      ),
    ),
  ].sort();

  const identityKey = ids.join(",");

  return useQuery({
    queryKey: [
      "pos",
      "authorized-staff-names",
      organizationId,
      user?.id,
      identityKey,
    ],

    enabled: Boolean(
      organizationId &&
      user?.id &&
      ids.length > 0,
    ),

    queryFn: async (): Promise<Record<string, string>> => {
      const result: Record<string, string> = {};

      for (let index = 0; index < ids.length; index += 100) {
        const batch = ids.slice(index, index + 100);

        const { data, error } = await supabase
          .from("profiles")
          .select("id, full_name")
          .in("id", batch);

        if (error) throw error;

        for (const profile of data ?? []) {
          const name = profile.full_name?.trim();

          if (name) {
            result[profile.id] = name;
          }
        }
      }

      return result;
    },
  });
}

export function useTeamPosPerformance(from: string, to: string) {
  const { organizationId, user } = useAuth();
  const { branchId, filterKey } = useActivePropertyFilter();

  return useQuery({
    queryKey: [
      "pos",
      "orders",
      "team-performance",
      organizationId,
      user?.id,
      filterKey,
      from,
      to,
    ],
    enabled: Boolean(organizationId && user?.id && from && to),
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_employee_pos_performance" as never, {
          _from: from,
          _to: to,
          _branch: branchId ?? null,
        } as never);

      if (error) throw error;

      return (data ?? []) as EmployeePosPerformanceRow[];
    },
  });
}

export function useMyPosPerformance(from: string, to: string) {
  const { organizationId, user } = useAuth();
  const { branchId, filterKey } = useActivePropertyFilter();

  return useQuery({
    queryKey: [
      "pos",
      "orders",
      "employee-performance",
      organizationId,
      user?.id,
      filterKey,
      from,
      to,
    ],
    enabled: Boolean(organizationId && user?.id && from && to),
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_employee_pos_performance" as never, {
          _from: from,
          _to: to,
          _branch: branchId ?? null,
        } as never);

      if (error) throw error;

      const rows = (data ?? []) as EmployeePosPerformanceRow[];

      return (
        rows.find((row) => row.profile_id === user?.id) ?? null
      );
    },
  });
}

export function usePosOrderHistory(
  scope: "open" | "closed" | "all",
  page: number,
  pageSize = 50,
  filters: PosOrderHistoryFilters = {},
) {
  const { applyScope, scopeKey } = useDataScope();
  const { organizationId, user } = useAuth();

  const ownership = filters.ownership ?? "mine";
  const search = filters.search?.trim().slice(0, 80) ?? "";
  const searchBy = filters.searchBy ?? "order-number";
  const fromDate = filters.from ?? "";
  const toDate = filters.to ?? "";

  function dateBoundary(value: string): string | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(`${value}T00:00:00`);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  return useQuery({
    queryKey: [
      "pos",
      "orders",
      "history",
      organizationId,
      scopeKey,
      scope,
      page,
      pageSize,
      ownership,
      search,
      searchBy,
      fromDate,
      toDate,
      user?.id,
    ],
    enabled: Boolean(organizationId && user?.id),
    queryFn: async () => {
      const safePage = Math.max(0, Math.floor(page));
      const safeSize = Math.min(100, Math.max(1, Math.floor(pageSize)));

      const from = safePage * safeSize;
      const to = from + safeSize - 1;

      let query = applyScope(
        supabase
          .from("pos_orders")
          .select(
            "*, restaurant_tables(code, name), customers(full_name), profiles!pos_orders_waiter_id_fkey(full_name)",
            { count: "exact" },
          ),
        "pos_orders",
      )
        .order("created_at", { ascending: false })
        .order("id", { ascending: false });

      if (scope === "open") {
        query = query.or(POS_OPEN_FILTER);
      }

      if (scope === "closed") {
        query = query.in("status", [
          "paid",
          "charged-to-room",
          "credit",
          "closed",
          "voided",
          "cancelled",
        ]);
      }

      // RLS and applyScope remain authoritative.
      // The personal filter can only narrow the authorised records.
      if (ownership === "mine") {
        const actor = user?.id;
        if (!actor) {
          return { rows: [], total: 0, page: safePage, pageSize: safeSize };
        }

        query = query.or(
          `waiter_id.eq.${actor},created_by.eq.${actor}`,
        );
      }

      // Search must happen before pagination.
      if (search) {
        if (searchBy === "menu-item") {
          if (!organizationId) {
            return { rows: [], total: 0, page: safePage, pageSize: safeSize };
          }
          // Item rows are protected by RLS through their parent order. The
          // final order query applies its own scope, ownership and date rules
          // again, so this lookup can only narrow the visible result set.
          const { data: matchingItems, error: itemSearchError } = await supabase
            .from("pos_order_items")
            .select("order_id")
            .eq("organization_id", organizationId)
            .ilike("item_name", `%${search}%`)
            .order("created_at", { ascending: false })
            .limit(1000);

          if (itemSearchError) throw itemSearchError;
          const matchingOrderIds = [...new Set((matchingItems ?? []).map((item) => item.order_id))];
          if (!matchingOrderIds.length) {
            return { rows: [], total: 0, page: safePage, pageSize: safeSize };
          }
          query = query.in("id", matchingOrderIds);
        } else {
          query = query.ilike("order_number", `%${search}%`);
        }
      }

      const lower = dateBoundary(fromDate);
      const upper = dateBoundary(toDate);

      if (lower) {
        query = query.gte("created_at", lower);
      }

      if (upper) {
        const exclusiveEnd = new Date(upper);
        exclusiveEnd.setDate(exclusiveEnd.getDate() + 1);
        query = query.lt("created_at", exclusiveEnd.toISOString());
      }

      const { data, count, error } = await query.range(from, to);

      if (error) throw error;

      return {
        rows: data ?? [],
        total: count ?? 0,
        page: safePage,
        pageSize: safeSize,
      };
    },
  });
}

export type MyHandledPosOrder = {
  order_id: string;
  order_number: string;
  branch_id: string | null;
  order_status: string;
  order_value: number | null;
  created_at: string;
  closed_at: string | null;
  original_creator: boolean;
  current_waiter: boolean;
  previously_assigned: boolean;
};

export function useMyHandledPosOrders(
  fromDate: string,
  toDate: string,
  closedOnly: boolean,
  page = 0,
  enabled = true,
) {
  const { organizationId, user } = useAuth();
  const { branchId, filterKey } = useActivePropertyFilter();

  return useQuery({
    queryKey: [
      "pos",
      "my-permanent-order-history",
      organizationId,
      user?.id,
      filterKey,
      fromDate,
      toDate,
      closedOnly,
      page,
    ],

    enabled: Boolean(organizationId && user?.id && enabled),

    queryFn: async (): Promise<MyHandledPosOrder[]> => {
      const safePage = Math.max(0, Math.floor(page));

      const { data, error } = await guardedRpc(supabase, "neo_pos_my_order_history" as never, {
          _from: fromDate || null,
          _to: toDate || null,
          _branch: branchId || null,
          _closed_only: closedOnly,
          _limit: 50,
          _offset: safePage * 50,
        } as never);

      if (error) {
        throw error;
      }

      return (data ?? []) as MyHandledPosOrder[];
    },
  });
}
export type PosAssignmentHistoryEvent = {
  id: string;
  order_id: string;
  event_type:
    | "baseline"
    | "created"
    | "assigned"
    | "transferred"
    | "unassigned";
  previous_waiter_id: string | null;
  new_waiter_id: string | null;
  original_creator_id: string | null;
  changed_by: string | null;
  event_at: string;
};

export function usePosAssignmentHistory(
  orderId: string | undefined,
  page = 0,
) {
  const { organizationId, user } = useAuth();

  return useQuery({
    queryKey: [
      "pos",
      "assignment-history",
      organizationId,
      user?.id,
      orderId,
      page,
    ],
    enabled: Boolean(
      organizationId && user?.id && orderId,
    ),
    queryFn: async () => {
      const { data, error, count } = await supabase
        .from("pos_order_assignment_history" as never)
        .select(
          "id,order_id,event_type,previous_waiter_id,new_waiter_id,original_creator_id,changed_by,event_at",
          { count: "exact" },
        )
        .eq("order_id", orderId!)
        .order("event_at", { ascending: false })
        .order("id", { ascending: false })
        .range(page * 50, page * 50 + 49);

      if (error) throw error;

      return {
        events: (data ?? []) as PosAssignmentHistoryEvent[],
        total: count ?? 0,
        page,
        pageSize: 50,
      };
    },
  });
}

export function usePosOrder(orderId: string | undefined) {
  const { organizationId } = useAuth();
  const { applyTo, filterKey } = useActivePropertyFilter();
  return useQuery({
    queryKey: ["pos", "order", organizationId, filterKey, orderId],
    enabled: Boolean(organizationId && orderId),
    queryFn: async () => {
      const { data, error } = await applyTo(
        supabase
          .from("pos_orders")
          .select(
            // The table's area carries the outlet, so a tab opened on a bar
            // table sells the bar's menus even when its order type is generic.
            "*, restaurant_tables(code, name, restaurant_areas(outlet, name)), customers(id, full_name, phone), pos_order_items(*, pos_order_item_modifiers(*), operational_stations(name, code)), pos_payments(*)",
          ),
        "pos_orders",
      )
        .eq("id", orderId!)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });
}

/**
 * Reopening a bill re-derives its stored totals from its live items, so every
 * payment method (not only M-Pesa) reads the amount the items add up to. The
 * database skips paid, finished and mid-M-Pesa bills and writes nothing when
 * the total is already right. Runs once per bill per visit and never blocks
 * the till: on failure the stored total stays as it was.
 */
export function useRefreshBillTotalsOnOpen(orderId: string | undefined) {
  const qc = useQueryClient();
  const { organizationId } = useAuth();
  useEffect(() => {
    if (!orderId || !organizationId) return;
    let cancelled = false;
    void (async () => {
      const { data, error } = await guardedRpc(supabase, "neo_pos_refresh_bill_totals", {
        _order: orderId,
      } as never);
      if (cancelled || error) return;
      const r = (data ?? {}) as { refreshed?: boolean; previous_total?: number; grand_total?: number };
      if (!r.refreshed) return;
      void qc.invalidateQueries({ queryKey: ["pos", "order"] });
      void qc.invalidateQueries({ queryKey: ["pos", "orders"] });
      toast.info(
        `Bill total updated from its items: ${Number(r.previous_total ?? 0).toFixed(2)} → ${Number(r.grand_total ?? 0).toFixed(2)}`,
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [orderId, organizationId, qc]);
}

export function useStationTickets(stationId: string | "all") {
  const { organizationId } = useAuth();
  const { applyTo, filterKey } = useActivePropertyFilter();
  return useQuery({
    queryKey: ["pos", "station-tickets", organizationId, filterKey, stationId],
    enabled: Boolean(organizationId),
    refetchInterval: 30_000,
    queryFn: async () => {
      return loadCompletePosCollection("Active production tickets", (from, to) => {
        let q = applyTo(
          supabase.from("station_tickets").select(
            "*, operational_stations(name, code), pos_orders(order_number, order_type, guest_count, guest_name, dietary_notes, allergy_alert, restaurant_tables(code)), station_ticket_items(order_item_id, pos_order_items(*, pos_order_item_modifiers(option_name, group_name)))",
            { count: "exact" },
          ),
          "station_tickets",
        )
          .not("status", "in", "(cancelled,served)")
          .order("created_at")
          .order("id")
          .range(from, to);
        if (stationId !== "all") q = q.eq("station_id", stationId);
        return q;
      });
    },
  });
}

/** Live invalidation for POS surfaces — one channel, torn down on unmount. */
export function usePosRealtime() {
  const qc = useQueryClient();

  useScopedRealtime("pos-live", [
    {
      table: "pos_orders",
      onChange: () => {
        void qc.invalidateQueries({ queryKey: ["pos", "orders"] });
        void qc.invalidateQueries({ queryKey: ["pos", "order"] });
      },
    },
    {
      table: "pos_order_items",
      onChange: () => {
        void qc.invalidateQueries({ queryKey: ["pos", "order"] });
        void qc.invalidateQueries({ queryKey: ["pos", "station-tickets"] });
      },
    },
    {
      table: "pos_payments",
      onChange: () => {
        void qc.invalidateQueries({ queryKey: ["pos", "order"] });
        void qc.invalidateQueries({ queryKey: ["pos", "orders"] });
        void qc.invalidateQueries({ queryKey: ["pos", "shifts"] });
      },
    },
    {
      table: "station_tickets",
      onChange: () => {
        void qc.invalidateQueries({ queryKey: ["pos", "station-tickets"] });
      },
    },
    {
      table: "restaurant_tables",
      onChange: () => {
        void qc.invalidateQueries({ queryKey: ["pos", "tables"] });
      },
    },
  ]);
}

/* ------------------------------------------------------------------ *
 * Shifts, payments, requests
 * ------------------------------------------------------------------ */

export function usePosShifts() {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "shifts", organizationId, filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      const { data, error } = await applyTo(supabase.from("pos_shifts").select("*, profiles!pos_shifts_cashier_id_fkey(full_name), operational_stations(name)"), "pos_shifts")
        .order("opened_at", { ascending: false })
        .limit(50);
      if (error) throw error;
      return data ?? [];
    },
  });
}

export function useMyOpenShift() {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId, user } = useAuth();
  return useQuery({
    queryKey: ["pos", "my-shift", organizationId, user?.id, filterKey],
    enabled: Boolean(organizationId && user?.id),
    queryFn: async () => {
      const { data, error } = await applyTo(supabase.from("pos_shifts").select("*"), "pos_shifts")
        .eq("cashier_id", user!.id)
        .eq("status", "open")
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });
}

export function useVoidRequests() {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "void-requests", organizationId, filterKey],
    enabled: Boolean(organizationId),
    refetchInterval: 15_000,
    queryFn: async () => {
      const { data, error } = await applyTo(supabase.from("pos_void_requests").select("*, pos_orders(order_number), pos_order_items(item_name)"), "pos_void_requests")
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      return data ?? [];
    },
  });
}

export function useRefundRequests() {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "refund-requests", organizationId, filterKey],
    enabled: Boolean(organizationId),
    refetchInterval: 15_000,
    queryFn: async () => {
      const { data, error } = await applyTo(supabase.from("pos_refund_requests").select("*, pos_orders(order_number), pos_payments(method, amount, destination_account_id)"), "pos_refund_requests")
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      return data ?? [];
    },
  });
}

export function usePrinterProfiles() {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "printers", organizationId, filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      const { data, error } = await applyTo(supabase.from("printer_profiles").select("*, operational_stations(name)"), "printer_profiles")
        .order("name");
      if (error) throw error;
      return data ?? [];
    },
  });
}

/** Checked-in stays only — the sole valid target for a room charge. */
export function useCheckedInStays(branchId: string | null) {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "checked-in-stays", organizationId, filterKey, branchId],
    enabled: Boolean(organizationId && branchId),
    queryFn: async () => {
      const { data, error } = await applyTo(supabase.from("stays").select("id, branch_id, status, expected_departure, checked_in_at, rooms(room_number), customers(id, full_name)"), "stays")
        .eq("branch_id", branchId!)
        .in("status", ["in-house", "checked-in", "in_house", "checked_in"]);
      if (error) throw error;
      return data ?? [];
    },
  });
}

export function useOpenFolioForStay(stayId: string | undefined) {
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "stay-folio", organizationId, stayId],
    enabled: Boolean(organizationId && stayId),
    queryFn: async () => {
      // Folio rows are restricted to front-office/finance readers. Service staff
      // resolve the open room account through a guarded lookup instead.
      const { data, error } = await guardedRpc(supabase, "pos_open_folio_for_stay", { _stay: stayId! });
      if (error) throw error;
      const rows = (data ?? []) as Array<{
        id: string;
        folio_number: string;
        status: string;
        balance: number;
        currency: string;
      }>;
      return rows[0] ?? null;
    },
  });
}

export function usePosSettings() {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "settings", organizationId, filterKey],
    enabled: Boolean(organizationId),
    staleTime: 60_000,
    queryFn: async (): Promise<{ id: string | null; settings: PosSettings }> => {
      const { data, error } = await applyTo(supabase.from("pos_settings").select("*"), "pos_settings").limit(1).maybeSingle();
      if (error) throw error;
      return {
        id: data?.id ?? null,
        settings: { ...DEFAULT_POS_SETTINGS, ...((data?.settings as Partial<PosSettings>) ?? {}) },
      };
    },
  });
}

/* ------------------------------------------------------------------ *
 * Mutations
 * ------------------------------------------------------------------ */

function useOrgContext() {
  const { organizationId, user } = useAuth();
  // New records follow the property the operator is actually working in.
  const branchId = useWriteBranchId();
  return {
    organization_id: organizationId!,
    branch_id: branchId,
    userId: user?.id ?? null,
  };
}

/**
 * A new bill must carry a resolved workspace, property and operator. Without
 * them the insert reaches the database with a missing organisation and is
 * refused by the row-level policy, which the waiter sees as a raw database
 * error. Fail fast with an actionable message instead.
 */
function assertWriteContext(ctx: {
  organization_id: string | null;
  branch_id: string | null;
  userId: string | null;
}): void {
  if (!ctx.userId) {
    throw new Error("Your session has not finished loading. Please refresh and try again.");
  }
  if (!ctx.organization_id) {
    throw new Error(
      "Your workspace is still resolving. Refresh the page, then reopen the order.",
    );
  }
  if (!ctx.branch_id) {
    throw new Error("Select the property you are working in before opening a bill.");
  }
}

export function useCreateOrder() {
  const qc = useQueryClient();
  const ctx = useOrgContext();
  return useMutation({
    mutationFn: async (input: {
      order_type: string;
      order_source?: string;
      table_id?: string | null;
      customer_id?: string | null;
      guest_count?: number;
      guest_name?: string | null;
      contact_phone?: string | null;
      shift_id?: string | null;
      notes?: string | null;
    }) => {
      assertWriteContext(ctx);
      const { data, error } = await supabase
        .from("pos_orders")
        .insert({
          organization_id: ctx.organization_id,
          branch_id: ctx.branch_id,
          order_number: generateOrderNumber(),
          order_type: input.order_type,
          order_source: input.order_source ?? "waiter-pos",
          table_id: input.table_id ?? null,
          customer_id: input.customer_id ?? null,
          guest_count: input.guest_count ?? 1,
          guest_name: input.guest_name ?? null,
          contact_phone: input.contact_phone ?? null,
          shift_id: input.shift_id ?? null,
          notes: input.notes ?? null,
          waiter_id: ctx.userId,
          created_by: ctx.userId,
        })
        .select("id")
        .single();
      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["pos", "orders"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

type MenuItemLike = {
  id: string;
  name: string;
  description: string | null;
  base_price: number | string;
  tax_rate: number | string;
  station_id: string | null;
};

export function useAddOrderItem() {
  const qc = useQueryClient();
  const ctx = useOrgContext();
  return useMutation({
    mutationFn: async (input: {
      orderId: string;
      item: MenuItemLike;
      quantity: number;
      course: string;
      instructions?: string;
      allergyNote?: string;
      modifiers?: { group_id: string; option_id: string; extra_charge: number }[];
    }) => {
      const actor = ctx.userId;
      if (!actor || !ctx.organization_id) throw new Error("Sign in to the workspace before adding an item.");
      const modTotal = (input.modifiers ?? []).reduce((s, m) => s + Number(m.extra_charge ?? 0), 0);
      const unit = Number(input.item.base_price ?? 0);
      const taxRate = Number(input.item.tax_rate ?? 0);
      const total = lineTotal(input.quantity, unit, modTotal);
      const taxAmount = Number(((total * taxRate) / (100 + taxRate)).toFixed(2));

      const selection = {
        organization_id: ctx.organization_id,
        order_id: input.orderId,
        menu_item_id: input.item.id,
        status: "draft",
        station_id: input.item.station_id,
        item_name: input.item.name,
        item_description: input.item.description,
        course: input.course,
        quantity: input.quantity,
        unit_price: unit,
        modifier_total: modTotal,
        selection_modifiers: (input.modifiers ?? [])
          .map(({ group_id, option_id }) => ({ group_id, option_id }))
          .sort((a, b) => a.option_id.localeCompare(b.option_id)),
        tax_rate: taxRate,
        tax_amount: taxAmount,
        line_total: total,
        special_instructions: input.instructions ?? null,
        allergy_note: input.allergyNote ?? null,
        created_by: actor,
      };

      // Database triggers validate catalogue choices, save modifier rows and
      // recalculate totals in the same transaction as this item insert.
      return savePosItemSelection(selection, {
        insert: (row) => supabase.from("pos_order_items").insert(row).select("id").single(),
        find: (id) => supabase.from("pos_order_items").select("id")
          .eq("id", id)
          .eq("organization_id", selection.organization_id)
          .eq("order_id", selection.order_id)
          .eq("menu_item_id", selection.menu_item_id)
          .eq("created_by", actor)
          .maybeSingle(),
      }, window.sessionStorage);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["pos", "order"] });
      void qc.invalidateQueries({ queryKey: ["pos", "orders"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/** Draft items can be deleted; anything sent must go through the void workflow. */
export function useRemoveDraftItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ itemId, orderId }: { itemId: string; orderId: string }) => {
      const { data, error } = await supabase.from("pos_order_items").delete()
        .eq("id", itemId).eq("order_id", orderId).eq("status", "draft").select("id");
      if (error) throw error;
      if (!data || data.length !== 1 || data[0]?.id !== itemId)
        throw new Error("The draft item was not removed. Refresh the bill before trying again.");
      // The existing DELETE totals trigger commits totals with the deletion.
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["pos", "order"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/**
 * Configured discount policies for the property that owns the bill.
 *
 * These are trading rules the property configures, never values invented at
 * the till: an empty list means no discount may be applied here yet.
 */
export function usePosDiscountPolicies() {
  const { organizationId } = useAuth();
  const { branchId, filterKey } = useActivePropertyFilter();
  return useQuery({
    queryKey: ["pos", "discount-policies", organizationId, filterKey],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      let q = supabase
        .from("pos_discounts")
        .select("id, name, scope, discount_type, value, max_value, requires_approval, order_types, active")
        .eq("organization_id", organizationId!)
        .eq("active", true)
        .order("name");
      if (branchId) q = q.or(`branch_id.eq.${branchId},branch_id.is.null`);
      const { data, error } = await q;
      if (error) throw error;
      return data ?? [];
    },
  });
}

/**
 * Apply or clear a configured discount on a bill.
 *
 * The boundary (policy validity, order type, maximum value and whether the
 * policy needs approval) is enforced by `neo_pos_apply_discount` in the
 * database, so the till cannot exceed a configured cap. Totals stay owned by
 * the authoritative order-totals trigger.
 */
export function useApplyPosDiscount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      orderId,
      discountId,
      reason,
    }: {
      orderId: string;
      discountId: string | null;
      reason?: string;
    }) => {
      const { data, error } = await guardedRpc(supabase, "neo_pos_apply_discount", {
        _order: orderId,
        _discount: discountId,
        _reason: reason ?? null,
      } as never);
      if (error) throw error;
      return (data ?? {}) as {
        discount_total?: number;
        capped?: boolean;
        effective_percent?: number;
        approval_level?: string;
      };
    },
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["pos", "order"] });
      toast.success(
        r.discount_total
          ? `Discount of ${r.discount_total} applied${r.effective_percent ? ` (${Number(r.effective_percent).toFixed(2)}%)` : ""}${r.capped ? " — capped at the configured maximum" : ""}.`
          : "Discount removed from this bill.",
      );
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export async function recalcOrderTotals(orderId: string) {
  // Totals (subtotal, tax, configured service charge, grand total) are owned by
  // the authoritative database trigger on pos_orders — never recomputed here,
  // so there is only ever one arithmetic of record. This write simply asks the
  // database to re-derive them from the current live lines.
  const { data: order, error: readError } = await supabase
    .from("pos_orders")
    .select("id, discount_total")
    .eq("id", orderId)
    .maybeSingle();
  if (readError) throw readError;
  if (!order) return;
  const { error: updateError } = await supabase
    .from("pos_orders")
    .update({ discount_total: Number(order.discount_total ?? 0) })
    .eq("id", orderId);
  if (updateError) throw updateError;
}

/**
 * Send the order to the kitchen through the single authoritative contract.
 *
 * `neo_pos_send_to_kitchen` owns routing, ticket creation and item status: it
 * takes a per-order lock, resolves each item's station from the canonical
 * resolver, raises one ticket per station and course, and links each source
 * item exactly once (the database refuses a second live link). Retries,
 * refreshes and double taps therefore reuse the existing ticket instead of
 * duplicating kitchen work. An item with no configured production station now
 * rejects the whole send: nothing is ticketed and the order stays unsent until
 * routing is configured, so the kitchen never receives work it cannot see.
 */
export function useSendOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (orderId: string) => {
      const { data, error } = await guardedRpc(supabase, "neo_pos_send_to_kitchen", {
        _order: orderId,
        // Derived from the order, not from a fresh UUID: a double-tap, a
        // refresh mid-request or a reconnect all describe the same send, so
        // the attempt they record is the same attempt rather than a new one.
        _attempt: stableIdempotencyUuid("pos", "send_to_kitchen", [orderId]),
      } as never);
      if (error) throw error;
      if (
        data &&
        typeof data === "object" &&
        !Array.isArray(data) &&
        (data as Record<string, unknown>)["ok"] === false
      ) {
        const failure = data as Record<string, unknown>;
        throw new Error(
          typeof failure["message"] === "string"
            ? failure["message"]
            : "Production handoff failed. Supervisor review required."
        );
      }
      const saved = requireSavedRecord(data, ["order_id"], "Kitchen dispatch did not confirm the saved order.");
      if (saved["order_id"] !== orderId)
        throw new Error("Kitchen dispatch returned a different order.");
      for (const key of ["tickets_created", "items_created", "items_reused", "unassigned_station"]) {
        const value = saved[key];
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
          throw new Error("Kitchen dispatch did not return verified routing counts.");
      }
      if (saved["unassigned_station"] !== 0) {
        throw new Error(
          "Production dispatch is incomplete. Review station routing before continuing."
        );
      }

      const r = saved as {
        tickets_created?: number;
        items_created?: number;
        items_reused?: number;
        unassigned_station?: number;
      };
      return {
        tickets: Number(r.tickets_created ?? 0),
        items: Number(r.items_created ?? 0),
        reused: Number(r.items_reused ?? 0),
        unassigned: Number(r.unassigned_station ?? 0),
      };
    },
    onSuccess: (r) => {
      if (r.items === 0 && r.reused > 0) {
        toast.info("Already with the kitchen — no duplicate tickets raised.");
      } else {
        toast.success(`${r.items} item(s) sent to ${r.tickets} station ticket(s).`);
      }
      if (r.unassigned > 0) {
        toast.warning(`${r.unassigned} item(s) have no production station and need assigning.`);
      }
    },
    onError: (e: Error) => toast.error(explainPosSendError(e.message)),
    // Stay pending until the refreshed order, queue and reconciliation views
    // have arrived, so the Send button cannot be tapped again against a list
    // that still shows the old state.
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ["pos"] }),
        qc.invalidateQueries({ queryKey: ["kitchen"] }),
        qc.invalidateQueries({ queryKey: ["reconciliation", "pos-kds"] }),
      ]),
  });
}

/**
 * A send rejected because routing is unresolved is a configuration statement,
 * not a transient failure: the order is untouched and stays sendable once a
 * production station is configured for the item.
 */
export function explainPosSendError(message: string) {
  const m = /routing_unresolved:\s*(\d+)/.exec(message);
  if (m) {
    return `Not sent — ${m[1]} item(s) have no production station for this property. Assign a station to the menu item, then send again.`;
  }
  const s = /store_unmapped:\s*(.+?)\s+has no consumption store/.exec(message);
  if (s) {
    return `Not sent — ${s[1]} has no store to take stock from at this property. Map the station to its store in Inventory settings, then send again.`;
  }
  return explainPosStatusError(message);
}


/**
 * Turn a raw state-machine rejection into an explicit statement of the graph
 * the server actually enforces, so a UI/RPC mismatch can never fail silently.
 */
export function explainPosStatusError(message: string) {
  const m = /Invalid order status transition (\S+) -> (\S+)/.exec(message);
  if (!m) return message;
  const [, from, to] = m;
  const allowed = allowedTransitions(from);
  return `Cannot move this order from “${titleCase(from)}” to “${titleCase(to)}”. Allowed from “${titleCase(
    from,
  )}”: ${allowed.length ? allowed.map(titleCase).join(", ") : "none"}.`;
}

/**
 * Lightweight read-only diagnostics: the order's live status and the exact
 * transition rulebook `pos_enforce_order_status()` evaluates server-side.
 */
export function usePosOrderDiagnostics(orderId: string | undefined, enabled = false) {
  return useQuery({
    queryKey: ["pos", "diagnostics", orderId],
    enabled: Boolean(orderId) && enabled,
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_pos_order_diagnostics", {
        _order: orderId,
      } as never);
      if (error) throw error;
      const d = (data ?? {}) as {
        found?: boolean;
        status?: string;
        payment_status?: string;
        grand_total?: number | string;
        sent_at?: string | null;
        allowed_next?: string[];
        rules?: Record<string, string[]>;
      };
      return {
        found: Boolean(d.found),
        status: d.status ?? null,
        paymentStatus: d.payment_status ?? null,
        grandTotal: Number(d.grand_total ?? 0),
        sentAt: d.sent_at ?? null,
        allowedNext: d.allowed_next ?? [],
        rules: d.rules ?? ORDER_TRANSITIONS,
      };
    },
  });
}

export function useServeOrderItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, itemId }: { orderId: string; itemId: string }) =>
      serveOrderProductionItem(orderId, itemId),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["pos"] });
      void qc.invalidateQueries({ queryKey: ["kitchen"] });
      void qc.invalidateQueries({ queryKey: ["bar"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export function useUpdateTicketStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      ticketId,
      status,
      itemIds,
      delayReason,
    }: {
      ticketId: string;
      status: string;
      itemIds: string[];
      delayReason?: string;
    }) => {
      const now = new Date().toISOString();
      const patch: Record<string, unknown> = { status };
      if (status === "accepted") patch["accepted_at"] = now;
      if (status === "preparing") patch["started_at"] = now;
      if (status === "ready") patch["ready_at"] = now;
      if (status === "delayed") patch["delay_reason"] = delayReason ?? "Not stated";
      const { error } = await supabase.from("station_tickets").update(patch as never).eq("id", ticketId);
      if (error) throw error;

      const itemStatus =
        status === "accepted" ? "accepted" : status === "preparing" ? "preparing" : status === "ready" ? "ready" : null;
      if (itemStatus && itemIds.length) {
        const { error: itemErr } = await supabase
          .from("pos_order_items")
          .update({ status: itemStatus })
          .in("id", itemIds);
        if (itemErr) throw itemErr;
      }
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export function useUpdateOrderStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ orderId, status }: { orderId: string; status: string }) => {
      await withGuardCapture(
        {
          guard: "neo_pos_lifecycle_guard",
          table: "pos_orders",
          payload: { status },
          recordId: orderId,
        },
        async () => {
          const { error } = await supabase.from("pos_orders").update({ status }).eq("id", orderId);
          if (error) throw error;
        },
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/**
 * Settlement outcome returned by the server-owned contract. The browser never
 * decides whether a bill is paid or may close — it only reports what the
 * database resolved.
 */
export type SettlementResult = {
  payment_id: string;
  receipt_number?: string | null;
  status: string;
  duplicate: boolean;

  provider_backed?: boolean;
  shift_id?: string | null;
  destination_account_id?: string | null;
  finance?: unknown;

  grand_total: number;
  paid_total: number;
  pending_total: number;
  balance: number;
  payment_status: string;
  open_items: number;
  closed: boolean;
};

function explainPosPaymentFailure(error: Error): string {
  const message = error.message || "Unknown payment processing error.";
  const code = String(
    (error as Error & { code?: string }).code ?? ""
  ).toUpperCase();

  if (
    /NEO_STOCK_POSTING_REQUIRED|NEO_ORDER_SNAPSHOT_REQUIRED|stock posting|inventory consumption/i.test(message)
  ) {
    return (
      "Inventory reconciliation requires attention. " +
      "Check the order, saved receipts and stock exceptions before taking action. " +
      "Do not collect payment again unless its status is verified. " +
      `Details: ${message}`
    );
  }

  if (
    /INSUFFICIENT|STOCK_SHORTAGE|UNIT_CONVERSION|RECIPE|INGREDIENT/i.test(message)
  ) {
    return (
      "An inventory or recipe validation failed. " +
      "Check the departmental stock, recipe and original transaction. " +
      "Verify payment status before retrying. " +
      `Details: ${message}`
    );
  }

  if (
    /TIMEOUT|NETWORK|FETCH|CONNECTION|ABORT/i.test(message) ||
    ["PGRST000", "PGRST001", "PGRST002", "PGRST003", "08000", "08003", "08006"].includes(code)
  ) {
    return (
      "Payment confirmation could not be verified. " +
      "The server may have processed the request. " +
      "Refresh the bill and check saved payment evidence before trying again. " +
      `Details: ${message}`
    );
  }

  return (
    "Payment operation was not confirmed. " +
    "Check the bill and receipt history before retrying. " +
    `Details: ${message}`
  );
}
function settlementToast(r: SettlementResult) {
  if (r.finance && typeof r.finance === "object" && "ok" in r.finance && r.finance.ok === false) {
    toast.warning("Payment saved, but Finance posting needs attention. Check the saved receipt; do not collect the payment again.");
    return;
  }
  if (r.duplicate) {
    toast.info(
      r.receipt_number
        ? `That payment was already recorded as receipt ${r.receipt_number} — nothing was charged twice.`
        : "That payment was already recorded — nothing was charged twice.",
    );
    return;
  }

  if (r.status !== "confirmed") {
    toast.success(
      "Payment recorded as awaiting confirmation. The bill has not been marked paid.",
    );
    return;
  }

  const receipt = r.receipt_number
    ? ` Receipt ${r.receipt_number}.`
    : "";

  if (r.closed) {
    toast.success(
      `Bill payment settled and order closed.${receipt} ` +
      "Inventory consumption and Finance reconciliation are verified separately."
    );
    return;
  }

  if (r.balance > 0) {
    toast.success(
      `Payment recorded.${receipt} Balance outstanding ${Number(r.balance).toFixed(2)}.`,
    );
    return;
  }

  if (r.open_items > 0) {
    toast.success(
      `Bill fully paid.${receipt} ${r.open_items} item(s) are still open, so the order remains active until they are served or voided.`,
    );
    return;
  }

  toast.success(`Payment recorded.${receipt}`);
}


/**
 * Records a settlement attempt through `pos_record_payment_attempt`. Validation
 * (balance ceiling, order state, idempotency) and closure all happen inside one
 * server transaction.
 */
export function useRecordPayment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      orderId: string;
      amount: number;
      method: string;
      tendered?: number;
      externalReference?: string;
      shiftId?: string | null;
      manualConfirm?: boolean;
      note?: string;
      idempotencyKey: string;
      /** Which bank account the acquirer is expected to settle into later. */
      destinationAccountId?: string | null;
      /** Safe manual-terminal metadata only. Never PAN/CVV/PIN/track data. */
      paymentMetadata?: {
        terminal?: string;
        network?: "Visa" | "Mastercard" | "Other";
        last4?: string;
      };
    }) => {
      const paymentKey = input.idempotencyKey?.trim();

      if (!paymentKey) {
        throw new Error(
          "Payment identity is missing. No payment request was sent. " +
          "Verify the bill before starting a collection attempt."
        );
      }

      const rpcArgs = input.paymentMetadata
        ? {
            _order_id: input.orderId,
            _amount: input.amount,
            _method: input.method,
            _tendered: input.tendered ?? null,
            _reference: input.externalReference ?? null,
            _shift_id: input.shiftId ?? null,
            _idempotency_key: paymentKey,
            _manual_confirm: Boolean(input.manualConfirm),
            _note: input.note ?? null,
            _account: input.destinationAccountId ?? null,
            _payment_metadata: input.paymentMetadata,
          }
        : {
            _order_id: input.orderId,
            _amount: input.amount,
            _method: input.method,
            _manual_confirm: Boolean(input.manualConfirm),
            ...(input.destinationAccountId ? { _account: input.destinationAccountId } : {}),
            ...(input.tendered === undefined ? {} : { _tendered: input.tendered }),
            ...(input.externalReference ? { _reference: input.externalReference } : {}),
            ...(input.shiftId ? { _shift_id: input.shiftId } : {}),
            _idempotency_key: paymentKey,
            ...(input.note ? { _note: input.note } : {}),
          };

      const { data, error } = await guardedRpc(
        supabase,
        "pos_record_payment_attempt",
        rpcArgs,
      );
      if (error) throw error;
      return requirePosPaymentResult(data, { confirmed: Boolean(input.manualConfirm) }) as unknown as SettlementResult;
    },
    onSuccess: (r) => {
      settlementToast(r);
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
    onError: (e: Error) => {
      toast.error(explainPosPaymentFailure(e));
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
  });
}

/** Confirms a pending external payment manually, with a mandatory note. */
export function useConfirmManualPayment() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: async (input: { paymentId: string; note: string }) => {
      const note = input.note.trim();

      if (!note) {
        throw new Error(
          "A verification note is required before manually confirming a payment.",
        );
      }

      const { data, error } = await guardedRpc(
        supabase,
        "pos_confirm_manual_payment",
        {
          _payment_id: input.paymentId,
          _note: note,
        },
      );

      if (error) throw error;

      return requirePosPaymentResult(data, { paymentId: input.paymentId, confirmed: true }) as unknown as SettlementResult;
    },

    onSuccess: (r) => {
      settlementToast(r);
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },

    onError: (e: Error) => {
      toast.error(explainPosPaymentFailure(e));
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
  });
}

/** Re-derives paid total, payment status and closure for one bill. */
export function useReconcileSettlement() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (orderId: string) => {
      const { data, error } = await guardedRpc(supabase, "pos_reconcile_order_settlement", { _order_id: orderId });
      if (error) throw error;
      const saved = requireSavedRecord(data, ["order_id", "payment_status"],
        "Bill reconciliation was not confirmed. Refresh the existing bill before retrying.");
      if (saved["order_id"] !== orderId) {
        throw new Error("Reconciliation returned a different bill. Refresh before retrying.");
      }
      return saved as unknown as SettlementResult;
    },
    onSuccess: (r) => {
      const result = settlementOutcome(r as unknown as Parameters<typeof settlementOutcome>[0]);
      if (isHalt(result.status)) toast.error(result.message);
      else toast.success(result.message);
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}


export function usePostRoomCharge() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ orderId, folioId }: { orderId: string; folioId: string }) => {
      const { data, error } = await guardedRpc(supabase, "pos_post_room_charge", {
        _order_id: orderId,
        _folio_id: folioId,
        _idempotency_key: `pos-room-charge:${orderId}`,
      });
      if (error) throw error;
      rejectBusinessFailure(data, "The room charge was not posted.");
      if (typeof data !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(data))
        throw new Error("The room charge did not return its saved folio line.");
      return data;
    },
    onSuccess: () => {
      toast.success("Charge posted to the guest folio.");
      void qc.invalidateQueries({ queryKey: ["pos"] });
      void invalidatePaymentViews(qc);
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/** Remove an unused draft from active orders; the server retains its audit history. */
export function useRemoveDraftOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { orderId: string; reason: string }) => {
      const { data, error } = await guardedRpc(supabase, "neo_pos_remove_draft", {
        _order: input.orderId, _reason: input.reason.trim(),
      });
      if (error) throw error;
      const result = data as unknown as { ok?: boolean; removed?: boolean; order_id?: string; status?: string } | null;
      if (!result?.ok || !result.removed || result.order_id !== input.orderId || result.status !== "cancelled") {
        throw new Error("Order removal was not confirmed. Refresh before trying again.");
      }
      return result;
    },
    onSuccess: () => {
      toast.success("Draft order removed from active orders. Audit history retained.");
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
}

export function useRequestVoid() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      orderId: string; orderItemId?: string | null; kind: string;
      amount: number; reason: string; preparationStatus?: string | null;
    }) => {
      if (input.kind !== "item" || !input.orderItemId) throw new Error("Select an item to request its void.");
      const { data, error } = await guardedRpc(supabase, "neo_pos_void_request", {
        _order: input.orderId, _item: input.orderItemId, _reason: input.reason.trim(),
      });
      if (error) throw error;
      return requireVoidResult(data, { orderId: input.orderId });
    },
    onSuccess: () => {
      toast.success("Void request saved for approval.");
      return Promise.all([
        qc.invalidateQueries({ queryKey: ["pos"] }),
        qc.invalidateQueries({ queryKey: ["kitchen"] }),
        qc.invalidateQueries({ queryKey: ["bar"] }),
        qc.invalidateQueries({ queryKey: ["reconciliation", "pos-kds"] }),
      ]);
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export function useDecideVoid() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, approve, note }: { id: string; approve: boolean; note?: string }) => {
      const { data, error } = await guardedRpc(supabase, "neo_pos_void_decide", {
        _request: id, _approve: approve, _note: note?.trim() || null,
      });
      if (error) throw error;
      return requireVoidResult(data, { requestId: id, approve });
    },
    onSettled: () =>
      Promise.all([
        invalidateSupplyViews(qc, ["pos", "kitchen", "bar"]),
        qc.invalidateQueries({ queryKey: ["inventory"] }),
        qc.invalidateQueries({ queryKey: ["finance"] }),
        qc.invalidateQueries({ queryKey: ["reconciliation", "pos-kds"] }),
      ]),
    onError: (e: Error) => toast.error(e.message),
  });
}

export {useRequestRefund,useDecideRefund} from '@/lib/pos-refunds';

export function useOpenShift() {
  const qc = useQueryClient();
  const ctx = useOrgContext();
  return useMutation({
    mutationFn: async ({ openingFloat, stationId }: { openingFloat: number; stationId?: string | null }) => {
      const { error } = await supabase.from("pos_shifts").insert({
        organization_id: ctx.organization_id,
        branch_id: ctx.branch_id,
        station_id: stationId ?? null,
        cashier_id: ctx.userId!,
        opening_float: openingFloat,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Shift opened.");
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export function useCloseShift() {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ shiftId, countedCash, reason }: { shiftId: string; countedCash: number; reason?: string }) => {
      const { data: shift, error: shiftErr } = await applyTo(supabase.from("pos_shifts").select("id, opening_float"), "pos_shifts")
        .eq("id", shiftId)
        .single();
      if (shiftErr) throw shiftErr;

      const { data: payments } = await applyTo(supabase.from("pos_payments").select("amount"), "pos_payments")
        .eq("shift_id", shiftId)
        .eq("method", "cash")
        .eq("status", "confirmed");
      const cashSales = (payments ?? []).reduce((s, p) => s + Number(p.amount ?? 0), 0);
      const expected = Number(shift.opening_float ?? 0) + cashSales;
      const variance = Number((countedCash - expected).toFixed(2));
      if (Math.abs(variance) > 0.005 && !reason?.trim()) {
        throw new Error("A cash variance must be explained before the shift can close.");
      }

      const { error } = await supabase
        .from("pos_shifts")
        .update({
          expected_cash: expected,
          counted_cash: countedCash,
          variance,
          variance_reason: reason ?? null,
          closed_at: new Date().toISOString(),
          status: Math.abs(variance) > 0.005 ? "variance-review" : "closed",
        })
        .eq("id", shiftId);
      if (error) throw error;
      return { variance };
    },
    onSuccess: (r) => {
      toast.success(r.variance === 0 ? "Shift closed and balanced." : `Shift closed with a variance of ${r.variance}.`);
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/* ------------------------------------------------------------------ *
 * Configuration mutations
 * ------------------------------------------------------------------ */

export function useSaveRecord(table: "restaurant_areas" | "restaurant_tables" | "menus" | "menu_categories" | "menu_items" | "modifier_groups" | "modifier_options" | "printer_profiles" | "table_reservations") {
  const qc = useQueryClient();
  const ctx = useOrgContext();
  return useMutation({
    mutationFn: async ({ id, values }: { id?: string | null; values: Record<string, unknown> }) => {
      if (id) {
        const { error } = await supabase.from(table).update(values as never).eq("id", id);
        if (error) throw error;
        return;
      }
      const payload: Record<string, unknown> = { ...values, organization_id: ctx.organization_id };
      if (
        ["restaurant_areas", "restaurant_tables", "menus", "menu_items", "printer_profiles", "table_reservations"].includes(
          table,
        )
      ) {
        payload["branch_id"] = values["branch_id"] ?? ctx.branch_id;
      }
      if (["restaurant_areas", "restaurant_tables", "menus", "menu_items", "table_reservations"].includes(table)) {
        payload["created_by"] = ctx.userId;
      }
      const { error } = await supabase.from(table).insert(payload as never);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Saved.");
      void qc.invalidateQueries({ queryKey: ["pos"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export function useSavePosSettings() {
  const qc = useQueryClient();
  const ctx = useOrgContext();
  return useMutation({
    mutationFn: async ({ id, settings }: { id: string | null; settings: PosSettings }) => {
      if (id) {
        const { error } = await supabase.from("pos_settings").update({ settings }).eq("id", id);
        if (error) throw error;
        return;
      }
      const { error } = await supabase.from("pos_settings").insert({
        organization_id: ctx.organization_id,
        branch_id: ctx.branch_id,
        settings,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("POS settings saved.");
      void qc.invalidateQueries({ queryKey: ["pos", "settings"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/* ------------------------------------------------------------------ *
 * Canonical menu catalogue
 *
 * `neo_menu_catalogue` is the only reader of what an outlet actually sells:
 * active published items, scoped to the caller's properties, each carrying the
 * station that will actually receive the ticket and where that routing came
 * from (item rule, category rule, item default or category default).
 * ------------------------------------------------------------------ */

/**
 * How completely an item is connected to the recipe/inventory engine.
 *
 * `direct-stock` is a complete configuration, not a gap: the item is sold
 * straight from a stock item (a bottled drink, say) so every sale deducts that
 * item rather than a list of ingredients. `no-stock` is also complete: the item
 * deliberately moves no stock at all (a service charge, a corkage fee).
 */
export type MenuRecipeStatus =
  | "not-linked"
  | "incomplete"
  | "linked"
  | "direct-stock"
  | "no-stock";

/** The four ways a menu item can consume stock. */
export type ConsumptionMode = "none" | "direct_stock" | "recipe" | "batch";

export const CONSUMPTION_MODES: { value: ConsumptionMode; label: string; hint: string }[] = [
  {
    value: "none",
    label: "No inventory deduction",
    hint: "Use only when selling this item should not reduce stock.",
  },
  {
    value: "recipe",
    label: "Recipe ingredients",
    hint: "Each sale deducts the raw ingredients configured in this item's recipe.",
  },
  {
    value: "batch",
    label: "Prepared batch / container stock",
    hint: "Record how much was prepared. Fulfilled sales use that quantity and deduct the matching recipe ingredients from the departmental store.",
  },
  {
    value: "direct_stock",
    label: "Purchased / direct stock",
    hint: "Use one stock unit per sealed bottle, can or package. Use a volume unit only for a measured pour.",
  },
];

export function consumptionModeLabel(mode: string | null | undefined): string {
  return CONSUMPTION_MODES.find((m) => m.value === mode)?.label ?? "No stock consumption";
}

/** True when consumption is fully configured — including a deliberate "none". */
export function menuConsumptionReady(status: MenuRecipeStatus): boolean {
  return status === "linked" || status === "direct-stock" || status === "no-stock";
}

export type MenuCatalogueRow = {
  id: string;
  name: string;
  sku: string | null;
  description: string | null;
  currency: string | null;
  image_url: string | null;
  prep_minutes: number | null;
  recipe_status: MenuRecipeStatus;
  consumption_mode?: ConsumptionMode | null;
  /** Set for direct-stock and batch items: the stock item each sale deducts. */
  direct_stock_item_id?: string | null;
  direct_stock_item_name?: string | null;
  direct_stock_unit?: string | null;
  direct_stock_quantity?: number | null;
  issuing_location_id?: string | null;
  issuing_location_name?: string | null;
  consumption_channels?: string[] | null;

  category_id: string | null;
  category_name: string | null;
  menu_id: string | null;
  menu_name: string | null;
  menu_outlet: string | null;
  base_price: number;
  tax_rate: number | null;
  availability: string;
  publish_status: string;
  branch_id: string | null;
  branch_name: string | null;
  department_id: string | null;
  department_name: string | null;
  station_id: string | null;
  station_name: string | null;
  station_source: string;
  station_missing: boolean;
  assigned_station_id: string | null;
  imported: boolean;
  import_batch_id: string | null;
  import_file_name: string | null;
  import_batch_status: string | null;
  published_at: string | null;
  updated_at: string;
};

/**
 * Reads the canonical catalogue. Ordering terminals leave `includeDrafts` off
 * so they only ever see published, sellable rows; Menu Management turns it on
 * to count published and draft records from the same scoped source.
 */
export function useMenuCatalogue(includeDrafts = false, branchOverride?: string | null) {
  const { organizationId } = useAuth();
  const { branchId: activeBranch, filterKey } = useActivePropertyFilter();
  // A terminal always sells the catalogue of the property the order belongs to,
  // never the property currently selected in the shell: an order opened while
  // "All properties" is active must not expose another property's prices.
  const branchId = branchOverride === undefined ? activeBranch : branchOverride;
  return useQuery({
    queryKey: ["pos", "menu-catalogue", organizationId, branchId ?? "all", includeDrafts, filterKey],
    enabled: Boolean(organizationId) && (branchOverride === undefined || Boolean(branchId)),
    staleTime: includeDrafts ? 15_000 : 30_000,
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_menu_catalogue", {
        ...(branchId ? { _branch: branchId } : {}),
        _include_drafts: includeDrafts,
      } as never);
      if (error) throw error;
      return (data ?? []) as unknown as MenuCatalogueRow[];
    },
  });
}


export function useAssignMenuStation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ itemId, stationId }: { itemId: string; stationId: string | null }) => {
      const { error } = await guardedRpc(supabase, "neo_menu_assign_station", {
        _item_id: itemId,
        _station_id: stationId as unknown as string,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Production station updated.");
      void qc.invalidateQueries({ queryKey: ["pos"] });
      void qc.invalidateQueries({ queryKey: ["kitchen"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/* ------------------------------------------------------------------ *
 * Menu catalogue management — canonical property → department → station
 *
 * Every dropdown below is served by the same database functions that refuse an
 * invalid combination on write, so the screen can never offer a choice the
 * backend would reject.
 * ------------------------------------------------------------------ */

export type MenuScopedDepartment = {
  id: string;
  name: string;
  catalogue_key: string | null;
  branch_id: string | null;
  branch_specific: boolean;
};

export type MenuScopedStation = {
  id: string;
  name: string;
  code: string | null;
  station_type: string | null;
  department_id: string | null;
  branch_id: string | null;
};

/**
 * The fields the catalogue reader does not carry (description, prep minutes)
 * for a single item, so editing an item never blanks what it is not showing.
 */
export function useMenuItemDetail(itemId: string | null | undefined) {
  const { applyTo, filterKey } = useActivePropertyFilter();
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "menu-item-detail", organizationId, itemId ?? "none", filterKey],
    enabled: Boolean(organizationId && itemId),
    queryFn: async () => {
      const { data, error } = await applyTo(supabase.from("menu_items").select("id, description, prep_minutes, image_url, sku, currency"), "menu_items")
        .eq("id", itemId as string)
        .maybeSingle();
      if (error) throw error;
      return (data ?? null) as {
        id: string;
        description: string | null;
        prep_minutes: number | null;
        image_url: string | null;
        sku: string | null;
        currency: string | null;
      } | null;
    },
  });
}

/** Departments valid for the selected property, deduplicated by the database. */

export function useMenuDepartments(branchId: string | null) {
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "menu-departments", organizationId, branchId ?? "all"],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_menu_departments", {
        ...(branchId ? { _branch: branchId } : {}),
      } as never);
      if (error) throw error;
      return (data ?? []) as unknown as MenuScopedDepartment[];
    },
  });
}

/** Stations valid for the selected property and department. */
export function useMenuStations(branchId: string | null, departmentId: string | null) {
  const { organizationId } = useAuth();
  return useQuery({
    queryKey: ["pos", "menu-stations", organizationId, branchId ?? "all", departmentId ?? "any"],
    enabled: Boolean(organizationId),
    queryFn: async () => {
      const { data, error } = await guardedRpc(supabase, "neo_menu_stations", {
        ...(branchId ? { _branch: branchId } : {}),
        ...(departmentId ? { _department: departmentId } : {}),
      } as never);
      if (error) throw error;
      return (data ?? []) as unknown as MenuScopedStation[];
    },
  });
}

export type MenuSavePayload = {
  id?: string | null;
  name: string;
  description?: string | null;
  branchId: string | null;
  serviceType: string;
  outlet?: string | null;
  status: string;
  validFrom?: string | null;
  validTo?: string | null;
  validTimeFrom?: string | null;
  validTimeTo?: string | null;
};

function useMenuInvalidate() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ["pos"] });
    void qc.invalidateQueries({ queryKey: ["kitchen"] });
  };
}

/** Create or edit a menu. The database owns every validity rule. */
export function useSaveMenu() {
  const invalidate = useMenuInvalidate();
  return useMutation({
    mutationFn: async (payload: MenuSavePayload) => {
      const { data, error } = await guardedRpc(supabase, "neo_menu_save", {
        _id: payload.id ?? null,
        _name: payload.name,
        _description: payload.description ?? null,
        _branch: payload.branchId,
        _service_type: payload.serviceType,
        _outlet: payload.outlet ?? null,
        _status: payload.status,
        _valid_from: payload.validFrom || null,
        _valid_to: payload.validTo || null,
        _valid_time_from: payload.validTimeFrom || null,
        _valid_time_to: payload.validTimeTo || null,
      } as never);
      if (error) throw error;
      return data as unknown as { ok: boolean; menu_id: string };
    },
    onSuccess: () => {
      toast.success("Menu saved.");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/** Deactivate, retire or reactivate a menu — never a destructive act. */
export function useSetMenuStatus() {
  const invalidate = useMenuInvalidate();
  return useMutation({
    mutationFn: async ({ id, status }: { id: string; status: string }) => {
      const { error } = await guardedRpc(supabase, "neo_menu_set_status", { _id: id, _status: status } as never);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Menu status updated.");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/** Permanent removal. Blocked by the database whenever anything references the menu. */
export function useDeleteMenu() {
  const invalidate = useMenuInvalidate();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await guardedRpc(supabase, "neo_menu_delete", { _id: id } as never);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Menu removed.");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export type MenuItemSavePayload = {
  id?: string | null;
  name: string;
  description?: string | null;
  branchId: string | null;
  categoryId: string | null;
  departmentId: string | null;
  stationId: string | null;
  basePrice: number;
  taxRate: number;
  prepMinutes: number;
  availability: string;
  /** Stored object path in the `menu-images` bucket, or an absolute URL. */
  imageUrl?: string | null;
  /** Stable trade key used by imports to update instead of duplicate. */
  sku?: string | null;
  currency?: string | null;
};

/** Create or edit a menu item under the enforced property → department → station chain. */
export function useSaveMenuItem() {
  const invalidate = useMenuInvalidate();
  const { organizationId } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (payload: MenuItemSavePayload) => {
      const { data, error } = await guardedRpc(supabase, "neo_menu_save_item", {
        _id: payload.id ?? null,
        _name: payload.name,
        _description: payload.description ?? null,
        _branch: payload.branchId,
        _category: payload.categoryId,
        _department: payload.departmentId,
        _station: payload.stationId,
        _base_price: payload.basePrice,
        _tax_rate: payload.taxRate,
        _prep_minutes: payload.prepMinutes,
        _availability: payload.availability,
        _image_url: payload.imageUrl ?? null,
        _sku: payload.sku ?? null,
        _currency: payload.currency ?? null,
      } as never);
      if (error) throw error;
      if (!data || data.ok !== true || typeof data.item_id !== 'string' || !data.item_id || (payload.id && data.item_id !== payload.id)) throw new Error('The saved menu item could not be verified. Your edits have been retained.');
      return data as {ok:true;item_id:string};
    },
    onMutate: async (payload) => {
      if (!payload.id || !organizationId) return { snapshots: [] as [readonly unknown[], MenuCatalogueRow[] | undefined][] };
      const queryKey = ["pos", "menu-catalogue", organizationId] as const;
      await qc.cancelQueries({ queryKey });
      const snapshots = qc.getQueriesData<MenuCatalogueRow[]>({ queryKey });
      for (const [key] of snapshots) {
        qc.setQueryData<MenuCatalogueRow[]>(key, (current) => current?.map((item) =>
          item.id === payload.id
            ? { ...item, name: payload.name, description: payload.description ?? null, sku: payload.sku ?? null,
                currency: payload.currency ?? null, image_url: payload.imageUrl ?? null, prep_minutes: payload.prepMinutes,
                base_price: payload.basePrice, tax_rate: payload.taxRate, availability: payload.availability,
                updated_at: new Date().toISOString() }
            : item,
        ));
      }
      return { snapshots };
    },
    onSuccess: () => {
      toast.success("Menu item saved.");
    },
    onError: (e: Error, _payload, context) => {
      for (const [key, value] of context?.snapshots ?? []) qc.setQueryData(key, value);
      toast.error(e.message);
    },
    onSettled: () => invalidate(),
  });
}

/** Archive a used item, or delete a draft only when no reference would be lost. */
export function useRemoveMenuItem(){
 const invalidate=useMenuInvalidate();
 return useMutation({mutationFn:async(input:{id:string;mode:'archive'|'delete-draft';reason:string})=>{
  if(!input.reason.trim())throw new Error('A removal reason is required.');
  const {data,error}=await guardedRpc(supabase,"neo_menu_remove_item",{_item:input.id,_mode:input.mode,_reason:input.reason.trim()});
  if(error)throw error;
  if(!data||data.ok!==true||data.item_id!==input.id||data.mode!==input.mode)throw new Error('The menu removal could not be verified. Refresh before retrying.');
  return data as {ok:true;item_id:string;mode:string};
 },onSuccess:(result)=>{toast.success(result.mode==='archive'?'Item archived. Existing sales history retained.':'Unused draft item deleted.');invalidate();},onError:(error:Error)=>toast.error(error.message)});
}

export type MpesaReceiptReview = {
  request_id: string;
  payment_id: string;
  amount: number;
  currency: string;
  receipt: string;
  evidence: string;
  status: string;
  requested_at: string;
  requested_by: string;
  execution_error: string | null;
  can_approve: boolean;
};

export function useMpesaReceiptReviewQueue(branchId: string | null = null) {
  const { organizationId, user } = useAuth();
  const { scopeKey } = useDataScope();
  const branch = branchId && branchId !== "all" ? branchId : null;
  return useQuery<MpesaReceiptReview[]>({
    queryKey: ["pos", "receipt-reviews", organizationId, user?.id, scopeKey, branch],
    enabled: Boolean(organizationId && user?.id),
    refetchInterval: 15000,
    queryFn: async () => {
      const { data, error } = await guardedRpc(
        supabase, "neo_mpesa_receipt_review_queue", { _branch: branch },
      );
      if (error) throw new Error(error.message);
      if (!Array.isArray(data)) throw new Error("Receipt-review status could not be loaded.");
      return data.map((value: unknown) => {
        const row = requireSavedRecord(
          value, ["request_id", "payment_id", "status", "receipt", "currency", "evidence"],
          "Incomplete receipt-review status was returned.",
        );
        const amount = Number(row["amount"]);
        if (!Number.isFinite(amount) || amount <= 0) {
          throw new Error("Receipt-review amount needs attention.");
        }
        return { ...row, amount, can_approve: row["can_approve"] === true } as unknown as MpesaReceiptReview;
      });
    },
  });
}

export function useSubmitMpesaReceiptReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { paymentId: string; receipt: string; evidence: string }) => {
      const receipt = input.receipt.trim().toUpperCase();
      const evidence = input.evidence.trim();
      if (!/^[A-Z0-9]{8,16}$/.test(receipt) || evidence.length < 10 || evidence.length > 1500) {
        throw new Error("Enter the actual receipt code and a clear description of the money evidence.");
      }
      const { data, error } = await guardedRpc(
        supabase, "neo_mpesa_receipt_review_request",
        { _payment: input.paymentId, _receipt: receipt, _evidence: evidence },
      );
      if (error) throw new Error(error.message);
      return requireMpesaReceiptReviewResult(data, input.paymentId);
    },
    onSuccess: (result) => {
      if (result["status"] === "confirmed") {
        toast.message("This payment is already confirmed. No additional payment was recorded.");
      } else if (result["status"] === "execution_failed") {
        toast.warning("The existing receipt review needs attention. Check it before submitting again.");
      } else {
        toast.message("Receipt submitted for cashier review. Submission does not confirm the payment.");
      }
      void qc.invalidateQueries({ queryKey: ["pos"] });
      void qc.invalidateQueries({ queryKey: ["approval-requests"] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
}

export function useDecideMpesaReceiptReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      requestId: string; paymentId: string;
      action: "approved" | "rejected" | "returned"; note: string;
    }) => {
      const note = input.note.trim();
      if (note.length < 10 || note.length > 1500) {
        throw new Error("Record a clear decision note of at least 10 characters.");
      }
      const { data, error } = await guardedRpc(
        supabase, "neo_mpesa_receipt_review_decide",
        { _request: input.requestId, _action: input.action, _note: note },
      );
      if (error) throw new Error(error.message);
      return requireMpesaReceiptReviewResult(data, input.paymentId, input.requestId);
    },
    onSuccess: (result) => {
      if (result["status"] === "execution_failed") {
        toast.warning("The receipt decision was saved, but confirmation needs attention. Check the review error; do not collect again.");
      } else if (result["status"] === "completed") {
        toast.success("Receipt review completed. Check the saved payment and Finance posting status.");
      } else {
        toast.message(result["status"] === "rejected"
          ? "Receipt review rejected." : "Receipt returned for correction.");
      }
      void qc.invalidateQueries({ queryKey: ["pos"] });
      void qc.invalidateQueries({ queryKey: ["finance"] });
      void qc.invalidateQueries({ queryKey: ["approval-requests"] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
}
