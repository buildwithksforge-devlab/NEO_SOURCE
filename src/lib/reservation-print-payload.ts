export type ReservationPrintType = "reservation_confirmation" | "guest_registration";

export type ReservationPrintRecord = {
  id: string;
  organization_id: string;
  branch_id: string;
  confirmation_number: string;
  arrival_date: string;
  departure_date: string;
  adults: number;
  children: number;
  infants: number;
  nightly_rate: number;
  total_amount: number;
  deposit_required: number;
  deposit_paid: number;
  balance: number;
  status: string;
  customer?: {
    full_name?: string | null;
    email?: string | null;
    phone?: string | null;
    address?: string | null;
    city?: string | null;
    country?: string | null;
    nationality?: string | null;
  } | null;
  room?: { room_number?: string | null } | null;
  room_type?: { name?: string | null } | null;
  meal_plan?: { name?: string | null; code?: string | null } | null;
  corporate?: { legal_name?: string | null; trading_name?: string | null } | null;
  group?: { name?: string | null; reference?: string | null } | null;
};

export type ReservationPrintProperty = {
  name: string;
  address?: string | null;
  city?: string | null;
  state_region?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
  logo_url?: string | null;
  timezone?: string | null;
  currency?: string | null;
  check_in_time?: string | null;
  check_out_time?: string | null;
};

export type ReservationDocumentPayload = {
  type: string;
  document: { number: string; date: string; status: string; title: string };
  party: { label: string; name: string; lines: string[] };
  lines: Array<{ description: string; note?: string }>;
  totals: Array<{ label: string; amount: number; emphasis?: boolean }>;
  meta: Record<string, string>;
  property: Record<string, unknown>;
  identity: Record<string, unknown>;
  generated_at: string;
};

const value = (raw: unknown, fallback = "Not provided") => {
  const clean = typeof raw === "string" ? raw.trim().slice(0, 240) : "";
  return clean || fallback;
};

const amount = (raw: number) => Number.isFinite(raw) ? Math.max(0, raw) : 0;

/** Builds print-only guest paperwork from a reservation already authorized by RLS. */
export function reservationDocumentPayload(
  type: ReservationPrintType,
  reservation: ReservationPrintRecord,
  property: ReservationPrintProperty,
  generatedAt = new Date().toISOString(),
): ReservationDocumentPayload {
  const guest = reservation.customer;
  const roomNumber = reservation.room?.room_number;
  const company = reservation.corporate?.trading_name || reservation.corporate?.legal_name;
  const group = reservation.group?.name;
  const room = roomNumber ? `Room ${roomNumber}` : value(reservation.room_type?.name, "Room not assigned");
  const mealPlan = reservation.meal_plan?.name || reservation.meal_plan?.code;
  const identity = {
    organisation: property.name,
    organisation_id: reservation.organization_id,
    brand: {},
    currency: property.currency || "KES",
    timezone: property.timezone || "UTC",
  };
  const shared = {
    type,
    party: {
      label: "Guest",
      name: value(guest?.full_name, "Guest name not recorded"),
      lines: [guest?.phone, guest?.email].filter((entry): entry is string => Boolean(entry?.trim())),
    },
    property: { ...property },
    identity,
    generated_at: generatedAt,
  };

  if (type === "reservation_confirmation") {
    const bookingBalance = Number.isFinite(reservation.balance) ? reservation.balance : 0;
    const lines: ReservationDocumentPayload["lines"] = [
      { description: "Arrival", note: reservation.arrival_date },
      { description: "Departure", note: reservation.departure_date },
      { description: "Guests", note: `${reservation.adults} adult(s), ${reservation.children} child(ren), ${reservation.infants} infant(s)` },
      { description: "Accommodation", note: room },
      { description: "Quoted rate per night", note: `${new Intl.NumberFormat("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount(reservation.nightly_rate))} ${property.currency || "KES"}` },
    ];
    if (property.check_in_time) lines.push({ description: "Check-in time", note: property.check_in_time });
    if (property.check_out_time) lines.push({ description: "Check-out time", note: property.check_out_time });
    if (mealPlan) lines.push({ description: "Meal plan", note: mealPlan });
    if (group) lines.push({ description: "Group", note: group });
    if (company) lines.push({ description: "Corporate account", note: company });
    lines.push({ description: "Stay charges", note: "Restaurant, services and incidental charges may be billed separately." });
    return {
      ...shared,
      document: {
        number: reservation.confirmation_number,
        date: generatedAt,
        status: reservation.status,
        title: "Reservation confirmation",
      },
      lines,
      totals: [
        { label: "Quoted stay total", amount: amount(reservation.total_amount) },
        { label: "Deposit required", amount: amount(reservation.deposit_required) },
        { label: "Deposit recorded", amount: amount(reservation.deposit_paid) },
        { label: bookingBalance < 0 ? "Booking credit" : "Booking balance", amount: Math.abs(bookingBalance), emphasis: true },
      ],
      meta: { confirmation: reservation.confirmation_number, room },
    };
  }

  const address = [guest?.address, guest?.city, guest?.country].filter((entry) => Boolean(entry?.trim())).join(", ");
  return {
    ...shared,
    document: {
      number: reservation.confirmation_number,
      date: generatedAt,
      status: reservation.status,
      title: "Guest registration card",
    },
    lines: [
      { description: "Room / accommodation", note: room },
      { description: "Arrival", note: reservation.arrival_date },
      { description: "Departure", note: reservation.departure_date },
      { description: "Nationality", note: value(guest?.nationality) },
      { description: "Home address", note: value(address) },
      { description: "Identity document type", note: "________________________________" },
      { description: "Identity document number", note: "________________________________" },
      { description: "Emergency contact", note: "________________________________" },
      { description: "Guest signature / date", note: "________________________________" },
      { description: "Reception staff / date", note: "________________________________" },
    ],
    totals: [],
    meta: { confirmation: reservation.confirmation_number, room },
  };
}
