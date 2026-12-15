import { describe, expect, it, vi } from "vitest";
import { SIMULATION_FIXTURE_REVISION, simulationConfigurationIssue, simulationRegistryIssue, simulationRunIsActive } from "@/lib/simulation/connection-status";
import { cleanEnvironment, createEnvironment, currentSimulationEnvironments, runFullSystemTest, simulationRunStatus, type EnvironmentRow } from "@/lib/simulation/runner.server";
import { readFileSync } from "node:fs";
import { Recorder } from "@/lib/simulation/harness.server";

const { issueSessions, provisionEnvironment, runSuite } = vi.hoisted(() => ({
  issueSessions: vi.fn().mockResolvedValue({}),
  provisionEnvironment: vi.fn(),
  runSuite: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/simulation/suites.server", () => ({
  SUITES: [{ key: "fixture", name: "Fixture suite", run: runSuite }],
}));
vi.mock("@/lib/simulation/environment.server", () => ({
  issueSessions,
  provisionEnvironment,
  purgeEnvironment: async () => ({ organisationRemoved: true, accountsRemoved: 0, leftovers: [], problems: [] }),
}));

describe("Simulation connection", () => {
  const config = {
    SUPABASE_URL: "http://127.0.0.1:54321",
    VITE_SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_SERVICE_ROLE_KEY: "sb_secret_fixture",
  };

  it("accepts the local Supabase project with a server key", () => {
    expect(simulationConfigurationIssue(config)).toBeNull();
  });

  it("reports missing credentials, public keys, and a mismatched project", () => {
    expect(simulationConfigurationIssue({})).toBe("missing_configuration");
    expect(simulationConfigurationIssue({ ...config, SUPABASE_SERVICE_ROLE_KEY: "sb_publishable_fixture" })).toBe("invalid_credential");
    expect(simulationConfigurationIssue({ ...config, VITE_SUPABASE_URL: "https://other.example.com" })).toBe("wrong_project");
  });

  it("distinguishes a rejected key, missing schema, refused access and network failure", () => {
    expect(simulationRegistryIssue(401)).toBe("invalid_credential");
    expect(simulationRegistryIssue(404, "PGRST205")).toBe("registry_missing");
    expect(simulationRegistryIssue(403)).toBe("registry_denied");
    expect(simulationRegistryIssue(0)).toBe("unreachable");
  });
});

describe("Simulation cleanup evidence", () => {
  const environment: EnvironmentRow = {
    id: "qa-a", control_org_id: "operator", test_org_id: "test-only", label: "QA A",
    kind: "primary", owner_user_id: null, branch_id: null, accounts: [], seed: {}, status: "active",
  };
  function registry(wrote: boolean, finalStatus: string | null) {
    return {
      from: () => ({
        update: () => ({ eq: () => ({ select: () => ({
          maybeSingle: async () => ({ data: wrote ? { id: environment.id } : null, error: null }),
        }) }) }),
        select: () => ({ in: async () => ({
          data: finalStatus ? [{ id: environment.id, status: finalStatus, accounts: [] }] : null,
          error: finalStatus ? null : new Error("Offline"),
        }) }),
      }),
    } as unknown as Parameters<typeof cleanEnvironment>[0];
  }

  it("counts cleanup only after the registry saves and verifies it", async () => {
    await expect(cleanEnvironment(registry(true, "purged"), [environment]))
      .resolves.toMatchObject({ removed: 1, verified: true });
    await expect(cleanEnvironment(registry(false, "active"), [environment]))
      .resolves.toMatchObject({ removed: 0, verified: false });
  });

  it("surfaces a failed verification read instead of claiming success", async () => {
    await expect(cleanEnvironment(registry(true, null), [environment]))
      .resolves.toMatchObject({ verified: false });
  });
});

