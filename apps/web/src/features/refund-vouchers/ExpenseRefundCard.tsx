"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Ban, Loader2, Paperclip, RotateCcw, Undo2, Upload, X } from "lucide-react";
import {
  EXPENSE_REFUND_STATUS_LABELS, expensePaymentMethodSchema, formatMoney, paymentMethodLabel, referenceNeeded, toMinor,
  type Expense, type UploadedExpenseFile,
} from "@delta/shared";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ApiError, api } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useCan } from "@/lib/use-can";
import { useBankAccounts } from "@/features/banking/api";
import { useOrganization } from "@/features/organization/api";
import { useCancelPurchase, useCreateRefundVoucher, useUndoCancellation, useVoidRefundVoucher } from "./api";

/*
 * On an expense (2026-12-10): cancelling a purchase after it was paid, and the vendor's money coming back.
 *
 *   - "Cancel purchase" on an approved expense paid in full — the payment stays (the money did leave); a reversal
 *     takes it out of spending from the day it was cancelled, and the vendor owes it back.
 *   - "Record refund" — a refund voucher: what came back, when, how and into which account. Part or all of it.
 *   - A refund voucher is voided, never edited. A cancellation is undone while no refund stands on it.
 *
 * On the reversal itself there is only a line saying which purchase it cancels: it is changed from that purchase.
 */
const today = () => new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
const major = (minor: number) => (minor / 100).toFixed(2);
const typedMinor = (v: string) => {
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? toMinor(n) : 0;
};
const TONE = { refund_pending: "warning", partially_refunded: "primary", fully_refunded: "success" } as const;
const MAX_FILES = 10;
/** Expenses another part of finance owns: cancelled there. */
const OWN_WAY = new Set(["bill"]);

/** Whether this expense's purchase could be cancelled here — the server decides; this only hides a button that would be refused. */
export function cancellable(expense: Expense & { payroll?: unknown }): boolean {
  return expense.status === "approved" && Boolean(expense.paidOn) && !expense.cancellation && !expense.cancels && !expense.payroll
    && !OWN_WAY.has(expense.source ?? "") && expense.totalMinor > 0;
}

