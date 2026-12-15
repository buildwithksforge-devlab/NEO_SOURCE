/**
 * Simulation Centre — browser data access.
 *
 * Reads come straight from the test registry under the workspace's own row
 * level security; the privileged actions go through server functions.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth";
import { SIMULATION_WORKSPACE_CHANGED } from "@/lib/simulation/connection-status";
import {
  checkSimulationService,
  cleanTestEnvironment,
  createTestEnvironment,
  runSystemTest,
} from "@/lib/simulation.functions";

export type TestRun = {
  id: string;
  run_ref: string;
  environment: string;
  status: string;
  totals: {
    tests?: number;
    passed?: number;
    warnings?: number;
    failed?: number;
    critical?: number;
    skipped?: number;
  };
  started_at: string;
  heartbeat_at?: string | null;
  updated_at?: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  current_suite: string | null;
  failure_detail: string | null;
};

export type TestResult = {
  id: string;
  run_id: string;
  suite: string;
  suite_order: number;
  case_key: string;
  name: string;
  status: "pass" | "warn" | "fail" | "critical" | "skip";
  severity: string;
  duration_ms: number;
  assertions: { label: string; ok: boolean; expected?: unknown; actual?: unknown }[];
  evidence: Record<string, unknown>;
  detail: string | null;
};

export type TestEnvironmentRow = {
  id: string;
  label: string;
  kind: string;
  status: string;
  test_org_id: string | null;
  fixture_revision: string | null;
  created_at: string;
};

export function useTestEnvironments() {
  const { organizationId, user, phase } = useAuth();
  return useQuery({
    queryKey: ["simulation-environments", organizationId, user?.id],
    enabled: phase === "ready" && Boolean(organizationId && user?.id),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("neo_test_environments" as never)
        .select("id, label, kind, status, test_org_id, created_at, fixture_revision:seed->>fixtureRevision")
        .eq("control_org_id", organizationId!)
        .order("created_at", { ascending: false });
      if (error) throw new Error(error.message);
      return (data ?? []) as unknown as TestEnvironmentRow[];
    },
  });
}

export function useTestRunsHistory() {
  const { organizationId, user, phase } = useAuth();
  return useQuery({
    queryKey: ["simulation-runs", organizationId, user?.id],
    enabled: phase === "ready" && Boolean(organizationId && user?.id),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("neo_test_runs" as never)
        .select(
          "id, run_ref, environment, status, totals, started_at, heartbeat_at, updated_at, finished_at, duration_ms, current_suite, failure_detail",
        )
        .eq("control_org_id", organizationId!)
        .order("started_at", { ascending: false })
        .limit(30);
      if (error) throw new Error(error.message);
      return (data ?? []) as unknown as TestRun[];
    },
    refetchInterval: 10_000,
  });
}

export function useTestResults(runId: string | null) {
  return useQuery({
    queryKey: ["simulation-results", runId],
    enabled: Boolean(runId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("neo_test_results" as never)
        .select("*")
        .eq("run_id", runId!)
        .order("suite_order", { ascending: true })
        .order("created_at", { ascending: true });
      if (error) throw new Error(error.message);
      return (data ?? []) as unknown as TestResult[];
    },
    refetchInterval: 10_000,
  });
}

function simulationWorkspaceData(organizationId: string | null) {
  if (!organizationId) throw new Error("Select a workspace before using Simulation Centre.");
  return { workspaceId: organizationId };
}

function refreshSimulationWorkspace(error: unknown, refresh: () => Promise<void>) {
  if (error instanceof Error && error.message === SIMULATION_WORKSPACE_CHANGED) {
    void refresh().catch(() => {});
  }
}

export function useCreateTestEnvironment() {
  const client = useQueryClient();
  const { organizationId, refresh } = useAuth();
  const fn = useServerFn(createTestEnvironment);
  return useMutation({
    mutationFn: async () => fn({ data: simulationWorkspaceData(organizationId) }),
    onError: (error) => refreshSimulationWorkspace(error, refresh),
    // Provisioning can save one workspace before the second fails.
    onSettled: () => client.invalidateQueries({ queryKey: ["simulation-environments"] }),
  });
}

export function useSimulationServiceHealth() {
  const { organizationId, user, phase, isAdmin } = useAuth();
  const check = useServerFn(checkSimulationService);
  return useQuery({
    queryKey: ["simulation-service", organizationId, user?.id],
    enabled: phase === "ready" && isAdmin && Boolean(organizationId && user?.id),
    queryFn: () => check({}),
    retry: false,
    staleTime: 2 * 60 * 1000,
  });
}

export function useRunSystemTest() {
  const client = useQueryClient();
  const { organizationId, refresh } = useAuth();
  const fn = useServerFn(runSystemTest);
  return useMutation({
    mutationFn: async () => fn({ data: simulationWorkspaceData(organizationId) }),
    onError: (error) => refreshSimulationWorkspace(error, refresh),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["simulation-runs"] });
      void client.invalidateQueries({ queryKey: ["simulation-results"] });
    },
  });
}

export function useCleanTestEnvironment() {
  const client = useQueryClient();
  const { organizationId, refresh } = useAuth();
  const fn = useServerFn(cleanTestEnvironment);
  return useMutation({
    mutationFn: async () => fn({ data: simulationWorkspaceData(organizationId) }),
    onError: (error) => refreshSimulationWorkspace(error, refresh),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["simulation-environments"] });
      void client.invalidateQueries({ queryKey: ["simulation-runs"] });
    },
  });
}
