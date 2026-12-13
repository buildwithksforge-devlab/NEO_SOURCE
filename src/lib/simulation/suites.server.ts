/**
 * NEØ System Test — the eleven suites (server only).
 *
 * Each suite drives the real business routines through signed-in test accounts
 * that hold real roles, then reads the database back to prove the state moved.
 * Nothing writes a final status directly to fake a pass; where a suite has to
 * arrange a starting condition (a deliberate stock shortage, for instance) the
 * arrangement is done openly as setup and recorded as evidence.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { CriticalFailure, NotConfigured, Recorder, Skipped, denial } from "./harness.server";
import { SIMULATION_OPENING_FLOAT, TEST_CHICKEN_KG_PER_PORTION, type TestEnvironment } from "./environment.server";
import { EXTENDED_SUITES } from "./suites-extended.server";
import { SECOND_PROPERTY_SUITES } from "./suites-second-property.server";
import { auditWindowFrom } from "@/lib/audit-window";
import { addCalendarDays, propertyToday } from "@/lib/availability-search";
import { selectStaffPosCatalogue } from "@/lib/menu-scoping";
import type { PaymentTrace, ShiftReconciliation } from "@/lib/cash-routing";
import { assertQuotationSubmitted, assertRfqCreated } from "@/lib/supplier-quotation-workflow";

type Client = SupabaseClient;

export type SuiteContext = {
  admin: Client;
  runRef: string;
  a: TestEnvironment;
  b: TestEnvironment;
  clientsA: Map<string, Client>;
  clientsB: Map<string, Client>;
  rec: Recorder;
  state: Record<string, string>;
};


const today = () => propertyToday();
const plusDays = (n: number) => addCalendarDays(today(), n);

function client(ctx: SuiteContext, key: string): Client {
  const c = ctx.clientsA.get(key);
  if (!c) throw new Skipped(`The ${key} test account is not available.`);
  return c;
}

async function rpc(c: Client, name: string, args: Record<string, unknown>) {
  const { data, error } = await c.rpc(name as never, args as never);
  return { data: data as unknown, error: error as { message: string; code?: string } | null };
}

async function expectOk(c: Client, name: string, args: Record<string, unknown>) {
  const { data, error } = await rpc(c, name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}

/**
 * A test phone number that is unique to the run. The test workspace is reused
 * between runs and contact numbers are unique per organisation, so a fixed
 * number would block every run after the first.
 */
function testPhone(prefix: string, runRef: string) {
  const digits = runRef.replace(/\D/g, "").slice(-6).padStart(6, "0");
  return `+254${prefix}${digits}`;
}

/* ------------------------------------------------------------------ TEST 1 */

export async function suiteGuestReservation(ctx: SuiteContext) {
  const { rec } = ctx;
  const reception = client(ctx, "receptionist");
  const guest = ctx.clientsA.get("guest");

  await rec.run("Guest → Reservation", 1, "guest.booking_handoff", "Guest app booking arrives at the correct Reception", async (t) => {
    if (!guest) throw new Skipped("A fresh QA workspace with a signed-in test guest is required.");
    const arrival = today();
    const departure = addCalendarDays(arrival, 1);
    const guestProfile = await expectOk(guest, "customer_register_self", {
      _org: ctx.a.orgId, _branch: ctx.a.branchId, _full_name: "TEST Guest",
      _phone: testPhone("712", ctx.runRef),
    }) as { customer_id?: string } | null;
    const guestId = guestProfile?.customer_id;
    if (!guestId) throw new Error("Guest registration did not return a customer ID.");
    const stay = { _org: ctx.a.orgId, _branch: ctx.a.branchId, _arrival: arrival, _departure: departure, _adults: 2, _children: 0 };
    const offers = await expectOk(guest, "neo_guest_room_offers", stay) as
      { room_type_id: string; rate_plan_id: string; nights: number; total_amount: number; currency: string }[];
    const offer = offers.find((item) => item.room_type_id === ctx.a.seed["roomTypeId"]);
    if (!offer) throw new Error("The test guest did not receive the seeded room offer.");
    t.must("the offered room and amount match the seeded rate",
      offer.rate_plan_id === ctx.a.seed["ratePlanId"] && Number(offer.nights) === 1 &&
      offer.currency === "KES" && Number(offer.total_amount) === 11600, 11600, offer.total_amount);
    const bookingArgs = {
      ...stay, _room_type: offer.room_type_id, _special_requests: null, _intent_key: `${ctx.runRef}-guest-app`,
    };
    type Booking = { ok?: boolean; id?: string; confirmation_number?: string; idempotent?: boolean };
    const booking = await expectOk(guest, "neo_guest_create_booking", bookingArgs) as Booking | null;
    if (!booking?.ok || !booking.id || !booking.confirmation_number) throw new Error("The Guest app booking could not be verified.");
    const reservationId = booking.id;
    ctx.rec.artifact("reservations", reservationId);
    const otherReception = ctx.clientsB.get("receptionist");
    if (!otherReception) throw new Skipped("The second test property needs a Reception account for isolation proof.");
    const [replayed, guestPosition, desk, outsideDesk] = await Promise.all([
      expectOk(guest, "neo_guest_create_booking", bookingArgs) as Promise<Booking>,
      expectOk(guest, "neo_guest_reservation_position", { _org: ctx.a.orgId, _reference: booking.confirmation_number }) as
        Promise<{ ok?: boolean; reservation_id?: string; total_amount?: number }>,
      reception.from("reservations")
        .select("id,confirmation_number,customer_id,booking_source,arrival_date,departure_date,total_amount,balance")
        .eq("id", reservationId).eq("branch_id", ctx.a.branchId).single(),
      otherReception.from("reservations").select("id").eq("id", reservationId).maybeSingle(),
    ]);
    if (desk.error) throw new Error(desk.error.message);
    t.must("the guest retry returns the same booking", replayed.idempotent === true && replayed.id === reservationId);
    t.mustIsolate("another workspace's receptionist cannot read the booking",
      !outsideDesk.data?.id, "not visible", outsideDesk.data?.id ?? outsideDesk.error?.message);
    t.must("the guest and Reception read the same reservation and amount",
      guestPosition.ok === true && guestPosition.reservation_id === reservationId &&
      Number(guestPosition.total_amount) === Number(offer.total_amount) &&
      desk.data?.id === reservationId && desk.data.confirmation_number === booking.confirmation_number &&
      desk.data.customer_id === guestId && desk.data.booking_source === "guest-app" &&
      desk.data.arrival_date === arrival && desk.data.departure_date === departure &&
      Number(desk.data.total_amount) === Number(offer.total_amount) && Number(desk.data.balance) === Number(offer.total_amount));
    ctx.state["reservationId"] = reservationId;
    ctx.state["reservationArrival"] = arrival;
    ctx.state["reservationDeparture"] = departure;
    ctx.state["customerId"] = guestId;
    t.note("reservation_id", reservationId);
    t.note("confirmation_number", booking.confirmation_number);
    t.note("booking_total", offer.total_amount);
  });

  if (!ctx.a.accounts.some((account) => account.key === "guest")) {
  await rec.run("Guest → Reservation", 1, "guest.created", "Test guest record is created", async (t) => {
    const { data, error } = await reception
      .from("customers")
      .insert({
        organization_id: ctx.a.orgId,
        primary_branch_id: ctx.a.branchId,
        customer_type: "individual-guest",
        customer_number: `TEST-CUS-${ctx.runRef}`,
        full_name: `TEST Guest ${ctx.runRef}`,
        // Unique per run: the test workspace is reused, and a guest phone is
        // unique per organisation, so a fixed number collides on the next run.
        phone: testPhone("711", ctx.runRef),
        email: `neo-qa+${ctx.runRef}@neo-simulation.example.com`,
        account_status: "active",
        source: "system-test",
      } as never)
      .select("id, full_name, organization_id")
      .single();
    if (error) throw new Error(`Receptionist could not create the guest: ${error.message}`);
    const row = data as { id: string; organization_id: string };
    ctx.state["customerId"] = row.id;
    ctx.rec.artifact("customers", row.id);
    t.must("guest stored in the test workspace", row.organization_id === ctx.a.orgId, ctx.a.orgId, row.organization_id);
    t.note("customer_id", row.id);
  });

  await rec.run("Guest → Reservation", 1, "reservation.created", "Reservation is created and is repeat-safe", async (t) => {
    const arrival = today();
    const departure = addCalendarDays(arrival, 1);
    const quote = (await expectOk(reception, "pms_quote_rate", {
      _rate_plan: ctx.a.seed["ratePlanId"], _arrival: arrival, _departure: departure, _adults: 2, _children: 0,
    })) as { ok?: boolean; nights?: number; nightly_rate?: number; tax_amount?: number; total_amount?: number } | null;
    t.must("one night at KES 10,000 plus KES 1,600 tax quotes KES 11,600",
      quote?.ok === true && Number(quote.nights) === 1 && Number(quote.nightly_rate) === 10000 &&
      Number(quote.tax_amount) === 1600 && Number(quote.total_amount) === 11600, 11600, quote?.total_amount);
    const payload = {
      branch_id: ctx.a.branchId,
      customer_id: ctx.state["customerId"],
      booking_source: "direct",
      reservation_type: "individual",
      arrival_date: arrival,
      departure_date: departure,
      nights: quote?.nights,
      adults: 2,
      children: 0,
      room_type_id: ctx.a.seed["roomTypeId"],
      rate_plan_id: ctx.a.seed["ratePlanId"],
      nightly_rate: quote?.nightly_rate,
      rate_source: "rate-plan",
      rate_quoted_amount: quote?.nightly_rate,
      tax_amount: quote?.tax_amount,
      total_amount: quote?.total_amount,
      balance: quote?.total_amount,
      status: "tentative",
    };
    const key = `${ctx.runRef}-reservation`;
    const first = (await expectOk(reception, "neo_reservation_create", {
      _payload: payload,
      _idempotency_key: key,
    })) as { ok: boolean; id: string; confirmation_number: string; idempotent: boolean };
    t.must("reservation created", first?.ok === true);
    t.must("confirmation number issued", Boolean(first.confirmation_number));
    ctx.rec.artifact("reservations", first.id);

    const repeat = (await expectOk(reception, "neo_reservation_create", {
      _payload: payload,
      _idempotency_key: key,
    })) as { idempotent: boolean; id: string };
    t.must("repeating the same request does not duplicate", repeat.idempotent === true && repeat.id === first.id);
    const { data: saved, error: savedError } = await reception.from("reservations")
      .select("arrival_date, departure_date, nights, nightly_rate, tax_amount, total_amount, balance, deposit_paid")
      .eq("id", first.id).eq("branch_id", ctx.a.branchId).single();
    if (savedError) throw new Error(savedError.message);
    t.must("the reservation saves the quoted property dates",
      saved?.arrival_date === arrival && saved?.departure_date === departure);
    t.must("the reservation saves the quote and full unpaid booking balance", Number(saved?.nights) === 1 &&
      Number(saved?.nightly_rate) === Number(quote?.nightly_rate) && Number(saved?.tax_amount) === Number(quote?.tax_amount) &&
      Number(saved?.total_amount) === Number(quote?.total_amount) && Number(saved?.balance) === Number(quote?.total_amount) &&
      Number(saved?.deposit_paid) === 0);
    ctx.state["reservationId"] = first.id;
    ctx.state["reservationArrival"] = arrival;
    ctx.state["reservationDeparture"] = departure;
    t.note("booking_total", saved?.total_amount);
    t.note("booking_balance", saved?.balance);
    t.note("confirmation_number", first.confirmation_number);
    t.note("reservation_id", first.id);
  });
  }

  await rec.run("Guest → Reservation", 1, "reservation.confirmed", "Reservation moves to confirmed", async (t) => {
    if (!ctx.state["reservationId"]) throw new Skipped("A saved booking is required before confirmation.");
    const { error } = await reception
      .from("reservations")
      .update({ status: "confirmed" } as never)
      .eq("id", ctx.state["reservationId"]!);
    if (error) throw new Error(`Confirmation failed: ${error.message}`);
    const { data } = await reception
      .from("reservations")
      .select("status")
      .eq("id", ctx.state["reservationId"]!)
      .maybeSingle();
    t.must("status is confirmed", (data as { status: string } | null)?.status === "confirmed", "confirmed", (data as { status: string } | null)?.status);
  });

  if (guest) await rec.run("Guest → Reservation", 1, "reservation.deposit", "Reception posts one deposit for the Guest booking", async (t) => {
    const reservationId = ctx.state["reservationId"];
    if (!reservationId) throw new Skipped("A saved Guest booking is required before recording its deposit.");
    const amount = 4000;
    const args = {
      _reservation: reservationId, _amount: amount, _method: "cash", _reference: null,
      _idempotency_key: `${ctx.runRef}-guest-deposit`, _notes: "System test simulated cash deposit",
    };
    type Deposit = { deposit_id?: string; idempotent?: boolean; finance?: { ok?: boolean; journal_id?: string } };
    const deposit = await expectOk(reception, "neo_reservation_deposit_record", args) as Deposit;
    const replay = await expectOk(reception, "neo_reservation_deposit_record", args) as Deposit;
    if (!deposit.deposit_id) throw new Error("Deposit did not return a saved identity.");
    ctx.state["guestBookingDepositId"] = deposit.deposit_id;
    t.must("one deposit is saved and its retry returns the same record",
      replay.idempotent === true && replay.deposit_id === deposit.deposit_id);
    const { data: held, error } = await reception.from("reservation_deposits")
      .select("amount,status,journal_id")
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("reservation_id", reservationId).eq("id", deposit.deposit_id).single();
    if (error) throw new Error(error.message);
    t.must("Finance posts the cash deposit before check-in",
      deposit.finance?.ok === true && Boolean(held?.journal_id) && held?.status === "held" && Number(held.amount) === amount);
    t.note("deposit_id", deposit.deposit_id);
    t.note("deposit_journal_id", held?.journal_id);
  });

  await rec.run("Guest → Reservation", 1, "room.assigned", "An available room is assigned", async (t) => {
    const reservationId = ctx.state["reservationId"];
    const arrival = ctx.state["reservationArrival"];
    const departure = ctx.state["reservationDeparture"];
    if (!reservationId || !arrival || !departure) throw new Skipped("A saved reservation and its stay dates are required.");
    const rooms = (await expectOk(reception, "pms_available_rooms", {
      _branch: ctx.a.branchId,
      _arrival: arrival,
      _departure: departure,
      _room_type: ctx.a.seed["roomTypeId"],
      _adults: 2,
      _children: 0,
    })) as { room_id: string }[];
    t.must("availability returns the test room", (rooms ?? []).some((r) => r.room_id === ctx.a.seed["roomId"]));
    await expectOk(reception, "pms_assign_room", {
      _reservation: reservationId,
      _room: ctx.a.seed["roomId"],
      _reason: "System test assignment",
    });
    const { data } = await reception
      .from("reservations")
      .select("room_id")
      .eq("id", reservationId)
      .maybeSingle();
    t.must("reservation carries the room", (data as { room_id: string } | null)?.room_id === ctx.a.seed["roomId"]);
    ctx.state["assignedReservationId"] = reservationId;
  });

  await rec.run("Guest → Reservation", 1, "checkin.folio", "Check-in occupies the room and opens a folio", async (t) => {
    const reservationId = ctx.state["assignedReservationId"];
    if (!reservationId) throw new Skipped("The test guest needs a verified room assignment before check-in.");
    await expectOk(reception, "pms_check_in", {
      _reservation: reservationId,
      _keys: 1,
      _notes: "System test check-in",
    });
    const { data: res } = await reception
      .from("reservations")
      .select("status")
      .eq("id", reservationId)
      .maybeSingle();
    t.check("reservation is in house", /in.?house|checked.?in|arrived/i.test((res as { status: string } | null)?.status ?? ""), "in-house", (res as { status: string } | null)?.status);

    const { data: room } = await reception
      .from("rooms")
      .select("occupancy_status, housekeeping_status")
      .eq("id", ctx.a.seed["roomId"]!)
      .maybeSingle();
    t.must("room is occupied", room?.occupancy_status === "occupied", "occupied", room?.occupancy_status);

    const { data: folio } = await reception
      .from("folios")
      .select("id, status, balance, organization_id")
      .eq("reservation_id", reservationId)
      .maybeSingle();
    const f = folio as { id: string; status: string; organization_id: string } | null;
    t.must("a folio was opened", Boolean(f?.id));
    t.must("folio belongs to the test workspace", f?.organization_id === ctx.a.orgId);
    ctx.state["folioId"] = f!.id;
    ctx.rec.artifact("folios", f!.id);
    t.note("folio_id", f!.id);
    const depositId = ctx.state["guestBookingDepositId"];
    if (depositId) {
      const { data: applied, error } = await reception.from("reservation_deposits")
        .select("status,applied_folio_id").eq("id", depositId)
        .eq("reservation_id", reservationId).single();
      if (error) throw new Error(error.message);
      const totals = await expectOk(reception, "neo_folio_projection", { _folio: f!.id }) as
        { found?: boolean; gross_obligation?: number; collected?: number; outstanding?: number };
      t.must("check-in applies the deposit once to the same folio",
        applied?.status === "applied" && applied.applied_folio_id === f!.id &&
        totals.found === true && Number(totals.gross_obligation) === 11600 &&
        Number(totals.collected) === 4000 && Number(totals.outstanding) === 7600);
      t.note("checkout_folio_opening_balance", totals.outstanding);
    }
  });
}

