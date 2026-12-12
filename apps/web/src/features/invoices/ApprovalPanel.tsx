"use client";

import { useState } from "react";
import { GraduationCap, ShieldCheck, CheckCircle2, Undo2, Send, Clock, Eye, AlertTriangle, Paperclip } from "lucide-react";
import {
  bonusCurrency, formatMoney, formatOriginalPayment, normalizeReference, paymentMethodLabel, referenceNeeded, type Invoice,
} from "@delta/shared";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { AcademyTag, CrmTag } from "@/components/crm-tag";
import { SalesNote } from "./SalesNote";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useCan } from "@/lib/use-can";
import { useApproveInvoice, useReturnInvoice, useResubmitInvoice } from "@/features/invoices/api";
import { EnrolmentDetailsDialog } from "@/features/invoices/EnrolmentDetailsDialog";
import { SalespersonLink } from "@/components/split-view/salesperson-link";
import { OpenReceiptHint } from "@/features/unidentified-receipts/OpenReceiptHint";

const MODE_LABELS: Record<string, string> = { online: "Online", offline: "Offline", hybrid: "Hybrid" };

/**
 * The decision an invoice is waiting on, and the enrolment behind it where
 * there is one.
 *
 * Shown to both sides but offering different things: an approver gets approve
 * and send back, whoever raised it gets the reason it came back and a way to
 * submit it again. Neither sees a control the other's permission would refuse.
 *
 * Absent entirely for an invoice that needs no approval, which is every invoice
 * raised by somebody trusted with the whole ledger.
 */
