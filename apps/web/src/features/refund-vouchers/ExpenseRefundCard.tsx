"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Ban, Loader2, Paperclip, RotateCcw, Scissors, Undo2, Upload, X } from "lucide-react";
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
import { useExpenseCategories } from "@/features/expense-categories/api";
import { CategoryPicker, choiceComplete, type CategoryChoice } from "@/features/expense-categories/CategoryPicker";
import { useCancelPurchase, useCloseWithDeduction, useCreateRefundVoucher, useReopenRefund, useUndoCancellation, useVoidRefundVoucher } from "./api";

/*
 * On an expense (2026-12-10): cancelling a purchase after it was paid, and the vendor's money coming back.
 *
 *   - "Cancel purchase" on an approved expense paid in full, or in part on payment vouchers — the payment stays (the
 *     money did leave); a reversal takes it out of spending from the day it was cancelled, and the vendor owes back
 *     what was paid. The unpaid rest of a part-paid one is no longer owed.
 *   - "Record refund" — a refund voucher: what came back, when, how and into which account. Part or all of it.
 *   - A refund voucher is voided, never edited. A cancellation is undone while no refund stands on it.
 *   - "Close with deduction" — the vendor kept part of it and confirmed so: what is still owed back becomes a charge
 *     expense, with the vendor's confirmation attached. "Reopen" takes that back.
 *
 * On the reversal, and on the vendor's charge, there is only a line saying which purchase it belongs to: both are
 * changed from that purchase.
 */
const today = () => new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
const major = (minor: number) => (minor / 100).toFixed(2);
const typedMinor = (v: string) => {
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? toMinor(n) : 0;
};
const TONE = { refund_pending: "warning", partially_refunded: "primary", fully_refunded: "success", closed_with_deduction: "neutral" } as const;
const MAX_FILES = 10;
/** Expenses another part of finance owns: cancelled there. */
const OWN_WAY = new Set(["bill"]);

