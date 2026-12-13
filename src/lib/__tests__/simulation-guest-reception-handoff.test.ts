import { expect, it, vi } from "vitest";
import { Recorder } from "@/lib/simulation/harness.server";
import { suiteGuestReservation, type SuiteContext } from "@/lib/simulation/suites.server";

it.each([true, false])("traces a real Guest entry point and detects Reception access failures (%s)", async (deskCanRead) => {
  const rec = new Recorder();
  const booking = { ok: true, id: "booking", confirmation_number: "TEST-BOOK" };
  let bookingCalls = 0;
  let guestDates: { _arrival: string; _departure: string } | undefined;
  const guestRpc = vi.fn(async (name: string, args: Record<string, string>) => {
    if (name === "customer_register_self") return { data: { customer_id: "customer" }, error: null };
    if (name === "neo_guest_room_offers") {
      guestDates = { _arrival: args["_arrival"]!, _departure: args["_departure"]! };
      return { data: [{ room_type_id: "room-type", rate_plan_id: "rate", currency: "KES", total_amount: 11600, nights: 1 }], error: null };
    }
    if (name === "neo_guest_create_booking") return { data: { ...booking, idempotent: bookingCalls++ > 0 }, error: null };
    if (name === "neo_guest_reservation_position") {
      return { data: { ok: true, reservation_id: "booking", total_amount: 11600 }, error: null };
    }
    throw new Error(`Unexpected guest routine ${name}`);
  });
  const receptionRpc = vi.fn(async () => ({ data: null, error: { message: "End of booking handoff fixture" } }));
  const reception = {
    rpc: receptionRpc,
    from: vi.fn(() => ({
      select() { return this; },
      eq() { return this; },
      update() { return this; },
      async single() {
        return deskCanRead ? {
          data: {
            ...booking, customer_id: "customer", booking_source: "guest-app",
            arrival_date: guestDates?._arrival, departure_date: guestDates?._departure,
            total_amount: 11600, balance: 11600,
          },
          error: null,
        } : { data: null, error: { message: "Booking outside property scope" } };
      },
      async maybeSingle() { return { data: { status: "confirmed" }, error: null }; },
    })),
  };
  const outside = {
    from: () => ({
      select() { return this; },
      eq() { return this; },
      async maybeSingle() { return { data: null, error: null }; },
    }),
  };
  const ctx = {
    rec, state: {}, runRef: "TEST-123",
    a: { orgId: "test-org", branchId: "property", seed: { roomTypeId: "room-type", ratePlanId: "rate" }, accounts: [{ key: "guest" }] },
    clientsA: new Map<string, unknown>([["guest", { rpc: guestRpc }], ["receptionist", reception]]),
    clientsB: new Map([["receptionist", outside]]),
  } as unknown as SuiteContext;
  await suiteGuestReservation(ctx);

  expect(guestRpc.mock.calls.map(([name]) => name)).toEqual([
    "customer_register_self", "neo_guest_room_offers", "neo_guest_create_booking",
    "neo_guest_create_booking", "neo_guest_reservation_position",
  ]);
  expect(guestRpc.mock.calls[3]?.[1]).toEqual(guestRpc.mock.calls[2]?.[1]);
  expect(rec.cases[0]?.status).toBe(deskCanRead ? "pass" : "fail");
  expect(ctx.state["reservationId"]).toBe(deskCanRead ? "booking" : undefined);
  expect(receptionRpc.mock.calls.length === 0).toBe(!deskCanRead);
});
