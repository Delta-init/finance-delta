"use client";

import { useState, useRef, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft, Pencil, Send, Ban, ReceiptText, RefreshCw,
  CreditCard, Download, Plus, RotateCcw, ExternalLink, Paperclip, X, Trash2, AlertTriangle, Undo2,
} from "lucide-react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  formatMoney, PAYMENT_METHODS, paymentMethodChoices, emiDetailInputSchema,
  type Invoice, type RecordPaymentInput, type Payment, approvalBlocksSending, approvalBlocksEditing, paymentMethodLabel, paidAmountMinor, paidCurrency, paidInOtherCurrencies, paidRateText,
  referenceNeeded, referenceProblem, isVatFreeMethod,
} from "@delta/shared";

const NO_ACCOUNT = "__none__";
const paymentFormSchema = z.object({
  method: z.enum(PAYMENT_METHODS),
  amount: z.coerce.number().positive("Amount must be greater than zero"),
  paidOn: z.string().min(1, "Payment date is required"),
  reference: z.string().max(200).default(""),
  notes: z.string().max(1000).default(""),
  accountName: z.string().max(100).default(""),
  /** The Banking account it went into — "__none__" for none (2026-10-16). */
  bankAccountId: z.string().default(NO_ACCOUNT),
  /** What landed, in the account's currency, when that is not the invoice's. Typed as text; read on Save. */
  bankAmount: z.string().default(""),
  charges: z.coerce.number().min(0).default(0),
  emi: emiDetailInputSchema.optional(),
  /** The day the bank statement shows it (2026-11-07); "" for none. */
  statementDate: z.string().default(""),
}).superRefine((v, ctx) => {
  // Its reference (2026-11-18): required unless cash — an EMI's transaction id counts. The API also refuses one
  // already on another payment.
  const problem = referenceProblem(v.method, typedReference(v));
  if (problem) ctx.addIssue({ code: "custom", path: ["reference"], message: problem });
});
/** The reference a payment is saved with: what was typed, else an EMI's transaction id. */
const typedReference = (v: { method: string; reference?: string; emi?: { transactionId?: string } }) =>
  (v.reference ?? "").trim() || (v.method === "easebuzz_emi" ? (v.emi?.transactionId ?? "").trim() : "");
type PaymentFormValues = z.infer<typeof paymentFormSchema>;
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { MoneyDisplay } from "@/components/ui/money";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogClose, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { TagList } from "@/features/tags/TagBadge";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { InvoiceEmailsCard } from "@/features/email-log/invoice-emails-card";
import { useInvoice, useSendInvoice, useRestoreInvoice, useVoidInvoice, useRecordPayment, useUpdatePayment, useDeletePayment, useResendInvoice, useDeleteInvoice } from "./api";
import { INVOICE_STATUS_TONE } from "./status";
import { useCan } from "@/lib/use-can";
import { InvoiceCsPortalRequests } from "@/features/tetra-deposits/invoice-requests";
import { ApprovalPanel } from "@/features/invoices/ApprovalPanel";
import { LmsHandoverCard } from "@/features/invoices/LmsHandoverCard";
import { downloadInvoicePdf, downloadTaxInvoicePdf } from "@/features/invoices/invoice-pdf";
import { useOrganization } from "@/features/organization/api";
import { useCustomer } from "@/features/customers/api";
import { useBankAccount, useBankAccounts } from "@/features/banking/api";
import { LateBadge, LateReasonField, useLateDate } from "@/features/late-entries/LateReason";
import { InvoiceAttachments } from "@/features/invoices/InvoiceAttachments";
import { useFileDrop } from "@/components/ui/file-drop";
import { SalespersonLink } from "@/components/split-view/salesperson-link";
import { CancelEnrolmentButton, InvoiceRefundCard } from "@/features/customer-refunds/InvoiceRefundCard";

/**
 * `preloaded`: the invoice as somebody else read it (2026-10-31: the CRM commission page's pop-up, from any
 * organization) — shown whole but read-only: no edit, send, pay, void, approve or upload, which belong on the invoice
 * page in its own organization; `sameOrg` offers that page.
 */
