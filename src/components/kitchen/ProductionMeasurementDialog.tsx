import { useEffect, useMemo, useRef, useState } from "react";
import { ClipboardCheck, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  useProductionMeasurementTemplate,
  useSaveProductionMeasurements,
} from "@/lib/kitchen-data";
import type { Row } from "@/lib/kitchen";
import { useBranchScope } from "@/lib/branches";
import { zonedInputToUtcIso } from "@/lib/delivery";
import { useTenant } from "@/lib/tenant";

type InputValues = Record<
  string,
  {
    issued: string;
    waste: string;
  }
>;

function localDateTime(value: unknown, timeZone: string): string {
  const source = String(value ?? "").trim();
  if (!source) return "";

  const date = new Date(source);
  if (!Number.isFinite(date.getTime())) return "";

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

function measurementInstant(value: string, original: unknown, timeZone: string, label: string) {
  if (!value) return null;
  if (typeof original === "string" && value === localDateTime(original, timeZone)) return original;
  const instant = zonedInputToUtcIso(value, timeZone);
  if (!instant || localDateTime(instant, timeZone) !== value) {
    throw new Error(`${label} must be a valid local time in ${timeZone}.`);
  }
  return instant;
}

export function ProductionMeasurementDialog({
  batch,
}: {
  batch: Row;
}) {
  const [open, setOpen] = useState(false);
  const { branches } = useBranchScope();
  const { tenant } = useTenant();
  const property = branches.find((branch) => branch.id === batch["branch_id"]);
  const timeZone = property?.timezone || tenant.regional.timezone || "Africa/Nairobi";
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submitting = useRef(false);
  const template = useProductionMeasurementTemplate(
    open ? String(batch["id"]) : undefined,
  );
  const save = useSaveProductionMeasurements();

  const [gross, setGross] = useState(
    String(batch["actual_quantity"] ?? ""),
  );
  const [outputWaste, setOutputWaste] = useState(
    String(batch["waste_quantity"] ?? 0),
  );
  const [preparedAt, setPreparedAt] = useState(
    localDateTime(batch["prepared_at"], timeZone),
  );
  const [useBy, setUseBy] = useState(
    localDateTime(batch["use_by"], timeZone),
  );
  const [servingQuantity, setServingQuantity] = useState(
    String(batch["serving_quantity"] ?? ""),
  );
  const [servingUnit, setServingUnit] = useState(
    String(
      batch["serving_unit"] ??
        batch["unit"] ??
        "",
    ),
  );
  const [inputs, setInputs] = useState<InputValues>({});

  const rows = useMemo(
    () => (template.data ?? []) as Row[],
    [template.data],
  );

  useEffect(() => {
    if (!open || template.isFetching || rows.length === 0) return;

    setInputs((current) => {
      let next = current;

      for (const row of rows) {
        const id = String(row["stock_item_id"]);

        if (!next[id]) {
          if (next === current) next = { ...current };
          next[id] = {
            issued: String(
              row["issued_quantity"] ?? row["expected_quantity"] ?? "",
            ),
            waste: String(row["input_waste_quantity"] ?? 0),
          };
        }
      }

      return next;
    });
  }, [open, rows, template.isFetching]);

  const submit = async () => {
    const grossValue = Number(gross);
    const outputWasteValue = Number(outputWaste || 0);

    if (!Number.isFinite(grossValue) || grossValue <= 0) {
      throw new Error(
        "Gross quantity produced must be above zero.",
      );
    }

    if (
      !Number.isFinite(outputWasteValue) ||
      outputWasteValue < 0 ||
      outputWasteValue >= grossValue
    ) {
      throw new Error(
        "Output waste must be nonnegative and below gross production.",
      );
    }

    if (rows.length === 0) {
      throw new Error(
        "This recipe has no resolved raw-material inputs.",
      );
    }

    const measuredInputs = rows.map((row) => {
      const id = String(row["stock_item_id"]);
      const values = inputs[id];
      const issued = Number(values?.issued ?? "");
      const waste = Number(values?.waste ?? 0);

      if (!Number.isFinite(issued) || issued <= 0) {
        throw new Error(
          `${String(row["stock_item_name"] ?? "Input")} issued quantity must be above zero.`,
        );
      }

      if (
        !Number.isFinite(waste) ||
        waste < 0 ||
        waste > issued
      ) {
        throw new Error(
          `${String(row["stock_item_name"] ?? "Input")} waste cannot exceed its issued quantity.`,
        );
      }

      return {
        stock_item_id: id,
        issued_quantity: issued,
        input_waste_quantity: waste,
        unit: String(row["unit"]),
      };
    });

    const serving = servingQuantity.trim()
      ? Number(servingQuantity)
      : null;

    if (
      serving !== null &&
      (!Number.isFinite(serving) || serving <= 0)
    ) {
      throw new Error(
        "Serving quantity must be above zero.",
      );
    }

    await save.mutateAsync({
      batchId: String(batch["id"]),
      grossOutput: grossValue,
      outputWaste: outputWasteValue,
      preparedAt: measurementInstant(preparedAt, batch["prepared_at"], timeZone, "Prepared at"),
      useBy: measurementInstant(useBy, batch["use_by"], timeZone, "Use by"),
      servingQuantity: serving,
      servingUnit: serving === null
        ? null
        : servingUnit.trim(),
      inputs: measuredInputs,
    });

    setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => {
      if (submitting.current) return;
      if (nextOpen) {
        setInputs({});
        setSubmitError(null);
        setGross(String(batch["actual_quantity"] ?? ""));
        setOutputWaste(String(batch["waste_quantity"] ?? 0));
        setPreparedAt(localDateTime(batch["prepared_at"], timeZone));
        setUseBy(localDateTime(batch["use_by"], timeZone));
        setServingQuantity(String(batch["serving_quantity"] ?? ""));
        setServingUnit(String(batch["serving_unit"] ?? batch["unit"] ?? ""));
      }
      setOpen(nextOpen);
    }}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          <ClipboardCheck className="mr-2 size-4" />
          Record actual production
        </Button>
      </DialogTrigger>

      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Record actual production</DialogTitle>
          <DialogDescription>
            Record what was issued, input waste, actual output and
            output waste before making this batch available.
          </DialogDescription>
        </DialogHeader>

        {template.isFetching ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading approved recipe inputs…
          </div>
        ) : template.error ? (
          <p className="py-6 text-sm text-destructive">
            {template.error.message}
          </p>
        ) : (
          <div className="space-y-6">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor={`gross-${batch["id"]}`}>
                  Gross quantity produced ({String(batch["unit"] ?? "")})
                </Label>
                <Input
                  id={`gross-${batch["id"]}`}
                  type="number"
                  min="0"
                  step="any"
                  value={gross}
                  onChange={(event) => setGross(event.target.value)}
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor={`output-waste-${batch["id"]}`}>
                  Output waste ({String(batch["unit"] ?? "")})
                </Label>
                <Input
                  id={`output-waste-${batch["id"]}`}
                  type="number"
                  min="0"
                  step="any"
                  value={outputWaste}
                  onChange={(event) =>
                    setOutputWaste(event.target.value)
                  }
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor={`prepared-${batch["id"]}`}>
                  Prepared at
                </Label>
                <Input
                  id={`prepared-${batch["id"]}`}
                  type="datetime-local"
                  value={preparedAt}
                  onChange={(event) =>
                    setPreparedAt(event.target.value)
                  }
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor={`use-by-${batch["id"]}`}>
                  Use by
                </Label>
                <Input
                  id={`use-by-${batch["id"]}`}
                  type="datetime-local"
                  value={useBy}
                  onChange={(event) =>
                    setUseBy(event.target.value)
                  }
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor={`serving-${batch["id"]}`}>
                  Serving quantity
                </Label>
                <Input
                  id={`serving-${batch["id"]}`}
                  type="number"
                  min="0"
                  step="any"
                  value={servingQuantity}
                  onChange={(event) =>
                    setServingQuantity(event.target.value)
                  }
                  placeholder="Optional"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor={`serving-unit-${batch["id"]}`}>
                  Serving unit
                </Label>
                <Input
                  id={`serving-unit-${batch["id"]}`}
                  value={servingUnit}
                  onChange={(event) =>
                    setServingUnit(event.target.value)
                  }
                  placeholder={String(batch["unit"] ?? "unit")}
                />
              </div>
            </div>

            <div>
              <h3 className="font-medium">Actual raw materials</h3>
              <p className="text-sm text-muted-foreground">
                Expected quantities come from the approved recipe.
                Replace them with the quantities actually issued.
              </p>
            </div>

            <div className="space-y-4">
              {rows.map((row) => {
                const id = String(row["stock_item_id"]);
                const values = inputs[id] ?? {
                  issued: "",
                  waste: "0",
                };

                return (
                  <div
                    key={id}
                    className="grid gap-3 rounded-lg border p-4 sm:grid-cols-[1fr_10rem_10rem]"
                  >
                    <div>
                      <p className="font-medium">
                        {String(row["stock_item_name"] ?? "Input")}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {row["sku"]
                          ? `${String(row["sku"])} · `
                          : ""}
                        Expected {String(row["expected_quantity"] ?? 0)}{" "}
                        {String(row["unit"] ?? "")}
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor={`issued-${id}`}>
                        Actually issued
                      </Label>
                      <Input
                        id={`issued-${id}`}
                        type="number"
                        min="0"
                        step="any"
                        value={values.issued}
                        onChange={(event) =>
                          setInputs((current) => ({
                            ...current,
                            [id]: {
                              ...values,
                              issued: event.target.value,
                            },
                          }))
                        }
                      />
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor={`input-waste-${id}`}>
                        Input waste
                      </Label>
                      <Input
                        id={`input-waste-${id}`}
                        type="number"
                        min="0"
                        step="any"
                        value={values.waste}
                        onChange={(event) =>
                          setInputs((current) => ({
                            ...current,
                            [id]: {
                              ...values,
                              waste: event.target.value,
                            },
                          }))
                        }
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {submitError && <p role="alert" className="text-sm text-destructive">{submitError}</p>}

        <DialogFooter>
          <Button
            variant="outline"
            disabled={save.isPending}
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>

          <Button
            disabled={
              save.isPending ||
              template.isFetching ||
              template.isError ||
              rows.length === 0
            }
            onClick={() => {
              if (submitting.current) return;
              submitting.current = true;
              setSubmitError(null);
              void submit()
                .catch((error: unknown) => {
                  setSubmitError(error instanceof Error ? error.message : "Unable to save measurements.");
                })
                .finally(() => { submitting.current = false; });
            }}
          >
            {save.isPending ? (
              <Loader2 className="mr-2 size-4 animate-spin" />
            ) : null}
            Save measurements
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