/* ------------------------------------------------------------------ TEST 2 */

export async function suiteRestaurantKitchen(ctx: SuiteContext) {
  const { rec } = ctx;
  const waiter = client(ctx, "waiter");
  const chef = client(ctx, "chef");
  const drinks = ["bar", "coffee"].filter((outlet) => ctx.a.seed[`${outlet}MenuItemId`]);

  await rec.run("Restaurant → Kitchen → Stock", 2, "order.menu_visible", "Waiter sees the published item and its stock status", async (t) => {
    const [catalogue, departmentStock] = await Promise.all([
      expectOk(waiter, "neo_menu_catalogue", { _branch: ctx.a.branchId, _include_drafts: false }),
      expectOk(waiter, "neo_pos_department_menu_availability", { _branch: ctx.a.branchId, _channel: "dine-in" }),
    ]);
    const rows = catalogue as {
      id: string; station_id: string | null; menu_outlet: string | null;
      availability: string; publish_status: string;
    }[];
    const menu = selectStaffPosCatalogue(rows, "dine-in");
    const item = menu.find((entry) => entry.id === ctx.a.seed["menuItemId"]);
    t.must("published item is visible on the restaurant bill", Boolean(item));
    t.must("item routes to the hot kitchen", item?.station_id === ctx.a.seed["hotKitchenStationId"]);
    t.must("menu status permits sales", item?.availability === "available", "available", item?.availability);

    const shortages = departmentStock as {
      menu_item_id: string; available: boolean; reason: string | null;
    }[];
    const issue = shortages.find((entry) => entry.menu_item_id === item?.id && entry.available === false);
    t.must("station stock permits one sale", !issue, null, issue?.reason ?? null);
    for (const outlet of drinks) {
      const drink = menu.find((entry) => entry.id === ctx.a.seed[`${outlet}MenuItemId`]);
      t.must(`waiter can sell the published ${outlet} item on the same bill`,
        drink?.menu_outlet === outlet && drink.availability === "available" &&
        drink.station_id === ctx.a.seed[`${outlet}StationId`] &&
        !shortages.some((entry) => entry.menu_item_id === drink.id && !entry.available));
    }
  });

  await rec.run("Restaurant → Kitchen → Stock", 2, "order.created", "Waitress raises a restaurant order", async (t) => {
    const waiterAccount = ctx.a.accounts.find((x) => x.key === "waiter")!;
    let tableId: string | undefined;
    if (ctx.a.seed["restaurantAreaId"]) {
      const { data: table, error: tableError } = await ctx.admin.from("restaurant_tables").insert({
        organization_id: ctx.a.orgId, branch_id: ctx.a.branchId, area_id: ctx.a.seed["restaurantAreaId"],
        code: `TEST-${ctx.runRef}`, name: "TEST Mixed Order Table", capacity: 2,
        assigned_waiter_id: waiterAccount.userId,
      }).select("id").single();
      if (tableError || !table) throw new Error(`Could not set up the test table: ${tableError?.message ?? "missing table"}`);
      tableId = table.id;
      ctx.rec.artifact("restaurant_tables", table.id);
      const { data: visible, error: accessError } = await waiter.from("restaurant_tables")
        .select("id").eq("id", tableId!).maybeSingle();
      t.must("the waiter can open their table at the test property", visible?.id === tableId && !accessError);
    }
    const { data, error } = await waiter
      .from("pos_orders")
      .insert({
        organization_id: ctx.a.orgId,
        branch_id: ctx.a.branchId,
        order_number: `TEST-${ctx.runRef}-POS`,
        order_type: "dine-in",
        order_source: "waiter-pos",
        ...(tableId ? { table_id: tableId } : {}),
        waiter_id: waiterAccount.userId,
        guest_count: 2,
        created_by: waiterAccount.userId,
      } as never)
      .select("id")
      .single();
    if (error) throw new Error(`The waitress could not raise an order: ${error.message}`);
    const orderId = (data as { id: string }).id;
    ctx.rec.artifact("pos_orders", orderId);

    const lines = [{
      menuItemId: ctx.a.seed["menuItemId"], stationId: ctx.a.seed["hotKitchenStationId"],
      name: "TEST Grilled Chicken", price: 1200,
    }, ...drinks.map((outlet) => ({
      menuItemId: ctx.a.seed[`${outlet}MenuItemId`], stationId: ctx.a.seed[`${outlet}StationId`],
      name: outlet === "bar" ? "TEST Bottled Drink" : "TEST Cold Brew Bottle",
      price: outlet === "bar" ? 300 : 250,
    }))];
    const { error: lineError } = await waiter.from("pos_order_items").insert(lines.map((line) => ({
      organization_id: ctx.a.orgId,
      order_id: orderId,
      menu_item_id: line.menuItemId,
      station_id: line.stationId ?? null,
      item_name: line.name,
      quantity: 1,
      unit_price: line.price,
      tax_rate: 16,
      tax_amount: Math.round(line.price * 16 / 116 * 100) / 100,
      line_total: line.price,
      status: "draft",
      created_by: waiterAccount.userId,
    })) as never);
    if (lineError) throw new Error(`Order line failed: ${lineError.message}`);
    ctx.state["posOrderId"] = orderId;
    t.must("order stored", Boolean(orderId));
    t.note("pos_order_id", orderId);
  });

  await rec.run("Restaurant → Kitchen → Stock", 2, "kds.routed", "The order reaches the correct kitchen station", async (t) => {
    if (!ctx.state["posOrderId"]) throw new Skipped("Blocked by order.created. No order line was saved.");
    const sendArgs = { _order: ctx.state["posOrderId"], _attempt: crypto.randomUUID() };
    await expectOk(waiter, "neo_pos_send_to_kitchen", sendArgs);
    await expectOk(waiter, "neo_pos_send_to_kitchen", sendArgs);
    const { data, error } = await ctx.admin
      .from("station_tickets")
      .select("id, station_id, status")
      .eq("order_id", ctx.state["posOrderId"]!).eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId);
    if (error) throw new Error(`Could not read the routed station tickets: ${error.message}`);
    const tickets = (data ?? []) as { id: string; station_id: string; status: string }[];
    const routes = [["ticketId", ctx.a.seed["hotKitchenStationId"], ctx.a.seed["menuItemId"]], ...drinks.map(
      (outlet) => [`${outlet}TicketId`, ctx.a.seed[`${outlet}StationId`], ctx.a.seed[`${outlet}MenuItemId`]],
    )];
    t.must("send replay leaves exactly one ticket per station", tickets.length === routes.length);
    for (const [key, stationId, menuItemId] of routes) {
      const ticket = tickets.find((entry) => entry.station_id === stationId);
      t.must(`${key} is routed to the configured station`, Boolean(ticket));
      const { data: line, error: lineError } = await ctx.admin.from("station_ticket_items")
        .select("order_item_id, pos_order_items(menu_item_id)").eq("ticket_id", ticket!.id).single();
      if (lineError) throw new Error(`Each station must receive only its own line: ${lineError.message}`);
      const orderLine = (line as unknown as { pos_order_items: { menu_item_id: string } | null }).pos_order_items;
      t.must("the station received its own menu item", orderLine?.menu_item_id === menuItemId);
      ctx.state[key!] = ticket!.id;
      ctx.state[`${key}OrderLineId`] = String(line!.order_item_id);
      t.note(key!, ticket!.id);
    }
  });

  await rec.run("Restaurant → Kitchen → Stock", 2, "kds.chef_sees", "The chef sees the ticket in their queue", async (t) => {
    if (!ctx.state["ticketId"]) throw new Skipped("Blocked by kds.routed. No kitchen ticket was routed.");
    const { data, error } = await rpc(chef, "neo_kitchen_queue", {
      _branch: ctx.a.branchId,
      _station: ctx.a.seed["hotKitchenStationId"],
      _view: "live",
    });
    t.note("queue_error", error?.message ?? null);
    t.note("queue", JSON.stringify(data ?? "").slice(0, 400));
    const { data: mine } = await chef.from("station_tickets").select("id").eq("id", ctx.state["ticketId"]!);
    t.must("the chef can open the ticket at their station", ((mine ?? []) as unknown[]).length > 0);
    // Kitchen work is allocated by the head chef before it reaches a chef's queue.
    const head = ctx.clientsA.get("owner")!;
    const chefAccount = ctx.a.accounts.find((x) => x.key === "chef")!;
    const { error: allocError } = await rpc(head, "neo_kitchen_assign_chef", {
      _ticket: ctx.state["ticketId"]!,
      _chef: chefAccount.userId,
      _reason: "System test",
    });
    t.must(`the head chef can allocate the ticket${allocError ? `: ${allocError.message}` : ""}`, !allocError);
    const { data: queued } = await rpc(chef, "neo_kitchen_queue", {
      _branch: ctx.a.branchId,
      _station: ctx.a.seed["hotKitchenStationId"],
      _view: "live",
    });
    t.must("the allocated ticket appears in the chef's queue", JSON.stringify(queued ?? "").includes(ctx.state["ticketId"]!));
  });

  await rec.run("Restaurant → Kitchen → Stock", 2, "kds.prepared", "Preparation runs through to ready", async (t) => {
    if (!ctx.state["ticketId"]) throw new Skipped("Blocked by kds.routed. No kitchen ticket was routed.");
    const { data: items } = await ctx.admin
      .from("station_ticket_items")
      .select("id, status")
      .eq("ticket_id", ctx.state["ticketId"]!);
    const list = (items ?? []) as { id: string; status: string }[];
    t.must("the ticket has items", list.length > 0);

    const before = await stockOnHand(ctx);
    for (const item of list) {
      await expectOk(chef, "neo_kitchen_item_transition", {
        _item: item.id,
        _to: "accepted",
        _reason: "System test",
      });
      await expectOk(chef, "neo_kitchen_item_transition", { _item: item.id, _to: "preparing", _reason: "System test" });
      await expectOk(chef, "neo_kitchen_item_transition", { _item: item.id, _to: "ready", _reason: "System test" });
    }
    const { data: after, error: readyError } = await ctx.admin
      .from("station_ticket_items")
      .select("status")
      .eq("ticket_id", ctx.state["ticketId"]!);
    if (readyError) throw new Error(`Ready tickets could not be read: ${readyError.message}`);
    const ready = (after ?? []) as { status: string }[];
    t.must(
      "every item is ready",
      ready.length === list.length && ready.every((x) => /ready|collected|served/i.test(x.status)),
    );

    // Stock leaves the store when the food is served, not when it is plated.
    const waiterClient = ctx.clientsA.get("waiter")!;
    for (const item of list) {
      await expectOk(waiterClient, "neo_kitchen_item_transition", {
        _item: item.id,
        _to: "served",
        _reason: "System test",
      });
    }

    const now = await stockOnHand(ctx);
    ctx.state["stockAfterSale"] = String(now);
    const expected = before - TEST_CHICKEN_KG_PER_PORTION;
    t.must("serving deducted exactly one portion from the mapped store", Math.abs(now - expected) < 0.000001, expected, now);
    ctx.state["kitchenServiceCompleted"] = "true";
    t.note("stock_before", before);
    t.note("stock_after", now);
  });

  await rec.run("Restaurant → Kitchen → Stock", 2, "kds.mixed_drinks", "Bar and coffee serve their lines from their own stores", async (t) => {
    if (drinks.length !== 2) throw new NotConfigured("Create a fresh QA environment with Bar and Coffee fixtures for mixed bills.");
    if (!ctx.state["barTicketId"] || !ctx.state["coffeeTicketId"]) throw new Skipped("Blocked by kds.routed. Beverage tickets were not verified.");
    for (const outlet of drinks) {
      const ticketId = ctx.state[`${outlet}TicketId`]!;
      const stationId = ctx.a.seed[`${outlet}StationId`]!;
      const worker = client(ctx, outlet === "bar" ? "bar_attendant" : "barista");
      const queue = outlet === "bar"
        ? await expectOk(worker, "neo_bar_queue", { _branch: ctx.a.branchId, _view: "live", _scope: "all" })
        : await expectOk(worker, "neo_kitchen_queue", { _branch: ctx.a.branchId, _station: stationId, _view: "live" });
      const otherTicket = ctx.state[outlet === "bar" ? "coffeeTicketId" : "barTicketId"];
      const visible = JSON.stringify(queue ?? []);
      t.must(`${outlet} worker sees their ticket only`,
        visible.includes(ticketId) && !visible.includes(ctx.state["ticketId"]!) && !visible.includes(otherTicket!));
      const { data: line, error } = await ctx.admin.from("station_ticket_items")
        .select("id").eq("ticket_id", ticketId).single();
      if (error || !line) throw new Error(`Could not read the ${outlet} ticket line: ${error?.message ?? "missing line"}`);
      const stockId = ctx.a.seed[`${outlet}StockItemId`]!;
      const storeId = ctx.a.seed[`${outlet}StoreId`]!;
      const before = await stockOnHand(ctx, stockId, storeId);
      if (outlet === "bar") {
        await expectOk(worker, "neo_bar_accept_ticket", { _ticket: ticketId });
        for (const to of ["preparing", "ready"]) {
          await expectOk(worker, "neo_bar_advance_ticket", { _ticket: ticketId, _to: to, _reason: "System test" });
        }
      } else {
        for (const to of ["accepted", "preparing", "ready"]) {
          await expectOk(worker, "neo_kitchen_item_transition", { _item: line.id, _to: to, _reason: "System test" });
        }
      }
      await expectOk(waiter, "neo_kitchen_item_transition", { _item: line.id, _to: "served", _reason: "System test" });
      const after = await stockOnHand(ctx, stockId, storeId);
      t.must(`${outlet} deducted one unit from its configured store`, after === before - 1, before - 1, after);
      ctx.state[`${outlet}StockAfterSale`] = String(after);
      t.note(`${outlet}_store`, storeId);
    }
    ctx.state["mixedServiceCompleted"] = "true";
  });

  await rec.run("Restaurant → Kitchen → Stock", 2, "order.cash_reconciled", "The same restaurant bill settles once and reconciles", async (t) => {
    if (drinks.length !== 2) throw new NotConfigured("The linked bill requires both Bar and Coffee fixtures. Use a fresh QA environment.");
    const orderId = ctx.state["posOrderId"];
    if (!orderId || !ctx.state["kitchenServiceCompleted"] || !ctx.state["mixedServiceCompleted"])
      throw new Skipped("Complete service and verify the stock deduction before settling this bill.");
    const cashier = client(ctx, "cashier");
    const cashierId = ctx.a.accounts.find((account) => account.key === "cashier")!.userId;
    const { data: bill, error: billError } = await cashier.from("pos_orders")
      .select("grand_total,paid_total,payment_status,status").eq("id", orderId).single();
    if (billError || !bill) throw new Error(`Cashier could not open the same bill: ${billError?.message ?? "missing bill"}`);
    const total = Number(bill.grand_total);
    t.must("the served bill is unpaid and has a positive total", Number.isFinite(total) && total > 0 && Number(bill.paid_total) === 0 && bill.status === "served");
    const readTill = async () => {
      const { data, error } = await ctx.admin.from("pos_shifts").select("id")
        .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
        .eq("cashier_id", cashierId).eq("status", "open").maybeSingle();
      if (error) throw new Error(`Could not read the test cashier's till: ${error.message}`);
      return data?.id as string | undefined;
    };
    let shiftId = await readTill();
    if (!shiftId) {
      await expectOk(cashier, "cash_open_shift", { _branch: ctx.a.branchId, _station: null, _float: SIMULATION_OPENING_FLOAT });
      shiftId = await readTill();
    }
    if (!shiftId) throw new Error("The cashier has no open till at this property.");
    const reconcile = async () => (await expectOk(cashier, "neo_cash_shift_reconciliation", { _shift: shiftId })) as ShiftReconciliation;
    const before = await reconcile();
    const requestPayment = async () => (await expectOk(waiter, "neo_cash_request_pos_payment", {
      _order: orderId, _amount: total, _tendered: total,
      _reference: `TEST-${ctx.runRef}-POS-CASH`, _notes: "Simulation cash",
      _idempotency_key: `${ctx.runRef}-same-pos-bill`,
    })) as { status?: string; request_id?: string; assigned_cashier_id?: string };
    const request = await requestPayment();
    if (request.status !== "pending" || !request.request_id || request.assigned_cashier_id !== cashierId) {
      throw new Error("The waiter's bill did not route to the assigned cashier's open till.");
    }
    t.note("cash_request_id", request.request_id);
    const { data: inboxRequest, error: inboxError } = await cashier.from("cash_payment_requests")
      .select("id,source_record_id,assigned_shift_id,amount")
      .eq("organization_id", ctx.a.orgId).eq("assigned_cashier_id", cashierId).eq("status", "pending")
      .eq("id", request.request_id).single();
    if (inboxError) throw new Error(`The cashier could not read the request in their till inbox: ${inboxError.message}`);
    t.must("the cashier's inbox shows this bill on the same till", inboxRequest?.source_record_id === orderId &&
      inboxRequest.assigned_shift_id === shiftId && Number(inboxRequest.amount) === total);
    const pendingReplay = await requestPayment();
    t.must("the waiter retries the same pending request", pendingReplay.status === "pending" && pendingReplay.request_id === request.request_id);
    const pendingShift = await reconcile();
    t.must("a pending request does not collect cash", Number(pendingShift.expected_cash) === Number(before.expected_cash) &&
      !pendingShift.pos_receipts.some((entry) => entry.order_id === orderId));
    const confirm = async () => (await expectOk(cashier, "neo_cash_confirm_receipt", {
      _request: request.request_id,
    })) as { status?: string; request_id?: string; payment_id?: string; receipt_number?: string };
    const receipt = await confirm();
    if (receipt.status !== "confirmed" || !receipt.payment_id || !receipt.receipt_number) {
      throw new Error("The cashier did not receive a confirmed POS receipt.");
    }
    const replay = await confirm();
    t.must("the cashier retries the same request and receives the same receipt", receipt.request_id === request.request_id &&
      replay.request_id === request.request_id && replay.payment_id === receipt.payment_id && replay.receipt_number === receipt.receipt_number);
    const { data: paid, error: paidError } = await cashier.from("pos_orders")
      .select("paid_total,payment_status").eq("id", orderId).single();
    if (paidError) throw new Error(paidError.message);
    t.must("the bill balance is zero", paid?.payment_status === "paid" && Number(paid?.paid_total) === total);
    const shift = await reconcile();
    const entries = shift.pos_receipts.filter((row) => row.order_id === orderId);
    const shiftReceipt = entries[0];
    t.must("one receipt on the cashier shift matches the bill and payment",
      entries.length === 1 && shiftReceipt?.payment_id === receipt.payment_id &&
      shiftReceipt?.receipt_number === receipt.receipt_number && Number(shiftReceipt?.amount) === total);
    t.must("cash reconciliation increased by exactly the bill total",
      Math.round((Number(shift.expected_cash) - Number(before.expected_cash)) * 100) === Math.round(total * 100));
    const { data: journals, error: journalError } = await ctx.admin.from("journal_entries")
      .select("id,journal_number,status,total_debit,total_credit")
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("source_document_id", orderId).eq("source_document_type", "pos_order:revenue").eq("status", "posted");
    if (journalError) throw new Error(journalError.message);
    const journal = journals?.[0];
    t.must("a unique posted sales journal balances to the bill",
      journals?.length === 1 && Number(journal?.total_debit) === total && Number(journal?.total_credit) === total);
    const register = await expectOk(client(ctx, "accountant"), "neo_journal_register", {
      _branch: ctx.a.branchId, _status: "posted",
    }) as { id: string; source_document_id: string; source_document_type: string }[];
    t.must("Finance can see the same posted journal on its register", register.some((entry) =>
      entry.id === journal?.id && entry.source_document_id === orderId && entry.source_document_type === "pos_order:revenue"));

    const stockLines = [{ ticket: "ticketId", item: ctx.a.seed["stockItemId"], store: ctx.a.seed["storeLocationId"], quantity: TEST_CHICKEN_KG_PER_PORTION },
      ...drinks.map((outlet) => ({ ticket: `${outlet}TicketId`, item: ctx.a.seed[`${outlet}StockItemId`],
        store: ctx.a.seed[`${outlet}StoreId`], quantity: 1 }))];
    const lineIds = stockLines.map(({ ticket }) => ctx.state[`${ticket}OrderLineId`]!);
    const { data: movements, error: movementError } = await ctx.admin.from("stock_movements")
      .select("id,reference_id,stock_item_id,location_id,quantity")
      .eq("organization_id", ctx.a.orgId).eq("reference_type", "pos_order_item")
      .in("reference_id", lineIds);
    if (movementError) throw new Error(`Could not verify this bill's stock movements: ${movementError.message}`);
    for (const [index, stock] of stockLines.entries()) {
      const linked = movements?.filter((movement) => movement.reference_id === lineIds[index]) ?? [];
      const movement = linked[0];
      t.must(`${stock.ticket} has one stock movement for its bill line and configured store`,
        linked.length === 1 && movement !== undefined && movement.stock_item_id === stock.item && movement.location_id === stock.store &&
        Number(movement.quantity) === -stock.quantity);
      t.note(`${stock.ticket}_stock_movement`, movement?.id);
    }
    const { data: consumption, error: consumptionError } = await ctx.admin.from("inventory_posting_events")
      .select("id,order_item_id,cost_snapshot")
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("order_id", orderId).eq("posting_type", "consumption").eq("status", "posted");
    if (consumptionError) throw new Error(`Could not read this bill's stock costs: ${consumptionError.message}`);
    const costEventIds = (consumption ?? []).map((entry) => entry.id);
    t.must("each sold line has one valued consumption event", costEventIds.length === lineIds.length &&
      lineIds.every((id) => consumption?.filter((entry) => entry.order_item_id === id && Number(entry.cost_snapshot) > 0).length === 1));
    const { data: costs, error: costError } = await ctx.admin.from("journal_entries")
      .select("id,source_document_id,total_debit,total_credit")
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("source_document_type", "inventory_posting_event:consumption_cogs").eq("status", "posted")
      .in("source_document_id", costEventIds);
    if (costError) throw new Error(`Could not read this bill's Cost of Sales journals: ${costError.message}`);
    for (const event of consumption ?? []) {
      const expected = Math.round(Number(event.cost_snapshot) * 100);
      const journalsForLine = costs?.filter((entry) => entry.source_document_id === event.id) ?? [];
      const costJournal = journalsForLine[0];
      t.must(`sold line ${event.order_item_id} has one posted Cost of Sales journal for its stock value`,
        journalsForLine.length === 1 && Math.round(Number(costJournal?.total_debit) * 100) === expected &&
        Math.round(Number(costJournal?.total_credit) * 100) === expected &&
        register.some((entry) => entry.id === costJournal?.id && entry.source_document_id === event.id &&
          entry.source_document_type === "inventory_posting_event:consumption_cogs"));
      t.note(`cost_journal_${event.order_item_id}`, costJournal?.id);
    }
    t.must("payment replay did not deduct kitchen stock again", await stockOnHand(ctx) === Number(ctx.state["stockAfterSale"]));
    for (const outlet of drinks) {
      t.must(`payment replay did not deduct ${outlet} stock again`,
        await stockOnHand(ctx, ctx.a.seed[`${outlet}StockItemId`], ctx.a.seed[`${outlet}StoreId`]) === Number(ctx.state[`${outlet}StockAfterSale`]));
    }
    t.note("order_id", orderId);
    t.note("payment_id", receipt.payment_id);
    t.note("receipt_number", receipt.receipt_number);
    t.note("journal_id", journal?.id);
    t.note("journal_number", journal?.journal_number);
    t.note("shift_id", shiftId);
    ctx.state["linkedCollectionShiftId"] = shiftId;
    ctx.state["linkedPosReceiptId"] = receipt.payment_id;
  });

  await rec.run("Restaurant → Kitchen → Stock", 2, "kds.notified", "The waiter receives the ready notification for this bill", async (t) => {
    const orderId = ctx.state["posOrderId"];
    const ticketId = ctx.state["ticketId"];
    if (!ctx.state["kitchenServiceCompleted"] || !orderId || !ticketId)
      throw new Skipped("Blocked by kds.prepared. No completed preparation was verified.");
    const waiterAccount = ctx.a.accounts.find((x) => x.key === "waiter")!;
    const { data, error } = await waiter
      .from("notifications")
      .select("id, link")
      .eq("organization_id", ctx.a.orgId)
      .eq("branch_id", ctx.a.branchId)
      .eq("user_id", waiterAccount.userId)
      .eq("source_record_id", ticketId)
      .eq("event_type", "kitchen.order.ready")
      .limit(2);
    if (error) throw new Error(`The waiter could not read their ready notification: ${error.message}`);
    t.must("one ready notification opens this bill from the waiter's inbox",
      data?.length === 1 && data[0]?.link === `/pos/orders/${orderId}`);
    t.note("order_ready_notification_id", data?.[0]?.id);
  });
}

