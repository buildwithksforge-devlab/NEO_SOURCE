import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = readFileSync("src/routes/_shell.pos.index.tsx", "utf8");

it("does not present a capped order preview as posted POS revenue", () => {
  expect(source).not.toContain('usePosOrders("all")');
  expect(source).not.toContain('label="Posted revenue today"');
  expect(source).not.toContain("settledToday");
  expect(source).toContain('label="Cash shift"');
  expect(source).toContain('hint="Up to 200 newest; the full list is paginated in Orders & Bills"');
});
