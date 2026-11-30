import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MasterPicker } from "./MasterPicker";
import { useCorrectInventoryImportRow, useOnboardingMasters, type BatchRow } from "@/lib/onboarding/data";
import type { OnboardingDomain } from "@/lib/onboarding/domains";

export function InventoryImportRowCorrection({ row, domain }: { row: BatchRow; domain: OnboardingDomain }) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [reason, setReason] = useState("");
  const masters = useOnboardingMasters(open ? domain : undefined);
  const correction = useCorrectInventoryImportRow();
  const resolved = (values["_resolved"] ?? {}) as Record<string, string>;
  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (correction.isPending) return;
      if (next) {
        setValues({ ...(row["normalized_values"] as Record<string, unknown>) });
        setReason("");
      }
      setOpen(next);
    }}>
      <DialogTrigger asChild><Button size="sm" variant="outline">Correct row</Button></DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Correct row {String(row["row_number"])}</DialogTitle></DialogHeader>
        {domain.fields.map((field) => (
          <div key={field.key} className="space-y-1">
            <Label htmlFor={`correction-${field.key}`}>{field.label}</Label>
            {field.relationship ? (
              <MasterPicker label={field.label}
                disabled={masters.isLoading || correction.isPending}
                options={masters.data?.[field.relationship] ?? []}
                value={resolved[field.key]}
                onSelect={(id) => setValues((current) => ({
                  ...current, _resolved: { ...resolved, [field.key]: id },
                }))} />
            ) : (
              <Input id={`correction-${field.key}`} disabled={correction.isPending}
                value={String(values[field.key] ?? "")}
                type={field.format === "date" ? "date" : "text"}
                onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))} />
            )}
          </div>
        ))}
        <Label htmlFor="correction-reason">Reason for correction</Label>
        <Input id="correction-reason" value={reason} disabled={correction.isPending}
          onChange={(event) => setReason(event.target.value)} />
        {masters.error ? <p role="alert">{masters.error.message}</p> : null}
        {correction.error ? <p role="alert">{correction.error.message}</p> : null}
        <Button disabled={correction.isPending || masters.isLoading || masters.isError || reason.trim().length < 3}
          onClick={() => correction.mutate({ row, values, reason }, { onSuccess: () => setOpen(false) })}>
          Save correction
        </Button>
      </DialogContent>
    </Dialog>
  );
}
