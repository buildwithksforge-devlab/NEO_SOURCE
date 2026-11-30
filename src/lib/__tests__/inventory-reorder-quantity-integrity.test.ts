import { describe, expect, it } from "vitest";
import { reorderQuantityFor } from "../inventory-data";

describe("reorder quantity integrity", () => {
  it("preserves the canonical server suggestion", () => {
    expect(reorderQuantityFor({
      on_hand:16,
      par_level:50,
      suggested_quantity:20
    })).toBe(20);
  });

  it("preserves a zero recommendation", () => {
    expect(reorderQuantityFor({
      on_hand:16,
      par_level:50,
      suggested_quantity:0
    })).toBe(0);
  });

  it("accepts the canonical recommendation field", () => {
    expect(reorderQuantityFor({
      on_hand:10,
      recommended_quantity:15
    })).toBe(15);
  });

  it("caps a recommendation at configured maximum stock", () => {
    expect(reorderQuantityFor({
      on_hand:40,
      max_level:50,
      suggested_quantity:20
    })).toBe(10);
  });

  it("does not order stock already above maximum", () => {
    expect(reorderQuantityFor({
      on_hand:60,
      max_level:50,
      suggested_quantity:20
    })).toBe(0);
  });

  it("supports legacy PAR-based rows", () => {
    expect(reorderQuantityFor({
      on_hand:16,
      par_level:50
    })).toBe(34);
  });

  it("rejects non-finite recommendations", () => {
    expect(reorderQuantityFor({
      suggested_quantity:Infinity,
      on_hand:10,
      par_level:50
    })).toBe(0);
  });

  it("rejects negative recommendations", () => {
    expect(reorderQuantityFor({
      suggested_quantity:-5
    })).toBe(0);
  });

  it("rejects missing stock evidence in fallback mode", () => {
    expect(reorderQuantityFor({
      par_level:50
    })).toBe(0);
  });

  it("handles decimal stock quantities", () => {
    expect(reorderQuantityFor({
      on_hand:1.125,
      par_level:4.5
    })).toBe(3.375);
  });
});