export function InvoiceDetail({ id, preloaded }: { id: string; preloaded?: { invoice: Invoice; orgName: string; sameOrg: boolean } }) {
  const readOnly = !!preloaded;
  const router = useRouter();
  // The PDF waits for its logo to load; one click is one download.
  const [pdfBusy, setPdfBusy] = useState(false);
  const { data: fetched, isLoading: loading } = useInvoice(readOnly ? undefined : id);
  const invoice = preloaded?.invoice ?? fetched;
  const isLoading = !readOnly && loading;
  // Everything the PDF prints beyond the invoice itself. Cheap here: all three
  // are already cached by the time somebody reaches for the download.
  const { data: org } = useOrganization();
  const { data: customer } = useCustomer(readOnly ? undefined : invoice?.customerId);
  const { data: bankAccount } = useBankAccount(org?.invoiceDefaults?.bankAccountId || undefined);
  const deletePayment = useDeletePayment(id);
  const [deletingPayment, setDeletingPayment] = useState<Payment | null>(null);
  const { can } = useCan();
  const send = useSendInvoice();
  const restore = useRestoreInvoice();
  const voidInv = useVoidInvoice();
  const deleteInv = useDeleteInvoice();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const resend = useResendInvoice();
  const [payOpen, setPayOpen] = useState(false);
  const [editingPayment, setEditingPayment] = useState<Payment | null>(null);
  const [resendOpen, setResendOpen] = useState(false);
  const [resendMsg, setResendMsg] = useState("");

  if (isLoading) return <div className="p-6 text-foreground-muted text-sm">Loading…</div>;
  if (!invoice) return <div className="p-6 text-foreground-muted text-sm">Invoice not found.</div>;

  const isDraft = invoice.status === "draft";

  // Raising and sending your own invoices is `invoice:write:own`. Voiding one,
  // recording money against it and raising a credit note are all the broad
  // `invoice:write`, and the server refuses them without it — so somebody
  // billing their own work was being shown three buttons that only ever
  // returned an error.
  const canManage = !readOnly && can("invoice:write");

  // An unapproved invoice gates everything it can do. The server refuses these
  // before approval, so offering them would only produce a refusal — and the
  // panel above already says what is waiting on whom.
  const awaitingApproval = approvalBlocksSending(invoice.approval?.state);

  // Editing stays open while it is a draft — correcting something that came
  // back is exactly what should happen next — but it cannot go to the client.
  const canSend = !readOnly && isDraft && !awaitingApproval;

  /*
   * Approval is worth nothing if the figures can move afterwards, so once an
   * invoice is approved — or is part-way through being read by an approver —
   * the person who raised it may no longer edit it. Accounts still can, and a
   * correction goes through them.
   *
   * The server enforces this; hiding the button here spares somebody a click
   * that only ever returns an error.
   */
  // A sent invoice can be corrected now. A voided one cannot — it is a
  // cancelled record rather than a wrong one, and has its own way back.
  // Cancelled after it was paid (2026-12-17): changed only from its refund card until the cancellation is undone.
  const cancelled = Boolean(invoice.cancellation);
  const canEdit =
    !readOnly && !cancelled && invoice.status !== "void" && (canManage || !approvalBlocksEditing(invoice.approval?.state));
  const canRestore = canManage && invoice.status === "void";

  const canVoid = canManage && !cancelled && invoice.status !== "paid" && invoice.status !== "void";
  const canPay =
    canManage && !awaitingApproval && !cancelled &&
    invoice.status !== "paid" && invoice.status !== "void" && invoice.balanceMinor > 0;

  return (
    <div className="space-y-6 p-6">
      {/* Toolbar */}
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          {!readOnly && <button
            onClick={() => router.back()}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-foreground-muted transition-colors hover:bg-surface-muted hover:text-foreground"
            aria-label="Back"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>}
          <div className="flex items-center gap-2">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary-50 text-primary-700">
              <ReceiptText className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-semibold tracking-tight">{invoice.invoiceNumber}</h1>
              <p className="text-xs text-foreground-muted">{invoice.customerName}</p>
            </div>
          </div>
          <Badge tone={INVOICE_STATUS_TONE[invoice.status]} className="capitalize ml-1">
            {invoice.status}
          </Badge>
          {/* VAT on payments received: each payment below carries its own tax invoice. */}
          {invoice.proforma && (
            <Badge tone="warning" title="Not a tax invoice — VAT is charged on each payment's tax invoice (TI-…)">
              Pro-forma · VAT on payments
            </Badge>
          )}
          {cancelled && <Badge tone="warning" title="Cancelled after it was paid — see its refund card">Cancelled</Badge>}
          {invoice.recurring && (
            <span className="inline-flex items-center gap-1 rounded-full bg-surface-muted px-2.5 py-0.5 text-xs text-foreground-muted">
              <RefreshCw className="h-3 w-3" /> {invoice.recurring.frequency}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {readOnly && (preloaded.sameOrg ? (
            <Link href={`/invoices/${id}`}>
              <Button variant="outline" size="sm"><ExternalLink className="h-3.5 w-3.5" /> Open invoice page</Button>
            </Link>
          ) : (
            <span className="text-xs text-foreground-muted">In {preloaded.orgName || "another organization"} — switch to it to work on this invoice</span>
          ))}
          {!readOnly && <Button
            variant="ghost"
            size="sm"
            loading={pdfBusy}
            onClick={async () => {
              setPdfBusy(true);
              try {
                await downloadInvoicePdf({ invoice, org, customer, bankAccount });
              } finally {
                setPdfBusy(false);
              }
            }}
            title="Download this invoice as a PDF"
          >
            <Download className="h-3.5 w-3.5" /> PDF
          </Button>}
          {canEdit && (
            <Link href={`/invoices/${id}/edit`}>
              <Button variant="outline" size="sm"><Pencil className="h-3.5 w-3.5" /> Edit</Button>
            </Link>
          )}
          {/* Out of void and back into the ordinary life of an invoice. Where
              nothing was paid it lands in draft, which is where it can be
              corrected and sent from. */}
          {canRestore && (
            <Button
              size="sm"
              loading={restore.isPending}
              onClick={() => restore.mutate(id, {
                onSuccess: (inv) =>
                  toast.success(
                    inv.status === "draft"
                      ? "Restored as a draft — edit it and send it again"
                      : "Restored, with its payments still against it",
                  ),
                onError: (e) => toast.error(e instanceof ApiError ? e.message : "Could not restore this invoice"),
              })}
            >
              <Undo2 className="h-3.5 w-3.5" /> Restore
            </Button>
          )}
          {canSend && (
            <Button
              size="sm"
              loading={send.isPending}
              onClick={() => send.mutate(id, {
                onSuccess: () => toast.success("Invoice sent"),
                onError: (e) => toast.error(e instanceof ApiError ? e.message : "Failed to send invoice"),
              })}
            >
              <Send className="h-3.5 w-3.5" /> Send
            </Button>
          )}
          {!readOnly && !isDraft && invoice.status !== "void" && (
            <Button variant="outline" size="sm" onClick={() => setResendOpen(true)}>
              <RotateCcw className="h-3.5 w-3.5" /> Resend
            </Button>
          )}
          {/* No "Credit Note" here since 2026-10-21 ("remove the credit note"). */}
          {!readOnly && <CancelEnrolmentButton invoice={invoice} />}
          {canPay && (
            <Button size="sm" onClick={() => setPayOpen(true)}>
              <CreditCard className="h-3.5 w-3.5" /> Record Payment
            </Button>
          )}
          {canVoid && !isDraft && (
            <Button
              variant="outline"
              size="sm"
              loading={voidInv.isPending}
              onClick={() => voidInv.mutate(id, {
                onSuccess: () => toast.success("Invoice voided"),
                onError: (e) => toast.error(e instanceof ApiError ? e.message : "Failed to void invoice"),
              })}
              className="text-danger hover:border-danger/50"
            >
              <Ban className="h-3.5 w-3.5" /> Void
            </Button>
          )}
          {/* Any status, once nothing is paid against it (2026-10-16). */}
          {canManage && !cancelled && (invoice.payments?.length ?? 0) === 0 && (
            <Button variant="outline" size="sm" onClick={() => setConfirmingDelete(true)} className="text-danger hover:border-danger/50">
              <Trash2 className="h-3.5 w-3.5" /> Delete
            </Button>
          )}
        </div>
      </div>

      <Dialog open={confirmingDelete} onOpenChange={setConfirmingDelete}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {invoice.invoiceNumber}?</DialogTitle>
            <DialogDescription>
              It is removed for good and leaves a gap in the numbering — void it instead to keep it on the record as cancelled.
              {invoice.enrolment
                ? " This is an enrolment: the LMS access and CS Portal account it already gave the student stay, and must be removed by hand. Anything still queued for it stops."
                : ""}
              {" "}This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setConfirmingDelete(false)}>Cancel</Button>
            <Button
              variant="destructive"
              loading={deleteInv.isPending}
              onClick={async () => {
                try {
                  await deleteInv.mutateAsync(id);
                  toast.success(`${invoice.invoiceNumber} deleted`);
                  router.push("/invoices");
                } catch (err) {
                  toast.error(err instanceof ApiError ? err.message : "Could not delete this invoice");
                }
              }}
            >
              Delete invoice
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* An invoice that says Sent but was never delivered. The status means
          somebody pressed Send; this is whether the message actually left, and
          for a long time nothing said when it had not. */}
      {!readOnly && <UndeliveredNotice invoice={invoice} onResend={() => setResendOpen(true)} />}

      {/* The enrolment and its decision, above the invoice itself: whether
          this has been approved governs everything below it. */}
      <ApprovalPanel invoice={invoice} readOnly={readOnly} />

      {/* What the approval sets off: the student's LMS account — and a way to send it when it never went. */}
      {!readOnly && invoice.approval?.state === "approved" && <LmsHandoverCard invoiceId={id} canManage={canManage} />}

      <InvoiceAttachments invoice={invoice} readOnly={readOnly} />

      <Dialog open={!!deletingPayment} onOpenChange={(o) => { if (!o) setDeletingPayment(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete this payment?</DialogTitle>
            <DialogDescription>
              {deletingPayment
                ? `${formatMoney(deletingPayment.amountMinor, invoice.currency)} recorded on ${deletingPayment.paidOn} comes off this invoice, and its balance goes back up by the same amount. This cannot be undone.`
                : ""}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDeletingPayment(null)}>Cancel</Button>
            <Button
              variant="destructive"
              loading={deletePayment.isPending}
              onClick={async () => {
                if (!deletingPayment) return;
                try {
                  await deletePayment.mutateAsync(deletingPayment.id);
                  toast.success("Payment deleted");
                  setDeletingPayment(null);
                } catch (err) {
                  toast.error(err instanceof ApiError ? err.message : "Could not delete this payment");
                }
              }}
            >
              Delete payment
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <PaymentDialog
        open={payOpen}
        onClose={() => { setPayOpen(false); setEditingPayment(null); }}
        invoiceId={id}
        balanceMinor={invoice.balanceMinor}
        currency={invoice.currency}
        editing={editingPayment}
      />

      {/* Resend dialog */}
      <Dialog open={resendOpen} onOpenChange={(o) => !o && setResendOpen(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>Resend Invoice</DialogTitle></DialogHeader>
          <div className="space-y-3 pt-2">
            {/* Emails off for this client (2026-11-16): nothing would go — said here rather than after. */}
            {customer?.receivesEmails === false && (
              <p className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-sm">
                Emails are turned off for {customer.name}, so this will not be sent. Turn them on on the{" "}
                <Link href={`/customers/${customer.id}`} className="text-primary hover:underline">client&apos;s page</Link> first.
              </p>
            )}
            <div>
              <label className="mb-1 block text-xs font-medium text-foreground-muted">
                Custom message <span className="text-foreground-subtle">(optional)</span>
              </label>
              <textarea
                value={resendMsg}
                onChange={(e) => setResendMsg(e.target.value)}
                rows={3}
                placeholder="Add a personal note to the email…"
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 resize-none"
              />
            </div>
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button type="button" variant="ghost" size="sm">Cancel</Button>
              </DialogClose>
              <Button
                size="sm"
                loading={resend.isPending}
                disabled={customer?.receivesEmails === false}
                onClick={() => resend.mutate({ id, message: resendMsg || undefined }, {
                  onSuccess: () => { toast.success("Invoice resent"); setResendOpen(false); setResendMsg(""); },
                  onError: (e) => toast.error(e instanceof ApiError ? e.message : "Failed to resend"),
                })}
              >
                <Send className="h-3.5 w-3.5" /> Send
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Cancelled after it was paid: what is owed back, and the refunds on it (2026-12-17). */}
      {!readOnly && <InvoiceRefundCard invoice={invoice} />}

      {/* The CS Portal request(s) behind it — what the deposits page's pop-up showed (2026-12-11). */}
      {!readOnly && <InvoiceCsPortalRequests invoiceId={id} />}

      {/* Meta grid */}
      <div className="grid gap-4 rounded-lg border border-border bg-surface p-5 sm:grid-cols-2 lg:grid-cols-4">
        <Meta label="Customer" value={invoice.customerName} />
        <Meta label="Salesperson" value={<SalespersonLink userId={invoice.salespersonId} name={invoice.salespersonName} />} />
        {invoice.reference && <Meta label="Reference" value={invoice.reference} />}
        <Meta label="Issue date" value={invoice.issueDate} />
        <Meta label="Due date" value={invoice.dueDate} />
        <Meta label="Currency" value={invoice.currency} />
        {invoice.tags.length > 0 && (
          <div>
            <p className="mb-1 text-xs font-medium text-foreground-muted">Tags</p>
            <TagList tags={invoice.tags} />
          </div>
        )}
      </div>

      {/* Progress info */}
      {invoice.progress && (
        <div className="rounded-lg border border-border bg-surface p-5 space-y-2">
          <h3 className="text-sm font-semibold">Progress Invoice</h3>
          <div className="grid gap-3 sm:grid-cols-3 text-sm">
            <Meta label="Contract" value={invoice.progress.contractDescription} />
            <Meta label="Contract value" value={formatMoney(invoice.progress.contractValueMinor, invoice.currency)} />
            <Meta label="Stage" value={`${invoice.progress.stageName} (#${invoice.progress.stageNumber})`} />
            <Meta label="% of contract" value={`${invoice.progress.pctOfContract}%`} />
          </div>
        </div>
      )}

      {/* Line items */}
      <div className="overflow-hidden rounded-lg border border-border bg-surface">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-primary text-primary-foreground">
              <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider">Description</th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider">Qty</th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider">Unit price</th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider">Disc %</th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider">Taxes</th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider">Amount</th>
            </tr>
          </thead>
          <tbody>
            {invoice.lineItems.map((line, i) => (
              <tr key={i} className="border-t border-border">
                <td className="px-4 py-3">{line.description}</td>
                <td className="px-4 py-3 text-right text-foreground-muted">{line.quantity}</td>
                <td className="px-4 py-3 text-right font-numeric text-foreground-muted">
                  {formatMoney(line.unitPriceMinor, invoice.currency)}
                </td>
                <td className="px-4 py-3 text-right text-foreground-muted">
                  {line.discountPct > 0 ? `${line.discountPct}%` : "—"}
                </td>
                <td className="px-4 py-3 text-right text-foreground-muted">
                  {line.taxes.length > 0
                    ? line.taxes.map((t) => `${t.code} ${t.rate}%`).join(", ")
                    : "—"}
                </td>
                <td className="px-4 py-3 text-right font-numeric font-medium">
                  {formatMoney(line.lineTotalMinor, invoice.currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Totals + notes */}
      <div className="flex flex-col gap-6 lg:flex-row lg:justify-between">
        <div className="flex-1 space-y-4">
          {invoice.notes && (
            <div>
              <p className="mb-1 text-xs font-medium text-foreground-muted">Notes</p>
              <p className="text-sm whitespace-pre-wrap">{invoice.notes}</p>
            </div>
          )}
          {invoice.terms && (
            <div>
              <p className="mb-1 text-xs font-medium text-foreground-muted">Terms</p>
              <p className="text-sm whitespace-pre-wrap">{invoice.terms}</p>
            </div>
          )}
        </div>

        <div className="w-full max-w-xs space-y-2 rounded-lg border border-border bg-surface p-4 lg:self-start">
          <TotalRow label="Subtotal" value={invoice.subtotalMinor} currency={invoice.currency} />
          {invoice.discountTotalMinor > 0 && (
            <TotalRow label="Discount" value={invoice.discountTotalMinor} currency={invoice.currency} />
          )}
          {invoice.taxBreakdown.map((t) => (
            <TotalRow key={t.code} label={`Tax (${t.code})`} value={t.amountMinor} currency={invoice.currency} />
          ))}
          <TotalRow label="Total" value={invoice.totalMinor} currency={invoice.currency} strong />
          {invoice.amountPaidMinor > 0 && (
            <TotalRow label="Paid" value={invoice.amountPaidMinor} currency={invoice.currency} />
          )}
          {/* What that was actually paid in, when not all of it was the invoice's own currency (2026-11-13). */}
          {paidInOtherCurrencies(invoice.payments, invoice.currency).lines.length > 0 && (
            <p className="text-right text-xs text-foreground-muted">
              paid as {[
                invoice.amountPaidMinor - paidInOtherCurrencies(invoice.payments, invoice.currency).recordedMinor > 0
                  ? formatMoney(invoice.amountPaidMinor - paidInOtherCurrencies(invoice.payments, invoice.currency).recordedMinor, invoice.currency) : "",
                ...paidInOtherCurrencies(invoice.payments, invoice.currency).lines.map((f) => formatMoney(f.amountMinor, f.currency)),
              ].filter(Boolean).join(" + ")}
            </p>
          )}
          <TotalRow label="Balance due" value={invoice.balanceMinor} currency={invoice.currency} strong={invoice.balanceMinor > 0} />
        </div>
      </div>

      {/* Payment history */}
      {invoice.payments.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-border bg-surface">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-semibold">Payment History</h3>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-foreground-muted">
                <th className="px-4 py-2 font-medium">Date</th>
                <th className="px-4 py-2 font-medium">Method</th>
                <th className="px-4 py-2 font-medium">Account</th>
                <th className="px-4 py-2 font-medium">Reference</th>
                <th className="px-4 py-2 text-right font-medium">Amount</th>
                <th className="px-4 py-2 font-medium"></th>
              </tr>
            </thead>
            <tbody>
              {invoice.payments.map((p) => (
                <tr key={p.id} className="border-t border-border">
                  <td className="px-4 py-2.5 text-foreground-muted align-top">
                    {p.paidOn}
                    <div className="mt-0.5"><LateBadge late={p.lateEntry} /></div>
                    {p.taxInvoice && (
                      <button
                        type="button"
                        onClick={() => void downloadTaxInvoicePdf({ invoice, payment: p, org, customer })}
                        className="mt-0.5 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                        title={`Tax invoice for this payment: ${formatMoney(p.taxInvoice.netMinor, invoice.currency)} + ${formatMoney(p.taxInvoice.taxMinor, invoice.currency)} VAT`}
                      >
                        <Download className="h-3 w-3" /> {p.taxInvoice.number}
                      </button>
                    )}
                  </td>
                  <td className="px-4 py-2.5 align-top">
                    <span className="capitalize">{paymentMethodLabel(p.method)}</span>
                    {p.emi && (
                      <span className="mt-0.5 block text-xs text-foreground-muted">
                        {p.emi.tenureMonths} mo{p.emi.interestPct ? ` · ${p.emi.interestPct}%` : ""}{p.emi.bank ? ` · ${p.emi.bank}` : ""}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-foreground-muted align-top">
                    {p.accountName || "—"}
                    {/* In the account's cash book and balance, or why not (2026-10-16). */}
                    {p.bankNote ? (
                      <span className="mt-0.5 block max-w-[220px] text-xs text-warning">{p.bankNote}</span>
                    ) : p.inBank ? (
                      <span className="mt-0.5 block text-xs text-foreground-subtle">
                        In the account{p.bankCurrency && p.bankCurrency !== invoice.currency && p.bankAmountMinor ? ` · ${formatMoney(p.bankAmountMinor, p.bankCurrency)}` : ""}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-4 py-2.5 text-foreground-muted align-top">{p.reference || p.emi?.transactionId || "—"}</td>
                  <td className="px-4 py-2.5 text-right align-top">
                    {/* In the currency it was paid in, with what it was recorded as and the rate beneath (2026-11-13). */}
                    {paidAmountMinor(p, invoice.currency) > 0 ? (
                      <>
                        <span className="font-numeric font-medium text-success">{formatMoney(paidAmountMinor(p, invoice.currency), paidCurrency(p, invoice.currency)!)}</span>
                        <span className="mt-0.5 block text-xs text-foreground-muted">recorded as {formatMoney(p.amountMinor, invoice.currency)}</span>
                        <span className="mt-0.5 block text-xs text-foreground-muted">{paidRateText(paidCurrency(p, invoice.currency)!, paidAmountMinor(p, invoice.currency), invoice.currency, p.amountMinor)}</span>
                      </>
                    ) : (
                      <>
                        <span className="font-numeric font-medium text-success">{formatMoney(p.amountMinor, invoice.currency)}</span>
                        {paidCurrency(p, invoice.currency) && <span className="mt-0.5 block text-xs text-foreground-muted">paid in {paidCurrency(p, invoice.currency)} — the amount was not recorded</span>}
                      </>
                    )}
                    {p.vatFree && <span className="mt-0.5 block text-xs text-foreground-muted">no VAT — {isVatFreeMethod(p.method) ? paymentMethodLabel(p.method) : `not paid in ${invoice.currency}`}</span>}
                    {p.chargesMinor > 0 && (
                      <span className="mt-0.5 block text-xs text-foreground-muted">
                        charges {formatMoney(p.chargesMinor, invoice.currency)}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center gap-2">
                      {p.proofUrl && (
                        <a
                          href={p.proofUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                          title="View proof of payment"
                        >
                          <Paperclip className="h-3.5 w-3.5" />
                        </a>
                      )}
                      {canManage && invoice.status !== "void" && (
                        <>
                          <button
                            onClick={() => { setEditingPayment(p); setPayOpen(true); }}
                            className="inline-flex items-center gap-1 text-xs text-foreground-muted hover:text-foreground"
                            title="Edit payment"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          {/* Beside editing, because a payment entered against
                              the wrong invoice cannot be corrected by editing
                              it — it has to come off. */}
                          <button
                            onClick={() => setDeletingPayment(p)}
                            className="inline-flex items-center gap-1 text-xs text-foreground-muted hover:text-danger"
                            title="Delete payment"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                      {!readOnly && <button
                        onClick={() => router.push(`/invoices/${id}/payments/${p.id}/receipt`)}
                        className="inline-flex items-center gap-1 text-xs text-foreground-muted hover:text-foreground"
                        title="View receipt"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {/* Tax invoices of payments since deleted — their numbers are not used again. */}
          {invoice.cancelledTaxInvoices?.length ? (
            <p className="border-t border-border px-4 py-2 text-xs text-foreground-muted">
              Cancelled tax invoices:{" "}
              {invoice.cancelledTaxInvoices.map((c) => `${c.number} (${formatMoney(c.amountMinor, invoice.currency)}, paid ${c.paidOn})`).join(" · ")}
            </p>
          ) : null}
        </div>
      )}

      {/* Every email sent about this invoice (the user, 2026-10-07) — at the foot, folded until opened (2026-10-22). */}
      {!readOnly && <InvoiceEmailsCard invoiceId={id} onResend={!isDraft && invoice.status !== "void" ? () => setResendOpen(true) : undefined} />}
    </div>
  );
}

/**
 * Recording a payment, and correcting one already recorded.
 *
 * Exported because the payment's own page needs exactly this form: a second
 * one written there would be a second set of rules about what a payment may
 * be, and they would drift.
 */
export function PaymentDialog({
  open,
  onClose,
  invoiceId,
  balanceMinor,
  currency,
  editing,
}: {
  open: boolean;
  onClose: () => void;
  invoiceId: string;
  balanceMinor: number;
  currency: string;
  editing?: Payment | null;
}) {
  const record = useRecordPayment(invoiceId);
  const update = useUpdatePayment(invoiceId);
  const isEdit = !!editing;
  // Where it went: the organization's Banking accounts, and each method's account (Settings → Where payments go).
  const { data: org } = useOrganization();
  const { data: accountList } = useBankAccounts({ isActive: "true", pageSize: 100 });
  const accounts = accountList?.data ?? [];
  const methodAccount = (m: string) => {
    const id = org?.paymentAccounts?.[m] ?? "";
    return accounts.some((a) => a.id === id) ? id : NO_ACCOUNT;
  };
  // Picked by hand: a change of method no longer moves it.
  const [accountTouched, setAccountTouched] = useState(false);
  const [lateReason, setLateReason] = useState("");
  const [proofFile, setProofFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // The proof dropped on the dialog or pasted (a screenshot), as well as picked (2026-10-21) — on an edit too, to
  // replace the one it has (2026-11-04).
  const proofDrop = useFileDrop({
    onFiles: ([f]) => setProofFile(f ?? null),
    accept: "image/jpeg,image/png,image/webp,application/pdf",
    disabled: !open,
  });
  const currentProof = editing?.proofUrl || "";

  const {
    register,
    handleSubmit,
    setValue,
    setError,
    watch,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<PaymentFormValues>({
    resolver: zodResolver(paymentFormSchema),
    defaultValues: {
      method: "bank_transfer",
      amount: balanceMinor / 100,
      paidOn: new Date().toISOString().slice(0, 10),
      reference: "",
      statementDate: "",
      notes: "",
      accountName: "",
    },
  });

  // Sync the form to the payment being edited (or reset to defaults) each open.
  useEffect(() => {
    if (!open) return;
    setLateReason("");
    setProofFile(null);
    if (editing) {
      reset({
        method: editing.method,
        amount: editing.amountMinor / 100,
        paidOn: editing.paidOn,
        reference: editing.reference ?? "",
        notes: editing.notes ?? "",
        accountName: editing.accountName ?? "",
        bankAccountId: editing.bankAccountId || NO_ACCOUNT,
        bankAmount: editing.bankAmountMinor && editing.bankCurrency && editing.bankCurrency !== currency ? String(editing.bankAmountMinor / 100) : "",
        charges: (editing.chargesMinor ?? 0) / 100,
        emi: editing.emi ? { ...editing.emi } : undefined,
        statementDate: editing.statementDate ?? "",
      });
      setAccountTouched(true);
    } else {
      reset({
        method: "bank_transfer",
        amount: balanceMinor / 100,
        paidOn: new Date().toISOString().slice(0, 10),
        reference: "",
        statementDate: "",
        notes: "",
        accountName: "",
        bankAccountId: methodAccount("bank_transfer"),
        bankAmount: "",
        charges: 0,
        emi: undefined,
      });
      setAccountTouched(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing]);

  const method = watch("method");
  const bankAccountId = watch("bankAccountId");
  // Dated the organization's days back or more (1: before today): a reason, and a manager to approve it (2026-10-17).
  const lateDate = useLateDate(watch("paidOn"), editing?.paidOn);
  const pickedAccount = accounts.find((a) => a.id === bankAccountId);
  // The bank statement's day for it (2026-11-07): into an account that sends statements, not a petty cash tin.
  const offersStatementDate = !!pickedAccount && pickedAccount.accountType !== "petty_cash";
  const foreignAccount = pickedAccount && pickedAccount.currency !== currency ? pickedAccount : null;
  // The organization's settings can arrive after the form opened: a new payment takes its method's account then.
  useEffect(() => {
    if (open && !editing && !accountTouched) setValue("bankAccountId", methodAccount(method));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, org, accountList, method]);

  // The most this payment may be: what is still due — and, when it is being
  // edited, what it already counts towards that. Said here, as it is typed,
  // rather than by the server after Save.
  const allowedMinor = balanceMinor + (editing?.amountMinor ?? 0);
  const typedMinor = Math.round((Number(watch("amount")) || 0) * 100);
  const overBalance = typedMinor > allowedMinor;
  const overBalanceMessage = `More than the balance due of ${formatMoney(allowedMinor, currency)}`;

  function handleClose() {
    reset();
    setProofFile(null);
    onClose();
  }

  function handleMethodChange(v: string) {
    setValue("method", v as PaymentFormValues["method"]);
    if (!accountTouched) setValue("bankAccountId", methodAccount(v));
    if (v === "easebuzz_emi") {
      setValue("emi", { bank: "", tenureMonths: 3, monthlyAmountMinor: 0, interestPct: 0, processingFeeMinor: 0, transactionId: "" });
    } else {
      setValue("emi", undefined);
    }
  }

  async function onSubmit(data: PaymentFormValues) {
    if (lateDate.late && !lateReason.trim()) {
      toast.error("Give the reason it is entered late — a manager will need to approve it");
      return;
    }
    if (Math.round(data.amount * 100) > allowedMinor) {
      setError("amount", { message: overBalanceMessage });
      return;
    }
    // Every payment shows in Banking (the user, 2026-11-11): an account is chosen whenever there is one.
    if (accounts.length > 0 && !accounts.some((a) => a.id === data.bankAccountId)) {
      toast.error("Choose the account the money went into — the payment shows in Banking");
      return;
    }
    const input: RecordPaymentInput = {
      method: data.method,
      amountMinor: Math.round(data.amount * 100),
      paidOn: data.paidOn,
      reference: typedReference(data),
      notes: data.notes,
      // A Banking account's name, or — none picked — whatever an older payment had typed.
      accountName: pickedAccount ? pickedAccount.accountName : (editing?.bankAccountId ? "" : data.accountName),
      bankAccountId: data.bankAccountId === NO_ACCOUNT ? "" : data.bankAccountId,
      ...(foreignAccount && Number(data.bankAmount) > 0 ? { bankAmountMinor: Math.round(Number(data.bankAmount) * 100) } : {}),
      chargesMinor: Math.round((data.charges || 0) * 100),
      ...(data.method === "easebuzz_emi" && data.emi ? { emi: data.emi } : {}),
      ...(lateDate.late ? { lateReason: lateReason.trim() } : {}),
      // Its statement date (2026-11-07): into a bank, and given or changed.
      ...(offersStatementDate && (editing ? (data.statementDate || "") !== (editing.statementDate ?? "") : !!data.statementDate)
        ? { statementDate: data.statementDate || null } : {}),
    };
    try {
      if (editing) {
        await update.mutateAsync({ paymentId: editing.id, input, file: proofFile ?? undefined });
        toast.success(proofFile ? "Payment and its receipt updated" : "Payment updated");
      } else {
        await record.mutateAsync({ input, file: proofFile ?? undefined });
        toast.success("Payment recorded");
      }
      reset();
      setProofFile(null);
      onClose();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : `Failed to ${editing ? "update" : "record"} payment`);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && handleClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit Payment" : "Record Payment"}</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4 pt-2">
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label className="mb-1 block text-xs font-medium text-foreground-muted">Method</label>
              <Select value={method} onValueChange={handleMethodChange}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {paymentMethodChoices(method).map((m) => (
                    <SelectItem key={m} value={m}>{paymentMethodLabel(m)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {method === "easebuzz_emi" && (
              <div className="col-span-2 rounded-md border border-border bg-surface-muted/40 p-3">
                <p className="mb-2 text-xs font-semibold text-foreground-muted">Easebuzz EMI details</p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-foreground-muted">Bank / Provider</label>
                    <Input {...register("emi.bank")} placeholder="e.g. HDFC Bank" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-foreground-muted">Tenure (months)</label>
                    <Input
                      key={`tenure-${editing?.id ?? "new"}`}
                      type="number"
                      min={1}
                      max={60}
                      defaultValue={editing?.emi?.tenureMonths ?? 3}
                      onChange={(e) => setValue("emi.tenureMonths", parseInt(e.target.value || "0", 10))}
                    />
                    {errors.emi?.tenureMonths && <p className="mt-1 text-xs text-danger">{errors.emi.tenureMonths.message}</p>}
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-foreground-muted">Monthly EMI ({currency})</label>
                    <Input key={`monthly-${editing?.id ?? "new"}`} type="number" step="0.01" placeholder="0.00" defaultValue={editing?.emi?.monthlyAmountMinor ? editing.emi.monthlyAmountMinor / 100 : undefined} onChange={(e) => setValue("emi.monthlyAmountMinor", Math.round((parseFloat(e.target.value) || 0) * 100))} />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-foreground-muted">Interest %</label>
                    <Input key={`interest-${editing?.id ?? "new"}`} type="number" step="0.01" placeholder="0" defaultValue={editing?.emi?.interestPct || undefined} onChange={(e) => setValue("emi.interestPct", parseFloat(e.target.value) || 0)} />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-foreground-muted">Processing Fee ({currency})</label>
                    <Input key={`procfee-${editing?.id ?? "new"}`} type="number" step="0.01" placeholder="0.00" defaultValue={editing?.emi?.processingFeeMinor ? editing.emi.processingFeeMinor / 100 : undefined} onChange={(e) => setValue("emi.processingFeeMinor", Math.round((parseFloat(e.target.value) || 0) * 100))} />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-foreground-muted">Easebuzz Txn ID</label>
                    <Input {...register("emi.transactionId")} placeholder="Transaction / reference id" />
                  </div>
                </div>
              </div>
            )}
            <div>
              <label className="mb-1 block text-xs font-medium text-foreground-muted">
                Amount ({currency})
              </label>
              <Input
                type="number"
                step="0.01"
                min="0.01"
                {...register("amount", { valueAsNumber: true })}
              />
              {errors.amount ? (
                <p className="mt-1 text-xs text-danger">{errors.amount.message}</p>
              ) : overBalance ? (
                <p className="mt-1 text-xs text-danger">{overBalanceMessage}</p>
              ) : null}
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-foreground-muted">Date</label>
              <Input type="date" {...register("paidOn")} />
              {errors.paidOn && (
                <p className="mt-1 text-xs text-danger">{errors.paidOn.message}</p>
              )}
            </div>
            {lateDate.late && (
              <div className="col-span-2">
                <LateReasonField late days={lateDate.days} value={lateReason} onChange={setLateReason} what="payment" />
              </div>
            )}
            <div>
              <label className="mb-1 block text-xs font-medium text-foreground-muted">Account</label>
              {/* The Banking account it went into — its method's to start with (Settings → Where payments go). The
                  payment shows in that account's cash book and balance; changed here, it moves (2026-10-16). */}
              <Select value={accounts.length > 0 && bankAccountId === NO_ACCOUNT ? "" : bankAccountId} onValueChange={(v) => { setValue("bankAccountId", v); setAccountTouched(true); }}>
                <SelectTrigger><SelectValue placeholder="Choose the account" /></SelectTrigger>
                <SelectContent>
                  {accounts.length === 0 && <SelectItem value={NO_ACCOUNT}>Not in a bank account</SelectItem>}
                  {accounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>{a.accountName}{a.currency !== currency ? ` (${a.currency})` : ""}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {foreignAccount && (
              <div className="col-span-2">
                <label className="mb-1 block text-xs font-medium text-foreground-muted">
                  Received in {foreignAccount.currency} — what landed in {foreignAccount.accountName}
                </label>
                <Input type="number" step="0.01" min="0" placeholder="0.00" {...register("bankAmount")} />
                <p className="mt-1 text-xs text-foreground-muted">
                  The account is in {foreignAccount.currency} and this invoice in {currency}. Without it the payment keeps the account but stays out of its balance.
                </p>
              </div>
            )}
            <div>
              <label className="mb-1 block text-xs font-medium text-foreground-muted">
                Charges ({currency}) <span className="text-foreground-subtle">(optional)</span>
              </label>
              <Input type="number" step="0.01" min="0" placeholder="0.00" {...register("charges", { valueAsNumber: true })} />
            </div>
            <div className="col-span-2">
              <label htmlFor="payment-reference" className="mb-1 block text-xs font-medium text-foreground-muted">
                Reference {referenceNeeded(method)
                  ? <span className="text-danger">*</span>
                  : <span className="text-foreground-subtle">(not needed for cash)</span>}
              </label>
              <Input id="payment-reference" {...register("reference")} placeholder="UTR, card authorisation, Tabby / Tamara order ID…" />
              {errors.reference
                ? <p className="mt-1 text-xs text-danger">{errors.reference.message}</p>
                : referenceNeeded(method) && <p className="mt-1 text-xs text-foreground-muted">The bank or gateway&rsquo;s code for this payment — each payment&rsquo;s is its own.</p>}
            </div>
            {offersStatementDate && (
              <div className="col-span-2">
                <label htmlFor="payment-statement-date" className="mb-1 block text-xs font-medium text-foreground-muted">
                  Statement date <span className="text-foreground-subtle">(optional — the day {pickedAccount?.accountName}&rsquo;s statement shows it)</span>
                </label>
                <Input id="payment-statement-date" type="date" {...register("statementDate")} />
              </div>
            )}
            <div className="col-span-2">
              <label className="mb-1 block text-xs font-medium text-foreground-muted">
                Notes <span className="text-foreground-subtle">(optional)</span>
              </label>
              <Input {...register("notes")} placeholder="Any additional notes…" />
            </div>
            <div className="relative col-span-2" {...proofDrop.zoneProps}>
              {proofDrop.overlay}
              <label className="mb-1 block text-xs font-medium text-foreground-muted">
                {isEdit ? "Receipt" : "Proof of Payment"} <span className="text-foreground-subtle">(optional)</span>
              </label>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                className="hidden"
                onChange={(e) => setProofFile(e.target.files?.[0] ?? null)}
              />
              {/* Editing one with a receipt: the one it has, to open or replace (the user, 2026-11-04). */}
              {currentProof && !proofFile ? (
                <div className="flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm">
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-foreground-muted" />
                  <a
                    href={currentProof}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-w-0 flex-1 truncate text-primary hover:underline"
                    title="Open the current receipt"
                  >
                    {proofName(currentProof)}
                  </a>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="shrink-0 rounded px-1.5 py-0.5 text-xs font-medium text-foreground-muted hover:bg-surface-muted hover:text-foreground"
                  >
                    Replace
                  </button>
                </div>
              ) : proofFile ? (
                <div className="flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm">
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-foreground-muted" />
                  <span className="min-w-0 flex-1 truncate text-foreground">{proofFile.name}</span>
                  <span className="shrink-0 text-xs text-foreground-muted">
                    {(proofFile.size / 1024).toFixed(0)} KB
                  </span>
                  <button
                    type="button"
                    onClick={() => { setProofFile(null); if (fileInputRef.current) fileInputRef.current.value = ""; }}
                    className="shrink-0 rounded p-0.5 text-foreground-muted hover:text-foreground"
                    title={currentProof ? "Keep the current receipt" : "Remove"}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex w-full items-center gap-2 rounded-md border border-dashed border-border px-3 py-2.5 text-sm text-foreground-muted transition-colors hover:border-primary hover:text-foreground"
                >
                  <Paperclip className="h-4 w-4" />
                  Attach receipt, screenshot, or PDF…
                </button>
              )}
              {currentProof && proofFile && (
                <p className="mt-1 text-xs text-foreground-muted">
                  Saved, it replaces the current receipt — here and in the CS Portal.
                </p>
              )}
              <div className="mt-1 space-y-1">{proofDrop.hint}</div>
            </div>
          </div>
          <p className="text-xs text-foreground-muted">
            Balance due: <span className="font-numeric font-medium">{formatMoney(balanceMinor, currency)}</span>
          </p>
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button type="button" variant="ghost" size="sm" onClick={handleClose}>Cancel</Button>
            </DialogClose>
            <Button type="submit" size="sm" loading={isSubmitting || record.isPending || update.isPending}>
              <Plus className="h-3.5 w-3.5" /> {isEdit ? "Save changes" : "Save Payment"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A stored receipt's file name, from its link: ".../proof-1793…-receipt.jpg" reads "receipt.jpg". */
function proofName(url: string): string {
  let last = url.split(/[?#]/)[0]!.split("/").pop() ?? "";
  try { last = decodeURIComponent(last); } catch { /* left as it is */ }
  return last.replace(/^proof-\d+-/, "") || "Current receipt";
}

function Meta({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <p className="mb-0.5 text-xs font-medium text-foreground-muted">{label}</p>
      <p className="text-sm">{value}</p>
    </div>
  );
}

function TotalRow({
  label,
  value,
  currency,
  strong,
}: {
  label: string;
  value: number;
  currency: string;
  strong?: boolean;
}) {
  return (
    <div className={`flex justify-between gap-8 ${strong ? "border-t border-border pt-2 font-semibold" : "text-sm text-foreground-muted"}`}>
      <span>{label}</span>
      <MoneyDisplay minor={value} currency={currency} className="font-numeric" />
    </div>
  );
}

/**
 * Why an invoice marked Sent never reached anybody.
 *
 * The email is dispatched without being waited on — deliberately, since a mail
 * outage must not fail the send — so every way it could fail used to be
 * silent. The invoice read Sent whether the message left or not, which is
 * worse than an error, because nobody goes looking for a problem the screen
 * says they do not have.
 *
 * Only shown when something went wrong. A delivered invoice needs no notice.
 */
function UndeliveredNotice({
  invoice,
  onResend,
}: {
  invoice: Invoice;
  onResend: () => void;
}) {
  const d = invoice.emailDelivery;
  if (!d || d.state === "sent") return null;

  const reason =
    d.state === "opted_out"
      ? `Emails are turned off for ${invoice.customerName}, so nothing was sent to them.`
      : d.state === "no_address"
      ? `${invoice.customerName} has no email address on file, so there was nowhere to send it.`
      : d.state === "not_configured"
        ? "No mail transport is configured on the server, so nothing could be sent."
        : d.error || "The mail provider refused the message.";

  const remedy =
    d.state === "opted_out"
      ? "Turn emails on on the customer's page, then resend — if they should get it."
      : d.state === "no_address"
      ? "Add an address to the customer, then resend."
      : d.state === "not_configured"
        ? "Ask whoever administers the server to set RESEND_API_KEY, or the SMTP settings."
        : "Resend once the cause is dealt with.";

  return (
    <div className="rounded-lg border border-warning/40 bg-warning/5 px-4 py-3">
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <div className="flex-1 text-sm">
          <p className="font-medium">This invoice was not emailed</p>
          <p className="mt-0.5 text-foreground-muted">{reason}</p>
          <p className="mt-1 text-xs text-foreground-muted">{remedy}</p>
        </div>
        {invoice.emailDelivery?.state !== "not_configured" && (
          <Button variant="outline" size="sm" onClick={onResend}>
            <RotateCcw className="h-3.5 w-3.5" /> Resend
          </Button>
        )}
      </div>
    </div>
  );
}
