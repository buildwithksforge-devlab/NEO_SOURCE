// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { AdditionalStaffDuties } from "@/components/admin/AdditionalStaffDuties";

const rpc = vi.hoisted(() => vi.fn(async (_client: unknown, name: string) => ({
  data: name === "neo_staff_duties_list" ? [] : name === "neo_reporting_candidates"
    ? [{ profile_id: "supervisor", full_name: "Duty manager", role_name: "Operations Manager",
      role_key: "operations-manager", branch_id: "hotel", department_id: null }] : "duty-id",
  error: null,
})));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: rpc }));
vi.mock("@/lib/scoped-options", () => ({
  useScopedDepartments: () => ({
    isSuccess: true,
    data: [{ id: "kitchen", name: "Kitchen", branch_id: "hotel", catalogue_key: "kitchen" }],
  }),
  useScopedStations: () => ({
    data: [
      { id: "grill", name: "Grill", branch_id: "hotel", department_id: "kitchen" },
      { id: "prep", name: "Prep", branch_id: "hotel", department_id: "kitchen" },
      { id: "bar", name: "Bar", branch_id: "hotel", department_id: "bar-department" },
    ],
  }),
}));
afterEach(() => { cleanup(); rpc.mockClear(); });

it.each([
  { selection: "automatic", expected: "supervisor" },
  { selection: "none", expected: null },
])("saves a separately scoped duty with the $selection reporting preference", async ({ selection, expected }) => {
  const queryClient = new QueryClient();
  render(<QueryClientProvider client={queryClient}>
    <AdditionalStaffDuties userId="staff" branches={[{ id: "hotel", name: "Hotel" }]}
      departments={[]} roleScopes={[]}
      roles={[{ id: "chef", name: "Chef", access_scope: "team", department_id: "kitchen",
        normalized_role_key: "hot-kitchen-chef", active: true, role_status: "active" }]} />
  </QueryClientProvider>);
  expect(rpc).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Set up additional duties" }));
  fireEvent.change(await screen.findByLabelText("Duty property"), { target: { value: "hotel" } });
  fireEvent.change(screen.getByLabelText("Duty department"), { target: { value: "kitchen" } });
  fireEvent.change(screen.getByLabelText("Duty role"), { target: { value: "chef" } });
  expect(screen.queryByLabelText("Bar")).toBeNull();
  const save = screen.getByRole("button", { name: "Save duty" });
  expect(save.hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByLabelText("Grill"));
  fireEvent.click(screen.getByLabelText("Prep"));
  fireEvent.change(screen.getByLabelText("Duty job title"), { target: { value: "Relief chef" } });
  fireEvent.change(screen.getByLabelText("Duty employment type"), { target: { value: "part-time" } });
  await screen.findByRole("option", { name: "Duty manager · Operations Manager" });
  expect(screen.getByLabelText("Duty reports to")).toHaveProperty("value", "supervisor");
  if (selection === "none") {
    fireEvent.change(screen.getByLabelText("Duty reports to"), { target: { value: "none" } });
  }
  fireEvent.click(save);
  await waitFor(() => expect(rpc).toHaveBeenCalledWith({}, "neo_staff_duty_save_details", {
    _user: "staff", _role: "chef", _branch: "hotel", _department: "kitchen", _stations: ["grill", "prep"],
    _details: { id: null, job_title: "Relief chef", employment_status: "part-time",
      duty_status: "available", reporting_manager_id: expected },
  }));
  queryClient.clear();
});
