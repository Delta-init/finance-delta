"use client";

import { useEffect, useState } from "react";
import { formatMoney, toMinor, type BankAccount } from "@delta/shared";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DateField } from "@/components/ui/date-field";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useSetBalance, useSetBalancePreview } from "@/features/banking/api";

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Set balance (2026-12-08): "on this day the account held this much — count from here".
 *
 * The lines before that day stay where they are and keep the balances they had; they are simply no longer what the
 * balance is built from. What the books said, what is being set and the gap between the two are shown before saving.
 */
export function SetBalanceDialog({ account, open, onClose }: { account: BankAccount; open: boolean; onClose: () => void }) {
  const set = useSetBalance(account.id);
  const [date, setDate] = useState(today());
  const [when, setWhen] = useState<"start" | "end">("start");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (open) { setDate(today()); setWhen("start"); setAmount(""); setReason(""); }
  }, [open]);

  const typed = amount.trim() !== "" && Number.isFinite(Number(amount));
  const balanceMinor = typed ? toMinor(amount) : 0;
  const preview = useSetBalancePreview(account.id, { date, when, balanceMinor }, open && !!date && typed);
  const p = preview.data;
  const money = (n: number) => formatMoney(n, account.currency);

  async function save() {
    try {
      await set.mutateAsync({ date, when, balanceMinor, reason: reason.trim() });
      toast.success("Balance set");
      onClose();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not set the balance");
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Set balance</DialogTitle>
          <DialogDescription>
            Say what {account.accountName} really held on a day. The balance is counted from that figure onwards; the
            lines before it stay in the list, not counted.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 pt-1">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="set-balance-date">Day</Label>
              <DateField id="set-balance-date" value={date} onChange={setDate} />
            </div>
            <div className="space-y-1.5">
              <Label>The balance is as of</Label>
              <div className="flex rounded-md border border-border p-0.5 text-xs">
                {(["start", "end"] as const).map((w) => (
                  <button
                    key={w}
                    type="button"
                    onClick={() => setWhen(w)}
                    className={`flex-1 rounded px-2 py-1.5 font-medium ${when === w ? "bg-primary text-primary-foreground" : "text-foreground-muted hover:text-foreground"}`}
                  >
                    {w === "start" ? "Start of day" : "End of day"}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <p className="text-xs text-foreground-muted">
            {when === "start"
              ? "That day's own lines are counted on top of the figure."
              : "That day's lines are already inside the figure; counting goes on from the next day."}
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="set-balance-amount">Real balance ({account.currency})</Label>
            <Input id="set-balance-amount" type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="set-balance-reason">Why</Label>
            <Input id="set-balance-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. matched to the bank statement" maxLength={300} />
          </div>

          {typed && p && (
            <div className="rounded-lg border border-border bg-surface-muted px-3 py-2.5 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-foreground-muted">The books say, at that point</span>
                <span className="font-numeric">{money(p.bookMinor)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-foreground-muted">You are setting</span>
                <span className="font-numeric">{money(balanceMinor)}</span>
              </div>
              <div className="flex justify-between font-medium">
                <span className="text-foreground-muted">Difference</span>
                <span className={`font-numeric ${balanceMinor - p.bookMinor === 0 ? "" : "text-warning"}`}>{money(balanceMinor - p.bookMinor)}</span>
              </div>
              <div className="mt-1.5 flex justify-between border-t border-border pt-1.5">
                <span className="text-foreground-muted">Balance today, now</span>
                <span className="font-numeric">{money(p.currentBalanceMinor)}</span>
              </div>
              <div className="flex justify-between font-medium">
                <span className="text-foreground-muted">Balance today, after</span>
                <span className="font-numeric">{money(p.nextBalanceMinor)}</span>
              </div>
              <p className="pt-1 text-foreground-muted">
                Lines dated {p.countsFrom} and later are counted on top. No entry is posted for the difference.
              </p>
            </div>
          )}
          {typed && preview.isError && (
            <p className="text-xs text-danger">{preview.error instanceof ApiError ? preview.error.message : "Could not work it out"}</p>
          )}
        </div>

        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button loading={set.isPending} disabled={!typed || !date || !reason.trim()} onClick={save}>Set balance</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