/** The "Cancel purchase" button and its dialog, for the expense page's own row of actions. */
export function CancelPurchaseButton({ expense }: { expense: Expense }) {
  const { can } = useCan();
  const cancel = useCancelPurchase(expense.id);
  const [open, setOpen] = useState(false);
  const [day, setDay] = useState(today());
  const [reason, setReason] = useState("");
  if (!cancellable(expense) || !can("expense:approve")) return null;
  const problem = !day ? "Pick the day it was cancelled" : expense.paidOn && day < expense.paidOn ? `It was paid on ${expense.paidOn}` : reason.trim().length < 3 ? "Say why it was cancelled" : "";

  async function submit() {
    try {
      await cancel.mutateAsync({ cancelledOn: day, reason: reason.trim() });
      toast.success(`${expense.expenseNumber} cancelled — ${formatMoney(expense.totalMinor, expense.currency)} is owed back`);
      setOpen(false);
      setReason("");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The purchase could not be cancelled");
    }
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} title="The order was cancelled after it was paid — the vendor owes the money back">
        <RotateCcw className="h-4 w-4" /> Cancel purchase
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel the purchase on {expense.expenseNumber}?</DialogTitle>
            <DialogDescription>
              Its payment stays as it is — {formatMoney(expense.totalMinor, expense.currency)} did leave the account. From the day it was cancelled it no
              longer counts as spending, and the vendor owes the money back until a refund is recorded.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="cancel-day">Cancelled on <span className="text-danger">*</span></Label>
              <Input id="cancel-day" type="date" value={day} min={expense.paidOn} max={today()} onChange={(e) => setDay(e.target.value)} className="w-44" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cancel-reason">Why <span className="text-danger">*</span></Label>
              <Textarea id="cancel-reason" rows={3} value={reason} maxLength={500} placeholder="The vendor could not deliver, it was ordered twice…" onChange={(e) => setReason(e.target.value)} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Keep it</Button>
            <Button onClick={submit} loading={cancel.isPending} disabled={Boolean(problem)} title={problem || undefined}>Cancel the purchase</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** What a cancelled purchase shows on its expense: what is owed back, what came, and the actions on it. */
export function ExpenseRefundCard({ expense }: { expense: Expense }) {
  const { can } = useCan();
  const c = expense.cancellation;
  const undo = useUndoCancellation(expense.id);
  const create = useCreateRefundVoucher();
  const voidRefund = useVoidRefundVoucher();
  const { data: org } = useOrganization();
  const { data: accountList } = useBankAccounts({ isActive: "true", pageSize: 100, sort: "name", dir: "asc" });
  const accounts = (accountList?.data ?? []).filter((a) => a.currency === expense.currency);

  const [open, setOpen] = useState(false);
  const [payer, setPayer] = useState("");
  const [amount, setAmount] = useState("");
  const [day, setDay] = useState(today());
  const [method, setMethod] = useState<string>("bank_transfer");
  const [accountId, setAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [files, setFiles] = useState<UploadedExpenseFile[]>([]);
  const [uploading, setUploading] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const [voiding, setVoiding] = useState<{ id: string; number: string } | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [undoOpen, setUndoOpen] = useState(false);

  // The method's own account (Settings → Where payments go), when it is one in this currency.
  useEffect(() => {
    if (!open || !accounts.length) return;
    const own = (org as { paymentAccounts?: Record<string, string> } | undefined)?.paymentAccounts?.[method] ?? "";
    setAccountId((have) => (accounts.some((a) => a.id === own) ? own : accounts.some((a) => a.id === have) ? have : ""));
  }, [open, method, org, accounts.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // On the reversal: only where it came from.
  if (expense.cancels) {
    return (
      <div className="rounded-lg border border-border bg-surface-muted p-4 text-sm">
        <p className="font-medium">Reversal of a cancelled purchase</p>
        <p className="mt-0.5 text-foreground-muted">
          It takes <Link href={`/expenses/${expense.cancels.id}`} className="font-medium text-primary hover:underline">{expense.cancels.number}</Link> out
          of spending from the day its purchase was cancelled. It is changed only from there: undo the cancellation to remove it.
        </p>
      </div>
    );
  }
  if (!c) return null;

  const left = c.leftMinor;
  const amountMinor = typedMinor(amount);
  const needsRef = referenceNeeded(method);
  const problem = !payer.trim() ? "Say who sent the money back"
    : amountMinor <= 0 ? "Enter what came back"
    : amountMinor > left ? `Only ${formatMoney(left, expense.currency)} is still owed back`
    : !day ? "Pick the day it came back"
    : !accountId ? "Pick the account it came into"
    : needsRef && !reference.trim() ? "Enter the bank reference"
    : uploading ? "The file is still uploading" : "";

  function openRefund() {
    setAmount(major(left)); setDay(today()); setReference(""); setNotes(""); setFiles([]);
    setOpen(true);
  }

  async function addFiles(list: FileList | null) {
    for (const file of Array.from(list ?? []).slice(0, MAX_FILES - files.length - uploading)) {
      setUploading((n) => n + 1);
      try {
        const form = new FormData();
        form.append("file", file);
        const up = await api.postForm<UploadedExpenseFile>("expenses/uploads", form);
        setFiles((f) => [...f, up]);
      } catch (err) {
        toast.error(`${file.name}: ${err instanceof ApiError ? err.message : "could not upload"}`);
      } finally {
        setUploading((n) => n - 1);
      }
    }
    if (fileRef.current) fileRef.current.value = "";
  }

  async function submit() {
    try {
      const v = await create.mutateAsync({
        expenseId: expense.id, payerName: payer.trim(), amountMinor, receivedOn: day, paymentMethod: expensePaymentMethodSchema.parse(method),
        bankAccountId: accountId, reference: reference.trim() || undefined, notes: notes.trim() || undefined,
        attachments: files.map((f) => ({ name: f.name, key: f.key })),
      });
      toast.success(`${v.voucherNumber} recorded — ${formatMoney(v.amountMinor, v.currency)} back into ${v.bankAccountName}`);
      setOpen(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The refund could not be recorded");
    }
  }

  async function doVoid() {
    if (!voiding) return;
    try {
      await voidRefund.mutateAsync({ id: voiding.id, reason: voidReason.trim() });
      toast.success(`${voiding.number} voided — the vendor owes it again`);
      setVoiding(null);
      setVoidReason("");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The refund voucher could not be voided");
    }
  }

  async function doUndo() {
    try {
      await undo.mutateAsync();
      toast.success(`${expense.expenseNumber} is an ordinary paid expense again`);
      setUndoOpen(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The cancellation could not be undone");
    }
  }

  const refunds = expense.refunds ?? [];
  const pct = c.refundableMinor > 0 ? Math.min(100, Math.round((c.refundedMinor / c.refundableMinor) * 100)) : 0;

  return (
    <div className="space-y-3 rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium">Purchase cancelled on {c.cancelledOn}</p>
        <Badge tone={TONE[c.status]}>{EXPENSE_REFUND_STATUS_LABELS[c.status]}</Badge>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {left > 0 && can("expense:update") && (
            <Button size="sm" onClick={openRefund}><RotateCcw className="h-4 w-4" /> Record refund</Button>
          )}
          {refunds.length === 0 && can("expense:approve") && (
            <Button variant="outline" size="sm" onClick={() => setUndoOpen(true)}><Undo2 className="h-4 w-4" /> Undo cancellation</Button>
          )}
        </div>
      </div>
      <p className="text-foreground-muted">
        {c.reason}{c.byName ? ` — ${c.byName}` : ""}. The payment stays as it was made
        {c.reversal && <>; <Link href={`/expenses/${c.reversal.id}`} className="font-medium text-primary hover:underline">{c.reversal.number}</Link> takes it out of spending from that day</>}.
      </p>

      <div className="grid gap-3 sm:grid-cols-3">
        <div><p className="text-xs text-foreground-muted">Paid to the vendor</p><p className="font-semibold tabular-nums">{formatMoney(c.refundableMinor, expense.currency)}</p></div>
        <div><p className="text-xs text-foreground-muted">Refund received</p><p className="font-semibold tabular-nums text-success">{formatMoney(c.refundedMinor, expense.currency)}</p></div>
        <div><p className="text-xs text-foreground-muted">Still owed back</p><p className="font-semibold tabular-nums">{formatMoney(left, expense.currency)}</p></div>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-surface-muted" role="img" aria-label={`${pct}% of the money has come back`}>
        <div className="h-full rounded-full bg-success" style={{ width: `${pct}%` }} />
      </div>

      {refunds.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border bg-surface">
          {refunds.map((r) => (
            <li key={r.voucherId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <span className="font-medium">{r.voucherNumber}</span>
              <span className="text-foreground-muted">{r.receivedOn}</span>
              <span className="text-foreground-muted">{[r.paymentMethod ? paymentMethodLabel(r.paymentMethod) : "", r.accountName, r.reference].filter(Boolean).join(" · ")}</span>
              <span className="ml-auto font-medium tabular-nums">{formatMoney(r.amountMinor, expense.currency)}</span>
              {can("expense:approve") && (
                <Button variant="ghost" size="sm" onClick={() => setVoiding({ id: r.voucherId, number: r.voucherNumber })} aria-label={`Void ${r.voucherNumber}`}>
                  <Ban className="h-4 w-4" /> Void
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {/* Record refund */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Record a refund on {expense.expenseNumber}</DialogTitle>
            <DialogDescription>
              {formatMoney(left, expense.currency)} is still owed back. Enter what came into the account — less than that leaves the rest owed.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="rv-payer">Refund from <span className="text-danger">*</span></Label>
              <Input id="rv-payer" value={payer} maxLength={160} placeholder="The vendor's name" onChange={(e) => setPayer(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rv-amount">Amount received ({expense.currency}) <span className="text-danger">*</span></Label>
              <Input id="rv-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              {amountMinor > 0 && amountMinor < left && <p className="text-xs text-foreground-muted">{formatMoney(left - amountMinor, expense.currency)} stays owed back</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rv-day">Received on <span className="text-danger">*</span></Label>
              <Input id="rv-day" type="date" value={day} min={expense.paidOn} max={today()} onChange={(e) => setDay(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label>How it came <span className="text-danger">*</span></Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {expensePaymentMethodSchema.options.map((m) => <SelectItem key={m} value={m}>{paymentMethodLabel(m)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Into account <span className="text-danger">*</span></Label>
              <Select value={accountId} onValueChange={setAccountId}>
                <SelectTrigger><SelectValue placeholder={accounts.length ? "Pick the account" : `No ${expense.currency} account`} /></SelectTrigger>
                <SelectContent>
                  {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.accountName} ({a.currency})</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="rv-ref">Bank reference {needsRef && <span className="text-danger">*</span>}</Label>
              <Input id="rv-ref" value={reference} maxLength={120} onChange={(e) => setReference(e.target.value)} />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="rv-notes">Notes</Label>
              <Textarea id="rv-notes" rows={2} value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <input ref={fileRef} type="file" multiple hidden onChange={(e) => void addFiles(e.target.files)} />
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()} disabled={files.length + uploading >= MAX_FILES}>
                  {files.length ? <Paperclip className="h-4 w-4" /> : <Upload className="h-4 w-4" />} {files.length ? "Add another" : "Attach the refund advice"}
                </Button>
                {uploading > 0 && <span className="inline-flex items-center gap-1.5 text-xs text-foreground-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Uploading…</span>}
                {files.map((f) => (
                  <span key={f.key} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs">
                    {f.name}
                    <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((list) => list.filter((x) => x.key !== f.key))}><X className="h-3 w-3" /></button>
                  </span>
                ))}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Not now</Button>
            <Button onClick={submit} loading={create.isPending} disabled={Boolean(problem)} title={problem || undefined}>Record refund</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Void a refund voucher */}
      <Dialog open={Boolean(voiding)} onOpenChange={(o) => { if (!o) { setVoiding(null); setVoidReason(""); } }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Void {voiding?.number}?</DialogTitle>
            <DialogDescription>Its line leaves the bank account and the vendor owes the money back again. The voucher stays on record, voided.</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="rv-void-reason">Why <span className="text-danger">*</span></Label>
            <Textarea id="rv-void-reason" rows={3} value={voidReason} maxLength={500} placeholder="Recorded twice, the wrong amount…" onChange={(e) => setVoidReason(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => { setVoiding(null); setVoidReason(""); }}>Keep it</Button>
            <Button variant="destructive" onClick={doVoid} loading={voidRefund.isPending} disabled={voidReason.trim().length < 3}>Void the refund</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Undo the cancellation */}
      <Dialog open={undoOpen} onOpenChange={setUndoOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Undo the cancellation of {expense.expenseNumber}?</DialogTitle>
            <DialogDescription>
              Its reversal{c.reversal ? ` ${c.reversal.number}` : ""} is removed and it counts as spending again — an ordinary paid expense. Nothing in the bank changes.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setUndoOpen(false)}>Keep it cancelled</Button>
            <Button onClick={doUndo} loading={undo.isPending}>Undo the cancellation</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
