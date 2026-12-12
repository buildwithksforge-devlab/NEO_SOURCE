import { afterEach, describe, expect, it, vi } from "vitest";
import { provisionEnvironment, TEST_ROLES } from "@/lib/simulation/environment.server";
import { assertSimulationWorkspace } from "@/lib/simulation/connection-status";

const { ownerRpc } = vi.hoisted(() => ({ ownerRpc: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: { signInWithPassword: async () => ({ error: null }) },
    rpc: ownerRpc,
  }),
}));
vi.mock("@/tanstack/react-start", () => ({
  createServerFn: () => {
    const builder = {
      middleware: () => builder,
      inputValidator: () => builder,
      handler: (handler: unknown) => handler,
    };
    return builder;
  },
}));
vi.mock("@tanstack/react-start/server", () => ({ setResponseHeader: vi.fn() }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

afterEach(() => vi.unstubAllEnvs());

describe("Simulation staff provisioning", () => {
  it("rejects a mismatch between the displayed and authenticated workspaces", () => {
    expect(() => assertSimulationWorkspace("previous-workspace", "selected-workspace"))
      .toThrow("The signed-in workspace differs from the workspace shown in Simulation Centre.");
    expect(() => assertSimulationWorkspace("selected-workspace", "selected-workspace")).not.toThrow();
  });
  it.each([false, true])("checks template application before assigning catalogue roles and stations (refused: %s)", async (templateRefused) => {
    vi.stubEnv("SUPABASE_URL", "https://simulation.example.com");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "test-only");
    // The workspace bootstrap has already assigned its owner. The catalogue
    // query only needs the roles for the additional staff fixtures.
    const roles = TEST_ROLES.slice(1).map((spec) => ({
      id: spec.key,
      name: spec.key === "chef" ? "Hot-Kitchen Chef" : spec.catalogueName ?? spec.roleName,
      normalized_role_key: spec.key === "events" ? "sales-events-manager"
        : spec.key === "receiving_clerk" ? null : spec.catalogueKey ?? spec.key,
      template_key: spec.key === "events" ? null : spec.catalogueKey ?? spec.key,
      department_id: spec.key === "chef" ? "main-kitchen" : null,
    }));
    const roleQuery = {
      eq: vi.fn().mockReturnThis(),
      then: (resolve: (value: unknown) => unknown) => resolve({ data: roles, error: null }),
    };
    const stations = {
      eq: vi.fn().mockReturnThis(),
      then: (resolve: (value: unknown) => unknown) => resolve({ data: ["hot-kitchen", "main-bar", "coffee-station", "restaurant-floor"].map((code) => ({
        id: code, code, department_id: code === "main-bar" ? "legacy-bar" : null,
      })) }),
    };
    const stopAfterStaffSetup = new Error("Staff assignments captured");
    const insertProfile = vi.fn();
    ownerRpc.mockClear();
    ownerRpc.mockImplementation(async (name: string) => {
      if (name === "neo_apply_role_templates" && templateRefused) return { error: { message: "Not authorised" } };
      if (name === "fin_seed_finance_defaults") throw stopAfterStaffSetup;
      return { error: null };
    });
    const rpc = vi.fn(async (name: string) => {
      if (name === "bootstrap_tenant_for") return { data: "qa-org", error: null };
      return { data: null, error: null };
    });
    const admin = {
      rpc,
      auth: { admin: { createUser: vi.fn(async ({ email }: { email: string }) => ({
        data: { user: { id: email } }, error: null,
      })) } },
      from: (table: string) => ({
        select: () => {
          if (table === "roles") return roleQuery;
          if (table === "operational_stations") return stations;
          if (table === "departments") return { eq: async () => ({ data: [
            { id: "main-kitchen", name: "Kitchen", branch_id: "qa-property" },
            { id: "other-food", name: "Food and Beverage", catalogue_key: "food-and-beverage", branch_id: "other-property" },
            { id: "legacy-bar", name: "Bar", branch_id: "qa-property" },
            { id: "property-food", name: "Food and Beverage", catalogue_key: "food-and-beverage", branch_id: "qa-property" },
          ] }) };
          return { eq: () => ({ limit: () => ({ maybeSingle: async () => ({ data: { id: "qa-property" } }) }) }) };
        },
        insert: (record: Record<string, string>) => {
          if (table === "profiles") insertProfile(record);
          return { error: null };
        },
      }),
    };

    await expect(provisionEnvironment(admin as unknown as Parameters<typeof provisionEnvironment>[0], {
      label: "TEST Hotel", kind: "primary", tag: "test-roles",
    })).rejects.toThrow(templateRefused ? "The isolated role templates could not be applied: Not authorised" : stopAfterStaffSetup);
    expect(ownerRpc).toHaveBeenCalledWith("neo_apply_role_templates", { _org: "qa-org", _reset: false });
    if (templateRefused) {
      expect(admin.auth.admin.createUser).toHaveBeenCalledTimes(1);
      expect(ownerRpc).not.toHaveBeenCalledWith("neo_staff_assignment_save", expect.anything());
      return;
    }
    expect(roleQuery.eq).toHaveBeenCalledWith("organization_id", "qa-org");
    expect(roleQuery.eq).toHaveBeenCalledWith("active", true);
    expect(roleQuery.eq).toHaveBeenCalledWith("role_status", "active");
    expect(stations.eq).toHaveBeenCalledWith("branch_id", "qa-property");
    expect(ownerRpc).toHaveBeenCalledWith("neo_staff_assignment_save", expect.objectContaining({
      _role_ids: ["chef"], _user: expect.stringContaining("-chef@"), _department: "main-kitchen",
    }));
    expect(ownerRpc).toHaveBeenCalledWith("neo_staff_assignment_save", expect.objectContaining({
      _role_ids: ["receiving_clerk"], _user: expect.stringContaining("-receiving_clerk@"),
    }));
    expect(ownerRpc).toHaveBeenCalledWith("neo_staff_assignment_save", expect.objectContaining({
      _role_ids: ["events"], _job_title: "Sales & Events Manager",
    }));
    expect(ownerRpc).toHaveBeenCalledWith("neo_staff_assignment_save", expect.objectContaining({
      _role_ids: ["bar_attendant"], _branch: "qa-property", _department: "legacy-bar", _station: "main-bar",
    }));
    expect(ownerRpc).toHaveBeenCalledWith("neo_staff_assignment_save", expect.objectContaining({
      _role_ids: ["barista"], _branch: "qa-property", _department: "property-food", _station: "coffee-station",
    }));
    expect(insertProfile).toHaveBeenCalledWith(expect.objectContaining({
      job_title: "Hot-Kitchen Chef", department_id: "main-kitchen", branch_id: "qa-property",
    }));
    expect(ownerRpc.mock.calls.filter(([name]) => name === "neo_staff_assignment_save"))
      .toHaveLength(TEST_ROLES.length - 1);
  });
});
