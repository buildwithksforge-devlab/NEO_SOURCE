import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = readFileSync("src/lib/pos-data.ts", "utf8");

function bodyOf(name: string) {
  const start = source.indexOf(`export function ${name}(`);
  expect(start, `missing ${name}`).toBeGreaterThanOrEqual(0);
  const next = source.indexOf("\nexport function ", start + 1);
  return source.slice(start, next < 0 ? undefined : next);
}

it.each([
  "useStations",
  "useRestaurantTables",
  "useTableReservations",
  "useMenus",
  "useMenuCategories",
  "useMenuItems",
  "useModifierGroups",
  "useStationTickets",
  "usePosTableOpenOrders",
])("uses complete-or-error paging for %s", (hook) => {
  expect(bodyOf(hook)).toContain("loadCompletePosCollection");
});
