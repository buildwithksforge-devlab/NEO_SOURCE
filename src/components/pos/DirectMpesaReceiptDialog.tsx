import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { useReceivingAccounts } from "@/lib/financial-accounts";
import { guardedRpc } from "@/lib/rpc-guard";

export function DirectMpesaReceiptDialog({ orderId, orderNumber, branchId, balance, onClose, onSubmitted }: {
  orderId: string;
  orderNumber?: string | undefined;
  branchId: string | null;
  balance: number;
  onClose: () => void;
  onSubmitted: () => void;
}) {
  const cache = useQueryClient();
  const accounts = useReceivingAccounts(branchId);
  const options = (accounts.data ?? []).filter((row) =>
    row.account_kind === "mpesa" && row.currency === "KES" && row.gl_code);
  const [account, setAccount] = useState("");
  const [amount, setAmount] = useState(balance.toFixed(2));
  const [receipt, setReceipt] = useState("");
  const [evidence, setEvidence] = useState("");
  const amountValue = Number(amount);
  const receiptCode = receipt.trim().toUpperCase();
  const valid = !!branchId && options.some((row) => row.id === account) &&
    /^\d+(\.\d{1,2})?$/.test(amount.trim()) && amountValue > 0 && amountValue <= balance &&
    /^[A-Z0-9]{8,16}$/.test(receiptCode) && evidence.trim().length >= 10;

  const submit = useMutation({
    mutationFn: async () => {
      const { data, error } = await guardedRpc<{ status?: string; payment_id?: string; request_id?: string }>(
        supabase, "neo_pos_submit_direct_mpesa_receipt",
        { _order: orderId, _amount: amountValue, _account: account, _receipt: receiptCode, _evidence: evidence.trim() },
      );
      if (error) throw new Error(error.message);
      if (!data?.payment_id || (data.status !== "confirmed" && !data.request_id)) {
        throw new Error("The receipt submission could not be verified. Check the bill before retrying.");
      }
      return data;
    },
    onSuccess: (data) => {
      toast.message(data.status === "confirmed" ? "This payment is already confirmed." :
        "Receipt sent to Finance → Cashier queue for independent review.");
      void cache.invalidateQueries({ queryKey: ["pos"] });
      void cache.invalidateQueries({ queryKey: ["approval-requests"] });
      onSubmitted();
    },
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submit.isPending) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Submit a Paybill or Till receipt</DialogTitle>
          <DialogDescription>
            Use this when the customer already paid. The Cashier checks the money received before settling the bill.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1 text-sm text-muted-foreground">
          {orderNumber ? <p>Paybill account reference — <strong>{orderNumber}</strong></p> : null}
          <p>For a Till payment, use the Safaricom receipt code and the account that received the money.</p>
        </div>
        <form className="space-y-3" onSubmit={(event) => {
          event.preventDefault();
          if (valid && !submit.isPending) submit.mutate();
        }}>
          <Label htmlFor="direct-mpesa-account">Receiving account</Label>
          <Select value={account} onValueChange={setAccount} disabled={submit.isPending || !options.length}>
            <SelectTrigger id="direct-mpesa-account" aria-label="Receiving account"><SelectValue placeholder="Choose account" /></SelectTrigger>
            <SelectContent>{options.map((row) => <SelectItem key={row.id} value={row.id}>{row.name}</SelectItem>)}</SelectContent>
          </Select>
          {accounts.isError ? <p role="alert">Receiving accounts could not be loaded.</p> :
            accounts.isSuccess && !options.length ? <p role="status">Set up a KES M-Pesa receiving account with a ledger mapping in Finance.</p> : null}
          <Label htmlFor="direct-mpesa-amount">Amount received (KES)</Label>
          <Input id="direct-mpesa-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={submit.isPending} />
          <Label htmlFor="direct-mpesa-receipt">Safaricom receipt code</Label>
          <Input id="direct-mpesa-receipt" maxLength={16} value={receipt} onChange={(e) => setReceipt(e.target.value.toUpperCase())} disabled={submit.isPending} />
          <Label htmlFor="direct-mpesa-evidence">Evidence for the reviewer</Label>
          <Textarea id="direct-mpesa-evidence" maxLength={1200} value={evidence} onChange={(e) => setEvidence(e.target.value)} disabled={submit.isPending} />
          {submit.error ? <p role="alert" className="text-sm text-destructive">{submit.error.message}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={submit.isPending}>Back</Button>
            <Button type="submit" disabled={!valid || submit.isPending}>Submit for review</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