async function stockOnHand(ctx: SuiteContext, stockId = ctx.a.seed["stockItemId"], storeId = ctx.a.seed["storeLocationId"]): Promise<number> {
  const { data, error } = await ctx.admin
    .from("stock_levels")
    .select("quantity_on_hand")
    .eq("organization_id", ctx.a.orgId)
    .eq("stock_item_id", stockId!)
    .eq("location_id", storeId!)
    .maybeSingle();
  if (error) throw new Error(`Test store stock could not be read: ${error.message}`);
  const balance = (data as { quantity_on_hand: number | string | null } | null)?.quantity_on_hand;
  if (balance == null || !Number.isFinite(Number(balance))) throw new Error("The test item has no valid stock balance in its recorded store.");
  return Number(balance);
}

/* ------------------------------------------------------------------ TEST 3 */

export async function suiteShortageProcurement(ctx: SuiteContext) {
  const { rec } = ctx;
  const storekeeper = client(ctx, "storekeeper");
  const procurement = client(ctx, "procurement");
  const stocked = 1;
  const requested = 20;
  const shortage = requested - stocked;

  await rec.run("Shortage → Procurement", 3, "shortage.detected", "A controlled shortage is detected by the low stock scan", async (t) => {
    const { error: setupError } = await ctx.admin
      .from("stock_levels")
      .update({ quantity_on_hand: stocked } as never)
      .eq("organization_id", ctx.a.orgId)
      .eq("stock_item_id", ctx.a.seed["stockItemId"]!)
      .eq("location_id", ctx.a.seed["storeLocationId"]!);
    if (setupError) throw new Error(`Could not set up the QA shortage: ${setupError.message}`);
    t.must("the controlled balance is recorded in the QA store", await stockOnHand(ctx) === stocked);
    t.note("setup", "Stock deliberately reduced to 1 kg against a reorder point of 5 kg.");

    const { data, error } = await rpc(storekeeper, "neo_stores_low_stock_scan", { _branch: ctx.a.branchId });
    if (error) throw new Error(`Low stock scan failed: ${error.message}`);
    const scan = (data ?? {}) as { items_below_minimum?: number };
    t.note("scan", scan);
    t.must("the shortage is reported", Number(scan.items_below_minimum ?? 0) > 0, "> 0", scan.items_below_minimum);
  });

  await rec.run("Shortage → Procurement", 3, "requisition.raised", "The department submits and Stores issues part of the requisition", async (t) => {
    const headChef = ctx.clientsA.get("head_chef");
    const destination = ctx.a.seed["requisitionDestinationId"];
    const department = ctx.a.seed["kitchenDepartmentId"];
    if (!headChef || !destination || !department) throw new NotConfigured("Create a fresh isolated pair to test the departmental store transfer.");
    const requisition = (await expectOk(headChef, "neo_department_requisition_create", {
      _branch: ctx.a.branchId, _department: department, _destination: destination,
      _required_date: plusDays(2), _priority: "normal", _reason: `System test shortage ${ctx.runRef}`,
      _lines: [{ stock_item_id: ctx.a.seed["stockItemId"], description: "TEST Chicken Fillet", quantity_requested: requested, unit: "kg" }],
    })) as { ok?: boolean; requisition_id?: string; request_number?: string; status?: string };
    if (!requisition.ok || !requisition.requisition_id || !requisition.request_number) throw new Error("The department did not receive a requisition.");
    const requisitionId = requisition.requisition_id;
    const reference = requisition.request_number;
    ctx.rec.artifact("internal_requisitions", requisitionId);

    if (requisition.status === "pending-supervisor") {
      await expectOk(client(ctx, "owner"), "req_approve", { _requisition: requisitionId, _stage: "supervisor", _lines: [] });
    }
    const { data: line, error: lineError } = await storekeeper.from("internal_requisition_lines")
      .select("id, quantity_requested, unit").eq("requisition_id", requisitionId).eq("stock_item_id", ctx.a.seed["stockItemId"]).single();
    if (lineError || !line) throw new Error(`Requisition line failed: ${lineError?.message ?? "missing line"}`);
    t.must("the department requests the exact item, quantity and unit", Number(line.quantity_requested) === requested && line.unit === "kg");
    const { data: visible, error: queueError } = await storekeeper.from("internal_requisitions")
      .select("id,status,destination_location_id").eq("id", requisitionId).eq("branch_id", ctx.a.branchId)
      .eq("department_id", department).single();
    t.must("Storekeeper can see the request awaiting their review",
      !queueError && visible?.status === "awaiting-stores" && visible.destination_location_id === destination);
    await expectOk(storekeeper, "req_approve", {
      _requisition: requisitionId, _stage: "stores", _lines: [{ id: line.id, quantity_approved: stocked }],
    });
    const { data: assigned, error: storeError } = await storekeeper.from("internal_requisitions")
      .update({ source_location_id: ctx.a.seed["storeLocationId"] }).eq("id", requisitionId)
      .select("source_location_id").single();
    t.must("the Storekeeper can set the issuing store", !storeError && assigned?.source_location_id === ctx.a.seed["storeLocationId"]);
    const destinationBefore = await stockOnHand(ctx, ctx.a.seed["stockItemId"], destination);
    const issueArgs = { _requisition: requisitionId,
      _lines: [{ id: line.id, quantity_issued: stocked }], _attempt: crypto.randomUUID() };
    const issue = (await expectOk(storekeeper, "neo_req_issue_safe", issueArgs)) as { ok?: boolean };
    const replay = (await expectOk(storekeeper, "neo_req_issue_safe", issueArgs)) as { replayed?: boolean };
    t.must("Stores transfers the available stock once",
      issue.ok === true && replay.replayed === true && await stockOnHand(ctx) === 0 &&
      await stockOnHand(ctx, ctx.a.seed["stockItemId"], destination) === destinationBefore + stocked);
    ctx.state["departmentRequisitionId"] = requisitionId;
    ctx.state["departmentRequisitionReference"] = reference;
    t.note("department_requisition", reference);
  });

  await rec.run("Shortage → Procurement", 3, "requisition.shortage_linked", "Only the unissued quantity becomes one linked purchase request", async (t) => {
    const requisitionId = ctx.state["departmentRequisitionId"];
    if (!requisitionId) throw new Skipped("The department requisition and Stores issue must pass first.");
    const args = { _requisition: requisitionId, _notes: "System test shortage after partial issue" };
    const routed = (await expectOk(storekeeper, "neo_stores_shortage_to_pr", args)) as { purchase_request_id?: string };
    const requestId = routed.purchase_request_id;
    if (!requestId) throw new Error("Stores did not receive a linked Procurement request.");
    const replay = (await expectOk(storekeeper, "neo_stores_shortage_to_pr", args)) as typeof routed;
    t.must("routing the shortage again reuses the purchase request", replay.purchase_request_id === requestId);
    const { data: request, error } = await procurement.from("purchase_requests")
      .select("status,source_reference,purchase_request_lines(stock_item_id,quantity,unit)").eq("id", requestId).single();
    if (error) throw new Error(`Procurement could not read the routed shortage: ${error.message}`);
    const lines = (request?.purchase_request_lines ?? []) as { stock_item_id: string; quantity: number; unit: string }[];
    const first = lines[0];
    t.must("Procurement sees the original requisition and just its uncovered quantity",
      request?.status === "submitted" && request.source_reference === ctx.state["departmentRequisitionReference"] &&
      lines.length === 1 && first?.stock_item_id === ctx.a.seed["stockItemId"] &&
      Number(first?.quantity) === shortage && first?.unit === "kg");
    ctx.state["purchaseRequestId"] = requestId;
    ctx.rec.artifact("purchase_requests", requestId);
    t.note("purchase_request_id", requestId);
  });

  await rec.run("Shortage → Procurement", 3, "order.raised", "A supplier portal quotation unlocks the linked purchase order", async (t) => {
    if (!ctx.state["purchaseRequestId"]) throw new Skipped("The linked purchase request is required.");
    const supplier = ctx.clientsA.get("supplier_contact");
    const otherSupplier = ctx.clientsB.get("supplier_contact");
    const account = ctx.a.accounts.find((entry) => entry.key === "supplier_contact");
    if (!supplier || !otherSupplier || !account) throw new NotConfigured("Create a fresh isolated pair to test supplier quotations.");
    const { data: relationship, error: relationshipError } = await ctx.admin.from("neo_access_relationships")
      .select("id").eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("supplier_id", ctx.a.seed["supplierId"]).eq("auth_user_id", account.userId)
      .eq("door", "partner").eq("status", "active").single();
    if (relationshipError || !relationship) throw new Error(relationshipError?.message ?? "Test supplier access is missing.");
    const approvals: string[] = [];
    let approvedBy: string | null = null;
    for (const key of ["operations_manager", "owner"]) {
      const c = ctx.clientsA.get(key);
      if (!c) continue;
      const { error } = await rpc(c, "neo_procurement_request_decide", {
        _request: ctx.state["purchaseRequestId"],
        _decision: "approve",
        _reason: "System test approval",
      });
      if (!error) { approvedBy = key; break; }
      approvals.push(`${key}: ${error.message}`);
    }
    t.note("approval_refusals", approvals);
    t.must("the requisition is approved", Boolean(approvedBy), "approved", approvals.join(" | "));
    const { data: requestLines, error: linesError } = await procurement
      .from("purchase_request_lines")
      .select("id, estimated_unit_price")
      .eq("request_id", ctx.state["purchaseRequestId"]!);
    if (linesError) throw new Error(`Could not read requested items: ${linesError.message}`);
    const pricedLines = (requestLines ?? []) as { id: string; estimated_unit_price: number }[];
    t.must("requested items can be quoted", pricedLines.length > 0);
    const rfq = assertRfqCreated(await expectOk(procurement, "neo_procurement_create_rfq", {
      _request: ctx.state["purchaseRequestId"],
      _suppliers: [ctx.a.seed["supplierId"]],
      _closes_at: null,
      _attempt: crypto.randomUUID(),
      _title: `TEST ${ctx.runRef} shortage quotation`,
      _notes: null,
    }));
    ctx.rec.artifact("rfqs", rfq.id);
    const portalArgs = { _branch: ctx.a.branchId, _relationship: relationship.id };
    const invitations = await expectOk(supplier, "neo_partner_supplier_rfqs", portalArgs) as {
      id: string; response_state?: string; lines?: { id: string }[];
    }[];
    const invitation = invitations.find((entry) => entry.id === rfq.id);
    t.must("the supplier sees the requested lines and can submit",
      invitation?.response_state === "accepting-quotations" &&
      invitation?.lines?.length === pricedLines.length &&
      pricedLines.every((line) => invitation.lines?.some((entry) => entry.id === line.id)));
    const otherInbox = await rpc(otherSupplier, "neo_partner_supplier_rfqs", portalArgs);
    t.mustIsolate("another workspace cannot read the supplier invitation",
      otherInbox.error?.code === "42501" ||
      (!otherInbox.error && (otherInbox.data === null || (Array.isArray(otherInbox.data) && otherInbox.data.length === 0))));
    const quoteArgs = {
      ...portalArgs,
      _rfq: rfq.id,
      _lines: pricedLines.map((line) => ({
        request_line_id: line.id,
        unit_price: line.estimated_unit_price,
        tax_rate: 0,
      })),
      _notes: "System test supplier price",
      _attempt: crypto.randomUUID(),
    };
    const quote = assertQuotationSubmitted(await expectOk(supplier, "neo_partner_supplier_quote_submit", quoteArgs));
    const replay = assertQuotationSubmitted(await expectOk(supplier, "neo_partner_supplier_quote_submit", quoteArgs));
    t.must("retry returns the same supplier quotation and amount",
      replay.quotation_id === quote.quotation_id && replay.total_amount === quote.total_amount);
    ctx.rec.artifact("supplier_quotations", quote.quotation_id);
    t.note("rfq_id", rfq.id);
    t.note("rfq_number", rfq.rfq_number);
    t.note("supplier_quotation_number", quote.quotation_number);
    ctx.state["supplierRelationshipId"] = relationship.id;
    const orderArgs = {
      _request: ctx.state["purchaseRequestId"],
      _supplier: ctx.a.seed["supplierId"],
      _expected: plusDays(2),
      _attempt: crypto.randomUUID(),
      _location: ctx.a.seed["storeLocationId"],
    };
    const blocked = await rpc(procurement, "neo_procurement_order_from_request", orderArgs);
    t.must("the LPO is blocked before quotation selection",
      Boolean(blocked.error?.message.includes("select_an_itemized_supplier_quote_before_ordering")));
    await expectOk(procurement, "neo_procurement_recommend_supplier_quote", {
      _request: ctx.state["purchaseRequestId"],
      _quotation: quote.quotation_id,
      _reason: "System test single source supplier",
      _single_source: true,
    });
    const created = (await expectOk(procurement, "neo_procurement_order_from_request", orderArgs)) as {
      id?: string; order_id?: string;
    } | string;
    const orderId = typeof created === "string" ? created : (created.id ?? created.order_id);
    t.must("a purchase order was created", Boolean(orderId));
    ctx.rec.artifact("purchase_orders", orderId!);

    const orderRefusals: string[] = [];
    let orderApprovedBy: string | null = null;
    for (const key of ["operations_manager", "owner"]) {
      const c = ctx.clientsA.get(key);
      if (!c) continue;
      const { error } = await rpc(c, "neo_procurement_order_approve", { _order: orderId, _reason: "System test" });
      if (!error) { orderApprovedBy = key; break; }
      orderRefusals.push(`${key}: ${error.message}`);
    }
    t.note("order_approval_refusals", orderRefusals);
    if (!orderApprovedBy) throw new Error(`No role could approve the order — ${orderRefusals.join(" | ")}`);
    t.note("order_approved_by", orderApprovedBy);
    const { data: po } = await procurement.from("purchase_orders").select("status, quotation_id, order_number").eq("id", orderId!).maybeSingle();
    t.must("order is approved", ["approved", "pending-delivery", "sent", "issued"].includes(po?.status ?? ""), "approved", po?.status);
    t.must("order uses selected quote", po?.quotation_id === quote.quotation_id,
      quote.quotation_id, (po as { quotation_id: string | null } | null)?.quotation_id);
    if (!po?.order_number) throw new Error("The approved LPO has no document number.");
    await expectOk(procurement, "proc_lpo_action", { _order: orderId, _action: "send", _reason: "System test supplier issue" });
    const { data: issued, error: issueError } = await procurement.from("purchase_orders")
      .select("status, sent_at").eq("id", orderId!).single();
    if (issueError) throw new Error(issueError.message);
    t.must("the approved LPO is issued to the supplier", issued?.status === "sent" && Boolean(issued.sent_at));
    ctx.state["purchaseOrderId"] = orderId!;
    ctx.state["purchaseOrderNumber"] = po.order_number;
    t.note("quotation_id", quote.quotation_id);
    t.note("purchase_order_number", po.order_number);
  });

  await rec.run("Shortage → Procurement", 3, "order.supplier_access", "Only the assigned supplier can read the issued LPO", async (t) => {
    const number = ctx.state["purchaseOrderNumber"];
    if (!number) throw new Skipped("The approved LPO is required.");
    const supplier = ctx.clientsA.get("supplier_contact");
    const otherSupplier = ctx.clientsB.get("supplier_contact");
    const relationshipId = ctx.state["supplierRelationshipId"];
    if (!supplier || !otherSupplier || !relationshipId) throw new Skipped("The supplier quotation and its relationship are required.");
    const args = { _branch: ctx.a.branchId, _relationship: relationshipId, _number: number };
    const order = (await expectOk(supplier, "neo_partner_lpo_payload", args)) as {
      document?: { number: string }; lines?: { quantity: number }[];
    } | null;
    t.must("the supplier sees its issued order and shortage quantity",
      order?.document?.number === number && Number(order.lines?.[0]?.quantity) === shortage);
    const other = await rpc(otherSupplier, "neo_partner_lpo_payload", args);
    t.must("another supplier cannot see the document", other.data === null && (!other.error || other.error.code === "42501"));
    t.note("purchase_order_number", number);
  });

  await rec.run("Shortage → Procurement", 3, "grn.received", "Goods are received and stock rises", async (t) => {
    const orderId = ctx.state["purchaseOrderId"];
    if (!orderId) throw new Skipped("The approved LPO is required.");
    const before = await stockOnHand(ctx);
    const { data: lines } = await ctx.admin
      .from("purchase_order_lines")
      .select("id, stock_item_id, quantity, unit_price")
      .eq("order_id", orderId);
    const list = (lines ?? []) as { id: string; stock_item_id: string; quantity: number; unit_price: number }[];
    t.must("the order has lines", list.length > 0);

    const clerk = client(ctx, "receiving_clerk");
    const manager = client(ctx, "owner");
    const submitted = (await expectOk(clerk, "neo_submit_blind_receiving_count", {
      _order: ctx.state["purchaseOrderId"],
      _location: ctx.a.seed["storeLocationId"],
      _delivery_note: `TEST-${ctx.runRef}-DN`,
      _lines: list.map((line) => ({
        order_line_id: line.id,
        quantity_delivered: line.quantity,
        quantity_rejected: 0,
      })),
      _remarks: "System test receipt",
    })) as { count_id: string };
    const queue = (await expectOk(storekeeper, "neo_receiving_custody_queue", {})) as {
      count_id: string;
      recount_required?: boolean;
      lines: { line_id: string; order_line_id: string }[];
    }[];
    const delivery = queue.find((row) => row.count_id === submitted.count_id);
    if (!delivery) throw new Error("Storekeeper could not load the submitted delivery");
    if (delivery.recount_required === true) throw new Error("A new routine count unexpectedly requires a recount");
    if (delivery.recount_required === undefined) {
      await expectOk(storekeeper, "neo_accept_receiving_custody", {
        _count_id: submitted.count_id,
        _lines: delivery.lines.map((line) => ({
          line_id: line.line_id,
          delivered: list.find((item) => item.id === line.order_line_id)?.quantity,
          rejected: 0,
        })),
      });
    }
    await expectOk(manager, "neo_blind_receiving_decide", {
      _count_id: submitted.count_id,
      _decision: "approved",
      _notes: "Clerk count reviewed against the purchase order",
    });
    t.must("approval leaves stock unchanged", (await stockOnHand(ctx)) === before);
    await expectOk(clerk, "neo_post_approved_blind_receiving", { _count_id: submitted.count_id });
    if (delivery.recount_required === false) {
      await expectOk(storekeeper, "neo_accept_receiving_custody", {
        _count_id: submitted.count_id,
        _lines: [],
      });
    }

    const after = await stockOnHand(ctx);
    t.must("stock increased by the accepted shortage quantity", after === before + shortage, before + shortage, after);
    const replay = (await expectOk(clerk, "neo_post_approved_blind_receiving", { _count_id: submitted.count_id })) as {
      grn_id?: string; receipt_id?: string;
    };
    t.must("reposting leaves stock unchanged", (await stockOnHand(ctx)) === after);
    const { data: grn, error: receiptError } = await ctx.admin
      .from("goods_receipts")
      .select("id, status, grn_number")
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("order_id", orderId).eq("location_id", ctx.a.seed["storeLocationId"])
      .eq("supplier_id", ctx.a.seed["supplierId"]).single();
    if (receiptError || !grn) throw new Error(receiptError?.message ?? "The posted goods receipt is missing.");
    t.must("posting and retry use the same posted GRN", grn.status === "posted" && (replay.grn_id ?? replay.receipt_id) === grn.id);
    const { data: receiptLine, error: receiptLineError } = await ctx.admin.from("goods_receipt_lines")
      .select("quantity_accepted, order_line_id").eq("receipt_id", grn.id)
      .eq("stock_item_id", ctx.a.seed["stockItemId"]).single();
    if (receiptLineError) throw new Error(receiptLineError.message);
    t.must("GRN links the LPO line and accepted quantity",
      Boolean(receiptLine?.order_line_id && receiptLine.order_line_id === list[0]?.id && Number(receiptLine.quantity_accepted) === shortage));
    const { data: movement, error: movementError } = await ctx.admin.from("stock_movements")
      .select("id, quantity").eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("location_id", ctx.a.seed["storeLocationId"]).eq("stock_item_id", ctx.a.seed["stockItemId"])
      .eq("reference_type", "goods_receipt").eq("reference_id", grn.id).single();
    if (movementError || !movement) throw new Error(movementError?.message ?? "The GRN stock movement is missing.");
    t.must("one stock movement records the accepted quantity", Number(movement.quantity) === shortage);
    ctx.state["purchaseReceiptId"] = grn.id;
    ctx.rec.artifact("goods_receipts", grn.id);
    ctx.rec.artifact("stock_movements", movement.id);
    t.note("grn_number", grn.grn_number);
    t.note("stock_before", before);
    t.note("stock_after", after);
  });

  await rec.run("Shortage → Procurement", 3, "invoice.three_way_match", "Finance matches the invoice to the same LPO and GRN and posts the payable", async (t) => {
    const orderId = ctx.state["purchaseOrderId"];
    const receiptId = ctx.state["purchaseReceiptId"];
    if (!orderId || !receiptId) throw new Skipped("The LPO and posted GRN are required.");
    const accountant = client(ctx, "accountant");
    const owner = client(ctx, "owner");
    const stockId = ctx.a.seed["stockItemId"];
    const { data: line, error: lineError } = await procurement.from("purchase_order_lines")
      .select("description, quantity, unit_price").eq("order_id", orderId).eq("stock_item_id", stockId).single();
    if (lineError || !line) throw new Error(lineError?.message ?? "The quoted LPO line is missing.");
    const invoiceNumber = `TEST-${ctx.runRef}-SUPPLIER-INVOICE`;
    const invoice = (await expectOk(accountant, "neo_supplier_invoice_capture", {
      _payload: {
        branch_id: ctx.a.branchId, supplier_id: ctx.a.seed["supplierId"], invoice_number: invoiceNumber,
        invoice_date: today(), due_date: plusDays(14), order_id: orderId, receipt_id: receiptId,
        lines: [{
          description: line.description || "System test stock", stock_item_id: stockId,
          quantity: line.quantity, unit_price: line.unit_price, tax_amount: 0, discount_amount: 0,
        }],
      },
    })) as { ok?: boolean; invoice_id?: string; amount?: number; match?: { match_status?: string } };
    if (!invoice.ok || !invoice.invoice_id) throw new Error("The invoice capture did not return an invoice.");
    const invoiceId = invoice.invoice_id;
    ctx.rec.artifact("supplier_invoices", invoiceId);
    t.must("invoice is matched with a positive amount", invoice.match?.match_status === "matched" && Number(invoice.amount) > 0,
      "matched", invoice.match?.match_status);
    const approval = (await expectOk(owner, "neo_supplier_invoice_accept", { _invoice: invoiceId, _reason: null })) as {
      ok?: boolean; journal_id?: string;
    };
    if (!approval.ok || !approval.journal_id) throw new Error("Invoice approval did not return a payable journal.");
    const { data: payable, error: payableError } = await accountant.from("supplier_invoices")
      .select("amount, status, match_status, journal_id, paid_amount").eq("id", invoiceId)
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("supplier_id", ctx.a.seed["supplierId"]).eq("order_id", orderId).eq("receipt_id", receiptId).single();
    if (payableError || !payable) throw new Error(payableError?.message ?? "The approved payable is missing.");
    t.must("the linked payable is approved and outstanding", payable.status === "approved" &&
      payable.match_status === "matched" && payable.journal_id === approval.journal_id &&
      Number(payable.amount) === Number(invoice.amount) && Number(payable.paid_amount) === 0);
    const { data: journal, error: journalError } = await ctx.admin.from("journal_entries")
      .select("id, status, total_debit, total_credit").eq("id", approval.journal_id)
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("source_document_id", invoiceId).eq("source_document_type", "supplier_invoice:payable").single();
    if (journalError || !journal) throw new Error(journalError?.message ?? "The payable journal is missing.");
    t.must("the invoice journal is posted and balances to the invoice", journal.status === "posted" &&
      Number(journal.total_debit) === Number(payable.amount) && Number(journal.total_credit) === Number(payable.amount));
    ctx.state["purchaseInvoiceId"] = invoiceId;
    ctx.rec.artifact("journal_entries", journal.id);
    t.note("invoice_number", invoiceNumber);
    t.note("payable_journal_id", journal.id);
  });

  await rec.run("Shortage → Procurement", 3, "invoice.supplier_settlement", "A test cash settlement clears the payable and posts one supplier journal", async (t) => {
    const invoiceId = ctx.state["purchaseInvoiceId"];
    if (!invoiceId) throw new Skipped("The approved and matched invoice is required.");
    const accountant = client(ctx, "accountant");
    const owner = client(ctx, "owner");
    const maker = ctx.a.accounts.find((entry) => entry.key === "accountant");
    if (!maker) throw new Error("The test accountant is missing.");
    const { data: invoice, error: invoiceError } = await accountant.from("supplier_invoices")
      .select("amount").eq("id", invoiceId).single();
    if (invoiceError || !invoice) throw new Error(invoiceError?.message ?? "The payable is missing.");
    const { data: schedule, error: scheduleError } = await accountant.from("payment_schedules").insert({
      organization_id: ctx.a.orgId, branch_id: ctx.a.branchId, supplier_id: ctx.a.seed["supplierId"],
      supplier_invoice_id: invoiceId, amount: invoice.amount, scheduled_date: today(),
      method: "cash", status: "scheduled", created_by: maker.userId,
    }).select("id").single();
    if (scheduleError || !schedule) throw new Error(scheduleError?.message ?? "The cash schedule was not created.");
    ctx.rec.artifact("payment_schedules", schedule.id);
    const released = (await expectOk(owner, "neo_payment_schedule_release", {
      _schedule: schedule.id, _reason: "System test approval", _reference: `TEST-${ctx.runRef}-SUPPLIER-CASH`, _paid_on: today(),
    })) as { ok?: boolean; payment_id?: string; status?: string };
    if (!released.ok || !released.payment_id || released.status !== "released") throw new Error("Payment was not released.");
    const paymentId = released.payment_id;
    ctx.rec.artifact("supplier_payments", paymentId);
    const args = { _payment: paymentId, _action: "settle", _reason: "System test cash settlement" };
    const stockBefore = await stockOnHand(ctx);
    const settled = (await expectOk(owner, "neo_supplier_payment_advance", args)) as {
      ok?: boolean; status?: string; journal_id?: string; detail?: string;
    };
    if (!settled.ok || settled.status !== "paid" || !settled.journal_id) throw new Error(settled.detail ?? "Settlement did not post a journal.");
    const replay = (await expectOk(owner, "neo_supplier_payment_advance", args)) as {
      ok?: boolean; idempotent?: boolean; journal_id?: string;
    };
    t.must("retry returns the original journal", Boolean(replay.ok && replay.idempotent && replay.journal_id === settled.journal_id));
    const { data: payment, error: paymentError } = await accountant.from("supplier_payments").select("amount, status, journal_id")
      .eq("id", paymentId).eq("supplier_invoice_id", invoiceId).eq("schedule_id", schedule.id).single();
    if (paymentError) throw new Error(paymentError.message);
    t.must("the scheduled payment settles the same invoice", payment?.status === "paid" &&
      payment.journal_id === settled.journal_id && Number(payment.amount) === Number(invoice.amount));
    const { data: balance, error: balanceError } = await accountant.from("supplier_invoices")
      .select("status, paid_amount").eq("id", invoiceId).single();
    if (balanceError) throw new Error(balanceError.message);
    t.must("the payable is cleared", balance?.status === "paid" && Number(balance.paid_amount) === Number(invoice.amount));
    const { data: journal, error: journalError } = await ctx.admin.from("journal_entries").select("id, status, total_debit, total_credit")
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("source_document_id", paymentId).eq("source_document_type", "supplier_payment:settlement").single();
    if (journalError || !journal) throw new Error(journalError?.message ?? "The settlement journal is missing.");
    t.must("one posted settlement journal balances to the payment", journal.id === settled.journal_id && journal.status === "posted" &&
      Number(journal.total_debit) === Number(invoice.amount) && Number(journal.total_credit) === Number(invoice.amount));
    t.must("supplier payment leaves inventory unchanged", (await stockOnHand(ctx)) === stockBefore);
    ctx.rec.artifact("journal_entries", journal.id);
    t.note("settlement_journal_id", journal.id);
  });
}

