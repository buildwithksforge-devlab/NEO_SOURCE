export type MeasuredProductionInput = {
  issuedQuantity: number;
  inputWasteQuantity: number;
  unitCost: number;
};

export type MeasuredProductionCostInput = {
  expectedOutput: number;
  grossOutput: number;
  outputWaste: number;
  servingQuantity?: number | null;
  inputs: readonly MeasuredProductionInput[];
};

function finiteNonNegative(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be finite and non-negative.`);
  }
  return value;
}

export function measuredProductionCost(
  input: MeasuredProductionCostInput,
) {
  const expectedOutput = finiteNonNegative(
    input.expectedOutput,
    "Expected output",
  );

  const grossOutput = finiteNonNegative(
    input.grossOutput,
    "Gross output",
  );

  const outputWaste = finiteNonNegative(
    input.outputWaste,
    "Output waste",
  );

  if (expectedOutput <= 0) {
    throw new Error("Expected output must be above zero.");
  }

  if (grossOutput <= 0) {
    throw new Error("Gross output must be above zero.");
  }

  if (outputWaste > grossOutput) {
    throw new Error("Output waste cannot exceed gross output.");
  }

  if (input.inputs.length === 0) {
    throw new Error("At least one measured input is required.");
  }

  let inputCost = 0;
  let inputWasteCost = 0;

  for (const line of input.inputs) {
    const issued = finiteNonNegative(
      line.issuedQuantity,
      "Issued quantity",
    );

    const waste = finiteNonNegative(
      line.inputWasteQuantity,
      "Input waste",
    );

    const unitCost = finiteNonNegative(
      line.unitCost,
      "Input unit cost",
    );

    if (issued <= 0) {
      throw new Error("Issued quantity must be above zero.");
    }

    if (waste > issued) {
      throw new Error("Input waste cannot exceed issued quantity.");
    }

    inputCost += issued * unitCost;
    inputWasteCost += waste * unitCost;
  }

  const saleableOutput = grossOutput - outputWaste;

  if (saleableOutput <= 0) {
    throw new Error("Production must leave saleable output.");
  }

  const convertibleInputCost = Math.max(
    inputCost - inputWasteCost,
    0,
  );

  const grossUnitCost =
    convertibleInputCost / grossOutput;

  const outputWasteCost =
    outputWaste * grossUnitCost;

  const finishedInventoryCost = Math.max(
    convertibleInputCost - outputWasteCost,
    0,
  );

  const actualCostPerOutputUnit =
    finishedInventoryCost / saleableOutput;

  const servingQuantity =
    input.servingQuantity == null
      ? null
      : finiteNonNegative(
          input.servingQuantity,
          "Serving quantity",
        );

  if (servingQuantity !== null && servingQuantity <= 0) {
    throw new Error("Serving quantity must be above zero.");
  }

  const availableServings =
    servingQuantity === null
      ? null
      : Math.floor(
          (saleableOutput / servingQuantity) + 1e-9,
        );

  const actualCostPerServing =
    servingQuantity === null
      ? null
      : actualCostPerOutputUnit * servingQuantity;

  return {
    expectedOutput,
    grossOutput,
    outputWaste,
    saleableOutput,
    inputCost,
    inputWasteCost,
    outputWasteCost,
    totalWasteCost:
      inputWasteCost + outputWasteCost,
    finishedInventoryCost,
    actualCostPerOutputUnit,
    servingQuantity,
    availableServings,
    actualCostPerServing,
    yieldVariance:
      saleableOutput - expectedOutput,
    yieldPercentage:
      (saleableOutput / expectedOutput) * 100,
    inputWastePercentage:
      inputCost > 0
        ? (inputWasteCost / inputCost) * 100
        : 0,
    outputWastePercentage:
      (outputWaste / grossOutput) * 100,
  };
}
