/**
 * NEØ System Test — authenticated entry points.
 *
 * Only a workspace administrator may create a test environment, start a run or
 * clear one down. Everything privileged happens on the server, inside the
 * isolated QA workspaces; the caller's own workspace is only ever the owner of
 * the run record.
 */
import { createServerFn } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  SIMULATION_BRIDGE_CONTRACT,
  SIMULATION_BRIDGE_HEADER,
  SIMULATION_FIXTURE_REFRESH,
  SIMULATION_FIXTURE_HEADER,
  SIMULATION_FIXTURE_REVISION,
  assertSimulationWorkspace,
  simulationConfigurationIssue,
  simulationConnectionActions,
  simulationRegistryIssue,
} from "./simulation/connection-status";

type Ctx = { supabase: unknown; userId: string };

async function recoverInterruptedRuns(context: Ctx) {
  // The recovery RPC is scoped to the caller's workspace and requires their
  // administrator session. The server database credential has no staff scope.
  const { error } = await (context.supabase as SupabaseClient)
    .rpc("neo_simulation_recover_interrupted");
  if (error) throw new Error("Interrupted Simulation runs could not be checked. Retry after verifying the Simulation database.");
}

function validateSimulationWorkspace(input: { workspaceId?: string } | undefined) {
  const workspaceId = input?.workspaceId;
  if (workspaceId != null && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(workspaceId)) {
    throw new Error("The selected Simulation workspace is invalid. Reload Simulation Centre.");
  }
  return { workspaceId };
}

async function adminTenant(context: Ctx, expectedWorkspace?: string) {
  const client = context.supabase as {
    rpc: (fn: string) => Promise<{ data: unknown; error: unknown }>;
  };
  const [workspace, authority] = await Promise.all([
    client.rpc("current_org_id"),
    client.rpc("is_org_admin"),
  ]);
  if (workspace.error || typeof workspace.data !== "string" || !workspace.data)
    throw new Error("The active workspace could not be verified.");
  if (authority.error || authority.data !== true)
    throw new Error("Only a workspace administrator can use the Simulation Centre.");
  assertSimulationWorkspace(workspace.data, expectedWorkspace);
  return workspace.data;
}

async function admin() {
  const issue = simulationConfigurationIssue(process.env);
  if (issue) throw new Error(simulationConnectionActions[issue]);
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

export const checkSimulationService = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await adminTenant(context as unknown as Ctx);
    const checkedAt = new Date().toISOString();
    const configurationIssue = simulationConfigurationIssue(process.env);
    if (configurationIssue) return { available: false, issue: configurationIssue, checkedAt };
    try {
      const { error, status } = await (await admin()).from("neo_test_environments").select("id", { head: true }).limit(0);
      if (!error) {
        setResponseHeader(SIMULATION_BRIDGE_HEADER, SIMULATION_BRIDGE_CONTRACT);
        setResponseHeader(SIMULATION_FIXTURE_HEADER, SIMULATION_FIXTURE_REVISION);
      }
      return {
        available: !error, issue: error ? simulationRegistryIssue(status, error.code) : null, checkedAt,
        fixtureRevision: !error ? SIMULATION_FIXTURE_REVISION : null,
      };
    } catch {
      return { available: false, issue: "unreachable" as const, checkedAt };
    }
  });

/** Creates the two isolated QA workspaces with their temporary staff accounts. */
export const createTestEnvironment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(validateSimulationWorkspace)
  .handler(async ({ context, data }) => {
    const org = await adminTenant(context as unknown as Ctx, data.workspaceId);
    const runner = await import("./simulation/runner.server");
    const created = await runner.createEnvironment(await admin(), org, (context as unknown as Ctx).userId);
    return {
      primary: { id: created.primary.id, label: created.primary.label, accounts: created.primary.accounts.length },
      secondary: { id: created.secondary.id, label: created.secondary.label, accounts: created.secondary.accounts.length },
    };
  });

/** Runs every suite against the active QA environments. */
export const runSystemTest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(validateSimulationWorkspace)
  .handler(async ({ context, data: input }) => {
    const org = await adminTenant(context as unknown as Ctx, input.workspaceId);
    const supabaseAdmin = await admin();
    await recoverInterruptedRuns(context as unknown as Ctx);
    const runner = await import("./simulation/runner.server");
    const { data: activeRuns, error: activeRunError } = await supabaseAdmin
      .from("neo_test_runs").select("run_ref")
      .eq("control_org_id", org).eq("status", "running").limit(1);
    if (activeRunError || !activeRuns) throw new Error("The active Simulation runs could not be checked.");
    if (activeRuns.length > 0)
      throw new Error("A Simulation run is still active for this workspace. Check Run history for its saved results.");

    const { data, error } = await supabaseAdmin
      .from("neo_test_environments")
      .select("*")
      .eq("control_org_id", org)
      .eq("status", "active")
      .order("created_at", { ascending: false });
    if (error) throw new Error("Simulation could not read the test registry. Check the server database connection in Simulation Centre.");
    const rows = runner.currentSimulationEnvironments(
      (data ?? []) as unknown as Parameters<typeof runner.currentSimulationEnvironments>[0], org,
    );
    const primary = rows.find((r) => r.kind === "primary");
    const secondary = rows.find((r) => r.kind === "secondary");
    if (!primary || !secondary)
      throw new Error(SIMULATION_FIXTURE_REFRESH);

    const result = await runner.runFullSystemTest(supabaseAdmin, {
      controlOrg: org,
      createdBy: (context as unknown as Ctx).userId,
      primary,
      secondary,
    });
    return { runId: result.runId, runRef: result.runRef, status: result.status, totals: result.totals };
  });

/** Removes the QA workspaces and their temporary accounts. */
export const cleanTestEnvironment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(validateSimulationWorkspace)
  .handler(async ({ context, data: input }) => {
    const org = await adminTenant(context as unknown as Ctx, input.workspaceId);
    const supabaseAdmin = await admin();
    await recoverInterruptedRuns(context as unknown as Ctx);
    const activeRun = await supabaseAdmin.from("neo_test_runs").select("id")
      .eq("control_org_id", org).eq("status", "running").limit(1);
    if (activeRun.error || activeRun.data?.length !== 0) {
      throw new Error("Test environments cannot be removed while a run is active or its status is unavailable.");
    }
    const runner = await import("./simulation/runner.server");
    const { data, error } = await supabaseAdmin
      .from("neo_test_environments")
      .select("*")
      .eq("control_org_id", org)
      .in("status", ["active", "cleanup_failed"]);
    if (error) throw new Error("Simulation could not load environments to clean. Recheck the connection before retrying.");
    if (!data?.length) throw new Error("No test environments were found to clean.");
    const result = await runner.cleanEnvironment(supabaseAdmin, (data ?? []) as never);
    return result;
  });