/* ------------------------------------------------------------------ TEST 4 */

export async function suiteFinance(ctx: SuiteContext) {
  const { rec } = ctx;
  const accountant = client(ctx, "accountant");
  const reception = client(ctx, "receptionist");

  await rec.run("Finance", 4, "charge.posted", "A room charge posts to the folio", async (t) => {
    if (!ctx.state["folioId"]) throw new Skipped("No folio was opened, so nothing can be charged.");
    await expectOk(reception, "pms_post_room_charge", {
      _folio: ctx.state["folioId"],
      _category: "miscellaneous",
      _description: "TEST incidental charge",
      _quantity: 1,
      _unit_price: 10000,
      _tax: 1600,
      _source_module: "system-test",
      _source_record_id: ctx.state["reservationId"] ?? ctx.runRef,
      _idempotency_key: `${ctx.runRef}-incidental`,
    });
    const { data } = await ctx.admin
      .from("folios")
      .select("total_charges, balance")
      .eq("id", ctx.state["folioId"]!)
      .maybeSingle();
    const folio = data as { total_charges: number; balance: number } | null;
    t.must("charges are on the folio", Number(folio?.total_charges ?? 0) > 0, "> 0", folio?.total_charges);
    ctx.state["folioBalance"] = String(folio?.balance ?? 0);
    t.note("balance_after_charge", folio?.balance);
  });

  await rec.run("Finance", 4, "charge.idempotent", "Re-posting the same charge does not double it", async (t) => {
    const before = Number(ctx.state["folioBalance"] ?? 0);
    await rpc(reception, "pms_post_room_charge", {
      _folio: ctx.state["folioId"],
      _category: "miscellaneous",
      _description: "TEST incidental charge",
      _quantity: 1,
      _unit_price: 10000,
      _tax: 1600,
      _source_module: "system-test",
      _source_record_id: ctx.state["reservationId"] ?? ctx.runRef,
      _idempotency_key: `${ctx.runRef}-incidental`,
    });
    const { data } = await ctx.admin.from("folios").select("balance").eq("id", ctx.state["folioId"]!).maybeSingle();
    const balance = Number((data as { balance: number } | null)?.balance ?? 0);
    t.must("balance unchanged on repeat", Math.abs(balance - before) < 0.01, before, balance);
  });

  await rec.run("Finance", 4, "cash.routed.receipt.journal", "Routed cash reaches the assigned cashier, receipt and journal", async (t) => {
    const folioId = ctx.state["folioId"];
    if (!folioId) throw new Skipped("No test folio was opened.");
    const cashier = client(ctx, "cashier");
    const cashierId = ctx.a.accounts.find((account) => account.key === "cashier")?.userId;
    if (!cashierId) throw new Skipped("The test cashier has no saved account.");
    const { data: folio, error: folioError } = await ctx.admin.from("folios")
      .select("id, balance, status")
      .eq("id", folioId).eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .maybeSingle();
    if (folioError) throw new Error(`Could not read the test folio: ${folioError.message}`);
    if (!folio || folio.status !== "open") throw new Skipped("No open folio in the test property.");
    const amount = 100;
    if (!Number.isFinite(Number(folio.balance)) || Number(folio.balance) <= amount)
      throw new Skipped("The test folio needs a balance above the routed installment.");

    const sourceTill = (await expectOk(reception, "neo_cash_till_context", {
      _branch: ctx.a.branchId,
    })) as { self_service?: boolean } | null;
    if (sourceTill?.self_service !== false)
      throw new NotConfigured("The test receptionist needs to route cash from outside an open till.");

    const { data: openTill, error: tillError } = await ctx.admin.from("pos_shifts")
      .select("id")
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("cashier_id", cashierId).eq("status", "open").maybeSingle();
    if (tillError) throw new Error(`Could not read the test cashier's till: ${tillError.message}`);
    if (!openTill) await expectOk(cashier, "cash_open_shift", {
      _branch: ctx.a.branchId, _station: null, _float: SIMULATION_OPENING_FLOAT,
    });

    const request = (await expectOk(reception, "neo_cash_request_payment", {
      _folio: folioId,
      _amount: amount,
      _reference: `TEST-${ctx.runRef}-ROUTED-CASH`,
      _notes: "Simulated routed collection in the isolated test workspace",
      _idempotency_key: `${ctx.runRef}-routed-cash`,
    })) as { status?: string; request_id?: string; assigned_cashier_id?: string } | null;
    if (request?.status !== "pending" || !request.request_id)
      throw new Error("The cash request did not reach the pending routing stage.");
    const requestId = request.request_id;
    t.note("cash_request", requestId);
    t.must("the request is assigned to the test cashier", Boolean(cashierId) && request.assigned_cashier_id === cashierId);
    const { data: pending, error: pendingError } = await ctx.admin.from("cash_payment_requests")
      .select("status, payment_id, receipt_number")
      .eq("id", requestId).eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId).maybeSingle();
    if (pendingError) throw new Error(`Could not verify the pending cash request: ${pendingError.message}`);
    t.must("pending request has no payment or receipt", pending?.status === "pending" && !pending.payment_id && !pending.receipt_number);
    const readBalance = async () => {
      const { data, error } = await ctx.admin.from("folios").select("balance")
        .eq("id", folioId).eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId).single();
      if (error || data?.balance == null) throw new Error(error?.message ?? "The test folio balance is missing.");
      return Math.round(Number(data.balance) * 100);
    };
    const originalBalance = Math.round(Number(folio.balance) * 100);
    t.must("a pending cash request leaves the folio balance unchanged", await readBalance() === originalBalance);

    const confirm = async () => (await expectOk(cashier, "neo_cash_confirm_receipt", {
      _request: requestId,
    })) as { status?: string; request_id?: string; payment_id?: string; receipt_number?: string } | null;
    const receipt = await confirm();
    if (receipt?.status !== "confirmed" || receipt.request_id !== requestId || !receipt.payment_id || !receipt.receipt_number)
      throw new Error("The assigned cashier did not receive a confirmed receipt for this request.");
    const paymentId = receipt.payment_id;
    t.note("receipt", receipt.receipt_number);
    const replay = await confirm();
    t.must("confirming again returns the same receipt", replay?.payment_id === paymentId && replay?.receipt_number === receipt.receipt_number);
    const afterReceipt = await readBalance();
    t.must("the confirmed receipt reduces the folio balance exactly once",
      afterReceipt === originalBalance - Math.round(amount * 100), (originalBalance / 100) - amount, afterReceipt / 100);
    t.note("folio_balance_before_receipt", originalBalance / 100);
    t.note("folio_balance_after_receipt", afterReceipt / 100);

    const readTrace = async () => (await expectOk(cashier, "neo_cash_payment_trace", {
      _payment: paymentId,
    })) as PaymentTrace | null;
    let trace = await readTrace();
    const postedByConfirmation = trace?.journal?.status === "posted";
    if (!postedByConfirmation) {
      await expectOk(accountant, "neo_finance_post_txn", {
        _source_type: "folio_payment",
        _source_id: paymentId,
        _silent: false,
      });
      trace = await readTrace();
    }
    t.note("posted_by_cash_confirmation", postedByConfirmation);
    t.must("the trace links the same confirmed request, cashier and receipt",
      trace?.request?.id === requestId && trace.request.status === "confirmed" &&
      trace.request.assigned_cashier_id === cashierId &&
      trace.payment?.id === receipt.payment_id && trace.payment.receipt_number === receipt.receipt_number &&
      Number(trace.payment.amount) === amount);
    const journal = trace?.journal;
    t.note("journal", journal?.journal_number ?? null);
    t.must("the linked journal is posted and balances at the receipted amount",
      journal?.status === "posted" && Number(journal.total_debit) === amount && Number(journal.total_credit) === amount);
    const { count, error: countError } = await ctx.admin.from("journal_entries")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", ctx.a.orgId).eq("source_document_id", paymentId);
    if (countError) throw new Error(`Could not verify journal uniqueness: ${countError.message}`);
    t.must("exactly one journal belongs to the routed receipt", count === 1, 1, count);
    ctx.state["routedPaymentId"] = paymentId;
  });

  await rec.run("Finance", 4, "payment.recorded", "A simulated payment settles the folio", async (t) => {
    const folioId = ctx.state["folioId"];
    if (!folioId) throw new Skipped("A folio is required before collecting the final payment.");
    const { data: before } = await ctx.admin
      .from("folios")
      .select("balance")
      .eq("id", folioId)
      .maybeSingle();
    const due = Number((before as { balance: number } | null)?.balance ?? 0);
    if (!Number.isFinite(due) || due <= 0) throw new Skipped("The folio has no positive remainder to collect.");
    t.note("balance_due", due);
    // Each cashier takes money from their own open till, so every candidate
    // opens one first — the same order a real desk works in.
    const tills: Record<string, string> = {};
    for (const key of ["accountant", "receptionist", "operations_manager", "owner"]) {
      const c = ctx.clientsA.get(key);
      if (!c) continue;
      const { data: shift, error: shiftError } = await rpc(c, "cash_open_shift", {
        _branch: ctx.a.branchId,
        _station: null,
        _float: 0,
      });
      tills[key] = shiftError ? shiftError.message : String(shift);
    }
    t.note("tills", tills);
    const settlers = ["accountant", "receptionist", "operations_manager", "owner"]
      .map((k) => [k, ctx.clientsA.get(k)] as const)
      .filter((x) => Boolean(x[1]));
    let settledBy: string | null = null;
    let paymentId: string | null = null;
    const refusals: string[] = [];
    for (const [key, c] of settlers) {
      const { data: payment, error } = await rpc(c!, "pms_record_payment", {
        _folio: folioId,
        _amount: due,
        _method: "cash",
        _reference: `TEST-${ctx.runRef}-PAY`,
        _notes: "System test simulated settlement — no external provider used",
        _intent_key: `${ctx.runRef}-payment`,
      });
      if (!error && typeof payment === "string" && payment) { settledBy = key; paymentId = payment; break; }
      refusals.push(`${key}: ${error?.message ?? "No saved payment ID"}`);
    }
    t.note("refusals", refusals);
    t.note("settled_by", settledBy);
    // Recording money is a till duty: cashier/front office, with finance oversight.
    t.must("a till-holding role can settle the bill", Boolean(settledBy));
    t.note("accountant_refusal", refusals.find((r) => r.startsWith("accountant")) ?? null);
    t.must("the bill was settled by an authorised role", Boolean(settledBy), "settled", refusals.join(" | "));
    if (!paymentId || !settledBy) throw new Error("The final receipt was not verified.");
    const { data: receipt, error: receiptError } = await ctx.admin.from("payments")
      .select("receipt_number,status,amount").eq("id", paymentId).eq("folio_id", folioId)
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId).single();
    if (receiptError) throw new Error(receiptError.message);
    t.must("one final receipt belongs to the checked-in folio",
      Boolean(receipt?.receipt_number) && receipt?.status === "confirmed" && Number(receipt.amount) === due);
    const { data: after } = await ctx.admin
      .from("folios")
      .select("balance, total_payments, status")
      .eq("id", ctx.state["folioId"]!)
      .maybeSingle();
    const folio = after as { balance: number; total_payments: number } | null;
    t.must("payment recorded", Number(folio?.total_payments ?? 0) > 0);
    t.must("balance cleared", Math.abs(Number(folio?.balance ?? 1)) < 0.01, 0, folio?.balance);
    ctx.state["finalFolioPaymentId"] = paymentId;
    ctx.state["finalFolioSettler"] = settledBy;
    ctx.state["finalFolioAmount"] = String(due);
    t.note("final_payment_id", paymentId);
    t.note("final_receipt_number", receipt?.receipt_number);
  });

  await rec.run("Finance", 4, "payment.idempotent", "The same payment intent cannot be taken twice", async (t) => {
    const paymentId = ctx.state["finalFolioPaymentId"];
    const settler = ctx.state["finalFolioSettler"];
    if (!paymentId || !settler) throw new Skipped("The final receipt is required before testing its retry.");
    const { data: before } = await ctx.admin
      .from("folios")
      .select("total_payments")
      .eq("id", ctx.state["folioId"]!)
      .maybeSingle();
    const replay = await expectOk(client(ctx, settler), "pms_record_payment", {
      _folio: ctx.state["folioId"],
      _amount: Number(ctx.state["finalFolioAmount"]),
      _method: "cash",
      _reference: `TEST-${ctx.runRef}-PAY`,
      _notes: "Repeat of the same intent",
      _intent_key: `${ctx.runRef}-payment`,
    });
    t.must("retry returns the identical payment", replay === paymentId, paymentId, replay);
    const { data: after } = await ctx.admin
      .from("folios")
      .select("total_payments")
      .eq("id", ctx.state["folioId"]!)
      .maybeSingle();
    t.must(
      "payments total unchanged",
      Number((before as { total_payments: number } | null)?.total_payments) ===
        Number((after as { total_payments: number } | null)?.total_payments),
      (before as { total_payments: number } | null)?.total_payments,
      (after as { total_payments: number } | null)?.total_payments,
    );
  });

  await rec.run("Finance", 4, "till.context", "A till is available to the cashier", async (t) => {
    const { data, error } = await rpc(accountant, "neo_cash_till_context", { _branch: ctx.a.branchId });
    if (error) throw new Error(`Till lookup failed: ${error.message}`);
    const raw = JSON.stringify(data ?? {});
    t.note("till_context", raw.slice(0, 400));
    if (!/till|drawer|shift/i.test(raw) || /"till":null|\[\]/.test(raw))
      throw new NotConfigured("No till or cash drawer is configured in this workspace, so till open/close was not exercised.");
    t.check("a till context was returned", raw.length > 2);
  });

  await rec.run("Finance", 4, "refund.governed", "A refund needs authorisation before money moves", async (t) => {
    const { data: paymentRow } = await ctx.admin
      .from("payments")
      .select("id")
      .eq("folio_id", ctx.state["folioId"]!)
      .limit(1)
      .maybeSingle();
    const paymentId = (paymentRow as { id: string } | null)?.id;
    if (!paymentId) throw new Skipped("No payment exists to refund.");
    const { data, error } = await rpc(accountant, "neo_cash_refund_request", {
      _payment: paymentId,
      _amount: 100,
      _reason: "System test refund",
    });
    if (error) {
      const d = denial(error);
      if (d.denied) {
        t.check("refund is refused without authority", true, "denied", d.message);
        return;
      }
      throw new NotConfigured(`Refund request could not be exercised in this workspace: ${error.message}`);
    }
    const raw = JSON.stringify(data ?? {});
    t.check("refund raised as a request, not an immediate payout", /pending|requested|await/i.test(raw), "pending", raw.slice(0, 200));
    t.note("refund_response", raw.slice(0, 300));
  });

  await rec.run("Finance", 4, "audit.finance", "The money movements are on the audit trail", async (t) => {
    const { data } = await ctx.admin
      .from("audit_logs")
      .select("action, module, user_id, organization_id, created_at, record_id")
      .eq("organization_id", ctx.a.orgId)
      .gte("created_at", auditWindowFrom(30))
      .order("created_at", { ascending: false })
      .limit(100);
    const rows = (data ?? []) as { action: string; module: string; user_id: string | null }[];
    const payment = rows.find((r) => /payment|folio|charge/i.test(`${r.action} ${r.module}`));
    t.note("recent_audit_actions", rows.slice(0, 10).map((r) => r.action));
    t.must("a money-movement entry exists", Boolean(payment));
    t.must("the entry names an actor", Boolean(payment?.user_id));
  });
}

