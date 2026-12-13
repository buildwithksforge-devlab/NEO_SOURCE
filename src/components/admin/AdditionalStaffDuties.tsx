import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { guardedRpc } from "@/lib/rpc-guard";
import { requiresStation } from "@/lib/assignment-chain";
import { useScopedDepartments, useScopedStations } from "@/lib/scoped-options";
import {
  departmentsForBranch,
  rolesForDepartment,
  type CatalogueScope,
  type ScopedDepartment,
  type ScopedRole,
} from "@/lib/role-scoping";

type SavedDuty = {
  id: string;
  role: string;
  property: string;
  department: string;
  station_names: string[];
};

export function AdditionalStaffDuties({
  userId, roles, roleScopes, branches, departments,
}: {
  userId: string;
  roles: ScopedRole[];
  roleScopes: CatalogueScope[];
  branches: { id: string; name: string }[];
  departments: ScopedDepartment[];
}) {
  const [open, setOpen] = useState(false);
  const [branch, setBranch] = useState("");
  const [department, setDepartment] = useState("");
  const [role, setRole] = useState("");
  const [stationIds, setStationIds] = useState<string[]>([]);
  const scopedDepartments = useScopedDepartments(branch || null, open && Boolean(branch));
  const stations = useScopedStations(department || null, branch || null, open && Boolean(branch && department));
  const stationOptions = (stations.data ?? []).filter((station) =>
    station.branch_id === branch && station.department_id === department,
  );
  const departmentOptions = departmentsForBranch(scopedDepartments.data ?? [], branch);
  const options = rolesForDepartment(roles, [...departments, ...departmentOptions], department || null, roleScopes);
  const roleKey = options.find((option) => option.id === role)?.normalized_role_key;
  const stationRequired = Boolean(roleKey && requiresStation([roleKey]));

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
        : await guardedRpc<string>(supabase, "neo_staff_duty_save", {
          _user: userId, _role: role, _branch: branch, _department: department, _stations: stationIds,
        });
      if (error) throw new Error(error.message);
      if (!data) throw new Error("The duty could not be changed. Refresh the duty list and try again.");
    },
    onSuccess: async (_result, dutyToRemove) => {
      if (!dutyToRemove) {
        setRole("");
        setStationIds([]);
      }
      await duties.refetch();
    },
  });

  if (!open) return <Button type="button" variant="outline" onClick={() => setOpen(true)}>Set up additional duties</Button>;

  return (
    <section className="space-y-3 rounded-lg border p-3" aria-label="Additional duties">
      <h3 className="text-sm font-medium">Additional duties</h3>
      <p className="text-xs text-muted-foreground">Saved duties are pending activation. Staff access is determined by the main assignment.</p>
      {duties.isPending ? <p role="status" className="text-sm">Loading duties…</p> : null}
      {duties.isError ? <p role="alert" className="text-sm text-destructive">{duties.error.message}</p> : null}
      {duties.data?.length ? (
        <ul className="space-y-2 text-sm">
          {duties.data.map((duty) => (
            <li className="flex items-center justify-between gap-2" key={duty.id}>
              <span>{[duty.role, duty.property, duty.department, ...duty.station_names].join(" · ")}</span>
              <Button type="button" size="sm" variant="outline" disabled={change.isPending}
                aria-label={`Remove ${duty.role} duty at ${duty.property}`} onClick={() => change.mutate(duty.id)}>Remove</Button>
            </li>
          ))}
        </ul>
      ) : null}
      {duties.isSuccess ? (
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); change.mutate(null); }}>
          <div className="grid gap-2 sm:grid-cols-3">
            <label className="min-w-0 text-xs">Duty property
              <select className="block min-h-10 w-full rounded border bg-background px-2 text-sm" value={branch}
                onChange={(event) => { setBranch(event.target.value); setDepartment(""); setRole(""); setStationIds([]); }}>
                <option value="">Select</option>
                {branches.map((property) => <option key={property.id} value={property.id}>{property.name}</option>)}
              </select>
            </label>
            <label className="min-w-0 text-xs">Duty department
              <select className="block min-h-10 w-full rounded border bg-background px-2 text-sm" value={department}
                disabled={!branch || !scopedDepartments.isSuccess}
                onChange={(event) => { setDepartment(event.target.value); setRole(""); setStationIds([]); }}>
                <option value="">Select</option>
                {departmentOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label className="min-w-0 text-xs">Duty role
              <select className="block min-h-10 w-full rounded border bg-background px-2 text-sm" value={role}
                disabled={!department} onChange={(event) => setRole(event.target.value)}>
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
              }} />
              {station.name}
            </label>)}
          </fieldset> : null}
          {stationRequired && !stationIds.length ? <p className="text-xs text-muted-foreground">This role requires a station.</p> : null}
          {department && stations.isError ? <p role="alert" className="text-xs text-destructive">Stations could not be loaded.</p> : null}
          <Button type="submit" size="sm"
            disabled={change.isPending || !role || (stationRequired && !stationIds.length)}>Save duty</Button>
        </form>
      ) : null}
      {change.isError ? <p role="alert" className="text-sm text-destructive">{change.error.message}</p> : null}
    </section>
  );
}
