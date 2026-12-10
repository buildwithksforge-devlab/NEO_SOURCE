// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AssignRoomDialog } from "@/components/pms/ReservationActions";

const { availability } = vi.hoisted(() => ({ availability: vi.fn() }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ can: () => true }) }));
vi.mock("@/lib/frontdesk-ops", () => ({ useOpenCashShift: vi.fn() }));
vi.mock("@/lib/use-property-clock", () => ({ usePropertyClock: () => ({ timeZone: "Pacific/Kiritimati" }) }));
vi.mock("@/lib/pms-data", () => ({
  useAssignRoom: () => ({}),
  useTransferRoom: () => ({}),
  useAvailability: availability,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  availability.mockReset();
});

const reservation = {
  id: "reservation", confirmation_number: "QA-1", status: "checked-in", room_id: "current-room",
  room_type_id: "room-type", arrival_date: "2026-12-08", departure_date: "2026-12-10",
  adults: 2, children: 0, branch_id: "property", group_booking_id: "group",
};

it("looks for a move from the property's current date and excludes the guest's own room", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
  availability.mockReturnValue({ data: [{ room_id: "current-room" }], isLoading: false, isError: false });
  render(<AssignRoomDialog reservation={reservation} label="Move room" transfer />);
  fireEvent.click(screen.getByRole("button", { name: "Move room" }));

  expect(availability).toHaveBeenCalledWith(expect.objectContaining({
    branch: "property", arrival: "2026-12-11", departure: "2026-12-12",
    roomType: null, forGroup: "group", enabled: true,
  }));
  expect(screen.getByText(/No room is free for 2026-12-11 → 2026-12-12/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Move guest" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps the booked dates when assigning an arriving guest's room", () => {
  availability.mockReturnValue({ data: [], isLoading: false, isError: false });
  render(<AssignRoomDialog reservation={reservation} />);
  fireEvent.click(screen.getByRole("button", { name: "Assign room" }));
  expect(availability).toHaveBeenCalledWith(expect.objectContaining({
    arrival: "2026-12-08", departure: "2026-12-10", roomType: "room-type", enabled: true,
  }));
});