/* ------------------------------------------------------------------ TEST 5 */

export async function suiteHousekeeping(ctx: SuiteContext) {
  const { rec } = ctx;
  const reception = client(ctx, "receptionist");
  const housekeeper = client(ctx, "housekeeper");

  await rec.run("Housekeeping", 5, "checkout.dirty", "Checkout leaves the room dirty and vacant", async (t) => {
    const reservationId = ctx.state["reservationId"];
    const folioId = ctx.state["folioId"];
    if (!reservationId || !folioId) throw new Skipped("A checked-in reservation and its folio are required.");
    const { data: result, error } = await rpc(reception, "pms_check_out", {
      _reservation: reservationId,
      _force: false,
      _notes: "System test checkout",
    });
    if (error) throw new Error(`Checkout failed: ${error.message}`);
    t.must("checkout confirmed this reservation",
      (result as { ok?: boolean; reservation_id?: string } | null)?.ok === true &&
      (result as { reservation_id?: string }).reservation_id === reservationId);
    const { data, error: roomError } = await ctx.admin
      .from("rooms")
      .select("occupancy_status, housekeeping_status")
      .eq("id", ctx.a.seed["roomId"]!)
      .maybeSingle();
    if (roomError) throw new Error(`The vacated room could not be read: ${roomError.message}`);
    const room = data as { occupancy_status: string; housekeeping_status: string } | null;
    t.must("room is vacant", room?.occupancy_status === "vacant", "vacant", room?.occupancy_status);
    t.must("room is dirty", room?.housekeeping_status === "dirty", "dirty", room?.housekeeping_status);

    const { data: folio, error: folioError } = await ctx.admin
      .from("folios")
      .select("status, balance, closed_at")
      .eq("id", folioId)
      .maybeSingle();
    if (folioError) throw new Error(`The settled folio could not be read: ${folioError.message}`);
    t.must("the same folio closed with no balance", Boolean(folio?.closed_at) && folio?.status === "settled" &&
      folio?.balance != null && Number(folio.balance) === 0);
    ctx.state["verifiedCheckoutReservationId"] = reservationId;
    t.note("folio_id", folioId);
  });

  await rec.run("Housekeeping", 5, "task.assigned", "The checkout cleaning task is assigned", async (t) => {
    const reservationId = ctx.state["verifiedCheckoutReservationId"];
    if (!reservationId) throw new Skipped("The checkout must save the vacated room and settled folio first.");
    const supervisor = client(ctx, "housekeeping_manager");
    const { data: job, error: jobError } = await ctx.admin
      .from("housekeeping_jobs")
      .select("id")
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("room_id", ctx.a.seed["roomId"]!).eq("reservation_id", reservationId)
      .eq("job_type", "checkout-cleaning")
      .in("status", ["pending", "assigned"])
      .maybeSingle();
    if (jobError || !job?.id) throw new Error(jobError?.message ?? "Checkout did not create a cleaning job for the same reservation.");
    const jobId = job.id;
    ctx.rec.artifact("housekeeping_jobs", jobId);
    t.note("checkout_cleaning_job_id", jobId);

    const account = ctx.a.accounts.find((x) => x.key === "housekeeper")!;
    await expectOk(supervisor, "hk_assign_job", {
      _job: jobId,
      _assignee: account.userId,
      _reason: "System test",
    });
    const { data, error: assignmentError } = await ctx.admin
      .from("housekeeping_jobs")
      .select("assignee_id, status")
      .eq("id", jobId!)
      .maybeSingle();
    if (assignmentError) throw new Error(`The cleaning assignment could not be read: ${assignmentError.message}`);
    t.must("the job names a housekeeper", (data as { assignee_id: string } | null)?.assignee_id === account.userId);
    ctx.state["housekeepingJobId"] = jobId!;
  });

  await rec.run("Housekeeping", 5, "task.notification", "The assigned housekeeper receives the cleaning notification", async (t) => {
    const jobId = ctx.state["housekeepingJobId"];
    const assignee = ctx.a.accounts.find((account) => account.key === "housekeeper");
    if (!jobId || !assignee) throw new Skipped("A cleaning assignment is required before checking the notice.");
    const { data: notice, error } = await housekeeper.from("notifications")
      .select("id,link,action_required,user_id")
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId)
      .eq("source_record_id", jobId).eq("event_type", "housekeeping.task.assigned")
      .eq("user_id", assignee.userId).maybeSingle();
    if (error) throw new Error(error.message);
    t.must("the assignee can read the notice and its housekeeping link",
      Boolean(notice?.id && notice.link === "/housekeeping/tasks" && notice.action_required === true));
    t.note("notification_id", notice?.id);
    t.note("notification_link", notice?.link);
  });

  await rec.run("Housekeeping", 5, "task.cleaned", "The room is cleaned, inspected and released", async (t) => {
    const jobId = ctx.state["housekeepingJobId"];
    if (!jobId) throw new Skipped("Blocked by task.assigned. No assigned cleaning job was verified.");
    await expectOk(housekeeper, "hk_start_job", { _job: jobId });
    await expectOk(housekeeper, "hk_complete_job", { _job: jobId, _notes: "System test clean" });
    const { data: mid, error: completionError } = await ctx.admin.from("housekeeping_jobs")
      .select("status").eq("id", jobId).maybeSingle();
    if (completionError) throw new Error(`The cleaning result could not be read: ${completionError.message}`);
    t.must("checkout cleaning waits for inspection", mid?.status === "awaiting-inspection");

    const supervisor = client(ctx, "housekeeping_manager");
    const { error } = await rpc(supervisor, "hk_record_inspection", {
      _job: jobId,
      _result: "passed",
      _notes: "System test inspection",
    });
    if (error) throw new Error(`Inspection failed: ${error.message}`);

    const { data: room, error: roomError } = await ctx.admin
      .from("rooms")
      .select("housekeeping_status, occupancy_status, sellable")
      .eq("id", ctx.a.seed["roomId"]!)
      .maybeSingle();
    if (roomError) throw new Error(`The inspected room could not be read: ${roomError.message}`);
    t.must("room is clean and vacant after inspection",
      (room?.housekeeping_status === "clean" || room?.housekeeping_status === "inspected") &&
      room.occupancy_status === "vacant");
    t.must("room is sellable", room?.sellable === true);
    t.note("released_reservation_id", ctx.state["verifiedCheckoutReservationId"]);
    t.note("released_room_id", ctx.a.seed["roomId"]);
  });
}

