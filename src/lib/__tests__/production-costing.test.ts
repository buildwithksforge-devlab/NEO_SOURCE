import { describe, expect, it } from "vitest";
import { measuredProductionCost } from "../production-costing";

describe("measured production actual costing", () => {
  it("models the canonical mango juice example", () => {
    const result = measuredProductionCost({
      expectedOutput: 8,
      grossOutput: 8,
      outputWaste: 0.5,
      servingQuantity: 0.25,
      inputs: [
        {
          issuedQuantity: 10,
          inputWasteQuantity: 3,
          unitCost: 100,
        },
      ],
    });

    expect(result.saleableOutput).toBe(7.5);
    expect(result.availableServings).toBe(30);
    expect(result.inputCost).toBe(1000);
    expect(result.inputWasteCost).toBe(300);
    expect(result.outputWasteCost).toBe(43.75);
    expect(result.finishedInventoryCost).toBe(656.25);
    expect(result.actualCostPerOutputUnit).toBe(87.5);
    expect(result.actualCostPerServing).toBe(21.875);
  });

  it("preserves different costs across separate batches", () => {
    const first = measuredProductionCost({
      expectedOutput: 8,
      grossOutput: 8,
      outputWaste: 0,
      servingQuantity: 0.25,
      inputs: [{
        issuedQuantity: 10,
        inputWasteQuantity: 2,
        unitCost: 100,
      }],
    });

    const second = measuredProductionCost({
      expectedOutput: 8,
      grossOutput: 7,
      outputWaste: 0.5,
      servingQuantity: 0.25,
      inputs: [{
        issuedQuantity: 10,
        inputWasteQuantity: 3,
        unitCost: 120,
      }],
    });

    expect(first.actualCostPerServing)
      .not.toBe(second.actualCostPerServing);

    expect(first.availableServings).toBe(32);
    expect(second.availableServings).toBe(26);
  });

  it("rejects impossible measurements", () => {
    expect(() => measuredProductionCost({
      expectedOutput: 8,
      grossOutput: 8,
      outputWaste: 9,
      inputs: [{
        issuedQuantity: 10,
        inputWasteQuantity: 3,
        unitCost: 100,
      }],
    })).toThrow(/Output waste/);

    expect(() => measuredProductionCost({
      expectedOutput: 8,
      grossOutput: 8,
      outputWaste: 0,
      inputs: [{
        issuedQuantity: 10,
        inputWasteQuantity: 11,
        unitCost: 100,
      }],
    })).toThrow(/Input waste/);
  });

  it("requires measured raw-material inputs", () => {
    expect(() => measuredProductionCost({
      expectedOutput: 8,
      grossOutput: 8,
      outputWaste: 0,
      inputs: [],
    })).toThrow(/measured input/);
  });
});
