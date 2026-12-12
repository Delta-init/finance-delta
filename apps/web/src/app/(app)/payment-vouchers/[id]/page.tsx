"use client";

import { use, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowUpRight, Ban, FileText, Landmark, Loader2, Printer } from "lucide-react";
import { PAYMENT_VOUCHER_STATUS_LABELS, formatMoney, paymentMethodLabel, type PaymentVoucher } from "@delta/shared";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useCan } from "@/lib/use-can";
import { usePaymentVoucher, useVoidPaymentVoucher } from "@/features/payment-vouchers/api";

/**
 * One payment voucher (2026-12-10): who was paid, how and from where, the expenses it paid and what each still owed
 * after, its receipt, and its one line in Banking. It is never edited: a wrong one is voided, with a reason, and made
 * again — its line leaves the account and each expense owes again what it paid.
 */
export default function PaymentVoucherPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: v, isLoading, isError } = usePaymentVoucher(id);
  const { can } = useCan();
  const voidVoucher = useVoidPaymentVoucher(id);
  const [voidOpen, setVoidOpen] = useState(false);
  const [reason, setReason] = useState("");

  if (isLoading) {
    return <div className="flex items-center gap-2 p-10 text-sm text-foreground-muted"><Loader2 className="h-4 w-4 animate-spin" /> Loading the voucher…</div>;
  }
  if (isError || !v) {
    return (
      <div className="p-10 text-sm text-foreground-muted">
        Payment voucher not found. <Link href="/payment-vouchers" className="text-primary hover:underline">Back to payment vouchers</Link>
      </div>
    );
  }

  const voided = v.status === "voided";
  const reconciled = Boolean(v.bankLine?.reconciled);
  // Voiding undoes a payment on every expense it paid: for those who approve expenses.
  const canVoid = !voided && can("expense:approve");
  const partPaid = v.lines.filter((l) => l.leftMinor > 0);

  async function doVoid() {
    try {
      await voidVoucher.mutateAsync({ reason: reason.trim() });
      toast.success(`${v!.voucherNumber} voided — its expenses owe again`);
      setVoidOpen(false);
      setReason("");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The voucher could not be voided");
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6">
      <div className="flex flex-wrap items-start gap-3">
        <Link href="/payment-vouchers" className="rounded-md p-1.5 text-foreground-muted hover:bg-surface-muted" aria-label="Back to payment vouchers">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <div className="min-w-0 flex-1 basis-60">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold">{v.voucherNumber}</h1>
            <Badge tone={voided ? "neutral" : "success"}>{PAYMENT_VOUCHER_STATUS_LABELS[v.status] ?? v.status}</Badge>
            {!voided && reconciled && <Badge tone="primary">Reconciled{v.bankLine?.statementDate ? ` · statement ${v.bankLine.statementDate}` : ""}</Badge>}
          </div>
          <p className="text-sm text-foreground-muted">
            {formatMoney(v.totalMinor, v.currency)} to {v.payeeName} · {v.lines.length} {v.lines.length === 1 ? "expense" : "expenses"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => window.open(`/payment-vouchers/${id}/print`, "_blank")}>
            <Printer className="h-4 w-4" /> Print
          </Button>
          {canVoid && (
            <Button
              variant="outline" size="sm" className="text-danger hover:border-danger/50"
              onClick={() => setVoidOpen(true)} disabled={reconciled}
              title={reconciled ? "Its bank line is reconciled against a statement — reopen that reconciliation first" : undefined}
            >
              <Ban className="h-4 w-4" /> Void
            </Button>
          )}
        </div>
      </div>

      {voided && v.voided && (
        <div className="rounded-lg border border-border bg-surface-muted p-4 text-sm">
          <p className="font-medium">Voided{v.voided.byName ? ` by ${v.voided.byName}` : ""}{v.voided.at ? ` on ${v.voided.at.slice(0, 10)}` : ""}</p>
          <p className="mt-0.5 text-foreground-muted">{v.voided.reason}</p>
          <p className="mt-1 text-xs text-foreground-muted">Its line left the bank account, and each expense below owes again what this voucher had paid.</p>
        </div>
      )}
      {canVoid && reconciled && (
        <p className="rounded-lg border border-border bg-surface p-3 text-xs text-foreground-muted">
          Its bank line is reconciled against a statement, so this voucher can't be voided until that reconciliation is reopened in Banking.
        </p>
      )}

      {/* The payment */}
      <div className="rounded-lg border border-border bg-surface p-5">
        <h2 className="mb-4 text-sm font-semibold">The payment</h2>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-4 text-sm sm:grid-cols-3">
          <Fact label="Paid to" value={v.payeeName} extra={v.vendor ? <Link href={`/vendors/${v.vendor.id}`} className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">Vendor <ArrowUpRight className="h-3 w-3" /></Link> : null} />
          <Fact label="Paid on" value={v.paidOn} />
          <Fact label="Amount" value={formatMoney(v.totalMinor, v.currency)} strong struck={voided} />
          <Fact label="Paid by" value={paymentMethodLabel(v.paymentMethod) || "—"} />
          <Fact label="Paid from" value={v.bankAccountName || "—"} />
          <Fact label="Reference" value={v.reference || "—"} />
          <Fact label="Made by" value={[v.createdByName, v.createdAt.slice(0, 10)].filter(Boolean).join(" · ")} />
          {v.notes && <div className="sm:col-span-2"><Fact label="Notes" value={v.notes} /></div>}
        </dl>
      </div>

      {/* What it paid */}
      <div className="rounded-lg border border-border bg-surface p-5">
        <h2 className="mb-1 text-sm font-semibold">What it {voided ? "had paid" : "paid"}</h2>
        {partPaid.length > 0 && !voided && (
          <p className="mb-3 text-xs text-foreground-muted">
            {partPaid.map((l) => l.expenseNumber).join(", ")} {partPaid.length === 1 ? "was" : "were"} paid in part — what was left then is in the last column; another voucher pays the rest.
          </p>
        )}
        <div className="mt-3 overflow-x-auto rounded-lg border border-border">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="bg-surface-muted text-left text-xs font-medium uppercase tracking-wide text-foreground-muted">
                <th className="px-3 py-2">Expense</th>
                <th className="px-3 py-2 text-right">Its amount</th>
                <th className="px-3 py-2 text-right">Paid here</th>
                <th className="px-3 py-2 text-right">Left after</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {v.lines.map((l) => (
                <tr key={l.expenseId}>
                  <td className="px-3 py-2">
                    <Link href={`/expenses/${l.expenseId}`} className="font-medium text-primary hover:underline">{l.expenseNumber}</Link>
                    <p className="max-w-md break-words">{l.description}</p>
                    {l.categoryName && <p className="text-xs text-foreground-muted">{l.categoryName}</p>}
                    {l.joined && (
                      <p className="text-xs text-foreground-muted">
                        Joined — paid {l.joined.paidOn}{l.joined.accountName ? ` from ${l.joined.accountName}` : ""}{l.joined.reference ? ` (${l.joined.reference})` : ""}
                        {voided ? ", paid so again" : ", its own line folded into this one"}
                      </p>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-foreground-muted">{formatMoney(l.expenseTotalMinor, v.currency)}</td>
                  <td className={`px-3 py-2 text-right font-medium tabular-nums ${voided ? "text-foreground-muted line-through" : ""}`}>{formatMoney(l.amountMinor, v.currency)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {l.leftMinor > 0 ? <span className="text-warning">{formatMoney(l.leftMinor, v.currency)}</span> : <span className="text-foreground-muted">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-border bg-surface-muted font-semibold">
                <td className="px-3 py-2" colSpan={2}>Total</td>
                <td className={`px-3 py-2 text-right tabular-nums ${voided ? "line-through" : ""}`}>{formatMoney(v.totalMinor, v.currency)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {/* In Banking, and its receipt */}
      <div className="grid gap-6 md:grid-cols-2">
        <div className="space-y-2 rounded-lg border border-border bg-surface p-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><Landmark className="h-4 w-4" /> In Banking</h2>
          {v.bankLine ? <BankLine v={v} canBanking={can("banking:read")} /> : (
            <p className="text-sm text-foreground-muted">{voided ? "Its line was taken out of the account when it was voided." : v.bankNote || "No line in Banking."}</p>
          )}
        </div>
        <div className="space-y-2 rounded-lg border border-border bg-surface p-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><FileText className="h-4 w-4" /> Receipt</h2>
          {v.attachments.length ? (
            <ul className="space-y-1.5 text-sm">
              {v.attachments.map((a, i) => (
                <li key={`${a.url}-${i}`}>
                  <a href={a.url} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1.5 text-primary hover:underline">
                    <FileText className="h-3.5 w-3.5 shrink-0" /> <span className="truncate">{a.name}</span>
                  </a>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-foreground-muted">No receipt attached.</p>}
        </div>
      </div>

      <Dialog open={voidOpen} onOpenChange={(o) => { setVoidOpen(o); if (!o) setReason(""); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Void {v.voucherNumber}?</DialogTitle>
            <DialogDescription>
              Its {formatMoney(v.totalMinor, v.currency)} line leaves {v.bankAccountName}, and {v.lines.length === 1 ? `${v.lines[0]!.expenseNumber} owes` : `its ${v.lines.length} expenses owe`} again
              what it paid. The voucher stays on the list as voided. This can't be undone — make a new voucher to pay them again.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="pv-void-reason">Why <span className="text-danger">*</span></Label>
            <Textarea id="pv-void-reason" rows={3} value={reason} maxLength={500} placeholder="The transfer bounced, the wrong expenses were ticked…" onChange={(e) => setReason(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setVoidOpen(false)}>Keep it</Button>
            <Button variant="destructive" onClick={doVoid} loading={voidVoucher.isPending} disabled={reason.trim().length < 3}>
              <Ban className="h-4 w-4" /> Void voucher
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function BankLine({ v, canBanking }: { v: PaymentVoucher; canBanking: boolean }) {
  const l = v.bankLine!;
  // The account's page, narrowed to this line: its reference (else its number) on its day.
  const href = `/banking/${l.accountId}?${new URLSearchParams({ q: v.reference || v.voucherNumber, from: v.paidOn, to: v.paidOn }).toString()}`;
  return (
    <div className="flex flex-wrap items-start gap-3 text-sm">
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium">{l.accountName}</p>
        <p className="text-xs text-foreground-muted">One line for the whole payment, matched to {v.lines.length === 1 ? "its expense" : `its ${v.lines.length} expenses`}.</p>
        <div className="flex flex-wrap items-center gap-2">
          {l.reconciled ? <Badge tone="success">Reconciled{l.statementDate ? ` · statement ${l.statementDate}` : ""}</Badge> : <Badge tone="neutral">Not reconciled</Badge>}
          {canBanking && (
            <Link href={href} className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
              Open in Banking <ArrowUpRight className="h-3 w-3" />
            </Link>
          )}
        </div>
      </div>
      <span className="shrink-0 font-semibold tabular-nums text-danger">−{formatMoney(Math.abs(l.amountMinor), v.currency)}</span>
    </div>
  );
}

function Fact({ label, value, extra, strong, struck }: { label: string; value: string; extra?: React.ReactNode; strong?: boolean; struck?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-foreground-muted">{label}</dt>
      <dd className={`mt-0.5 break-words ${strong ? "text-base font-semibold tabular-nums" : "font-medium"} ${struck ? "text-foreground-muted line-through" : ""}`}>{value}</dd>
      {extra}
    </div>
  );
}