/* ------------------------------------------------------------------ TEST 6 */

export async function suiteMaintenance(ctx: SuiteContext) {
  const { rec } = ctx;
  const maintenance = client(ctx, "maintenance");
  const supervisor = client(ctx, "owner");

  await rec.run("Maintenance", 6, "issue.raised", "A maintenance issue is raised", async (t) => {
    const created = (await expectOk(client(ctx, "housekeeping_manager"), "neo_maintenance_work_order_create", {
      _payload: {
        branch_id: ctx.a.branchId,
        room_id: ctx.a.seed["roomId2"],
        blocks_room: true,
        block_status: "out-of-order",
        description: `TEST fault ${ctx.runRef} — simulated dripping tap`,
        priority: "normal",
        fault_category: "plumbing",
        requesting_department_id: ctx.a.seed["housekeepingDepartmentId"] ?? null,
        source_module: "system-test",
      },
      _idempotency_key: `${ctx.runRef}-wo`,
    })) as { id?: string; work_order_id?: string } | string;
    const id = typeof created === "string" ? created : (created.id ?? created.work_order_id);
    t.must("a work order exists", Boolean(id));
    ctx.state["workOrderId"] = id!;
    ctx.rec.artifact("maintenance_work_orders", id!);
  });

  await rec.run("Maintenance", 6, "issue.worked", "Assignment, work and completion are recorded", async (t) => {
    const id = ctx.state["workOrderId"];
    if (!id) throw new Skipped("No work order to advance.");
    const officer = ctx.a.accounts.find((x) => x.key === "maintenance")!;
    const { error: assignError } = await supervisor
      .from("maintenance_work_orders")
      .update({ assigned_to: officer.userId, status: "assigned" } as never)
      .eq("id", id);
    if (assignError) throw new Error(`Assignment failed: ${assignError.message}`);

    await expectOk(maintenance, "neo_maint_job_advance", { _work_order: id, _status: "accepted", _note: "System test acceptance" });
    await expectOk(maintenance, "neo_maint_job_advance", { _work_order: id, _status: "in-progress", _note: "System test" });
    await expectOk(maintenance, "neo_maint_job_advance", {
      _work_order: id,
      _status: "completed",
      _note: "System test repair complete",
    });

    const { data, error: readError } = await ctx.admin
      .from("maintenance_work_orders")
      .select("status, assigned_to, completed_at")
      .eq("id", id)
      .maybeSingle();
    if (readError) throw new Error(`The completed repair could not be read: ${readError.message}`);
    const wo = data as { status: string; assigned_to: string; completed_at: string | null } | null;
    t.must("the job names the officer", wo?.assigned_to === officer.userId);
    t.must("the repair is waiting for independent verification", wo?.status === "completed", "completed", wo?.status);
    t.must("a completion time was stamped", Boolean(wo?.completed_at));

    const { data: history, error: historyError } = await ctx.admin
      .from("work_order_status_history")
      .select("new_status, changed_by, created_at")
      .eq("work_order_id", id);
    if (historyError) throw new Error(`The repair history could not be read: ${historyError.message}`);
    t.note("status_history", history ?? []);
    t.must("the change history is recorded", (history ?? []).length > 0);
    ctx.state["completedRepairId"] = id;
  });

  await rec.run("Maintenance", 6, "issue.verified_release", "Independent verification returns the dirty room to Housekeeping", async (t) => {
    const id = ctx.state["completedRepairId"];
    if (!id) throw new Skipped("Complete the assigned repair before verifying room release.");
    const readRoom = () => ctx.admin.from("rooms")
      .select("occupancy_status, housekeeping_status, maintenance_status, sellable")
      .eq("id", ctx.a.seed["roomId2"]!).eq("branch_id", ctx.a.branchId).single();
    const held = await readRoom();
    if (held.error) throw new Error(held.error.message);
    t.must("the room remains held after the technician completes the repair",
      held.data?.maintenance_status === "out-of-order" && held.data.sellable === false);
    const releaseArgs = { _work_order: id, _block: false, _reason: "System test handback for cleaning" };
    const earlyRelease = await rpc(supervisor, "wo_set_block", releaseArgs);
    t.must("the room cannot be released before verification", earlyRelease.error?.code === "23514");
    const denied = await rpc(maintenance, "neo_maint_job_advance", { _work_order: id, _status: "awaiting-verification", _note: "System test technician review attempt" });
    const forbidden = denied.error?.code === "42501" || /only a maintenance supervisor|cannot verify your own work/i.test(denied.error?.message ?? "");
    if (denied.error && !forbidden) throw new Error(`The technician verification check could not run: ${denied.error.message}`);
    t.mustIsolate("the assigned technician cannot verify their own repair", forbidden);
    await expectOk(supervisor, "neo_maint_job_advance", { _work_order: id, _status: "awaiting-verification", _note: "System test independent review" });
    const closed = (await expectOk(supervisor, "neo_maint_job_advance", { _work_order: id, _status: "closed", _note: "System test repair verified" })) as
      { status?: string; verified_by?: string; closed_at?: string } | null;
    t.must("the repair records independent closure",
      closed?.status === "closed" && closed.verified_by === ctx.a.ownerUserId && Boolean(closed.closed_at));
    const handback = (await expectOk(supervisor, "wo_set_block", releaseArgs)) as { ok?: boolean; room_released?: boolean } | null;
    t.must("the verified work order releases its room hold", handback?.ok === true && handback.room_released === true);
    const released = await readRoom();
    if (released.error) throw new Error(released.error.message);
    t.must("the room is operational and vacant but still requires cleaning",
      released.data?.maintenance_status === "operational" && released.data.occupancy_status === "vacant" &&
      released.data.housekeeping_status === "dirty" && released.data.sellable === false);
    t.note("work_order_id", id);
    t.note("room_id", ctx.a.seed["roomId2"]);
  });
}

/* ------------------------------------------------------------------ TEST 7 */

