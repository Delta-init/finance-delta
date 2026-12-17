"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { Ban, Check, Loader2, Paperclip, RotateCcw, Scissors, Undo2, Upload, X } from "lucide-react";
import {
  CUSTOMER_REFUND_STATUS_LABELS, INVOICE_REFUND_STATUS_LABELS, expensePaymentMethodSchema, formatMoney, paymentMethodLabel, referenceNeeded, toMinor,
  type CustomerRefund, type Invoice, type UploadedExpenseFile,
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
import {
  useApproveCustomerRefund, useCancelEnrolment, useCloseWithFee, useCreateCustomerRefund, useCustomerRefunds, useRejectCustomerRefund,
  useReopenInvoiceRefund, useUndoInvoiceCancellation, useVoidCustomerRefund,
} from "./api";

/*
 * On an invoice (2026-12-17): cancelling it after it was paid, and the customer's money going back.
 *
 *   - "Cancel enrolment" — the payments stay (the money did come in); a credit note takes the invoice out of income
 *     from the day it was cancelled, what was unpaid is no longer owed, and what was paid is owed back.
 *   - "Raise refund" — a customer refund voucher: what goes back, when, how and from which account. It waits for
 *     somebody else to approve it; approved, its line leaves the account.
 *   - One waiting is rejected; one paid is voided — never edited. A cancellation is undone while none stands on it.
 *   - "Close, keep a fee" — the academy keeps what is still owed back, and told the customer so: it is income again.
 *     "Reopen" takes that back.
 */
const today = () => new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
const major = (minor: number) => (minor / 100).toFixed(2);
const typedMinor = (v: string) => {
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? toMinor(n) : 0;
};
const TONE = { refund_due: "warning", partially_refunded: "primary", fully_refunded: "success", closed_with_fee: "neutral" } as const;
const VOUCHER_TONE = { pending: "warning", paid: "success", rejected: "neutral", voided: "neutral" } as const;
const MAX_FILES = 10;

/** Files go up the way an expense's do, and come back as keys the voucher or the fee keeps. */
function useUploads() {
  const [files, setFiles] = useState<UploadedExpenseFile[]>([]);
  const [uploading, setUploading] = useState(0);
  const ref = useRef<HTMLInputElement>(null);
  async function add(list: FileList | null) {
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
    if (ref.current) ref.current.value = "";
  }
  return { files, setFiles, uploading, ref, add };
}

function FilePicker({ u, label, required }: { u: ReturnType<typeof useUploads>; label: string; required?: boolean }) {
  return (
    <div className="space-y-1.5 sm:col-span-2">
      <input ref={u.ref} type="file" multiple hidden onChange={(e) => void u.add(e.target.files)} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => u.ref.current?.click()} disabled={u.files.length + u.uploading >= MAX_FILES}>
          {u.files.length ? <Paperclip className="h-4 w-4" /> : <Upload className="h-4 w-4" />} {u.files.length ? "Add another" : label}
        </Button>
        {required && !u.files.length && !u.uploading && <span className="text-xs text-danger">Required</span>}
        {u.uploading > 0 && <span className="inline-flex items-center gap-1.5 text-xs text-foreground-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Uploading…</span>}
        {u.files.map((f) => (
          <span key={f.key} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs">
            {f.name}
            <button type="button" aria-label={`Remove ${f.name}`} onClick={() => u.setFiles((list) => list.filter((x) => x.key !== f.key))}><X className="h-3 w-3" /></button>
          </span>
        ))}
      </div>
    </div>
  );
}

/** Whether this invoice could be cancelled here — the server decides; this only hides a button that would be refused. */
export function enrolmentCancellable(invoice: Invoice): boolean {
  return !invoice.cancellation && invoice.status !== "void" && invoice.status !== "draft" && (invoice.payments?.length ?? 0) > 0
    && invoice.approval?.state !== "pending";
}

/** The "Cancel enrolment" button and its dialog, for the invoice page's own row of actions. */
export function CancelEnrolmentButton({ invoice }: { invoice: Invoice }) {
  const { can } = useCan();
  const cancel = useCancelEnrolment(invoice.id);
  const [open, setOpen] = useState(false);
  const [day, setDay] = useState(today());
  const [reason, setReason] = useState("");
  if (!enrolmentCancellable(invoice) || !can("invoice:approve")) return null;
  const paidMinor = (invoice.payments ?? []).reduce((n, p) => n + p.amountMinor, 0);
  const lastPaid = (invoice.payments ?? []).map((p) => p.paidOn).sort().pop() ?? "";
  const problem = !day ? "Pick the day it was cancelled" : lastPaid && day < lastPaid ? `It was last paid on ${lastPaid}` : reason.trim().length < 3 ? "Say why it was cancelled" : "";

  async function submit() {
    try {
      await cancel.mutateAsync({ cancelledOn: day, reason: reason.trim() });
      toast.success(`${invoice.invoiceNumber} cancelled — ${formatMoney(paidMinor, invoice.currency)} is owed back to ${invoice.customerName}`);
      setOpen(false);
      setReason("");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The enrolment could not be cancelled");
    }
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} title="Cancelled after money was paid — the customer is owed it back">
        <RotateCcw className="h-3.5 w-3.5" /> Cancel enrolment
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel {invoice.invoiceNumber}?</DialogTitle>
            <DialogDescription>
              Its payments stay as they are — {formatMoney(paidMinor, invoice.currency)} did come in. A credit note takes the invoice out of income and
              VAT from the day it was cancelled, and {invoice.customerName} is owed the money back until refunds are paid.
              {invoice.balanceMinor > 0 && <> The {formatMoney(invoice.balanceMinor, invoice.currency)} not paid yet is no longer owed.</>}
              {" "}No more of the course opens in the LMS.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="ce-day">Cancelled on <span className="text-danger">*</span></Label>
              <Input id="ce-day" type="date" value={day} min={lastPaid || undefined} max={today()} onChange={(e) => setDay(e.target.value)} className="w-44" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ce-reason">Why <span className="text-danger">*</span></Label>
              <Textarea id="ce-reason" rows={3} value={reason} maxLength={500} placeholder="Moved abroad, course not suitable…" onChange={(e) => setReason(e.target.value)} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Keep it</Button>
            <Button onClick={submit} loading={cancel.isPending} disabled={Boolean(problem)} title={problem || undefined}>Cancel the enrolment</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** What a cancelled invoice shows: what is owed back, what went, what waits, and the actions on it. */
export function InvoiceRefundCard({ invoice }: { invoice: Invoice }) {
  const { can } = useCan();
  const { data: session } = useSession();
  const me = session?.user?.id ?? "";
  const c = invoice.cancellation;
  const { data: voucherList } = useCustomerRefunds({ invoiceId: invoice.id, pageSize: 50, sort: "date", dir: "asc" }, Boolean(c));
  const undo = useUndoInvoiceCancellation(invoice.id);
  const close = useCloseWithFee(invoice.id);
  const reopen = useReopenInvoiceRefund(invoice.id);
  const create = useCreateCustomerRefund();
  const approve = useApproveCustomerRefund();
  const reject = useRejectCustomerRefund();
  const voidIt = useVoidCustomerRefund();
  const { data: org } = useOrganization();
  const { data: accountList } = useBankAccounts({ isActive: "true", pageSize: 100, sort: "name", dir: "asc" });
  const accounts = (accountList?.data ?? []).filter((a) => a.currency === invoice.currency);

  const [open, setOpen] = useState(false);
  const [payee, setPayee] = useState("");
  const [amount, setAmount] = useState("");
  const [day, setDay] = useState(today());
  const [method, setMethod] = useState<string>("bank_transfer");
  const [accountId, setAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const files = useUploads();
  const proof = useUploads();
  // One dialog for approving, rejecting and voiding a voucher.
  const [acting, setActing] = useState<{ kind: "approve" | "reject" | "void"; v: CustomerRefund } | null>(null);
  const [actReason, setActReason] = useState("");
  const [actRef, setActRef] = useState("");
  const [undoOpen, setUndoOpen] = useState(false);
  const [closeOpen, setCloseOpen] = useState(false);
  const [closeDay, setCloseDay] = useState(today());
  const [closeReason, setCloseReason] = useState("");
  const [reopenOpen, setReopenOpen] = useState(false);

  // The method's own account (Settings → Where payments go), when it is one in this currency.
  useEffect(() => {
    if (!open || !accounts.length) return;
    const own = (org as { paymentAccounts?: Record<string, string> } | undefined)?.paymentAccounts?.[method] ?? "";
    setAccountId((have) => (accounts.some((a) => a.id === own) ? own : accounts.some((a) => a.id === have) ? have : ""));
  }, [open, method, org, accounts.length]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!c) return null;
  const cur = invoice.currency;
  const vouchers = voucherList?.data ?? [];
  const standing = vouchers.filter((v) => v.status === "pending" || v.status === "paid");
  const closed = c.closed;
  const owed = Math.max(0, c.refundableMinor - c.refundedMinor);
  const amountMinor = typedMinor(amount);
  const needsRef = referenceNeeded(method);
  const problem = !payee.trim() ? "Say who the money goes to"
    : amountMinor <= 0 ? "Enter what goes back"
    : amountMinor > c.leftMinor ? `Only ${formatMoney(c.leftMinor, cur)} is still owed back`
    : !day ? "Pick the day it is paid"
    : day < c.cancelledOn ? `Not before ${c.cancelledOn}`
    : !accountId ? "Pick the account it is paid from"
    : files.uploading ? "The file is still uploading" : "";

  function openRefund() {
    setPayee(invoice.customerName); setAmount(major(c!.leftMinor)); setDay(today()); setReference(""); setNotes(""); files.setFiles([]);
    setOpen(true);
  }

  async function submit() {
    try {
      const v = await create.mutateAsync({
        invoiceId: invoice.id, payeeName: payee.trim(), amountMinor, paidOn: day, paymentMethod: expensePaymentMethodSchema.parse(method),
        bankAccountId: accountId, reference: reference.trim() || undefined, notes: notes.trim() || undefined,
        attachments: files.files.map((f) => ({ name: f.name, key: f.key })),
      });
      toast.success(`${v.voucherNumber} raised — ${formatMoney(v.amountMinor, v.currency)}, waiting for approval`);
      setOpen(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The refund could not be raised");
    }
  }

  async function act() {
    if (!acting) return;
    const { kind, v } = acting;
    try {
      if (kind === "approve") {
        await approve.mutateAsync({ id: v.id, reference: actRef.trim() || undefined });
        toast.success(`${v.voucherNumber} approved — ${formatMoney(v.amountMinor, v.currency)} out of ${v.bankAccountName}`);
      } else if (kind === "reject") {
        await reject.mutateAsync({ id: v.id, reason: actReason.trim() });
        toast.success(`${v.voucherNumber} rejected — nothing was paid`);
      } else {
        await voidIt.mutateAsync({ id: v.id, reason: actReason.trim() });
        toast.success(`${v.voucherNumber} voided — the customer is owed it again`);
      }
      setActing(null); setActReason(""); setActRef("");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "That could not be done");
    }
  }

  const lastPaid = vouchers.filter((v) => v.status === "paid").map((v) => v.paidOn).sort().pop() ?? "";
  const closeFrom = lastPaid > c.cancelledOn ? lastPaid : c.cancelledOn;
  const closeProblem = c.pendingMinor > 0 ? "Approve or reject the refund waiting first"
    : !closeDay ? "Pick the day the fee was confirmed"
    : closeDay < closeFrom ? `Not before ${closeFrom}`
    : closeReason.trim().length < 3 ? "Say what the fee is for"
    : proof.uploading ? "The file is still uploading"
    : !proof.files.length ? "Attach what the customer was told" : "";

  async function doClose() {
    try {
      await close.mutateAsync({ closedOn: closeDay, reason: closeReason.trim(), attachments: proof.files.map((f) => ({ name: f.name, key: f.key })) });
      toast.success(`${invoice.invoiceNumber} closed — ${formatMoney(owed, cur)} kept as a fee is income again`);
      setCloseOpen(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "It could not be closed");
    }
  }

  async function simple(m: { mutateAsync: () => Promise<unknown> }, done: string, fail: string, after: () => void) {
    try {
      await m.mutateAsync();
      toast.success(done);
      after();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : fail);
    }
  }

  const pct = c.refundableMinor > 0 ? Math.min(100, Math.round((c.refundedMinor / c.refundableMinor) * 100)) : 0;
  const pendingPct = c.refundableMinor > 0 ? Math.min(100 - pct, Math.round((c.pendingMinor / c.refundableMinor) * 100)) : 0;
  const actBusy = approve.isPending || reject.isPending || voidIt.isPending;
  const actProblem = !acting ? "" : acting.kind === "approve"
    ? (referenceNeeded(acting.v.paymentMethod) && !(actRef.trim() || acting.v.reference) ? "Enter the bank reference of the transfer" : "")
    : actReason.trim().length < 3 ? "Say why" : "";

  return (
    <div className="space-y-3 rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium">Enrolment cancelled on {c.cancelledOn}</p>
        <Badge tone={TONE[c.status]}>{INVOICE_REFUND_STATUS_LABELS[c.status]}</Badge>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {c.leftMinor > 0 && can("invoice:write") && (
            <Button size="sm" onClick={openRefund}><RotateCcw className="h-4 w-4" /> Raise refund</Button>
          )}
          {owed > 0 && !closed && can("invoice:approve") && (
            <Button variant="outline" size="sm" onClick={() => { setCloseDay(today() < closeFrom ? closeFrom : today()); setCloseReason(""); proof.setFiles([]); setCloseOpen(true); }}
              title="The academy keeps what is still owed back as a fee, and told the customer in writing">
              <Scissors className="h-4 w-4" /> Close, keep a fee
            </Button>
          )}
          {closed && can("invoice:approve") && (
            <Button variant="outline" size="sm" onClick={() => setReopenOpen(true)}><Undo2 className="h-4 w-4" /> Reopen</Button>
          )}
          {standing.length === 0 && !closed && can("invoice:approve") && (
            <Button variant="outline" size="sm" onClick={() => setUndoOpen(true)}><Undo2 className="h-4 w-4" /> Undo cancellation</Button>
          )}
        </div>
      </div>
      <p className="text-foreground-muted">
        {c.reason}{c.byName ? ` — ${c.byName}` : ""}. The payments stay as they were received
        {c.creditNote && <>; credit note <Link href={`/credit-notes/${c.creditNote.id}`} className="font-medium text-primary hover:underline">{c.creditNote.number}</Link> takes it out of income from that day</>}.
      </p>

      <div className="grid gap-3 sm:grid-cols-4">
        <div><p className="text-xs text-foreground-muted">Paid by the customer</p><p className="font-semibold tabular-nums">{formatMoney(c.refundableMinor, cur)}</p></div>
        <div><p className="text-xs text-foreground-muted">Refunded</p><p className="font-semibold tabular-nums text-success">{formatMoney(c.refundedMinor, cur)}</p></div>
        <div><p className="text-xs text-foreground-muted">Waiting approval</p><p className="font-semibold tabular-nums text-warning">{formatMoney(c.pendingMinor, cur)}</p></div>
        {closed
          ? <div><p className="text-xs text-foreground-muted">Kept as a fee</p><p className="font-semibold tabular-nums">{formatMoney(closed.feeMinor, cur)}</p></div>
          : <div><p className="text-xs text-foreground-muted">Still owed back</p><p className="font-semibold tabular-nums">{formatMoney(owed, cur)}</p></div>}
      </div>
      <div className="flex h-2 overflow-hidden rounded-full bg-surface-muted" role="img" aria-label={`${pct}% paid back, ${pendingPct}% waiting for approval`}>
        <div className="h-full bg-success" style={{ width: `${pct}%` }} />
        <div className="h-full bg-warning" style={{ width: `${pendingPct}%` }} />
      </div>

      {c.unpaidMinor > 0 && (
        <p className="text-xs text-foreground-muted">
          {formatMoney(c.unpaidMinor, cur)} of {formatMoney(invoice.totalMinor, cur)} was never paid and is no longer owed by the customer.
        </p>
      )}
      {closed && (
        <p className="rounded-md border border-border bg-surface px-3 py-2 text-foreground-muted">
          Closed on {closed.on}{closed.byName ? ` by ${closed.byName}` : ""}: {closed.reason}.
          {closed.feeNote && <> The {formatMoney(closed.feeMinor, cur)} kept is income again on <Link href={`/credit-notes/${closed.feeNote.id}`} className="font-medium text-primary hover:underline">{closed.feeNote.number}</Link>.</>}
        </p>
      )}

      {vouchers.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border bg-surface">
          {vouchers.map((v) => (
            <li key={v.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <span className="font-medium">{v.voucherNumber}</span>
              <Badge tone={VOUCHER_TONE[v.status]}>{CUSTOMER_REFUND_STATUS_LABELS[v.status]}</Badge>
              <span className="text-foreground-muted">{v.paidOn}</span>
              <span className="text-foreground-muted">{[paymentMethodLabel(v.paymentMethod), v.bankAccountName, v.reference].filter(Boolean).join(" · ")}</span>
              <span className="text-xs text-foreground-muted">
                raised by {v.requestedByName || "—"}{v.approved ? `, approved by ${v.approved.byName}` : ""}{v.rejected ? ` — rejected: ${v.rejected.reason}` : ""}{v.voided ? ` — voided: ${v.voided.reason}` : ""}
              </span>
              <span className={`ml-auto font-medium tabular-nums ${v.status === "rejected" || v.status === "voided" ? "text-foreground-muted line-through" : ""}`}>{formatMoney(v.amountMinor, v.currency)}</span>
              {v.status === "pending" && can("invoice:approve") && (
                <>
                  {v.requestedById !== me
                    ? <Button size="sm" onClick={() => { setActRef(v.reference); setActing({ kind: "approve", v }); }}><Check className="h-4 w-4" /> Approve</Button>
                    : <span className="text-xs text-foreground-muted" title="Money going out is approved by somebody other than who raised it">needs another approver</span>}
                  <Button variant="ghost" size="sm" onClick={() => setActing({ kind: "reject", v })}><X className="h-4 w-4" /> Reject</Button>
                </>
              )}
              {v.status === "paid" && !closed && can("invoice:approve") && (
                <Button variant="ghost" size="sm" onClick={() => setActing({ kind: "void", v })} aria-label={`Void ${v.voucherNumber}`}><Ban className="h-4 w-4" /> Void</Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {/* Raise a refund */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Raise a refund on {invoice.invoiceNumber}</DialogTitle>
            <DialogDescription>
              {formatMoney(c.leftMinor, cur)} is still owed back and not on a voucher. It goes out of the account once somebody else approves it.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="cr-payee">Refund to <span className="text-danger">*</span></Label>
              <Input id="cr-payee" value={payee} maxLength={160} onChange={(e) => setPayee(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cr-amount">Amount ({cur}) <span className="text-danger">*</span></Label>
              <Input id="cr-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              {amountMinor > 0 && amountMinor < c.leftMinor && <p className="text-xs text-foreground-muted">{formatMoney(c.leftMinor - amountMinor, cur)} stays owed back</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cr-day">Paid on <span className="text-danger">*</span></Label>
              <Input id="cr-day" type="date" value={day} min={c.cancelledOn} max={today()} onChange={(e) => setDay(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label>How it is paid <span className="text-danger">*</span></Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {expensePaymentMethodSchema.options.map((m) => <SelectItem key={m} value={m}>{paymentMethodLabel(m)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>From account <span className="text-danger">*</span></Label>
              <Select value={accountId} onValueChange={setAccountId}>
                <SelectTrigger><SelectValue placeholder={accounts.length ? "Pick the account" : `No ${cur} account`} /></SelectTrigger>
                <SelectContent>
                  {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.accountName} ({a.currency})</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="cr-ref">Bank reference</Label>
              <Input id="cr-ref" value={reference} maxLength={120} onChange={(e) => setReference(e.target.value)} />
              {needsRef && <p className="text-xs text-foreground-muted">Needed before it is approved — it can be added then.</p>}
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="cr-notes">Notes</Label>
              <Textarea id="cr-notes" rows={2} value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} />
            </div>
            <FilePicker u={files} label="Attach the customer's request or bank details" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Not now</Button>
            <Button onClick={submit} loading={create.isPending} disabled={Boolean(problem)} title={problem || undefined}>Raise refund</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Approve, reject or void a voucher */}
      <Dialog open={Boolean(acting)} onOpenChange={(o) => { if (!o) { setActing(null); setActReason(""); setActRef(""); } }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {acting?.kind === "approve" ? `Approve ${acting.v.voucherNumber}?` : acting?.kind === "reject" ? `Reject ${acting?.v.voucherNumber}?` : `Void ${acting?.v.voucherNumber}?`}
            </DialogTitle>
            <DialogDescription>
              {acting?.kind === "approve" && <>{formatMoney(acting.v.amountMinor, acting.v.currency)} to {acting.v.payeeName} goes out of {acting.v.bankAccountName} on {acting.v.paidOn}. Approve it once the money has been sent.</>}
              {acting?.kind === "reject" && <>Nothing is paid. Its amount is owed back again and can go on another voucher. It stays on record, rejected.</>}
              {acting?.kind === "void" && <>Its line leaves the bank account and the customer is owed the money again. The voucher stays on record, voided.</>}
            </DialogDescription>
          </DialogHeader>
          {acting?.kind === "approve" ? (
            <div className="space-y-1.5">
              <Label htmlFor="cr-act-ref">Bank reference {referenceNeeded(acting.v.paymentMethod) && <span className="text-danger">*</span>}</Label>
              <Input id="cr-act-ref" value={actRef} maxLength={120} onChange={(e) => setActRef(e.target.value)} />
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="cr-act-reason">Why <span className="text-danger">*</span></Label>
              <Textarea id="cr-act-reason" rows={3} value={actReason} maxLength={500} onChange={(e) => setActReason(e.target.value)} />
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => { setActing(null); setActReason(""); setActRef(""); }}>Not now</Button>
            <Button variant={acting?.kind === "approve" ? "primary" : "destructive"} onClick={act} loading={actBusy} disabled={Boolean(actProblem)} title={actProblem || undefined}>
              {acting?.kind === "approve" ? "Approve and pay" : acting?.kind === "reject" ? "Reject" : "Void the refund"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Close, keep a fee */}
      <Dialog open={closeOpen} onOpenChange={setCloseOpen}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Close {invoice.invoiceNumber} and keep a fee?</DialogTitle>
            <DialogDescription>
              The academy keeps the {formatMoney(owed, cur)} still owed back — a cancellation or admin fee — and has told the customer. It is income again
              on the day you pick, under &ldquo;Cancellation fees kept&rdquo;, and nothing more is owed.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="fee-day">Confirmed on <span className="text-danger">*</span></Label>
              <Input id="fee-day" type="date" value={closeDay} min={closeFrom} max={today()} onChange={(e) => setCloseDay(e.target.value)} />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="fee-reason">What the fee is for <span className="text-danger">*</span></Label>
              <Textarea id="fee-reason" rows={2} value={closeReason} maxLength={500} placeholder="Admin fee, classes already attended…" onChange={(e) => setCloseReason(e.target.value)} />
            </div>
            <FilePicker u={proof} label="Attach what the customer was told" required />
          </div>
          {closeProblem && closeReason.trim().length >= 3 && <p className="text-xs text-danger">{closeProblem}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setCloseOpen(false)}>Keep it owed</Button>
            <Button onClick={doClose} loading={close.isPending} disabled={Boolean(closeProblem)} title={closeProblem || undefined}>Close, keep the fee</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reopen one closed with a fee */}
      <Dialog open={reopenOpen} onOpenChange={setReopenOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Reopen {invoice.invoiceNumber}?</DialogTitle>
            <DialogDescription>
              The fee{closed?.feeNote ? ` ${closed.feeNote.number}` : ""} is removed and the {formatMoney(closed?.feeMinor ?? 0, cur)} kept is owed back again. Nothing in the bank changes.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReopenOpen(false)}>Keep it closed</Button>
            <Button onClick={() => simple(reopen, `${invoice.invoiceNumber} reopened — the money is owed back again`, "It could not be reopened", () => setReopenOpen(false))} loading={reopen.isPending}>Reopen</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Undo the cancellation */}
      <Dialog open={undoOpen} onOpenChange={setUndoOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Undo the cancellation of {invoice.invoiceNumber}?</DialogTitle>
            <DialogDescription>
              Its credit note{c.creditNote ? ` ${c.creditNote.number}` : ""} is removed and the invoice counts as income again, owing what it owed before. Nothing in the bank changes.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setUndoOpen(false)}>Keep it cancelled</Button>
            <Button onClick={() => simple(undo, `${invoice.invoiceNumber} is an ordinary invoice again`, "The cancellation could not be undone", () => setUndoOpen(false))} loading={undo.isPending}>Undo the cancellation</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