/** `readOnly` (2026-10-31, the CRM commission page's pop-up): the decision shown, nothing decided from here. */
export function ApprovalPanel({ invoice, readOnly = false }: { invoice: Invoice; readOnly?: boolean }) {
  const e = invoice.enrolment;
  const approval = invoice.approval;
  const { can } = useCan();
  const approve = useApproveInvoice(invoice.id);
  const sendBack = useReturnInvoice(invoice.id);
  const resubmit = useResubmitInvoice(invoice.id);
  const [returning, setReturning] = useState(false);
  const [viewing, setViewing] = useState(false);
  const [reason, setReason] = useState("");
  // Approving records what was collected at the close (2026-11-18: "enter the payment reference when approving …
  // mandatory"): each payment's reference, typed here first.
  const [asking, setAsking] = useState(false);
  const [refs, setRefs] = useState<string[]>([]);

  if (!approval || approval.state === "not_required") return null;

  const canDecide = !readOnly && can("invoice:write");
  // "Tabby AED 1,125.00 + Tamara AED 562.50 + Tamara AED 562.50 = AED 2,250.00" — oldest first; one paid in another
  // currency says what was handed over. Empty until a payment is on the invoice.
  const paid = [...(invoice.payments ?? [])].sort((a, b) => a.paidOn.localeCompare(b.paidOn));
  const paidSoFar = paid.length
    ? `${paid.map((p) => `${paymentMethodLabel(p.method)} ${formatMoney(p.amountMinor, invoice.currency)}${p.original ? ` (${formatMoney(p.original.amountMinor, p.original.currency)})` : ""}`).join(" + ")}${
        paid.length > 1 ? ` = ${formatMoney(invoice.amountPaidMinor, invoice.currency)}` : ""}`
    : "";
  const pending = approval.state === "pending";
  const returned = approval.state === "returned";
  const approved = approval.state === "approved";

  // The payments approving records, as the API decides it: the close's list (or its one total and method), only when
  // nothing is on the invoice yet, they don't come to more than it, and none is an EMI.
  const declared = e?.declaredPayments?.length
    ? e.declaredPayments.map((p) => ({ method: p.method, amountMinor: p.amountMinor, receiptUrl: p.receipt?.url }))
    : (e?.declaredPaidMinor ?? 0) > 0 && e?.declaredPaymentMethod
      ? [{ method: e.declaredPaymentMethod, amountMinor: e.declaredPaidMinor!, receiptUrl: invoice.attachments?.[0]?.url }]
      : [];
  const records = declared.length > 0
    && !(invoice.payments?.length)
    && declared.reduce((s, p) => s + p.amountMinor, 0) <= invoice.totalMinor
    && !declared.some((p) => p.method === "easebuzz_emi");
  const needsRefs = records && declared.some((p) => referenceNeeded(p.method));
  const typed = declared.map((_, i) => normalizeReference(refs[i]));
  const refMissing = declared.some((p, i) => referenceNeeded(p.method) && !typed[i]);
  const refTwice = typed.some((r, i) => r && typed.indexOf(r) !== i);

  const tone = approved ? "success" : returned ? "danger" : "warning";
  const label = approved ? "Approved" : returned ? "Sent back" : "Waiting for approval";

  async function run(what: string, fn: () => Promise<unknown>) {
    try {
      await fn();
      toast.success(what);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "That didn't work");
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-border bg-surface p-5">
      <div className="flex flex-wrap items-center gap-2">
        {e ? (
          <GraduationCap className="h-4 w-4 text-foreground-muted" />
        ) : (
          <ShieldCheck className="h-4 w-4 text-foreground-muted" />
        )}
        <h2 className="text-sm font-semibold">{e ? "Enrolment" : "Approval"}</h2>
        <Badge tone={tone}>{label}</Badge>
        {/* Which sales CRM sold it — the same tag the LMS and CS Portal show. */}
        {e && <CrmTag crm={e.crm} />}
        {/* And the academy it was sold for — Dubai or Bangalore. */}
        {e && <AcademyTag academy={e.academy} />}
        {approval.byName && (
          <span className="text-xs text-foreground-muted">
            {approved ? "by" : "sent back by"} {approval.byName}
          </span>
        )}
      </div>

      {e && (
        <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
          <Detail label="Client" value={invoice.customerName} />
          <Detail label="Course" value={e.course} />
          <Detail label="Mode of study" value={MODE_LABELS[e.modeOfStudy] ?? e.modeOfStudy} />
          <Detail label="Language" value={e.language} />
          {/* Who raised it, and who the enrolment is credited to. The same
              person unless somebody entered it on a colleague's behalf, which
              is the only reason the second line is ever shown. */}
          <Detail label="Raised by" value={<SalespersonLink userId={invoice.salespersonId} name={invoice.salespersonName} />} />
          {e.meetingBy ? <Detail label="Salesperson" value={e.meetingBy} /> : null}
          {e.declaredPaidMinor ? (
            <Detail
              label="Collected by counsellor"
              value={`${formatMoney(e.declaredPaidMinor, invoice.currency)}${
                // Paid in more than one way: each, briefly — receipts are under View details.
                // One paid in another currency says what was handed over (converted at the close).
                (e.declaredPayments?.length ?? 0) > 1
                  ? ` · ${e.declaredPayments!.map((p) => `${paymentMethodLabel(p.method)} ${formatMoney(p.amountMinor, invoice.currency)}${
                      p.original ? ` (${formatMoney(p.original.amountMinor, p.original.currency)})` : ""
                    }`).join(" + ")}`
                  : e.declaredPayments?.[0]?.original
                    ? ` · ${paymentMethodLabel(e.declaredPayments[0].method)} · paid ${formatOriginalPayment(e.declaredPayments[0].original, invoice.currency)}`
                    : e.declaredPaymentMethod ? ` · ${paymentMethodLabel(e.declaredPaymentMethod)}` : ""
              }`}
            />
          ) : null}
          {/* Every payment now on the invoice, how and how much, and the total (the user, 2026-11-14: only the close's
              "AED 1,125 · Tabby" showed, not the two Tamara payments recorded after it). */}
          {paidSoFar ? <Detail label="Paid" value={paidSoFar} /> : null}
          {/* The balance as it stands once payments are on the invoice; before that, the fee less what was collected,
              as the counsellor was shown it (only where the CRM sent it; View details works it out otherwise). */}
          {invoice.payments?.length ? (
            <Detail label="Balance" value={formatMoney(invoice.balanceMinor, invoice.currency)} />
          ) : e.declaredBalanceMinor !== undefined ? (
            <Detail label="Balance" value={formatMoney(e.declaredBalanceMinor, invoice.currency)} />
          ) : null}
          {/* Information, not money: never on the invoice, never in the balance. */}
          {e.bonus ? (
            <Detail
              label="Bonus"
              value={e.bonus.given ? `Yes · ${formatMoney(e.bonus.amountMinor, bonusCurrency(e, invoice.currency, undefined))}` : "No"}
            />
          ) : null}
        </div>
      )}

      {/* What the sales person wrote at the close — read before deciding. */}
      {e?.salesNote ? <SalesNote note={e.salesNote} updatedAt={e.salesNoteUpdatedAt} /> : null}

      {/* What finance flagged when a sales CRM handed it over — an unmapped
          course, a rep with no account here, an email that already belongs to
          another client. Said before the decision, not found after it. */}
      {invoice.flags?.length ? (
        <div className="space-y-1 rounded-lg border border-warning/30 bg-warning/5 p-2.5 text-sm">
          <p className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" />
            {pending ? "Check before approving" : "Flagged when it arrived"}
          </p>
          <ul className="ml-5 list-disc space-y-0.5">
            {invoice.flags.map((f) => <li key={f}>{f}</li>)}
          </ul>
        </div>
      ) : null}

      {returned && approval.returnedReason && (
        <p className="rounded-lg border border-danger/30 bg-danger/5 p-2.5 text-sm">
          <span className="font-medium">Sent back:</span> {approval.returnedReason}
        </p>
      )}

      {pending && !canDecide && (
        <p className="flex items-center gap-1.5 text-sm text-foreground-muted">
          <Clock className="h-3.5 w-3.5" /> Nothing goes to the client until this is approved.
        </p>
      )}

      {/* What the approver still has to do once they have approved it, said
          here so it does not look finished when it is not. */}
      {approved && canDecide && invoice.status === "draft" && (
        <p className="flex items-center gap-1.5 text-sm text-foreground-muted">
          <Send className="h-3.5 w-3.5" /> Approved. Send the invoice and record the payment.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {/* Offered whatever the state and whoever is looking: reading an
            enrolment is not a decision, and somebody who cannot approve still
            has to check what they raised. */}
        {e && (
          <Button size="sm" variant="secondary" onClick={() => setViewing(true)}>
            <Eye className="mr-1.5 h-3.5 w-3.5" />View details
          </Button>
        )}
        {canDecide && pending && (
          <>
            <Button size="sm" loading={approve.isPending && !asking}
              onClick={() => {
                if (needsRefs) { setRefs(declared.map(() => "")); setAsking(true); return; }
                void run("Invoice approved", () => approve.mutateAsync(declared.map(() => "")));
              }}>
              <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />Approve
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setReturning(true)}>
              <Undo2 className="mr-1.5 h-3.5 w-3.5" />Send back
            </Button>
          </>
        )}
        {!readOnly && !canDecide && returned && (
          <Button size="sm" loading={resubmit.isPending}
            onClick={() => run("Sent for approval again", () => resubmit.mutateAsync())}>
            Submit again
          </Button>
        )}
      </div>

      {e && (
        <EnrolmentDetailsDialog invoice={invoice} open={viewing} onClose={() => setViewing(false)} />
      )}

      <Dialog open={asking} onOpenChange={(o) => { if (!approve.isPending) setAsking(o); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Approve and record the payments</DialogTitle>
            <DialogDescription>
              Approving records what {invoice.customerName} paid at the close. Enter each payment&apos;s reference from
              the bank statement or the gateway — the transfer&apos;s UTR, the card slip&apos;s authorisation code, the
              Tabby or Tamara order ID. Each must be its own; cash needs none.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {declared.map((p, i) => {
              const need = referenceNeeded(p.method);
              const twice = Boolean(typed[i]) && typed.indexOf(typed[i]!) !== i;
              return (
                <div key={i} className="space-y-1.5">
                  <Label htmlFor={`approve-ref-${i}`} className="flex flex-wrap items-center gap-x-2">
                    <span>{paymentMethodLabel(p.method)} {formatMoney(p.amountMinor, invoice.currency)}{need ? " *" : ""}</span>
                    {p.receiptUrl ? (
                      <a href={p.receiptUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-normal text-primary-700 hover:underline">
                        <Paperclip className="h-3 w-3" />receipt
                      </a>
                    ) : null}
                  </Label>
                  <Input
                    id={`approve-ref-${i}`}
                    value={refs[i] ?? ""}
                    maxLength={200}
                    autoFocus={i === declared.findIndex((d) => referenceNeeded(d.method))}
                    onChange={(ev) => setRefs((r) => { const next = [...r]; next[i] = ev.target.value; return next; })}
                    placeholder={need ? "Payment reference" : "Cash — no reference needed"}
                  />
                  {twice && <p className="text-xs text-danger">The same as another payment&apos;s — each has its own.</p>}
                  <OpenReceiptHint amountMinor={p.amountMinor} currency={invoice.currency} method={p.method} />
                </div>
              );
            })}
          </div>
          <DialogFooter>
            <Button variant="secondary" disabled={approve.isPending} onClick={() => setAsking(false)}>Cancel</Button>
            <Button
              loading={approve.isPending}
              disabled={refMissing || refTwice}
              onClick={async () => {
                try {
                  await approve.mutateAsync(declared.map((_, i) => (refs[i] ?? "").trim()));
                  toast.success("Invoice approved");
                  setAsking(false);
                } catch (err) {
                  // Kept open: a reference already used, or one missing, is corrected here.
                  toast.error(err instanceof ApiError ? err.message : "That didn't work");
                }
              }}
            >
              <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />Approve
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={returning} onOpenChange={(o) => { if (!o) setReason(""); setReturning(o); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Send this back</DialogTitle>
            <DialogDescription>
              {invoice.salespersonName} gets the reason and can correct it. Nothing reaches the client
              in the meantime.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="reason">What needs correcting?</Label>
            <Input id="reason" value={reason} maxLength={300}
              onChange={(ev) => setReason(ev.target.value)}
              placeholder="The amount does not match what was agreed" />
          </div>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setReturning(false)}>Cancel</Button>
            <Button
              loading={sendBack.isPending}
              disabled={reason.trim().length === 0}
              onClick={async () => {
                await run("Sent back", () => sendBack.mutateAsync(reason.trim()));
                setReturning(false);
                setReason("");
              }}
            >
              Send back
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Detail({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs text-foreground-muted">{label}</p>
      <p className="text-sm font-medium">{value}</p>
    </div>
  );
}
