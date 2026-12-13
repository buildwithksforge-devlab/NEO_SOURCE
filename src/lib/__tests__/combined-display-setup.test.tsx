// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StationAccountSetup } from "@/components/auth/StationAccountSetup";

const rpc = vi.hoisted(() => vi.fn(async (_client: unknown, name: string, args?: Record<string, unknown>) => {
  if (name === "neo_device_admin_allowed") return {data:true,error:null};
  if (["neo_station_group_login_admin", "neo_station_display_pin_admin"].includes(name) && !args?.["_user"]) {
    return {data:[{id:"worker",name:"Assigned staff",email:null,opens_station:false,display_pin_set:false,entry_station_id:"coffee"}],error:null};
  }
  return {data:{ok:true},error:null};
}));
vi.mock("@/lib/rpc-guard", () => ({guardedRpc:rpc}));
vi.mock("@/integrations/supabase/client", () => ({supabase:{}}));
vi.mock("@/lib/auth", () => ({useAuth:()=>({user:{id:"admin"},organizationId:"org"})}));
vi.mock("@/lib/branches", () => ({useBranchScope:()=>({
  activeBranch:{id:"property",active:true},branches:[{id:"property",active:true,name:"Hotel"}],setActiveBranchId:vi.fn(),
})}));
vi.mock("@/lib/kitchen-tickets", () => ({useScopedStations:()=>({
  stations:[{id:"bar",name:"Main Bar",station_type:"bar"},{id:"coffee",name:"Coffee",station_type:"coffee"}],
  isLoading:false,error:null,
})}));
vi.mock("@tanstack/react-router", () => ({Link:({children}: {children:React.ReactNode})=><span>{children}</span>}));
afterEach(()=>{cleanup();rpc.mockClear();});

it("selects combined stations, saves the assigned account, and returns to a single display",async()=>{
  const cache=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
  render(<QueryClientProvider client={cache}><StationAccountSetup /></QueryClientProvider>);
  fireEvent.click(await screen.findByRole("checkbox",{name:"Main Bar"}));
  fireEvent.click(screen.getByRole("checkbox",{name:"Coffee"}));
  fireEvent.change(await screen.findByLabelText("Assigned staff account"),{target:{value:"worker"}});
  fireEvent.click(screen.getByRole("button",{name:"Save combined display entry"}));
  await waitFor(()=>expect(rpc).toHaveBeenCalledWith({}, "neo_station_group_login_admin", {
    _branch:"property",_stations:["bar","coffee"],_user:"worker",_remove:false,
  }));
  fireEvent.change(screen.getByLabelText("Display PIN"), { target: { value: "135790" } });
  fireEvent.change(screen.getByLabelText("Confirm display PIN"), { target: { value: "135790" } });
  fireEvent.click(screen.getByRole("button", { name: "Save display PIN" }));
  await waitFor(()=>expect(rpc).toHaveBeenCalledWith({}, "neo_station_display_pin_admin", {
    _branch:"property",_station:"coffee",_user:"worker",_pin:"135790",
  }));
  fireEvent.click(screen.getByRole("checkbox",{name:"Coffee"}));
  await waitFor(()=>expect(rpc).toHaveBeenCalledWith({}, "neo_station_display_pin_admin", {
    _branch:"property",_station:"bar",
  }));
  cache.clear();
});
