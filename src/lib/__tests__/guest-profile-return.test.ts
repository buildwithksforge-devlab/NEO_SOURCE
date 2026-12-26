import { expect, it, vi } from "vitest";
import { ensureCustomerRecord, guestReturnPath } from "@/lib/public-session";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: rpc }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/preview-mode", () => ({ guardPreview: () => {} }));

it("returns a guest to their selected app route, with the order context intact", () => {
  expect(guestReturnPath("/delivery/mawimbi?item=example&mode=pickup")).toBe("/delivery/mawimbi?item=example&mode=pickup");
  expect(guestReturnPath("/guest/mawimbi/stay")).toBe("/guest/mawimbi/stay");
});

it.each(["//elsewhere.test/guest/a", "/\\elsewhere.test/guest/a", "/workspace", "/guest/a/signin", "/guest/a/../../finance"])(
  "ignores a return outside the intended guest journey (%s)",
  (path) => expect(guestReturnPath(path)).toBeUndefined(),
);

it("requires the property-scoped customer record before continuing", async () => {
  const details = { organizationId: "org", branchId: "property", fullName: "", phone: "" };
  rpc.mockResolvedValueOnce({ data: null, error: null });
  await expect(ensureCustomerRecord(details)).rejects.toThrow("guest profile was not confirmed");
  rpc.mockResolvedValueOnce({ data: { customer_id: "customer", created: true }, error: null });
  await expect(ensureCustomerRecord(details)).resolves.toMatchObject({ customer_id: "customer" });
  expect(rpc).toHaveBeenLastCalledWith({}, "customer_register_self", {
    _org: "org", _branch: "property", _full_name: "", _phone: "",
  });
});
