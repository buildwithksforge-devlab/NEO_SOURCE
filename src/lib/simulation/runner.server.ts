/**
 * NEØ System Test — run orchestration (server only).
 *
 * A run belongs to the workspace that started it, but every record it creates
 * lives inside the isolated QA workspaces. The run persists its cases as it
 * goes, so a failure part-way through still leaves a readable report.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { Recorder } from "./harness.server";
import { SUITES, type SuiteContext } from "./suites.server";
import { issueSessions, provisionEnvironment, purgeEnvironment, type TestAccount, type TestEnvironment } from "./environment.server";
import { SIMULATION_FIXTURE_REFRESH, SIMULATION_FIXTURE_REVISION } from "./connection-status";

type Admin = SupabaseClient;

class SimulationCheckpointError extends Error {}

export type EnvironmentRow = {
  id: string;
  control_org_id: string;
  test_org_id: string | null;
  label: string;
  kind: string;
  owner_user_id: string | null;
  branch_id: string | null;
  accounts: TestAccount[];
  seed: Record<string, string>;
  status: string;
};

export function currentSimulationEnvironments(rows: EnvironmentRow[], controlOrg: string) {
  return rows.filter((row) =>
    row.status === "active" && row.control_org_id === controlOrg &&
    row.test_org_id && row.test_org_id !== controlOrg && row.branch_id && row.owner_user_id &&
    row.seed?.["fixtureRevision"] === SIMULATION_FIXTURE_REVISION);
}

/**
 * Invented house names for QA workspaces only. Two distinct names are drawn per
 * environment pair so no two test workspaces ever read the same in the list.
 * These are fictional QA labels, never live customer names.
 */
const TEST_HOUSE_NAMES = [
  "Kigio Sands Retreat",
  "Marara Heights Lodge",
  "Olkaria Bay Residence",
  "Chania Vale Hotel",
  "Suswa Ridge Suites",
  "Nyali Dune Resort",
  "Tsavo Lantern Inn",
  "Elgon Mist Manor",
  "Rusinga Reef Hotel",
  "Amboseli Fig Lodge",
  "Kerio Terrace Hotel",
  "Lamu Coral House",
];

function pickTestHouseNames(): [string, string] {
  const pool = [...TEST_HOUSE_NAMES];
  const first = pool.splice(Math.floor(Math.random() * pool.length), 1)[0]!;
  const second = pool.splice(Math.floor(Math.random() * pool.length), 1)[0]!;
  return [first, second];
}

