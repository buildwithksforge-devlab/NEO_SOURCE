import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const route = readFileSync(
  "src/routes/_shell.inventory.receiving.tsx",
  "utf8",
);

const custody = readFileSync(
  "src/components/inventory/ReceivingCustody.tsx",
  "utf8",
);

describe("Storekeeper receiving custody browser surface", () => {
  it("mounts the existing custody workflow on the receiving page", () => {
    expect(route).toContain(
      'import { ReceivingCustody } from "@/components/inventory/ReceivingCustody";',
    );
    expect(route).toContain("<ReceivingCustody />");
  });

  it("shows custody only to the Stores custody capability", () => {
    expect(custody).toContain(
      'can("stores", "issues", "create")',
    );
    expect(custody).toContain(
      "if (!canAcceptCustody) return null;",
    );
    expect(custody).toContain(
      "organizationId && user && canAcceptCustody",
    );
  });

  it("uses the existing authoritative custody RPCs", () => {
    expect(custody).toContain('"neo_receiving_custody_queue"');
    expect(custody).toContain('"neo_accept_receiving_custody"');
  });

  it("does not substitute receiving-clerk authority for Storekeeper custody", () => {
    expect(custody).not.toContain(
      'can("procurement", "receiving", "create")',
    );
    expect(custody).not.toContain(
      'can("procurement", "receiving.manage")',
    );
  });
});