describe("Simulation run evidence and isolation", () => {
  it("saves completed checks immediately and leaves unsaved checks out of the totals", async () => {
    const save = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("checkpoint unavailable"));
    const recorder = new Recorder(save);
    await recorder.run("Permission matrix", 14, "first", "First role check", async () => {});
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ caseKey: "first", status: "pass" }));
    await expect(recorder.run("Permission matrix", 14, "second", "Second role check", async () => {}))
      .rejects.toThrow("checkpoint unavailable");
    expect(recorder.cases.map((entry) => entry.caseKey)).toEqual(["first"]);
    expect(recorder.totals().tests).toBe(1);
  });
  it("resumes a partial QA pair without creating another primary workspace", async () => {
    const primary: EnvironmentRow = {
      id: "qa-a", control_org_id: "operator", test_org_id: "test-a", label: "QA A",
      kind: "primary", owner_user_id: "owner-a", branch_id: "branch-a", accounts: [],
      seed: { fixtureRevision: SIMULATION_FIXTURE_REVISION }, status: "active",
    };
    const secondary = { ...primary, id: "qa-b", test_org_id: "test-b", kind: "secondary" };
    const insert = vi.fn(() => ({ select: () => ({ single: async () => ({ data: secondary, error: null }) }) }));
    const legacy = { ...primary, id: "retained", test_org_id: "old-test-b", kind: "secondary", seed: {} };
    expect(currentSimulationEnvironments([primary, legacy], "operator")).toEqual([primary]);
    const active = { eq: vi.fn().mockReturnThis(), order: async () => ({ data: [legacy, primary], error: null }) };
    const admin = { from: () => ({ select: () => active, insert }) };
    provisionEnvironment.mockResolvedValue({ orgId: "test-b", kind: "secondary", accounts: [], seed: {} });
    await expect(createEnvironment(admin as unknown as Parameters<typeof createEnvironment>[0], "operator", "admin"))
      .resolves.toEqual({ primary, secondary });
    expect(active.eq).toHaveBeenCalledWith("control_org_id", "operator");
    expect(provisionEnvironment).toHaveBeenCalledTimes(1);
    expect(provisionEnvironment).toHaveBeenCalledWith(admin, expect.objectContaining({ kind: "secondary" }));
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      test_org_id: "test-b", control_org_id: "operator", seed: { fixtureRevision: SIMULATION_FIXTURE_REVISION },
    }));
  });

  it("releases the Run button for a stale heartbeat and preserves the deadline for a fresh run", () => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    const run = { status: "running", started_at: "2026-12-03T11:00:00Z" };
    expect(simulationRunIsActive(run, now)).toBe(false);
    expect(simulationRunIsActive({ ...run, heartbeat_at: "2026-12-03T11:55:00Z" }, now)).toBe(true);
    expect(simulationRunIsActive({ ...run, status: "interrupted" }, now)).toBe(false);
  });
  it("does not certify an empty or partially skipped run", () => {
    const totals = { tests: 2, passed: 2, warnings: 0, failed: 0, critical: 0, skipped: 0 };
    expect(simulationRunStatus(totals)).toBe("passed");
    expect(simulationRunStatus({ ...totals, passed: 1, skipped: 1 })).toBe("warning");
    expect(simulationRunStatus({ ...totals, tests: 0, passed: 0 })).toBe("warning");
  });

  it("rejects a test pair pointing at the live workspace before any database call", async () => {
    const admin = { from: vi.fn(), rpc: vi.fn() };
    const primary: EnvironmentRow = {
      id: "qa-a", control_org_id: "live", test_org_id: "live", label: "QA A",
      kind: "primary", owner_user_id: "owner", branch_id: "branch", accounts: [], seed: {}, status: "active",
    };
    await expect(runFullSystemTest(admin as unknown as Parameters<typeof runFullSystemTest>[0], {
      controlOrg: "live", createdBy: "owner", primary,
      secondary: { ...primary, kind: "secondary", id: "qa-b", test_org_id: "test-b" },
    })).rejects.toThrow(/distinct, active test workspaces/);
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(admin.from).not.toHaveBeenCalled();
  });

  it("refuses an older QA fixture before writing any run data", async () => {
    const admin = { from: vi.fn() };
    const primary: EnvironmentRow = {
      id: "qa-a", control_org_id: "operator", test_org_id: "test-a", label: "QA A",
      kind: "primary", owner_user_id: "owner-a", branch_id: "branch-a", accounts: [], seed: {}, status: "active",
    };
    await expect(runFullSystemTest(admin as unknown as Parameters<typeof runFullSystemTest>[0], {
      controlOrg: "operator", createdBy: "admin", primary,
      secondary: { ...primary, kind: "secondary", id: "qa-b", test_org_id: "test-b" },
    })).rejects.toThrow(/Create the updated test environment/);
    expect(admin.from).not.toHaveBeenCalled();
  });

  it.each(["ready", "reset refused", "interrupted"])("checks Simulation setup and progress before starting cases (%s)", async (scenario) => {
    const primary: EnvironmentRow = {
      id: "qa-a", control_org_id: "operator", test_org_id: "test-a", label: "QA A",
      kind: "primary", owner_user_id: "owner-a", branch_id: "branch-a", accounts: [],
      seed: { fixtureRevision: SIMULATION_FIXTURE_REVISION }, status: "active",
    };
    const secondary: EnvironmentRow = {
      ...primary, id: "qa-b", test_org_id: "test-b", branch_id: "branch-b", kind: "secondary",
    };
    const runs = {
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: { id: "run-1" }, error: null }),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      abortSignal: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: scenario === "interrupted" ? null : { id: "run-1" }, error: null }),
    };
    const result = { data: [{ id: "test-room" }], error: null };
    const query = {
      update: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      abortSignal: vi.fn().mockResolvedValue(result),
    };
    const jobs = {
      ...query, eq: vi.fn(), in: vi.fn(), update: vi.fn(), abortSignal: vi.fn().mockResolvedValue({
        error: scenario === "reset refused" ? { message: "write refused" } : null,
      }),
    };
    jobs.eq.mockReturnValue(jobs);
    jobs.in.mockReturnValue(jobs);
    jobs.update.mockReturnValue(jobs);
    const admin = {
      from: vi.fn((table: string) => table === "neo_test_runs" ? runs : table === "housekeeping_jobs" ? jobs : query),
    };
    issueSessions.mockClear();
    runSuite.mockClear();
    const run = runFullSystemTest(admin as unknown as Parameters<typeof runFullSystemTest>[0], {
      controlOrg: "operator", createdBy: "admin", primary, secondary,
    });

    if (scenario === "reset refused") {
      await expect(run).rejects.toThrow("Simulation could not close leftover QA housekeeping jobs.");
      expect(issueSessions).not.toHaveBeenCalled();
      expect(runs.update).toHaveBeenCalledWith(expect.objectContaining({
        status: "failed", failure_detail: "Simulation could not close leftover QA housekeeping jobs.",
      }));
      expect(runSuite).not.toHaveBeenCalled();
    } else if (scenario === "interrupted") {
      await expect(run).rejects.toThrow("The Simulation run is no longer active. Stopped at Fixture suite.");
      expect(runSuite).not.toHaveBeenCalled();
      expect(runs.eq).toHaveBeenCalledWith("control_org_id", "operator");
      expect(runs.eq).toHaveBeenCalledWith("status", "running");
    } else {
      await expect(run).resolves.toMatchObject({ runId: "run-1" });
      expect(runSuite).toHaveBeenCalledTimes(1);
      expect(issueSessions).toHaveBeenCalledTimes(2);
      expect(jobs.eq.mock.calls).toEqual([["organization_id", "test-a"], ["organization_id", "test-b"]]);
    }
    expect(jobs.in).toHaveBeenCalledWith("status", expect.arrayContaining(["awaiting-inspection"]));
    expect(jobs.eq).not.toHaveBeenCalledWith("organization_id", "operator");
  });

  it("seeds the test dish through the approved recipe workflow", () => {
    const seed = readFileSync("src/lib/simulation/environment.server.ts", "utf8");
    expect(seed).toMatch(/name: "TEST Restaurant Menu",\s*service_type: "all-day",\s*status: "active"/);
    expect(seed).toContain('ownerClient.rpc("neo_recipe_sheet_save"');
    expect(seed).toContain('ownerClient.rpc("neo_recipe_activate"');
    expect(seed).not.toContain('one<{ id: string }>("recipes"');
  });
});