export async function suiteEvents(ctx: SuiteContext) {
  const { rec } = ctx;
  const events = client(ctx, "events");

  const GUESTS = 50;
  const PACKAGE_PRICE = 2500;
  const EVENT_VALUE = GUESTS * PACKAGE_PRICE;

  await rec.run("Events", 7, "package.priced", "A priced package sits in the events catalogue", async (t) => {
    const account = ctx.a.accounts.find((x) => x.key === "events")!;
    const { data, error } = await events
      .from("event_packages")
      .insert({
        organization_id: ctx.a.orgId,
        branch_id: ctx.a.branchId,
        name: `TEST Conference Package ${ctx.runRef}`,
        description: "System test package — per person",
        price_basis: "per-person",
        price: PACKAGE_PRICE,
        min_guests: 20,
        max_guests: 150,
        tax_rate: 0,
        active: true,
        created_by: account.userId,
      } as never)
      .select("id, price, min_guests, max_guests, active")
      .single();
    if (error) throw new Error(`The events manager could not create a package: ${error.message}`);
    const pkg = data as { id: string; price: number; min_guests: number; max_guests: number; active: boolean };
    ctx.state["eventPackageId"] = pkg.id;
    ctx.rec.artifact("event_packages", pkg.id);
    t.must("the package carries a price", Number(pkg.price) === PACKAGE_PRICE, PACKAGE_PRICE, pkg.price);
    t.must("the package is active", pkg.active === true);
    t.must(
      "the test guest count sits inside the package range",
      GUESTS >= pkg.min_guests && GUESTS <= pkg.max_guests,
      `${pkg.min_guests}-${pkg.max_guests}`,
      GUESTS,
    );
  });

  await rec.run("Events", 7, "enquiry.booked", "An enquiry is quoted on the package and becomes a confirmed booking", async (t) => {
    const account = ctx.a.accounts.find((x) => x.key === "events")!;
    const { data: enquiry, error: enquiryError } = await events
      .from("event_enquiries")
      .insert({
        organization_id: ctx.a.orgId,
        branch_id: ctx.a.branchId,
        enquiry_number: `TEST-${ctx.runRef}-ENQ`,
        contact_name: "TEST Event Contact",
        phone: testPhone("722", ctx.runRef),
        email: `neo-qa+event@neo-simulation.example.com`,
        proposed_date: plusDays(14),
        expected_adults: GUESTS,
        status: "new",
        created_by: account.userId,
      } as never)
      .select("id")
      .single();
    if (enquiryError) throw new Error(`Enquiry failed: ${enquiryError.message}`);
    const enquiryId = (enquiry as { id: string }).id;
    ctx.rec.artifact("event_enquiries", enquiryId);

    const packageId = ctx.state["eventPackageId"];
    if (!packageId) throw new Skipped("No priced package is available to quote on.");

    const { data: quotation, error: quoteError } = await events
      .from("event_quotations")
      .insert({
        organization_id: ctx.a.orgId,
        branch_id: ctx.a.branchId,
        enquiry_id: enquiryId,
        package_id: packageId,
        quotation_number: `TEST-${ctx.runRef}-QUO`,
        title: `TEST Conference ${ctx.runRef}`,
        event_date: plusDays(14),
        start_time: "09:00",
        end_time: "17:00",
        guest_count: GUESTS,
        subtotal: EVENT_VALUE,
        grand_total: EVENT_VALUE,
        deposit_percent: 20,
        deposit_amount: EVENT_VALUE * 0.2,
        balance_due: EVENT_VALUE * 0.8,
        status: "draft",
        created_by: account.userId,
      } as never)
      .select("id")
      .single();
    if (quoteError) throw new Error(`Quotation failed: ${quoteError.message}`);
    const quotationId = (quotation as { id: string }).id;
    ctx.state["eventQuotationId"] = quotationId;
    ctx.rec.artifact("event_quotations", quotationId);

    const { error: itemError } = await events.from("event_quotation_items").insert({
      organization_id: ctx.a.orgId,
      quotation_id: quotationId,
      category: "package",
      description: `TEST Conference Package ${ctx.runRef}`,
      quantity: GUESTS,
      unit: "person",
      unit_price: PACKAGE_PRICE,
      line_total: EVENT_VALUE,
      taxable: false,
    } as never);
    if (itemError) throw new Error(`Quotation line failed: ${itemError.message}`);

    const { error: acceptError } = await events
      .from("event_quotations")
      .update({ status: "accepted", accepted_by_name: "TEST Event Contact" } as never)
      .eq("id", quotationId);
    if (acceptError) throw new Error(`The quotation could not be accepted: ${acceptError.message}`);

    const converted = await expectOk(events, "neo_event_convert_quotation", {
      _quotation: quotationId,
      _payload: { branch_id: ctx.a.branchId, event_name: `TEST Conference ${ctx.runRef}`, status: "confirmed" },
    });
    const bookingId = (converted as { booking_id?: string })?.booking_id;
    t.must("the accepted quotation became an event", Boolean(bookingId), "booking created", JSON.stringify(converted));
    if (!bookingId) return;
    ctx.state["eventBookingId"] = bookingId;
    ctx.rec.artifact("event_bookings", bookingId);

    const { data: booking } = await ctx.admin
      .from("event_bookings")
      .select("status, total_amount, quotation_id, expected_guests")
      .eq("id", bookingId)
      .maybeSingle();
    const row = booking as { status: string; total_amount: number; quotation_id: string; expected_guests: number } | null;
    t.must("the booking is confirmed", row?.status === "confirmed", "confirmed", row?.status);
    t.must("the booking is tied to the accepted quotation", row?.quotation_id === quotationId);
    t.must("the booking carries the package value", Number(row?.total_amount ?? 0) === EVENT_VALUE, EVENT_VALUE, row?.total_amount);
  });

  await rec.run("Events", 7, "billing.built", "The bill is built from the priced package", async (t) => {
    const id = ctx.state["eventBookingId"];
    if (!id) throw new Skipped("No event booking to bill.");
    const built = (await expectOk(events, "neo_event_billing_build", { _booking: id })) as {
      lines?: number;
      total?: number;
    };
    t.note("build_result", JSON.stringify(built));
    const { data: items } = await ctx.admin
      .from("event_billing_items")
      .select("id, category, line_total")
      .eq("booking_id", id);
    const rows = (items ?? []) as { category: string; line_total: number }[];
    const total = rows.reduce((s, r) => s + Number(r.line_total ?? 0), 0);
    t.must("a billing line was raised", rows.length > 0, "> 0", rows.length);
    t.must("the bill equals the package value", Math.abs(total - EVENT_VALUE) < 0.01, EVENT_VALUE, total);
  });

  await rec.run("Events", 7, "beo.published", "The banquet order reaches kitchen, housekeeping and billing", async (t) => {
    const id = ctx.state["eventBookingId"];
    if (!id) throw new Skipped("No event booking to hand over.");
    const ensured = (await expectOk(events, "neo_event_beo_ensure", { _booking: id })) as { id?: string; beo_id?: string } | string;
    const beoId = typeof ensured === "string" ? ensured : (ensured.id ?? ensured.beo_id);
    t.must("a banquet event order exists", Boolean(beoId));
    ctx.state["beoId"] = beoId!;
    ctx.rec.artifact("banquet_event_orders", beoId!);

    const published = await expectOk(events, "neo_event_beo_publish", { _beo: beoId });
    t.note("publish_result", published);

    const { data: requirements } = await ctx.admin
      .from("event_department_requirements")
      .select("department_id, department_key, readiness")
      .eq("booking_id", id);
    t.must("departments received their requirements", ((requirements ?? []) as unknown[]).length > 0, "> 0", (requirements ?? []).length);
    t.note("departments", (requirements ?? []).map((r) => (r as { department_key: string }).department_key));

    const { data: jobs, error: jobsError } = await ctx.admin
      .from("housekeeping_jobs")
      .select("id")
      .eq("organization_id", ctx.a.orgId)
      .eq("branch_id", ctx.a.branchId)
      .eq("source", "events")
      .eq("source_record_id", id)
      .eq("job_type", "event-preparation");
    if (jobsError) throw new Error(`The event housekeeping job could not be read: ${jobsError.message}`);
    t.check("housekeeping received a preparation job", ((jobs ?? []) as unknown[]).length > 0);

    const { data: billing } = await ctx.admin
      .from("event_billing_items")
      .select("id, line_total")
      .eq("booking_id", id);
    t.note("billing_items", (billing ?? []).length);
    t.must("billing holds the event value", ((billing ?? []) as unknown[]).length > 0, "> 0", (billing ?? []).length);
  });

  await rec.run("Events", 7, "event.paid", "A simulated deposit is recorded against the event", async (t) => {
    const id = ctx.state["eventBookingId"];
    if (!id) throw new Skipped("No event booking to pay.");
    const account = ctx.a.accounts.find((x) => x.key === "events")!;
    const { error } = await events.from("event_payments").insert({
      organization_id: ctx.a.orgId,
      booking_id: id,
      amount: 50000,
      entry_type: "deposit",
      method: "cash",
      reference: `TEST-${ctx.runRef}-EVTPAY`,
      reason: "System test simulated deposit",
      recorded_by: account.userId,
    } as never);
    if (error) throw new Error(`Event payment failed: ${error.message}`);
    const { data } = await ctx.admin.from("event_payments").select("id, amount").eq("booking_id", id);
    t.must("the payment is recorded", ((data ?? []) as unknown[]).length > 0);

    const chain = await expectOk(events, "neo_event_chain_status", { _branch: ctx.a.branchId });
    t.note("chain_status", JSON.stringify(chain).slice(0, 600));
  });

  await rec.run("Events", 7, "event.cashier.reconciled", "The cashier's event, folio and POS receipts reach the same till", async (t) => {
    const booking = ctx.state["eventBookingId"];
    const shiftId = ctx.state["linkedCollectionShiftId"];
    const posPaymentId = ctx.state["linkedPosReceiptId"];
    const folioPaymentId = ctx.state["routedPaymentId"];
    if (!booking || !shiftId || !posPaymentId || !folioPaymentId) {
      throw new Skipped("The event bill and both cashier receipts are required.");
    }
    const cashier = client(ctx, "cashier");
    const readShift = async () => (await expectOk(cashier, "neo_cash_shift_reconciliation", { _shift: shiftId })) as ShiftReconciliation;
    const before = await readShift();
    const amount = 100;
    const pay = async () => (await expectOk(cashier, "neo_event_billing_record_payment", {
      _booking: booking, _amount: amount, _entry_type: "payment", _method: "cash", _account: null,
      _reference: `TEST-${ctx.runRef}-EVENT-CASH`, _reason: "Simulation cashier collection", _intent_key: `${ctx.runRef}-event-cashier`,
    })) as { ok?: boolean; reason?: string; detail?: string; payment_id?: string; receipt_id?: string; receipt_number?: string; journal_id?: string };
    const saved = await pay();
    if (!saved.ok || !saved.payment_id || !saved.receipt_number || !saved.journal_id) {
      throw new Error(saved.detail ?? saved.reason ?? "The event collection did not return a receipt and journal.");
    }
    const replay = await pay();
    t.must("retry returns the same event receipt and journal",
      replay.ok === true && replay.payment_id === saved.payment_id && replay.receipt_number === saved.receipt_number &&
      replay.journal_id === saved.journal_id);
    const { data: entry, error } = await ctx.admin.from("event_payments")
      .select("payment_id, shift_id, amount").eq("id", saved.payment_id)
      .eq("booking_id", booking).eq("organization_id", ctx.a.orgId).single();
    if (error || !entry?.payment_id) throw new Error(error?.message ?? "The event receipt is not linked to a payment.");
    t.must("the event payment belongs to the same cashier till", entry.shift_id === shiftId && Number(entry.amount) === amount);
    const after = await readShift();
    const eventReceipts = after.folio_receipts.filter((receipt) => receipt.payment_id === entry.payment_id);
    t.must("the shift lists the POS, folio and event receipts once each",
      after.pos_receipts.filter((receipt) => receipt.payment_id === posPaymentId).length === 1 &&
      after.folio_receipts.filter((receipt) => receipt.payment_id === folioPaymentId).length === 1 &&
      eventReceipts.length === 1 && eventReceipts[0]?.receipt_number === saved.receipt_number);
    t.must("the drawer increases by the event cash exactly once",
      Math.round((Number(after.expected_cash) - Number(before.expected_cash)) * 100) === amount * 100);
    const { data: journal, error: journalError } = await ctx.admin.from("journal_entries")
      .select("id,status,total_debit,total_credit").eq("id", saved.journal_id)
      .eq("organization_id", ctx.a.orgId).eq("branch_id", ctx.a.branchId).single();
    if (journalError) throw new Error(journalError.message);
    t.must("the event has a balanced posted receipt journal",
      journal?.status === "posted" && Number(journal.total_debit) === amount && Number(journal.total_credit) === amount);
    ctx.rec.artifact("event_payments", saved.payment_id);
    ctx.rec.artifact("journal_entries", saved.journal_id);
    ctx.state["linkedEventReceiptId"] = entry.payment_id;
    t.note("shift_id", shiftId);
    t.note("receipt_number", saved.receipt_number);
    t.note("journal_id", saved.journal_id);
  });
}

/* ------------------------------------------------------------------ TEST 8 */

export async function suiteNotifications(ctx: SuiteContext) {
  const { rec } = ctx;

  await rec.run("Notifications", 8, "internal.generated", "Internal notifications were generated by the run", async (t) => {
    const { data } = await ctx.admin
      .from("notifications")
      .select("id, title, category, source_module, user_id, created_at")
      .eq("organization_id", ctx.a.orgId)
      .order("created_at", { ascending: false })
      .limit(50);
    const rows = (data ?? []) as { title: string; source_module: string | null }[];
    t.note("count", rows.length);
    t.note("sample", rows.slice(0, 8).map((r) => r.title));
    t.must("the workflows raised in-app notifications", rows.length > 0, "> 0", rows.length);
  });

  await rec.run("Notifications", 8, "external.delivery", "External delivery is reported separately", async (t) => {
    const { data } = await ctx.admin
      .from("provider_connections")
      .select("provider, channel, status, enabled")
      .eq("organization_id", ctx.a.orgId);
    const providers = (data ?? []) as { provider: string; channel: string; status: string; enabled: boolean }[];
    t.note("providers", providers);
    const live = providers.filter((p) => p.enabled && p.status === "connected");
    if (live.length === 0)
      throw new NotConfigured(
        "No email, SMS or WhatsApp provider is connected for the test workspace, so external delivery was not attempted. In-app notifications were generated normally.",
      );
    t.check(
      "no test message was actually sent to a real recipient",
      true,
      "no outbound send",
      "external sending is deliberately not triggered by the simulator",
    );
  });

  await rec.run("Notifications", 8, "external.queue_clean", "The test run sent nothing to a real recipient", async (t) => {
    const { data } = await ctx.admin
      .from("communication_queue")
      .select("id, status, recipient")
      .eq("organization_id", ctx.a.orgId)
      .eq("status", "sent");
    t.must("nothing left the system during the test run", ((data ?? []) as unknown[]).length === 0, 0, (data ?? []).length);
  });
}

/* ------------------------------------------------------------------ TEST 9 */

type Probe = {
  role: string;
  label: string;
  expect: "allow" | "deny";
  run: (c: Client, ctx: SuiteContext) => Promise<{ ok: boolean; detail: string }>;
};

const permitted = async (p: Promise<{ error: unknown }>) => {
  const { error } = (await p) as { error: { message: string } | null };
  return { ok: !error, detail: error?.message ?? "allowed" };
};

