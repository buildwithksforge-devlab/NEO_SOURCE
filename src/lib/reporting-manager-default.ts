export type ReportingManagerCandidate = {
  profile_id: string;
  role_key?: string | null;
  branch_id?: string | null;
  department_id?: string | null;
};

export function defaultReportingManager(
  candidates: readonly ReportingManagerCandidate[],
  branchId: string | null,
  departmentId: string | null,
): string {
  if (!branchId) return "";
  const departmentManagers = candidates.filter((candidate) =>
    candidate.branch_id === branchId && departmentId && candidate.department_id === departmentId &&
    candidate.role_key !== "operations-manager" && candidate.role_key !== "owner",
  );
  if (departmentManagers.length > 0) {
    return departmentManagers.length === 1 ? departmentManagers[0]!.profile_id : "";
  }

  const operationsManagers = candidates.filter((candidate) =>
    candidate.role_key === "operations-manager" &&
    (candidate.branch_id === branchId || candidate.branch_id === null),
  );
  const atProperty = operationsManagers.filter((candidate) => candidate.branch_id === branchId);
  const eligible = atProperty.length > 0 ? atProperty : operationsManagers;
  return eligible.length === 1 ? eligible[0]!.profile_id : "";
}