/** Whether this expense's purchase could be cancelled here — the server decides; this only hides a button that would be refused. */
export function cancellable(expense: Expense & { payroll?: unknown }): boolean {
  const somePaid = Boolean(expense.paidOn) || (expense.partPaid?.paidMinor ?? 0) > 0;
  return expense.status === "approved" && somePaid && !expense.cancellation && !expense.cancels && !expense.chargeOf && !expense.payroll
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
  // Part paid on payment vouchers: the vendor owes back what was paid, and the rest is no longer owed to them.
  const part = !expense.paidOn ? expense.partPaid : undefined;
  const paidMinor = part ? part.paidMinor : expense.totalMinor;
  const lastPaid = expense.paidOn ?? (expense.voucherPayments ?? []).map((v) => v.paidOn).sort().pop() ?? "";
  const problem = !day ? "Pick the day it was cancelled" : lastPaid && day < lastPaid ? `It was ${part ? "last paid" : "paid"} on ${lastPaid}` : reason.trim().length < 3 ? "Say why it was cancelled" : "";

  async function submit() {
    try {
      await cancel.mutateAsync({ cancelledOn: day, reason: reason.trim() });
      toast.success(`${expense.expenseNumber} cancelled — ${formatMoney(paidMinor, expense.currency)} is owed back`);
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
              Its payment stays as it is — {formatMoney(paidMinor, expense.currency)} did leave the account. From the day it was cancelled it no
              longer counts as spending, and the vendor owes the money back until a refund is recorded.
              {part && <> The {formatMoney(part.leftMinor, expense.currency)} not paid yet is no longer owed to the vendor.</>}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="cancel-day">Cancelled on <span className="text-danger">*</span></Label>
              <Input id="cancel-day" type="date" value={day} min={lastPaid || undefined} max={today()} onChange={(e) => setDay(e.target.value)} className="w-44" />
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
  const close = useCloseWithDeduction(expense.id);
  const reopen = useReopenRefund(expense.id);
  const { data: categoryList } = useExpenseCategories();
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
  // Close with what the vendor kept.
  const own: CategoryChoice = { category: expense.category, subcategory: expense.subcategory ?? "" };
  const [closeOpen, setCloseOpen] = useState(false);
  const [closeDay, setCloseDay] = useState(today());
  const [closeReason, setCloseReason] = useState("");
  const [closeCategory, setCloseCategory] = useState<CategoryChoice>(own);
  const [closeVat, setCloseVat] = useState("");
  const [proof, setProof] = useState<UploadedExpenseFile[]>([]);
  const [proofUploading, setProofUploading] = useState(0);
  const proofRef = useRef<HTMLInputElement>(null);
  const [reopenOpen, setReopenOpen] = useState(false);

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
  // On what the vendor kept: only where it came from.
  if (expense.chargeOf) {
    return (
      <div className="rounded-lg border border-border bg-surface-muted p-4 text-sm">
        <p className="font-medium">What the vendor kept on a cancelled purchase</p>
        <p className="mt-0.5 text-foreground-muted">
          <Link href={`/expenses/${expense.chargeOf.id}`} className="font-medium text-primary hover:underline">{expense.chargeOf.number}</Link> was
          cancelled after it was paid and closed with this deduction. It is changed only from there: reopen its refund to remove it.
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
  const closed = c.closed;
  const lastRefund = refunds.map((r) => r.receivedOn).sort().pop() ?? "";
  const closeFrom = lastRefund > c.cancelledOn ? lastRefund : c.cancelledOn;
  const vat = Number(closeVat) || 0;
  // Sent only when it was changed: the purchase's own category is the default, whatever list it came from.
  const categoryChanged = closeCategory.category !== own.category || closeCategory.subcategory !== own.subcategory;
  const closeProblem = !closeDay ? "Pick the day the vendor confirmed it"
    : closeDay < closeFrom ? `Not before ${closeFrom}`
    : closeReason.trim().length < 3 ? "Say what the vendor kept it for"
    : categoryChanged && !choiceComplete(categoryList, closeCategory) ? "Choose the category and subcategory"
    : vat < 0 || vat > 100 ? "VAT is between 0 and 100"
    : proofUploading ? "The file is still uploading"
    : !proof.length ? "Attach the vendor's confirmation" : "";

  function openClose() {
    setCloseDay(today() < closeFrom ? closeFrom : today()); setCloseReason(""); setCloseCategory(own); setCloseVat(""); setProof([]);
    setCloseOpen(true);
  }

  async function addProof(list: FileList | null) {
    for (const file of Array.from(list ?? []).slice(0, MAX_FILES - proof.length - proofUploading)) {
      setProofUploading((n) => n + 1);
      try {
        const form = new FormData();
        form.append("file", file);
        const up = await api.postForm<UploadedExpenseFile>("expenses/uploads", form);
        setProof((f) => [...f, up]);
      } catch (err) {
        toast.error(`${file.name}: ${err instanceof ApiError ? err.message : "could not upload"}`);
      } finally {
        setProofUploading((n) => n - 1);
      }
    }
    if (proofRef.current) proofRef.current.value = "";
  }

  async function doClose() {
    try {
      await close.mutateAsync({
        closedOn: closeDay, reason: closeReason.trim(),
        ...(categoryChanged ? { category: closeCategory.category, subcategory: closeCategory.subcategory || undefined } : {}),
        ...(vat > 0 ? { taxPct: vat } : {}),
        attachments: proof.map((f) => ({ name: f.name, key: f.key })),
      });
      toast.success(`${expense.expenseNumber} closed — ${formatMoney(left, expense.currency)} kept by the vendor is booked as a charge`);
      setCloseOpen(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "It could not be closed");
    }
  }

  async function doReopen() {
    try {
      await reopen.mutateAsync();
      toast.success(`${expense.expenseNumber} reopened — the vendor owes the money back again`);
      setReopenOpen(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "It could not be reopened");
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium">Purchase cancelled on {c.cancelledOn}</p>
        <Badge tone={TONE[c.status]}>{EXPENSE_REFUND_STATUS_LABELS[c.status]}</Badge>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {left > 0 && can("expense:update") && (
            <Button size="sm" onClick={openRefund}><RotateCcw className="h-4 w-4" /> Record refund</Button>
          )}
          {/* The vendor kept the rest and confirmed it: no more is coming. */}
          {left > 0 && !closed && can("expense:approve") && (
            <Button variant="outline" size="sm" onClick={openClose} title="The vendor kept the rest as a cancellation charge, and confirmed it in writing">
              <Scissors className="h-4 w-4" /> Close with deduction
            </Button>
          )}
          {closed && can("expense:approve") && (
            <Button variant="outline" size="sm" onClick={() => setReopenOpen(true)}><Undo2 className="h-4 w-4" /> Reopen</Button>
          )}
          {refunds.length === 0 && !closed && can("expense:approve") && (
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
        {closed
          ? <div><p className="text-xs text-foreground-muted">Kept by the vendor</p><p className="font-semibold tabular-nums">{formatMoney(closed.deductedMinor, expense.currency)}</p></div>
          : <div><p className="text-xs text-foreground-muted">Still owed back</p><p className="font-semibold tabular-nums">{formatMoney(left, expense.currency)}</p></div>}
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-surface-muted" role="img" aria-label={`${pct}% of the money has come back`}>
        <div className="h-full rounded-full bg-success" style={{ width: `${pct}%` }} />
      </div>

      {/* Cancelled while only part paid: the rest was never paid. */}
      {(c.unpaidMinor ?? 0) > 0 && (
        <p className="text-xs text-foreground-muted">
          It was part paid when it was cancelled: {formatMoney(c.unpaidMinor ?? 0, expense.currency)} of {formatMoney(expense.totalMinor, expense.currency)} was
          never paid and is no longer owed to the vendor.
        </p>
      )}
      {closed && (
        <p className="rounded-md border border-border bg-surface px-3 py-2 text-foreground-muted">
          Closed on {closed.on}{closed.byName ? ` by ${closed.byName}` : ""}: {closed.reason}.
          {closed.charge && <> The {formatMoney(closed.deductedMinor, expense.currency)} the vendor kept is booked as <Link href={`/expenses/${closed.charge.id}`} className="font-medium text-primary hover:underline">{closed.charge.number}</Link>, with the vendor&apos;s confirmation on it.</>}
        </p>
      )}

      {refunds.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border bg-surface">
          {refunds.map((r) => (
            <li key={r.voucherId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <span className="font-medium">{r.voucherNumber}</span>
              <span className="text-foreground-muted">{r.receivedOn}</span>
              <span className="text-foreground-muted">{[r.paymentMethod ? paymentMethodLabel(r.paymentMethod) : "", r.accountName, r.reference].filter(Boolean).join(" · ")}</span>
              <span className="ml-auto font-medium tabular-nums">{formatMoney(r.amountMinor, expense.currency)}</span>
              {!closed && can("expense:approve") && (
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
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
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

      {/* Close with what the vendor kept */}
      <Dialog open={closeOpen} onOpenChange={setCloseOpen}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Close {expense.expenseNumber} with a deduction?</DialogTitle>
            <DialogDescription>
              The vendor keeps the {formatMoney(left, expense.currency)} still owed back, and has confirmed it. That amount is booked as a charge
              expense on the day you pick, and nothing more is expected. Without the vendor&apos;s confirmation, leave it owed.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="close-day">Confirmed on <span className="text-danger">*</span></Label>
              <Input id="close-day" type="date" value={closeDay} min={closeFrom} max={today()} onChange={(e) => setCloseDay(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="close-vat">VAT inside it (%)</Label>
              <Input id="close-vat" inputMode="decimal" value={closeVat} placeholder="0" onChange={(e) => setCloseVat(e.target.value)} />
              <p className="text-xs text-foreground-muted">Only if the vendor billed the charge with VAT.</p>
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="close-reason">What the vendor kept it for <span className="text-danger">*</span></Label>
              <Textarea id="close-reason" rows={2} value={closeReason} maxLength={500} placeholder="Cancellation charge, restocking fee…" onChange={(e) => setCloseReason(e.target.value)} />
            </div>
            <CategoryPicker categories={categoryList ?? []} value={closeCategory} onChange={setCloseCategory} idPrefix="close" loading={!categoryList} />
            {!categoryChanged && <p className="-mt-1 text-xs text-foreground-muted sm:col-span-2">Left as it is, the charge is filed where the purchase was.</p>}
            <div className="space-y-1.5 sm:col-span-2">
              <input ref={proofRef} type="file" multiple hidden onChange={(e) => void addProof(e.target.files)} />
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => proofRef.current?.click()} disabled={proof.length + proofUploading >= MAX_FILES}>
                  {proof.length ? <Paperclip className="h-4 w-4" /> : <Upload className="h-4 w-4" />} {proof.length ? "Add another" : "Attach the vendor's confirmation"}
                </Button>
                {!proof.length && !proofUploading && <span className="text-xs text-danger">Required</span>}
                {proofUploading > 0 && <span className="inline-flex items-center gap-1.5 text-xs text-foreground-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Uploading…</span>}
                {proof.map((f) => (
                  <span key={f.key} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs">
                    {f.name}
                    <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setProof((list) => list.filter((x) => x.key !== f.key))}><X className="h-3 w-3" /></button>
                  </span>
                ))}
              </div>
            </div>
          </div>
          {closeProblem && closeReason.trim().length >= 3 && <p className="text-xs text-danger">{closeProblem}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setCloseOpen(false)}>Keep it owed</Button>
            <Button onClick={doClose} loading={close.isPending} disabled={Boolean(closeProblem)} title={closeProblem || undefined}>Close with deduction</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reopen one closed with a deduction */}
      <Dialog open={reopenOpen} onOpenChange={setReopenOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Reopen {expense.expenseNumber}?</DialogTitle>
            <DialogDescription>
              The charge{closed?.charge ? ` ${closed.charge.number}` : ""} is removed and the {formatMoney(closed?.deductedMinor ?? 0, expense.currency)} the
              vendor kept is owed back again. Nothing in the bank changes.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReopenOpen(false)}>Keep it closed</Button>
            <Button onClick={doReopen} loading={reopen.isPending}>Reopen</Button>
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