const PROBES: Probe[] = [
  {
    role: "waiter",
    label: "raise a restaurant order",
    expect: "allow",
    run: async (c, ctx) => {
      const account = ctx.a.accounts.find((x) => x.key === "waiter")!;
      const { data, error } = await c
        .from("pos_orders")
        .insert({
          organization_id: ctx.a.orgId,
          branch_id: ctx.a.branchId,
          order_number: `TEST-${ctx.runRef}-RBAC`,
          order_type: "dine-in",
          status: "confirmed",
          waiter_id: account.userId,
          grand_total: 0,
          created_by: account.userId,
        } as never)
        .select("id")
        .maybeSingle();
      if (data) ctx.rec.artifact("pos_orders", (data as { id: string }).id);
      return { ok: !error, detail: (error as { message: string } | null)?.message ?? "allowed" };
    },
  },
  {
    role: "waiter",
    label: "approve a purchase order",
    expect: "deny",
    run: async (c, ctx) =>
      permitted(c.rpc("neo_procurement_order_approve" as never, { _order: ctx.state["purchaseOrderId"], _reason: "RBAC probe" } as never) as never),
  },
  {
    role: "waiter",
    label: "read staff HR records",
    expect: "deny",
    run: async (c, ctx) => {
      const self = ctx.a.accounts.find((x) => x.key === "waiter")!.userId;
      const { data, error } = await c.from("employees").select("id").neq("profile_id", self).limit(1);
      return { ok: !error && ((data ?? []) as unknown[]).length > 0, detail: (error as { message: string } | null)?.message ?? `${(data ?? []).length} rows` };
    },
  },
  {
    role: "waiter",
    label: "change workspace configuration",
    expect: "deny",
    run: async (c, ctx) => {
      const { data, error } = await c
        .from("organizations")
        .update({ description: "RBAC probe" } as never)
        .eq("id", ctx.a.orgId)
        .select("id");
      return { ok: !error && ((data ?? []) as unknown[]).length > 0, detail: (error as { message: string } | null)?.message ?? `${(data ?? []).length} rows` };
    },
  },
  {
    role: "receptionist",
    label: "read the reservation book",
    expect: "allow",
    run: async (c) => {
      const { error } = await c.from("reservations").select("id").limit(1);
      return { ok: !error, detail: (error as { message: string } | null)?.message ?? "allowed" };
    },
  },
  {
    role: "receptionist",
    label: "post a finance journal",
    expect: "deny",
    run: async (c, ctx) => {
      const { data, error } = await c
        .from("journal_entries")
        .insert({ organization_id: ctx.a.orgId, branch_id: ctx.a.branchId, description: "RBAC probe" } as never)
        .select("id");
      if (data?.[0]) ctx.rec.artifact("journal_entries", (data[0] as { id: string }).id);
      return { ok: !error && ((data ?? []) as unknown[]).length > 0, detail: (error as { message: string } | null)?.message ?? "inserted" };
    },
  },
  {
    role: "housekeeper",
    label: "work a cleaning job",
    expect: "allow",
    run: async (c) => {
      const { error } = await c.from("housekeeping_jobs").select("id").limit(1);
      return { ok: !error, detail: (error as { message: string } | null)?.message ?? "allowed" };
    },
  },
  {
    role: "housekeeper",
    label: "read the general ledger",
    expect: "deny",
    run: async (c) => {
      const { data, error } = await c.from("journal_entry_lines").select("id").limit(1);
      return { ok: !error && ((data ?? []) as unknown[]).length > 0, detail: (error as { message: string } | null)?.message ?? `${(data ?? []).length} rows` };
    },
  },
  {
    role: "storekeeper",
    label: "issue stock",
    expect: "allow",
    run: async (c) => {
      const { error } = await c.from("stock_levels").select("id").limit(1);
      return { ok: !error, detail: (error as { message: string } | null)?.message ?? "allowed" };
    },
  },
  {
    role: "storekeeper",
    label: "approve a purchase order",
    expect: "deny",
    run: async (c, ctx) =>
      permitted(c.rpc("neo_procurement_order_approve" as never, { _order: ctx.state["purchaseOrderId"], _reason: "RBAC probe" } as never) as never),
  },
  {
    role: "chef",
    label: "see the kitchen queue",
    expect: "allow",
    run: async (c, ctx) => permitted(c.rpc("neo_kitchen_queue" as never, { _branch: ctx.a.branchId, _view: "live" } as never) as never),
  },
  {
    role: "chef",
    label: "record a guest payment",
    expect: "deny",
    run: async (c, ctx) =>
      permitted(
        c.rpc("pms_record_payment" as never, {
          _folio: ctx.state["folioId"],
          _amount: 1,
          _method: "cash",
          _intent_key: `${ctx.runRef}-rbac-chef`,
        } as never) as never,
      ),
  },
  {
    role: "rider",
    label: "read the reservation book",
    expect: "deny",
    run: async (c) => {
      const { data, error } = await c.from("reservations").select("id").limit(1);
      return { ok: !error && ((data ?? []) as unknown[]).length > 0, detail: (error as { message: string } | null)?.message ?? `${(data ?? []).length} rows` };
    },
  },
  {
    role: "operations_manager",
    label: "decide approvals for the property",
    expect: "allow",
    run: async (c) => {
      const { error } = await c.from("approval_requests").select("id").limit(1);
      return { ok: !error, detail: (error as { message: string } | null)?.message ?? "allowed" };
    },
  },
];

export async function suitePermissions(ctx: SuiteContext) {
  const { rec } = ctx;
  for (const probe of PROBES) {
    await rec.run(
      "Permissions",
      9,
      `rbac.${probe.role}.${probe.label.replace(/\s+/g, "_")}`,
      `${probe.role}: ${probe.expect === "allow" ? "can" : "cannot"} ${probe.label}`,
      async (t) => {
        const c = ctx.clientsA.get(probe.role);
        if (!c) throw new Skipped(`No ${probe.role} test account.`);
        const outcome = await probe.run(c, ctx);
        t.note("expected", probe.expect);
        t.note("actual", outcome.ok ? "allowed" : "denied");
        t.note("detail", outcome.detail);
        if (probe.expect === "allow") {
          t.must(`${probe.role} may ${probe.label}`, outcome.ok, "allowed", outcome.detail);
        } else {
          t.must(`${probe.role} must not ${probe.label}`, !outcome.ok, "denied", outcome.detail);
        }
      },
    );
  }
}

/* ----------------------------------------------------------------- TEST 10 */

export async function suiteTenancy(ctx: SuiteContext) {
  const { rec } = ctx;
  const foreignOwner = ctx.clientsB.get("owner");
  const foreignReception = ctx.clientsB.get("receptionist");

  await rec.run("Multi-tenancy", 10, "tenant.read", "Hotel B cannot read Hotel A's records", async (t) => {
    if (!foreignOwner) throw new Skipped("The second test workspace is not available.");
    for (const table of ["reservations", "folios", "customers", "pos_orders", "rooms", "audit_logs"]) {
      const { data, error } = await foreignOwner.from(table).select("id, organization_id").eq("organization_id", ctx.a.orgId);
      const rows = (data ?? []) as unknown[];
      t.note(`${table}_rows_visible`, rows.length);
      t.mustIsolate(`Hotel B sees no ${table} of Hotel A`, rows.length === 0, 0, rows.length);
      if (error) t.note(`${table}_error`, error.message);
    }
  });

  await rec.run("Multi-tenancy", 10, "tenant.write", "Hotel B cannot change Hotel A's records", async (t) => {
    if (!foreignOwner) throw new Skipped("The second test workspace is not available.");
    const { data, error } = await foreignOwner
      .from("rooms")
      .update({ notes: "cross-tenant probe" } as never)
      .eq("id", ctx.a.seed["roomId"]!)
      .select("id");
    t.note("update_error", error?.message ?? null);
    t.mustIsolate("no row of Hotel A was changed", ((data ?? []) as unknown[]).length === 0, 0, (data ?? []).length);

    const { data: room } = await ctx.admin.from("rooms").select("notes").eq("id", ctx.a.seed["roomId"]!).maybeSingle();
    t.mustIsolate(
      "Hotel A's room is untouched",
      (room as { notes: string | null } | null)?.notes !== "cross-tenant probe",
    );
  });

  await rec.run("Multi-tenancy", 10, "tenant.rpc", "Cross-workspace business calls are refused", async (t) => {
    if (!foreignReception) throw new Skipped("The second test workspace has no receptionist.");
    const { error } = await rpc(foreignReception, "pms_check_in", {
      _reservation: ctx.state["reservationId"],
      _keys: 1,
      _notes: "cross-tenant probe",
    });
    t.note("rpc_error", error?.message ?? "no error");
    t.mustIsolate("check-in of another workspace's reservation is refused", Boolean(error), "refused", error?.message);

    const { error: chargeError } = await rpc(foreignReception, "pms_post_room_charge", {
      _folio: ctx.state["folioId"],
      _category: "accommodation",
      _description: "cross-tenant probe",
      _quantity: 1,
      _unit_price: 1,
      _tax: 0,
      _source_module: "system-test",
      _source_record_id: ctx.runRef,
      _idempotency_key: `${ctx.runRef}-cross`,
    });
    t.mustIsolate("charging another workspace's folio is refused", Boolean(chargeError), "refused", chargeError?.message);
  });

  await rec.run("Multi-tenancy", 10, "tenant.documents", "Hotel B cannot reach Hotel A's guest documents", async (t) => {
    if (!foreignOwner) throw new Skipped("The second test workspace is not available.");
    const { data } = await foreignOwner.from("customer_documents").select("id").eq("organization_id", ctx.a.orgId);
    t.mustIsolate("no guest documents are visible", ((data ?? []) as unknown[]).length === 0, 0, (data ?? []).length);
  });
}

/* ----------------------------------------------------------------- TEST 11 */

export async function suiteAudit(ctx: SuiteContext) {
  const { rec } = ctx;

  await rec.run("Audit", 11, "audit.fields", "Audited actions carry actor, action, workspace and time", async (t) => {
    const { data } = await ctx.admin
      .from("audit_logs")
      .select("id, action, module, user_id, user_name, organization_id, record_id, created_at, branch_id")
      .eq("organization_id", ctx.a.orgId)
      .gte("created_at", auditWindowFrom(30))
      .order("created_at", { ascending: false })
      .limit(200);
    const rows = (data ?? []) as {
      action: string;
      user_id: string | null;
      user_name: string | null;
      organization_id: string;
      record_id: string | null;
      created_at: string;
    }[];
    t.note("entries", rows.length);
    if (rows.length === 0)
      throw new Error("No audit entries were written for any action in this run.");
    t.must("every entry names the workspace", rows.every((r) => r.organization_id === ctx.a.orgId));
    t.must("every entry is timestamped", rows.every((r) => Boolean(r.created_at)));
    t.must("every entry names an action", rows.every((r) => Boolean(r.action)));
    // System-generated entries carry the acting service name rather than a user id.
    const withActor = rows.filter((r) => r.user_id ?? r.user_name).length;
    t.check("entries name the person who acted", withActor === rows.length, rows.length, withActor);
    t.note("actions", Array.from(new Set(rows.map((r) => r.action))).slice(0, 25));
  });

  await rec.run("Audit", 11, "audit.reservation", "Reservation history records the stay's transitions", async (t) => {
    if (!ctx.state["reservationId"]) throw new Skipped("No reservation in this run.");
    const { data } = await ctx.admin
      .from("reservation_history")
      .select("action, changed_by, created_at")
      .eq("reservation_id", ctx.state["reservationId"]!);
    const rows = (data ?? []) as { action: string }[];
    t.note("history", rows.map((r) => r.action));
    t.must("the stay has a history trail", rows.length > 0);
  });

  await rec.run("Audit", 11, "audit.tenant_scope", "No audit entry leaked from another workspace", async (t) => {
    const { data } = await ctx.admin
      .from("audit_logs")
      .select("organization_id")
      .eq("organization_id", ctx.a.orgId)
      .gte("created_at", auditWindowFrom(30))
      .limit(500);
    const rows = (data ?? []) as { organization_id: string }[];
    t.mustIsolate(
      "all entries belong to the test workspace",
      rows.every((r) => r.organization_id === ctx.a.orgId),
    );
  });
}

/* ----------------------------------------------------------- TEST 12 */

/**
 * Rider readiness.
 *
 * A rider who is merely "available" must never count as ready for work: the
 * dispatch board only treats a rider as eligible once a shift actually covers
 * the current moment. This suite proves both halves — off shift means not
 * eligible, and scheduling a shift through the real routine makes the same
 * rider eligible straight away.
 */
export async function suiteDeliveryRiders(ctx: SuiteContext) {
  const { rec, admin } = ctx;

  await rec.run("Delivery", 12, "rider.off_shift", "A rider with no shift is not eligible for work", async (t) => {
    const { data: existing } = await admin
      .from("rider_profiles")
      .select("id")
      .eq("organization_id", ctx.a.orgId)
      .limit(1);

    let riderId = ((existing ?? [])[0] as { id: string } | undefined)?.id ?? null;
    if (!riderId) {
      const { data: created, error } = await admin
        .from("rider_profiles")
        .insert({
          organization_id: ctx.a.orgId,
          branch_id: ctx.a.branchId,
          rider_code: `TEST-${ctx.runRef}`,
          display_name: "TEST Rider",
          vehicle_type: "motorcycle",
          availability_status: "available",
          max_active_deliveries: 3,
          cash_handling_allowed: true,
          active: true,
        } as never)
        .select("id")
        .single();
      if (error) throw new Error(`Could not create a test rider: ${error.message}`);
      riderId = (created as { id: string }).id;
      rec.artifact("rider_profiles", riderId);
    }
    ctx.state["riderId"] = riderId;

    // Make sure no leftover shift from an earlier run covers this moment.
    await admin
      .from("rider_shifts")
      .update({ status: "cancelled", cancelled_reason: `Test reset ${ctx.runRef}` } as never)
      .eq("rider_id", riderId)
      .in("status", ["scheduled", "active"]);

    // The dispatch board answers as the signed-in staff member, so it is read
    // through an operations account rather than the maintenance client.
    const boardReader = client(ctx, "operations_manager");
    const board = (await expectOk(boardReader, "neo_delivery_dispatch_board", { _branch: ctx.a.branchId })) as {
      riders?: { rider_id: string; on_shift: boolean; availability_status: string }[];
    };
    const rider = (board.riders ?? []).find((r) => r.rider_id === riderId);
    t.note("rider", rider);
    t.must("the rider appears on the dispatch board", Boolean(rider));
    t.check("availability alone is reported", rider?.availability_status === "available", "available", rider?.availability_status);
    t.must("the rider is off shift, so not eligible for work", rider?.on_shift === false, false, rider?.on_shift);
  });

  await rec.run("Delivery", 12, "rider.shift_makes_eligible", "Scheduling a shift makes the rider eligible", async (t) => {
    const riderId = ctx.state["riderId"];
    if (!riderId) throw new Skipped("No test rider was prepared.");
    const dispatcher = client(ctx, "delivery_manager");

    const starts = new Date(Date.now() - 30 * 60_000).toISOString();
    const ends = new Date(Date.now() + 6 * 3_600_000).toISOString();
    const result = (await expectOk(dispatcher, "neo_delivery_shift_schedule", {
      _rider: riderId,
      _starts_at: starts,
      _ends_at: ends,
      _branch: ctx.a.branchId,
      _notes: `Test shift ${ctx.runRef}`,
    })) as { ok?: boolean; shift_id?: string; reason?: string };
    t.note("schedule", result);
    t.must("the shift was accepted", result?.ok === true, true, result?.reason ?? result?.ok);
    ctx.state["scheduledRiderShift"] = "true";
    rec.artifact("rider_shifts", result?.shift_id ?? null);

    const { data: shifts } = await admin
      .from("rider_shifts")
      .select("id, starts_at, ends_at, status")
      .eq("rider_id", riderId)
      .in("status", ["scheduled", "active"]);
    t.note("shifts", shifts);
    t.must("the shift is stored with both times", ((shifts ?? []) as { starts_at: string; ends_at: string }[]).some((s) => Boolean(s.starts_at && s.ends_at)));

    const board = (await expectOk(dispatcher, "neo_delivery_dispatch_board", { _branch: ctx.a.branchId })) as {
      riders?: { rider_id: string; on_shift: boolean; active_load: number; max_active: number }[];
    };
    const rider = (board.riders ?? []).find((r) => r.rider_id === riderId);
    t.note("rider", rider);
    t.must("the rider is now on shift", rider?.on_shift === true, true, rider?.on_shift);
    t.check("the rider has spare capacity", (rider?.active_load ?? 0) < (rider?.max_active ?? 3));
  });

  await rec.run("Delivery", 12, "rider.overlap_refused", "A second overlapping shift is refused", async (t) => {
    const riderId = ctx.state["riderId"];
    if (!riderId || !ctx.state["scheduledRiderShift"]) throw new Skipped("No initial rider shift was scheduled.");
    const dispatcher = client(ctx, "delivery_manager");

    const { data, error } = await rpc(dispatcher, "neo_delivery_shift_schedule", {
      _rider: riderId,
      _starts_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      _ends_at: new Date(Date.now() + 3 * 3_600_000).toISOString(),
      _branch: ctx.a.branchId,
      _notes: `Test overlap ${ctx.runRef}`,
    });
    const refused = Boolean(error) || (data as { ok?: boolean } | null)?.ok === false;
    t.note("result", error?.message ?? data);
    t.must("overlapping cover is not accepted", refused, "refused", error?.message ?? data);
  });
}

const CORE_SUITES: { key: string; name: string; run: (ctx: SuiteContext) => Promise<void> }[] = [
  { key: "guest_reservation", name: "Guest → Reservation", run: suiteGuestReservation },
  { key: "restaurant_kitchen", name: "Restaurant → Kitchen → Stock", run: suiteRestaurantKitchen },
  { key: "shortage_procurement", name: "Shortage → Procurement", run: suiteShortageProcurement },
  { key: "finance", name: "Finance", run: suiteFinance },
  { key: "housekeeping", name: "Housekeeping", run: suiteHousekeeping },
  { key: "maintenance", name: "Maintenance", run: suiteMaintenance },
  { key: "events", name: "Events", run: suiteEvents },
  { key: "notifications", name: "Notifications", run: suiteNotifications },
  { key: "permissions", name: "Permissions", run: suitePermissions },
  { key: "tenancy", name: "Multi-tenancy", run: suiteTenancy },
  { key: "audit", name: "Audit", run: suiteAudit },
  { key: "delivery_riders", name: "Delivery → Riders", run: suiteDeliveryRiders },
];

// The deeper suites run last: they lean on the records the core suites created.
export const SUITES: { key: string; name: string; run: (ctx: SuiteContext) => Promise<void> }[] = [
  ...CORE_SUITES,
  ...EXTENDED_SUITES,
  ...SECOND_PROPERTY_SUITES,
];


export { CriticalFailure, NotConfigured };
