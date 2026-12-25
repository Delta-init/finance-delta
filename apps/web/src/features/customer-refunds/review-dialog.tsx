"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Check, X } from "lucide-react";
import type { ApprovalRow } from "@delta/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MoneyDisplay } from "@/components/ui/money";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useApproveCustomerRefund, useRejectCustomerRefund } from "./api";

/**
 * A customer refund voucher decided on the Approvals page (2026-12-25) — the same approve and reject as on its
 * invoice: approving pays it out of its account (the bank reference confirmed or typed), rejecting needs a reason.
 */
export function CustomerRefundReviewDialog({ row, onClose }: { row: ApprovalRow | null; onClose: () => void }) {
  const [mode, setMode] = useState<"approve" | "reject">("approve");
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState("");
  const approve = useApproveCustomerRefund();
  const reject = useRejectCustomerRefund();
  useEffect(() => { setMode("approve"); setReference(""); setReason(""); }, [row?.id]);
  if (!row) return null;
  const busy = approve.isPending || reject.isPending;
  async function go() {
    try {
      if (mode === "approve") {
        await approve.mutateAsync({ id: row!.id, reference: reference.trim() || undefined });
        toast.success("Refund approved — paid out of its account");
      } else {
        await reject.mutateAsync({ id: row!.id, reason: reason.trim() });
        toast.success("Refund rejected");
      }
      onClose();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not decide it");
    }
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Customer refund — {row.title}</DialogTitle>
          <DialogDescription>
            {row.amountMinor !== undefined && <MoneyDisplay minor={row.amountMinor} currency={row.currency ?? "AED"} className="font-semibold text-foreground" />}
            {" · "}{row.subtitle}{row.raisedBy ? ` · raised by ${row.raisedBy}` : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="flex gap-1 rounded-md bg-surface-muted p-1 text-sm">
          {(["approve", "reject"] as const).map((m) => (
            <button key={m} type="button" onClick={() => setMode(m)} className={`flex-1 rounded px-3 py-1.5 ${mode === m ? "bg-surface font-medium shadow-sm" : "text-foreground-muted"}`}>
              {m === "approve" ? "Approve" : "Reject"}
            </button>
          ))}
        </div>
        {mode === "approve" ? (
          <div className="space-y-1">
            <Label htmlFor="crv-ref">Bank reference</Label>
            <Input id="crv-ref" value={reference} maxLength={120} placeholder="Leave empty to keep the one it was raised with" onChange={(e) => setReference(e.target.value)} />
            <p className="text-xs text-foreground-muted">Approving pays it: the money goes out of its account on its day.</p>
          </div>
        ) : (
          <div className="space-y-1">
            <Label htmlFor="crv-reason">Reason</Label>
            <Textarea id="crv-reason" rows={3} value={reason} maxLength={500} placeholder="Wrong account, amount not agreed…" onChange={(e) => setReason(e.target.value)} />
          </div>
        )}
        <DialogFooter className="gap-2 sm:justify-between">
          <Link href={row.href} className="inline-flex items-center gap-1 self-center text-sm text-primary hover:underline">Open the invoice <ArrowUpRight className="h-3.5 w-3.5" /></Link>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
            {mode === "approve"
              ? <Button loading={busy} onClick={() => void go()}><Check className="h-4 w-4" /> Approve</Button>
              : <Button variant="destructive" loading={busy} disabled={reason.trim().length < 3} onClick={() => void go()}><X className="h-4 w-4" /> Reject</Button>}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
