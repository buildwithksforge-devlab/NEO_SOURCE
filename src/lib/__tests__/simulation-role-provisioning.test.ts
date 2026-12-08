import { afterEach, describe, expect, it, vi } from "vitest";
import { provisionEnvironment, TEST_ROLES } from "@/lib/simulation/environment.server";

const { ownerRpc } = vi.hoisted(() => ({ ownerRpc: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: { signInWithPassword: async () => ({ error: null }) },
    rpc: ownerRpc,
  }),
}));

afterEach(() => vi.unstubAllEnvs());

describe("Simulation staff provisioning", () => {
  it("assigns the active catalogue role and its department when the display name changed", async () => {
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
      in: vi.fn().mockReturnThis(),
      then: (resolve: (value: unknown) => unknown) => resolve({ data: roles, error: null }),
    };
    const stopAfterStaffSetup = new Error("Staff assignments captured");
    const insertProfile = vi.fn();
    ownerRpc.mockImplementation(async (name: string) => {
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
          if (table === "departments") return { eq: async () => ({ data: [] }) };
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
    })).rejects.toThrow(stopAfterStaffSetup);
    expect(roleQuery.eq).toHaveBeenCalledWith("organization_id", "qa-org");
    expect(roleQuery.eq).toHaveBeenCalledWith("active", true);
    expect(roleQuery.in).toHaveBeenCalledWith("role_status", ["active", "custom"]);
    expect(ownerRpc).toHaveBeenCalledWith("neo_staff_assignment_save", expect.objectContaining({
      _role_ids: ["chef"], _user: expect.stringContaining("-chef@"), _department: "main-kitchen",
    }));
    expect(ownerRpc).toHaveBeenCalledWith("neo_staff_assignment_save", expect.objectContaining({
      _role_ids: ["receiving_clerk"], _user: expect.stringContaining("-receiving_clerk@"),
    }));
    expect(ownerRpc).toHaveBeenCalledWith("neo_staff_assignment_save", expect.objectContaining({
      _role_ids: ["events"], _job_title: "Sales & Events Manager",
    }));
    expect(insertProfile).toHaveBeenCalledWith(expect.objectContaining({
      job_title: "Hot-Kitchen Chef", department_id: "main-kitchen", branch_id: "qa-property",
    }));
    expect(ownerRpc.mock.calls.filter(([name]) => name === "neo_staff_assignment_save"))
      .toHaveLength(TEST_ROLES.length - 1);
  });
});
