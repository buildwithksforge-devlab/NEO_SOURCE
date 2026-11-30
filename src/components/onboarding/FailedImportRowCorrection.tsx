import { useRef, useState } from "react";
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
import { adapterFor } from "@/lib/onboarding/adapters";
import type { OnboardingDomain } from "@/lib/onboarding/domains";
import {
  useCorrectOnboardingRow,
  useOnboardingMasters,
  type BatchRow,
} from "@/lib/onboarding/data";

export function FailedImportRowCorrection({
  row,
  domain,
  allowed,
}: {
  row: BatchRow;
  domain: OnboardingDomain | undefined;
  allowed: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [resolved, setResolved] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const masters = useOnboardingMasters(open ? domain : undefined);
  const save = useCorrectOnboardingRow();
  const submitting = useRef(false);
  if (
    !allowed ||
    !domain ||
    !adapterFor(domain.key)?.operational ||
    row["status"] !== "failed" ||
    row["imported_at"]
  )
    return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (submitting.current) return;
        if (next) {
          const current = (row["normalized_values"] ?? {}) as Record<
            string,
            unknown
          >;
          setValues({ ...current });
          setResolved({
            ...((current["_resolved"] ?? {}) as Record<string, string>),
          });
          setError(null);
        }
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Correct row {String(row["row_number"])}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            Correct failed row {String(row["row_number"])}
          </DialogTitle>
          <DialogDescription>
            Save the correction, then retry pending rows. This preserves the
            original file and successfully imported records.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (submitting.current) return;
            submitting.current = true;
            setError(null);
            void save
              .mutateAsync({
                rowId: String(row["id"]),
                values: { ...values, _resolved: resolved },
              })
              .then(() => setOpen(false))
              .catch((cause: unknown) =>
                setError(
                  cause instanceof Error
                    ? cause.message
                    : "The correction could not be saved.",
                ),
              )
              .finally(() => {
                submitting.current = false;
              });
          }}
          className="space-y-3"
        >
          {domain.fields.map((field) => (
            <label key={field.key} className="block text-sm">
              {field.label}
              {field.requirement === "required" ? " *" : ""}
              {field.relationship ? (
                <select
                  aria-label={field.label}
                  required={field.requirement === "required"}
                  className="mt-1 h-10 w-full rounded-md border bg-background px-2"
                  disabled={masters.isLoading || save.isPending}
                  value={resolved[field.key] ?? ""}
                  onChange={(event) => {
                    const selected = (
                      masters.data?.[field.relationship!] ?? []
                    ).find((option) => option.id === event.target.value);
                    setResolved((current) => ({
                      ...current,
                      [field.key]: selected?.id ?? "",
                    }));
                    setValues((current) => ({
                      ...current,
                      [field.key]: selected?.label ?? "",
                    }));
                  }}
                >
                  <option value="">Select an existing record</option>
                  {(masters.data?.[field.relationship] ?? []).map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  aria-label={field.label}
                  required={field.requirement === "required"}
                  disabled={save.isPending}
                  type={
                    field.format === "date"
                      ? "date"
                      : field.format === "money" || field.format === "integer"
                        ? "number"
                        : "text"
                  }
                  step={field.format === "integer" ? "1" : "any"}
                  min={
                    field.format === "integer" || field.format === "money"
                      ? "0"
                      : undefined
                  }
                  className="mt-1 h-10 w-full rounded-md border bg-background px-2"
                  value={String(values[field.key] ?? "")}
                  onChange={(event) =>
                    setValues((current) => ({
                      ...current,
                      [field.key]: event.target.value,
                    }))
                  }
                />
              )}
              <span className="mt-1 block text-xs text-muted-foreground">
                {field.meaning}
              </span>
            </label>
          ))}
          {masters.error ? (
            <p role="alert" className="text-sm text-destructive">
              Existing records could not be loaded. Refresh and try again.
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="submit"
              disabled={
                save.isPending || masters.isLoading || Boolean(masters.error)
              }
            >
              Save correction
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
