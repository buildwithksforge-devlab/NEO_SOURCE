import { expect, it, vi } from "vitest";
import { Recorder } from "@/lib/simulation/harness.server";
import { suiteHousekeeping, type SuiteContext } from "@/lib/simulation/suites.server";

it.each(["refused", "missing-job", "complete"])("records the checkout handoff when the outcome is %s", async (outcome) => {
  const rec = new Recorder();
  const call = vi.fn(async (name: string) => ({
    data: name === "pms_check_out" ? { ok: outcome !== "refused", reservation_id: "booking" } : null,
    error: null,
  }));
  let roomReads = 0;
  let cleaningReads = 0;
  const queries: Array<{ table: string; filters: Map<string, unknown> }> = [];
  const admin = {
    from(table: string) {
      const filters = new Map<string, unknown>();
      queries.push({ table, filters });
      return {
        select() { return this; },
        eq(key: string, value: unknown) { filters.set(key, value); return this; },
        in() { return this; },
        async maybeSingle() {
          const data = (() => {
            switch (table) {
              case "folios": return { status: "settled", balance: 0, closed_at: "checked-out" };
              case "notifications": return { id: "notice", link: "/housekeeping/tasks", action_required: true, user_id: "staff" };
              case "rooms": return roomReads++ === 0
                ? { occupancy_status: "vacant", housekeeping_status: "dirty" }
                : { occupancy_status: "vacant", housekeeping_status: "inspected", sellable: true };
              case "housekeeping_jobs":
                if (outcome === "missing-job") return null;
                return [
                  { id: "checkout-job" }, { assignee_id: "staff" }, { status: "awaiting-inspection" },
                ][cleaningReads++];
              default: throw new Error(`Unexpected table ${table}`);
            }
          })();
          return { data, error: null };
        },
      };
    },
  };
  const ctx = {
    rec, admin, state: { reservationId: "booking", folioId: "folio" },
    a: { orgId: "qa-org", branchId: "qa-property", accounts: [{ key: "housekeeper", userId: "staff" }], seed: { roomId: "room" } },
    clientsA: new Map(["receptionist", "housekeeping_manager", "housekeeper"].map((key) => [key, { rpc: call, from: admin.from }])),
  } as unknown as SuiteContext;
  await suiteHousekeeping(ctx);

  expect(rec.cases.map((test) => test.status)).toEqual({
    refused: ["fail", "skip", "skip", "skip"],
    "missing-job": ["pass", "fail", "skip", "skip"],
    complete: ["pass", "pass", "pass", "pass"],
  }[outcome]);
  expect(call.mock.calls.some(([name]) => name === "hk_raise_cleaning_task")).toBe(false);
  if (outcome !== "refused") {
    const job = queries.find(({ table }) => table === "housekeeping_jobs");
    expect(Object.fromEntries(job?.filters ?? [])).toMatchObject({
      organization_id: "qa-org", branch_id: "qa-property", room_id: "room",
      reservation_id: "booking", job_type: "checkout-cleaning",
    });
  }
});
