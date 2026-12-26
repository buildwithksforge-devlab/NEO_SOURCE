import { supabase } from "@/integrations/supabase/client";
import { guardedRpc } from "@/lib/rpc-guard";
import { DISPLAY_ROUTES, stationDepartment, type DisplayStation } from "@/lib/production-displays";
import { startupReadSignal, withStartupDeadline } from "@/lib/startup-deadline";

export async function resolveStationAccountEntry(property?: string) {
  const result = await withStartupDeadline(guardedRpc<(DisplayStation & { branch_id: string; station_ids?: string[] }) | null>(
    supabase, "neo_station_login_destination", property ? { _branch: property } : {},
    undefined, undefined, startupReadSignal(undefined, 5_000),
  ), 6_000).catch(() => null);
  // An unavailable optional landing destination still allows normal sign-in.
  const data = result?.data;
  if (result?.error || !data?.id || !data.branch_id || (property && data.branch_id !== property)) return undefined;
  const department = stationDepartment(data);
  if (!department) return undefined;
  const stationIds = Array.isArray(data.station_ids) ? data.station_ids : [data.id];
  return `${DISPLAY_ROUTES[department]}?${new URLSearchParams({
    property: data.branch_id, station: data.id,
    ...(stationIds.length > 1 ? { stations: stationIds.join(",") } : {}),
  })}`;
}