function shortRef() {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(2, 12);
  return `${stamp}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
}

/** Creates the two isolated QA workspaces (Hotel A and Hotel B). */
export async function createEnvironment(
  admin: Admin,
  controlOrg: string,
  createdBy: string,
): Promise<{ primary: EnvironmentRow; secondary: EnvironmentRow }> {
  const { data: existing, error: readError } = await admin
    .from("neo_test_environments")
    .select("*")
    .eq("control_org_id", controlOrg)
    .eq("status", "active")
    .order("created_at", { ascending: false });
  if (readError) throw new Error(`The test registry could not be read: ${readError.message}`);
  const rows = currentSimulationEnvironments((existing ?? []) as EnvironmentRow[], controlOrg);
  const tag = crypto.randomUUID().slice(0, 6);
  const [primaryName, secondaryName] = pickTestHouseNames();

  async function createSlot(kind: "primary" | "secondary", name: string): Promise<EnvironmentRow> {
    const ready = rows.find((row) => row.kind === kind && row.test_org_id && row.test_org_id !== controlOrg);
    if (ready) return ready;
    const label = `NEØ QA — ${name} (TEST ${tag})`;
    const built = await provisionEnvironment(admin, { label, kind, tag: `${tag}-${kind}` });
    const { data, error } = await admin
      .from("neo_test_environments")
      .insert({
        control_org_id: controlOrg,
        test_org_id: built.orgId,
        label: built.label,
        kind: built.kind,
        owner_user_id: built.ownerUserId,
        branch_id: built.branchId,
        accounts: built.accounts,
        seed: { ...built.seed, fixtureRevision: SIMULATION_FIXTURE_REVISION },
        status: "active",
        created_by: createdBy,
      } as never)
      .select("*")
      .single();
    if (error) throw new Error(`The test environment could not be registered: ${error.message}`);
    return data as unknown as EnvironmentRow;
  }

  // A published request has a fixed runtime. Each slot registers as soon as
  // it finishes, so a retry can pick up a partially completed pair.
  const [primary, secondary] = await Promise.allSettled([
    createSlot("primary", primaryName),
    createSlot("secondary", secondaryName),
  ]);
  if (primary.status === "rejected") throw primary.reason;
  if (secondary.status === "rejected") throw secondary.reason;
  return { primary: primary.value, secondary: secondary.value };
}

function toEnvironment(row: EnvironmentRow): TestEnvironment {
  return {
    id: row.id,
    label: row.label,
    kind: row.kind,
    orgId: row.test_org_id!,
    branchId: row.branch_id!,
    ownerUserId: row.owner_user_id!,
    accounts: row.accounts ?? [],
    seed: row.seed ?? {},
  };
}

async function signInAll(admin: Admin, accounts: TestAccount[]) {
  // Credentials are minted for this run only and never stored anywhere.
  return issueSessions(admin, accounts);
}

/**
 * A test workspace is reused between runs. If an earlier run stopped part way
 * through, its guest can still be occupying the only test room, which makes
 * every later run fail on availability. This releases that leftover stay inside
 * the test workspace only — no live property is ever touched.
 */
async function releaseLeftoverTestStays(admin: Admin, orgId: string) {
  const resetReservations = await admin
    .from("reservations")
    .update({ status: "cancelled", room_id: null } as never)
    .eq("organization_id", orgId)
    .in("status", ["pending", "confirmed", "checked-in"])
    .abortSignal(AbortSignal.timeout(12_000));
  if (resetReservations.error) throw new Error("Simulation could not release leftover QA reservations.");

  const { data: testRooms, error: roomsError } = await admin.from("rooms").select("id")
    .eq("organization_id", orgId).abortSignal(AbortSignal.timeout(12_000));
  if (roomsError) throw new Error("Simulation could not read the QA rooms before resetting them.");

  const roomIds = ((testRooms ?? []) as { id: string }[]).map((r) => r.id);
  if (roomIds.length > 0) {
    const assignments = await admin
      .from("room_assignments")
      .update({ status: "released" } as never)
      .in("room_id", roomIds)
      .eq("status", "active")
      .abortSignal(AbortSignal.timeout(12_000));
    if (assignments.error) throw new Error("Simulation could not release leftover QA room assignments.");

    const holds = await admin
      .from("reservation_holds")
      .update({ status: "released" } as never)
      .in("room_id", roomIds)
      .eq("status", "active")
      .abortSignal(AbortSignal.timeout(12_000));
    if (holds.error) throw new Error("Simulation could not release leftover QA room holds.");
  }

  // Awaiting inspection is still an open job in the checkout guard.
  const jobs = await admin
    .from("housekeeping_jobs")
    .update({ status: "cancelled", notes: "Closed automatically before a new system test run." } as never)
    .eq("organization_id", orgId)
    .in("status", ["pending", "assigned", "in-progress", "awaiting-inspection", "rework"])
    .abortSignal(AbortSignal.timeout(12_000));
  if (jobs.error) throw new Error("Simulation could not close leftover QA housekeeping jobs.");

  const resetRooms = await admin
    .from("rooms")
    .update({
      occupancy_status: "vacant",
      room_condition: "vacant-clean",
      housekeeping_status: "clean",
    } as never)
    .eq("organization_id", orgId)
    .abortSignal(AbortSignal.timeout(12_000));
  if (resetRooms.error) throw new Error("Simulation could not reset the QA rooms.");
}



/** Runs every suite against the isolated environments and stores the report. */
export async function runFullSystemTest(
  admin: Admin,
  input: { controlOrg: string; createdBy: string; primary: EnvironmentRow; secondary: EnvironmentRow },
) {
  const { primary, secondary, controlOrg } = input;
  if (
    primary.kind !== "primary" || secondary.kind !== "secondary" ||
    [primary, secondary].some((row) => row.control_org_id !== controlOrg ||
      row.status !== "active" || !row.test_org_id || row.test_org_id === controlOrg || !row.branch_id) ||
    primary.test_org_id === secondary.test_org_id
  ) {
    throw new Error("Select two distinct, active test workspaces registered to this workspace.");
  }
  if (currentSimulationEnvironments([primary, secondary], controlOrg).length !== 2) {
    throw new Error(SIMULATION_FIXTURE_REFRESH);
  }
  const runRef = shortRef();
  const started = Date.now();

  const { data: runRow, error: runError } = await admin
    .from("neo_test_runs")
    .insert({
      control_org_id: input.controlOrg,
      run_ref: runRef,
      environment: "Simulation",
      status: "running",
      created_by: input.createdBy,
    } as never)
    .select("id")
    .abortSignal(AbortSignal.timeout(12_000))
    .single();
  if (runError || !runRow) throw new Error(`The run could not be started: ${runError?.message ?? "No run was saved."}`);
  const runId = (runRow as { id: string }).id;

  async function saveProgress(fields: Record<string, unknown>, step: string) {
    const { data, error } = await admin.from("neo_test_runs")
      .update({ ...fields, heartbeat_at: new Date().toISOString() } as never)
      .eq("id", runId).eq("control_org_id", controlOrg).eq("status", "running")
      .select("id").abortSignal(AbortSignal.timeout(12_000)).maybeSingle();
    if (error) throw new SimulationCheckpointError(`Could not save Simulation progress for ${step}: ${error.message}`);
    if (!data) throw new SimulationCheckpointError(`The Simulation run is no longer active. Stopped at ${step}.`);
  }

  const rec = new Recorder(async (result) => {
    const { error } = await admin.from("neo_test_results").insert({
      run_id: runId,
      control_org_id: controlOrg,
      suite: result.suite,
      suite_order: result.suiteOrder,
      case_key: result.caseKey,
      name: result.name,
      status: result.status,
      severity: result.severity,
      duration_ms: result.durationMs,
      assertions: result.assertions,
      evidence: result.evidence,
      detail: result.detail,
    } as never).abortSignal(AbortSignal.timeout(12_000));
    if (error) throw new SimulationCheckpointError(`Could not save ${result.caseKey}: ${error.message}`);
  });
  try {
    const a = toEnvironment(input.primary);
    const b = toEnvironment(input.secondary);
    await releaseLeftoverTestStays(admin, a.orgId);
    await releaseLeftoverTestStays(admin, b.orgId);
    const ctx: SuiteContext = {
      admin,
      runRef,
      a,
      b,
      clientsA: await signInAll(admin, a.accounts),
      clientsB: await signInAll(admin, b.accounts),
      rec,
      state: {},
    };

    for (const suite of SUITES) {
      await saveProgress({ current_suite: suite.name }, suite.name);
      try {
        await suite.run(ctx);
      } catch (error) {
        if (error instanceof SimulationCheckpointError) throw error;
        await rec.run(suite.name, 99, `${suite.key}.suite`, `${suite.name} suite`, async () => {
          throw error instanceof Error ? error : new Error(String(error));
        });
      }
      await saveProgress({ totals: rec.totals() }, suite.name);
    }

    const totals = rec.totals();
    const status = simulationRunStatus(totals);
    const { data: finished, error: finishError } = await admin.from("neo_test_runs")
      .update({ status, totals, current_suite: null, finished_at: new Date().toISOString(), duration_ms: Date.now() - started } as never)
      .eq("id", runId).eq("control_org_id", controlOrg).eq("status", "running")
      .select("id").abortSignal(AbortSignal.timeout(12_000)).maybeSingle();
    if (finishError || !finished) throw new Error("The final Simulation result could not be saved.");
    return { runId, runRef, status, totals, cases: rec.cases };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    await admin.from("neo_test_runs").update({
      status: "failed",
      totals: rec.totals(),
      current_suite: null,
      failure_detail: detail,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - started,
    } as never).eq("id", runId).eq("control_org_id", controlOrg).eq("status", "running").abortSignal(AbortSignal.timeout(12_000));
    throw error;
  }
}

export function simulationRunStatus(totals: ReturnType<Recorder["totals"]>) {
  if (totals.critical > 0) return "critical";
  if (totals.failed > 0) return "failed";
  if (totals.warnings > 0 || totals.skipped > 0 || totals.tests === 0) return "warning";
  return "passed";
}

/**
 * Removes the isolated QA workspaces and their temporary accounts, then proves
 * it. A workspace is only marked cleaned once verification shows nothing of it
 * remains — otherwise it keeps its old status and the exact reason is reported.
 */
export async function cleanEnvironment(admin: Admin, rows: EnvironmentRow[]) {
  const problems: string[] = [];
  const details: { label: string; cleaned: boolean; problems: string[] }[] = [];
  const removed = new Set<string>();

  for (const row of rows) {
    const result = await purgeEnvironment(admin, { orgId: row.test_org_id, accounts: row.accounts ?? [] });
    const accountsGone = result.accountsRemoved === (row.accounts ?? []).length;
    let cleaned = result.organisationRemoved && result.leftovers.length === 0 && accountsGone && result.problems.length === 0;
    if (!accountsGone) result.problems.push("Some temporary accounts could not be removed.");

    if (cleaned) {
      const { data, error } = await admin
        .from("neo_test_environments")
        .update({
          status: "purged",
          purged_at: new Date().toISOString(),
          test_org_id: null,
          accounts: [],
          cleanup_problems: [],
        } as never)
        .eq("id", row.id)
        .select("id")
        .maybeSingle();
      if (error || !data) {
        cleaned = false;
        result.problems.push("The registry did not confirm the cleanup status.");
      } else {
        removed.add(row.id);
      }
    } else {
      const { data, error } = await admin
        .from("neo_test_environments")
        .update({ status: "cleanup_failed", cleanup_problems: result.problems } as never)
        .eq("id", row.id)
        .select("id")
        .maybeSingle();
      if (error || !data) result.problems.push("The registry did not confirm the cleanup failure status.");
    }
    details.push({ label: row.label, cleaned, problems: result.problems });
    problems.push(...result.problems.map((p) => `${row.label}: ${p}`));
  }

  // Nothing may keep a credential once a run is over.
  const { data: leftoverSecrets, error: verificationError } = await admin
    .from("neo_test_environments")
    .select("id, accounts, status")
    .in("id", rows.map((r) => r.id));
  if (verificationError || leftoverSecrets?.length !== rows.length) {
    problems.push("The registry could not verify every cleanup record.");
  }
  for (const row of leftoverSecrets ?? []) {
    if (removed.has(row.id) && row.status !== "purged") {
      problems.push("A completed cleanup is missing its purged registry status.");
    }
    if (JSON.stringify(row.accounts ?? []).toLowerCase().includes("password")) {
      problems.push("A test environment record still holds credential material.");
    }
  }

  return { removed: removed.size, problems, details, verified: problems.length === 0 };
}
