import { describe, expect, it } from "vitest";
import { requireStaffProvisioningResult } from "@/lib/staff-account-input";

describe("new staff provisioning readiness", () => {
  it("accepts a ready result only for the newly created identity", () => {
    const result = { status: "ready", user_id: "worker", branch_id: "property" };
    expect(requireStaffProvisioningResult(result, "worker")).toEqual({ status: "ready", user_id: "worker" });
  });
  it.each([null, {}, {status:"failed",user_id:"worker"}, {status:"ready",user_id:"another-worker"}])(
    "does not report an incomplete or conflicting staff identity as ready", (result) => {
      expect(() => requireStaffProvisioningResult(result,"worker")).toThrow(/staff|provisioning/);
    },
  );
});
