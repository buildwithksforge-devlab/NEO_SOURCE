import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { guardedRpc } from "@/lib/rpc-guard";
import { requiresStation } from "@/lib/assignment-chain";
import { useScopedDepartments, useScopedStations } from "@/lib/scoped-options";
import { defaultReportingManager, type ReportingManagerCandidate } from "@/lib/reporting-manager-default";
import {
  departmentsForBranch,
  rolesForDepartment,
  type CatalogueScope,
  type ScopedDepartment,
  type ScopedRole,
} from "@/lib/role-scoping";

type SavedDuty = {
  id: string;
  role_id: string;
  branch_id: string;
  department_id: string;
  role: string;
  property: string;
  department: string;
  station_ids: string[];
  station_names: string[];
  job_title: string | null;
  employment_status: string;
  duty_status: string;
  reporting_manager_id: string | null;
  reporting_manager: string | null;
};

const EMPLOYMENT_TYPES = {
  "full-time": "Full time",
  "part-time": "Part time",
  casual: "Casual",
  contract: "Contract",
} as const;

type DutyManagerCandidate = ReportingManagerCandidate & { full_name: string; role_name: string };

export function AdditionalStaffDuties({
  userId, roles, roleScopes, branches, departments,
}: {
  userId: string;
  roles: ScopedRole[];
  roleScopes: CatalogueScope[];
  branches: { id: string; name: string; active?: boolean }[];
  departments: ScopedDepartment[];
}) {
  const [open, setOpen] = useState(false);
  const [branch, setBranch] = useState("");
  const [department, setDepartment] = useState("");
  const [role, setRole] = useState("");
  const [stationIds, setStationIds] = useState<string[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [employment, setEmployment] = useState("full-time");
  const [status, setStatus] = useState("available");
  const [manager, setManager] = useState("");
  const scopedDepartments = useScopedDepartments(branch || null, open && Boolean(branch));
  const stations = useScopedStations(department || null, branch || null, open && Boolean(branch && department));
  const stationOptions = (stations.data ?? []).filter((station) =>
    station.branch_id === branch && station.department_id === department,
  );
  const departmentOptions = departmentsForBranch(scopedDepartments.data ?? [], branch);
  const options = rolesForDepartment(roles, [...departments, ...departmentOptions], department || null, roleScopes)
    .filter((item) => item.active !== false && ["active", "custom"].includes(item.role_status ?? "active"));
  const roleKey = options.find((option) => option.id === role)?.normalized_role_key;
  const stationRequired = Boolean(roleKey && requiresStation([roleKey]));
  const reporting = useQuery({
    queryKey: ["staff-duty-reporting", userId, branch, department, role, stationIds],
    enabled: open && Boolean(branch && department && role),
    retry: false,
    queryFn: async () => {
      const choices = await Promise.all((stationIds.length ? stationIds : [null]).map(async (station) => {
        const { data, error } = await guardedRpc<DutyManagerCandidate[]>(
          supabase, "neo_reporting_candidates",
          { _user: userId, _branch: branch, _department: department, _station: station, _role_ids: [role] },
        );
        if (error) throw new Error(error.message);
        return data ?? [];
      }));
      const [first = [], ...rest] = choices;
      return first.filter((candidate) => rest.every((list) =>
        list.some((item) => item.profile_id === candidate.profile_id)));
    },
  });
  const suggestedManager = defaultReportingManager(reporting.data ?? [], branch, department);
  const managerChoice = manager || suggestedManager;
  const reportingManagerId = managerChoice === "none" ? null : managerChoice || null;

  const duties = useQuery({
    queryKey: ["staff-duty-records", userId],
    enabled: open,
    retry: false,
    queryFn: async () => {
      const { data, error } = await guardedRpc<SavedDuty[]>(supabase, "neo_staff_duties_list", { _user: userId });
      if (error) throw new Error(error.message);
      return data;
    },
  });
  const change = useMutation({
    mutationFn: async (dutyToRemove: string | null) => {
      const { data, error } = dutyToRemove
        ? await guardedRpc<boolean>(supabase, "neo_staff_duty_remove", { _user: userId, _duty: dutyToRemove })
        : await guardedRpc<string>(supabase, "neo_staff_duty_save_details", {
          _user: userId, _role: role, _branch: branch, _department: department, _stations: stationIds,
          _details: { id: editing, job_title: title, employment_status: employment, duty_status: status,
            reporting_manager_id: reportingManagerId },
        });
      if (error) throw new Error(error.message);
      if (!data) throw new Error("The duty could not be changed. Refresh the duty list and try again.");
    },
    onSuccess: async (_result, dutyToRemove) => {
      if (!dutyToRemove) {
        setRole("");
        setStationIds([]);
        resetDetails();
      }
      await duties.refetch();
    },
  });

  function resetDetails() {
    setEditing(null);
    setTitle("");
    setEmployment("full-time");
    setStatus("available");
    setManager("");
  }

  function editDuty(duty: SavedDuty) {
    setEditing(duty.id);
    setBranch(duty.branch_id);
    setDepartment(duty.department_id);
    setRole(duty.role_id);
    setStationIds(duty.station_ids);
    setTitle(duty.job_title ?? "");
    setEmployment(duty.employment_status);
    setStatus(duty.duty_status);
    setManager(duty.reporting_manager_id ?? "none");
  }

  if (!open) return <Button type="button" variant="outline" onClick={() => setOpen(true)}>Set up additional duties</Button>;

  return (
    <section className="space-y-3 rounded-lg border p-3" aria-label="Additional duties">
      <h3 className="text-sm font-medium">Additional duties</h3>
      <p className="text-xs text-muted-foreground">Saved duties record the role, property, department and stations. Staff sign-in still uses the main assignment; per-device duty switching is not enabled yet.</p>
      {duties.isPending ? <p role="status" className="text-sm">Loading duties…</p> : null}
      {duties.isError ? <p role="alert" className="text-sm text-destructive">{duties.error.message}</p> : null}
      {duties.data?.length ? (
        <ul className="space-y-2 text-sm">
          {duties.data.map((duty) => (
            <li className="flex items-center justify-between gap-2" key={duty.id}>
              <span>
                <span className="block">{[duty.job_title || duty.role, duty.property, duty.department, ...duty.station_names].join(" · ")}</span>
                <span className="text-xs text-muted-foreground">
                  {EMPLOYMENT_TYPES[duty.employment_status as keyof typeof EMPLOYMENT_TYPES]}
                  {duty.reporting_manager ? ` · Reports to ${duty.reporting_manager}` : ""}
                  {duty.duty_status === "paused" ? " · Paused" : ""}
                </span>
              </span>
              <div className="flex gap-2">
                <Button type="button" size="sm" variant="outline" disabled={change.isPending}
                  aria-label={`Edit ${duty.role} duty at ${duty.property}`} onClick={() => editDuty(duty)}>Edit</Button>
                <Button type="button" size="sm" variant="outline" disabled={change.isPending}
                  aria-label={`Remove ${duty.role} duty at ${duty.property}`} onClick={() => change.mutate(duty.id)}>Remove</Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {duties.isSuccess ? (
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); change.mutate(null); }}>
          <div className="grid gap-2 sm:grid-cols-3">
            <label className="min-w-0 text-xs">Duty property
              <select className="block min-h-10 w-full rounded border bg-background px-2 text-sm" value={branch}
                onChange={(event) => { setBranch(event.target.value); setDepartment(""); setRole(""); setStationIds([]); setManager(""); }}>
                <option value="">Select</option>
                {branches.filter((property) => property.active !== false).map((property) =>
                  <option key={property.id} value={property.id}>{property.name}</option>)}
              </select>
            </label>
            <label className="min-w-0 text-xs">Duty department
              <select className="block min-h-10 w-full rounded border bg-background px-2 text-sm" value={department}
                disabled={!branch || !scopedDepartments.isSuccess}
                onChange={(event) => { setDepartment(event.target.value); setRole(""); setStationIds([]); setManager(""); }}>
                <option value="">Select</option>
                {departmentOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label className="min-w-0 text-xs">Duty role
              <select className="block min-h-10 w-full rounded border bg-background px-2 text-sm" value={role}
                disabled={!department} onChange={(event) => { setRole(event.target.value); setManager(""); }}>
                <option value="">Select</option>
                {options.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
          </div>
          {branch && scopedDepartments.isError ? <p role="alert" className="text-xs text-destructive">Departments could not be loaded.</p> : null}
          {stationOptions.length ? <fieldset className="space-y-1 text-sm">
            <legend className="text-xs">Duty stations</legend>
            {stationOptions.map((station) => <label key={station.id} className="flex items-center gap-2">
              <input type="checkbox" checked={stationIds.includes(station.id)} onChange={(event) => {
                const selected = event.target.checked;
                setStationIds((ids) => selected ? [...ids, station.id] : ids.filter((id) => id !== station.id));
                setManager("");
              }} />
              {station.name}
            </label>)}
          </fieldset> : null}
          {stationRequired && !stationIds.length ? <p className="text-xs text-muted-foreground">This role requires a station.</p> : null}
          {department && stations.isError ? <p role="alert" className="text-xs text-destructive">Stations could not be loaded.</p> : null}
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="text-xs">Duty job title
              <input className="block min-h-10 w-full rounded border bg-background px-2 text-sm"
                value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)}
                placeholder={options.find((item) => item.id === role)?.name ?? "Job title"} />
            </label>
            <label className="text-xs">Duty employment type
              <select className="block min-h-10 w-full rounded border bg-background px-2 text-sm"
                value={employment} onChange={(event) => setEmployment(event.target.value)}>
                {Object.entries(EMPLOYMENT_TYPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label className="text-xs">Duty reports to
              <select className="block min-h-10 w-full rounded border bg-background px-2 text-sm"
                disabled={!role || reporting.isPending}
                value={managerChoice} onChange={(event) => setManager(event.target.value)}>
                <option value="">Choose a reporting manager</option>
                <option value="none">No reporting manager</option>
                {(reporting.data ?? []).map((item) => <option key={item.profile_id} value={item.profile_id}>
                  {item.full_name} · {item.role_name}
                </option>)}
              </select>
            </label>
            <label className="text-xs">Duty status
              <select className="block min-h-10 w-full rounded border bg-background px-2 text-sm"
                value={status} onChange={(event) => setStatus(event.target.value)}>
                <option value="available">Available</option>
                <option value="paused">Paused</option>
              </select>
            </label>
          </div>
          {role && reporting.isError ? <p role="alert" className="text-xs text-destructive">Reporting managers could not be loaded.</p> : null}
          <Button type="submit" size="sm"
            disabled={change.isPending || !role || reporting.isPending ||
              (reporting.isError && managerChoice !== "none") || (stationRequired && !stationIds.length)}>Save duty</Button>
          {editing ? <Button type="button" size="sm" variant="ghost" onClick={() => {
            setRole(""); setStationIds([]); resetDetails();
          }}>Cancel duty edit</Button> : null}
        </form>
      ) : null}
      {change.isError ? <p role="alert" className="text-sm text-destructive">{change.error.message}</p> : null}
    </section>
  );
}
