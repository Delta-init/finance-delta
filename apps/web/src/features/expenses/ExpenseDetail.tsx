"use client";

import { useState } from "react";
import Link from "next/link";
import { CancelPurchaseButton, ExpenseRefundCard } from "@/features/refund-vouchers/ExpenseRefundCard";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  ArrowLeft, CheckCircle, XCircle, Ban, Send, RefreshCw, MapPin, User,
  Repeat, Pause, Play, CircleStop, Pencil, BadgeCheck, Undo2, Trash2, Filter, Stamp,
} from "lucide-react";
import { formatMoney, referenceNeeded } from "@delta/shared";
import {
  EXPENSE_CATEGORY_LABELS,
  EXPENSE_PAYMENT_STATUS_LABELS,
  type ExpenseCategory,
} from "@delta/shared";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyDisplay } from "@/components/ui/money";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogClose } from "@/components/ui/dialog";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import {
  useExpense,
  useSubmitExpense,
  useApproveExpense,
  useRejectExpense,
  useVoidExpense,
  useMarkExpensePaid,
  useMarkExpenseUnpaid,
  usePauseRecurrence,
  useResumeRecurrence,
  useStopRecurrence,
  useDeleteExpense,
  useRecordProcurementPayment,
  useAddExpenseAttachment,
} from "@/features/expenses/api";
import { ExpenseReceipts } from "@/features/expenses/ExpenseReceipts";
import { PayrollBreakdownCard } from "@/features/expenses/PayrollBreakdown";
import { ExpensePaymentCard } from "@/features/expenses/ExpensePaymentCard";
import { usePayrollPaymentOfExpense } from "@/features/expenses/api";
import { PayrollDeleteNote, payrollDeleteReady } from "@/features/expenses/PayrollDeleteNote";
import { StatementDateField } from "@/features/expenses/StatementDateField";
import { useCan } from "@/lib/use-can";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useOrganization } from "@/features/organization/api";
import { useBankAccounts } from "@/features/banking/api";
import { LateBadge } from "@/features/late-entries/LateReason";
import { SalespersonLink } from "@/components/split-view/salesperson-link";

const STATUS_TONE: Record<string, NonNullable<BadgeProps["tone"]>> = {
  draft: "neutral",
  submitted: "warning",
  approved: "success",
  rejected: "danger",
  voided: "neutral",
};

/** Paid is the quiet one — a settled claim needs no attention. */
const PAYMENT_TONE: Record<string, NonNullable<BadgeProps["tone"]>> = {
  unpaid: "warning",
  overdue: "danger",
  paid: "success",
};

const STATUS_LABELS: Record<string, string> = {
  draft: "Draft",
  submitted: "Submitted",
  approved: "Approved",
  rejected: "Rejected",
  voided: "Voided",
};

const rejectFormSchema = z.object({
  reason: z.string().min(1, "Rejection reason is required"),
});
type RejectFormValues = z.infer<typeof rejectFormSchema>;

/**
 * One expense — its own page (/expenses/[id]) and, `embedded`, the split pane beside a list (the category budget's
 * breakdown, 2026-11-09): no way back to Expenses there (the pane has its own), the buttons wrap in its narrower
 * width, and a deleted one calls `onDeleted` rather than leaving for the Expenses list.
 */
export function ExpenseDetail({ id, embedded = false, onDeleted }: { id: string; embedded?: boolean; onDeleted?: () => void }) {
  const { data: expense, isLoading } = useExpense(id);
  const submitExpense = useSubmitExpense(id);
  const { can } = useCan();
  const approveExpense = useApproveExpense(id);
  const rejectExpense = useRejectExpense(id);
  const voidExpense = useVoidExpense(id);
  const markPaid = useMarkExpensePaid(id);
  const markUnpaid = useMarkExpenseUnpaid(id);
  const pauseRecurrence = usePauseRecurrence(id);
  const resumeRecurrence = useResumeRecurrence(id);
  const stopRecurrence = useStopRecurrence(id);
  // Removing it for good (2026-10-16) — the same right as voiding.
  const router = useRouter();
  const deleteExpense = useDeleteExpense();
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Posted by a payroll payment (2026-11-04): what deleting it takes with it, asked only once the dialog opens.
  const { data: payroll } = usePayrollPaymentOfExpense(id, deleteOpen);
  const [deleteReason, setDeleteReason] = useState("");
  const [rejectOpen, setRejectOpen] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [paidOn, setPaidOn] = useState(new Date().toISOString().slice(0, 10));
  // Paid from which Banking account — the expense's own, else its method's (Settings → Where payments go).
  const { data: org } = useOrganization();
  const { data: accountList } = useBankAccounts({ isActive: "true", pageSize: 100 });
  const accounts = accountList?.data ?? [];
  const [payAccount, setPayAccount] = useState("__none__");
  // Paying an approved purchase request (2026-10-26): its receipt, and what it actually cost.
  const recordPayment = useRecordProcurementPayment(id);
  const addReceipt = useAddExpenseAttachment(id);
  const [receipt, setReceipt] = useState<File | null>(null);
  const [paidAmount, setPaidAmount] = useState("");
  // Its bank or cheque reference (2026-11-18): required unless it was paid in cash.
  const [payRef, setPayRef] = useState("");
  // The bank's charges on it (2026-12-11), on top — optional.
  const [payCharges, setPayCharges] = useState("");
  const chargesMinor = Math.max(0, Math.round((Number(payCharges) || 0) * 100));
  function openPay() {
    setReceipt(null);
    setPayCharges(expense?.chargesMinor ? (expense.chargesMinor / 100).toFixed(2) : "");
    setPayRef(expense?.reference ?? "");
    setPaidAmount(expense ? (expense.totalMinor / 100).toFixed(2) : "");
    const id = expense?.bankAccountId || (expense?.paymentMethod ? org?.paymentAccounts?.[expense.paymentMethod] ?? "" : "");
    setPayAccount(accounts.some((a) => a.id === id) ? id : "__none__");
    setPayOpen(true);
  }

  const { register, handleSubmit, reset, formState: { errors, isSubmitting } } =
    useForm<RejectFormValues>({ resolver: zodResolver(rejectFormSchema) });

  async function handleAction(action: () => Promise<unknown>, msg: string) {
    try {
      await action();
      toast.success(msg);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Action failed");
    }
  }

  async function onRejectSubmit(values: RejectFormValues) {
    try {
      await rejectExpense.mutateAsync(values);
      toast.success("Expense rejected");
      setRejectOpen(false);
      reset();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Failed to reject expense");
    }
  }

  if (isLoading) return <div className="flex h-64 items-center justify-center text-foreground-muted">Loading…</div>;
  if (!expense) return <div className="flex h-64 items-center justify-center text-foreground-muted">Expense not found.</div>;

  // An approved purchase request waits for its payment, not for an approver (2026-10-26).
  const awaitingPayment = expense.awaitingPayment === true;
  // Paid on payment vouchers (2026-12-10), in part or in full: the rest goes on a voucher too, and undoing a payment
  // is voiding its voucher — Mark paid and Mark unpaid are refused by the server, so they are not offered.
  const onVoucher = (expense.voucherPayments?.length ?? 0) > 0;
  // What a voucher may pay: an approved expense or a purchase waiting for its payment — not a payroll payment's.
  const voucherable = !expense.payroll && !expense.paidOn && (expense.status === "approved" || awaitingPayment);
  const canSubmit = (expense.status === "draft" || expense.status === "rejected") && !awaitingPayment;
  // A claimant may edit until it goes to an approver; after that the amount
  // has been agreed against what was attached at the time. Somebody with the
  // broader permission is an approver and may still correct it. The server
  // enforces this either way — this is so the button is not offered to
  // somebody it would only refuse.
  // Settling is a different question from approving, so it is gated on the
  // update permission rather than the approver's. Decided-against claims have
  // nothing to settle.
  // A bill's own expense (2026-10-23) follows its bill: nothing is done to it here.
  // The bank's charges on a payment (2026-12-11) are that payment's: changed or cleared only there — so, like a bill's.
  const fromBill = expense.bill ?? (expense.chargedOn ? { id: "", number: "" } : null);
  const chargedOn = expense.chargedOn ?? null;
  // A cancelled purchase, its reversal, or what the vendor kept: voided, deleted and unpaid only through the cancellation.
  const refundOwned = Boolean(expense.cancellation || expense.cancels || expense.chargeOf);
  // Cancelled while only part paid: its "paid" day is the cancellation's, so it is shown as cancelled, not paid.
  const cancelledPartPaid = (expense.cancellation?.unpaidMinor ?? 0) > 0;
  const canMarkPaid =
    !fromBill && can("expense:update") && !["voided", "rejected"].includes(expense.status);

  const canEdit =
    !fromBill && expense.status !== "voided" &&
    (can("expense:update") || ["draft", "rejected"].includes(expense.status));

  // Submitted is when it *can* be approved; expense:approve is who may. Without
  // the permission these were still rendered, so a claimant saw Approve and
  // Reject on their own claim and got a refusal for pressing either.
  const canApproveReject = !fromBill && expense.status === "submitted" && can("expense:approve");
  const canVoid = !fromBill && expense.status !== "voided" && expense.status !== "approved";

  return (
    <div className={embedded ? "space-y-6 p-4" : "mx-auto max-w-4xl space-y-6 p-6"}>
      {/* Header */}
      <div className={embedded ? "flex flex-wrap items-start gap-3" : "flex items-center gap-3"}>
        {!embedded && (
          <Link href="/expenses" className="rounded-md p-1.5 text-foreground-muted hover:bg-surface-muted">
            <ArrowLeft className="h-4 w-4" />
          </Link>
        )}
        <div className={embedded ? "min-w-0 flex-1 basis-60" : "flex-1"}>
          <div className={embedded ? "flex flex-wrap items-center gap-2" : "flex items-center gap-2"}>
            <h1 className="text-xl font-semibold">{expense.expenseNumber}</h1>
            <Badge tone={STATUS_TONE[expense.status] ?? "neutral"}>
              {STATUS_LABELS[expense.status] ?? expense.status}
            </Badge>
            {/* Beside the approval badge, not instead of it: whether a claim
                was agreed to and whether it has been paid are two questions,
                and the second is the one nobody could answer before. */}
            {awaitingPayment ? (
              <Badge tone="warning">Waiting for payment</Badge>
            ) : cancelledPartPaid ? (
              <Badge tone="neutral">Cancelled · part paid</Badge>
            ) : (
              <Badge tone={PAYMENT_TONE[expense.paymentStatus] ?? "neutral"}>
                {EXPENSE_PAYMENT_STATUS_LABELS[expense.paymentStatus] ?? expense.paymentStatus}
              </Badge>
            )}
            {expense.partPaid && <Badge tone="primary">Part paid · {formatMoney(expense.partPaid.leftMinor, expense.currency)} left</Badge>}
            {expense.isRecurring && (
              <Badge tone="primary">
                <RefreshCw className="h-3 w-3 mr-1" /> Recurring
              </Badge>
            )}
          </div>
          <p className="text-sm text-foreground-muted">{expense.description}</p>
          {chargedOn && (
            <p className="mt-1 text-xs text-foreground-muted">
              The bank&apos;s charges on{" "}
              <Link href={chargedOn.kind === "payroll" ? `/payroll/runs/${chargedOn.id}` : `/expenses/${chargedOn.id}`} className="font-medium text-primary hover:underline">{chargedOn.number}</Link>
              {" "}— change or clear them on that payment.
            </p>
          )}
          {expense.bill && (
            <p className="mt-1 text-xs text-foreground-muted">
              From bill{" "}
              <Link href={`/bills/${expense.bill.id}`} className="font-medium text-primary hover:underline">{expense.bill.number}</Link>
              {" "}— it follows the bill: change, pay or void it there.
            </p>
          )}
        </div>
        <div className={embedded ? "flex flex-wrap items-center gap-2" : "flex items-center gap-2"}>
          {canEdit && (
            <Link href={`/expenses/${id}/edit`}>
              <Button variant="outline" size="sm">
                <Pencil className="h-4 w-4" /> Edit
              </Button>
            </Link>
          )}
          {canSubmit && (
            <>
              {canVoid && (
                <Button variant="outline" size="sm" onClick={() => handleAction(() => voidExpense.mutateAsync(undefined), "Expense voided")} loading={voidExpense.isPending}>
                  <Ban className="h-4 w-4" /> Void
                </Button>
              )}
              <Button size="sm" onClick={() => handleAction(() => submitExpense.mutateAsync(undefined), "Expense submitted for approval")} loading={submitExpense.isPending}>
                <Send className="h-4 w-4" /> Submit
              </Button>
            </>
          )}
          {canApproveReject && (
            <>
              <Button variant="outline" size="sm" onClick={() => setRejectOpen(true)}>
                <XCircle className="h-4 w-4" /> Reject
              </Button>
              <Button size="sm" onClick={() => handleAction(() => approveExpense.mutateAsync(undefined), "Expense approved")} loading={approveExpense.isPending}>
                <CheckCircle className="h-4 w-4" /> Approve
              </Button>
            </>
          )}
          {/* A cancelled purchase, its reversal and the vendor's charge are changed from the refund card below (2026-12-10). */}
          {!fromBill && !refundOwned && expense.status === "approved" && (
            <Button variant="outline" size="sm" onClick={() => handleAction(() => voidExpense.mutateAsync(undefined), "Expense voided")} loading={voidExpense.isPending}>
              <Ban className="h-4 w-4" /> Void
            </Button>
          )}
          {!fromBill && !refundOwned && can("expense:delete") && (
            <Button variant="outline" size="sm" onClick={() => setDeleteOpen(true)} className="text-danger hover:border-danger/50">
              <Trash2 className="h-4 w-4" /> Delete
            </Button>
          )}
          <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>Delete {expense.expenseNumber}?</DialogTitle>
                <DialogDescription>
                  It is removed for good, with its receipts{payroll ? "" : " — void it instead to keep it on the record as cancelled"}. This cannot be undone.
                </DialogDescription>
              </DialogHeader>
              {payroll && <PayrollDeleteNote payroll={payroll} reason={deleteReason} onReason={setDeleteReason} />}
              <DialogFooter>
                <DialogClose asChild><Button type="button" variant="ghost">Cancel</Button></DialogClose>
                <Button
                  variant="destructive"
                  loading={deleteExpense.isPending}
                  disabled={!payrollDeleteReady(payroll, deleteReason)}
                  onClick={async () => {
                    try {
                      await deleteExpense.mutateAsync({ id, reason: deleteReason.trim() || undefined });
                      toast.success(`${expense.expenseNumber} deleted`);
                      if (onDeleted) onDeleted(); else router.push("/expenses");
                    } catch (e) {
                      toast.error(e instanceof ApiError ? e.message : "Could not delete this expense");
                    }
                  }}
                >
                  Delete for good
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          {/* Voided and rejected claims are decided against, so there is
              nothing to settle and the server refuses it anyway. */}
          {canMarkPaid && (
            onVoucher ? (
              voucherable && (
                <Link href={`/payment-vouchers/new?expenses=${id}`}>
                  <Button size="sm"><Stamp className="h-4 w-4" /> Pay the rest</Button>
                </Link>
              )
            ) : expense.cancellation || expense.cancels || expense.chargeOf ? null : expense.paidOn ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => handleAction(() => markUnpaid.mutateAsync(undefined), "Marked as unpaid")}
                loading={markUnpaid.isPending}
              >
                <Undo2 className="h-4 w-4" /> Mark unpaid
              </Button>
            ) : (
              <>
                {/* Together with other expenses in one payment, or in part (2026-12-10). */}
                {voucherable && (
                  <Link href={`/payment-vouchers/new?expenses=${id}`}>
                    <Button variant="outline" size="sm" title="Pay it together with other expenses in one payment, or pay part of it">
                      <Stamp className="h-4 w-4" /> Pay on a voucher
                    </Button>
                  </Link>
                )}
                <Button size="sm" onClick={openPay}>
                  <BadgeCheck className="h-4 w-4" /> {awaitingPayment ? "Record payment" : "Mark as paid"}
                </Button>
              </>
            )
          )}
          {/* The order was cancelled after it was paid (2026-12-10): the vendor owes the money back. */}
          <CancelPurchaseButton expense={expense} />
        </div>
      </div>

      {/* A cancelled purchase: what is owed back, what came, and the refund actions — or, on its reversal, where it came from. */}
      <ExpenseRefundCard expense={expense} />

      {awaitingPayment && (
        <div className="rounded-lg border border-warning/30 bg-warning/5 p-4 text-sm">
          <p className="font-medium">Approved purchase — waiting for payment</p>
          <p className="mt-0.5 text-foreground-muted">
            Approved on the Procurement page{expense.approvedByName ? ` by ${expense.approvedByName}` : ""}. It counts nowhere yet — not in expenses,
            payables or the budget. When it is paid, press Record payment and attach the receipt.
          </p>
        </div>
      )}

      {/* Paid on payment vouchers (2026-12-10): what is still owed, or which voucher to void to undo it. */}
      {onVoucher && (
        <div className="rounded-lg border border-primary/30 bg-primary/5 p-4 text-sm">
          <p className="font-medium">
            {expense.partPaid
              ? `Part paid — ${formatMoney(expense.partPaid.leftMinor, expense.currency)} of ${formatMoney(expense.totalMinor, expense.currency)} still owed`
              : cancelledPartPaid
                ? `Part paid before it was cancelled — ${formatMoney(expense.cancellation?.refundableMinor ?? 0, expense.currency)} of ${formatMoney(expense.totalMinor, expense.currency)}`
                : "Paid on a payment voucher"}
          </p>
          <p className="mt-0.5 text-foreground-muted">
            {expense.partPaid ? `${formatMoney(expense.partPaid.paidMinor, expense.currency)} paid on ` : "On "}
            {(expense.voucherPayments ?? []).map((p, i) => (
              <span key={p.voucherId}>
                {i > 0 && ", "}
                <Link href={`/payment-vouchers/${p.voucherId}`} className="font-medium text-primary hover:underline">{p.voucherNumber}</Link>
              </span>
            ))}
            {expense.partPaid ? ". The rest is paid on another voucher."
              : cancelledPartPaid ? ". The rest was never paid and is no longer owed."
              : refundOwned ? ". The payment stands while the purchase is cancelled."
              : ". To undo the payment, void the voucher."}
          </p>
        </div>
      )}

      {/* Entered late: waiting for a manager, or what one decided (2026-10-17). */}
      {expense.lateEntry && expense.lateEntry.state !== "withdrawn" && (
        <div className="rounded-lg border border-border bg-surface p-4">
          <LateBadge late={expense.lateEntry} full />
          {expense.lateEntry.state === "pending" && (
            <p className="mt-1 text-xs text-foreground-muted">It can't be approved or marked paid until a manager approves it.</p>
          )}
        </div>
      )}

      {/* Rejection notice */}
      {expense.status === "rejected" && expense.rejectedReason && (
        <div className="rounded-lg border border-danger/30 bg-danger/5 p-4">
          <p className="text-sm font-medium text-danger">Rejected{expense.approvedByName ? ` by ${expense.approvedByName}` : ""}</p>
          <p className="text-sm text-foreground-muted mt-1">{expense.rejectedReason}</p>
        </div>
      )}

      {/* Stat cards */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-lg border border-border bg-surface p-4 space-y-1">
          <p className="text-xs text-foreground-muted">Amount (pre-tax)</p>
          <MoneyDisplay minor={expense.amountMinor} currency={expense.currency} className="font-semibold" />
        </div>
        <div className="rounded-lg border border-border bg-surface p-4 space-y-1">
          <p className="text-xs text-foreground-muted">Tax ({expense.taxPct}%)</p>
          <MoneyDisplay minor={expense.taxMinor} currency={expense.currency} className="font-medium text-foreground-muted" />
        </div>
        <div className="rounded-lg border border-border bg-surface p-4 space-y-1">
          <p className="text-xs text-foreground-muted">Total</p>
          <MoneyDisplay minor={expense.totalMinor} currency={expense.currency} className="font-semibold text-primary" />
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Main column */}
        <div className="lg:col-span-2 space-y-4">
          {/* Recurring schedule */}
          {expense.isRecurring && expense.recurrence && (
            <div className="rounded-lg border border-border bg-surface p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold flex items-center gap-2">
                  <Repeat className="h-4 w-4 text-primary" /> Recurring schedule
                </h2>
                <Badge tone={expense.recurrence.isActive === false ? "warning" : "success"}>
                  {expense.recurrence.isActive === false ? "Paused" : "Active"}
                </Badge>
              </div>
              <div className="grid grid-cols-3 gap-3 text-sm">
                <div>
                  <p className="text-xs text-foreground-muted">Frequency</p>
                  <p className="font-medium capitalize">{expense.recurrence.frequency}</p>
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">Next charge</p>
                  <p className="font-medium">{expense.recurrence.nextDate}</p>
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">Ends</p>
                  <p className="font-medium">{expense.recurrence.endDate ?? "—"}</p>
                </div>
              </div>
              <p className="text-xs text-foreground-subtle">
                A new expense is generated automatically on each schedule date until you stop it
                {expense.recurrence.endDate ? " or the end date passes" : ""}.
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                {expense.recurrence.isActive === false ? (
                  <Button variant="outline" size="sm" onClick={() => handleAction(() => resumeRecurrence.mutateAsync(undefined), "Recurring schedule resumed")} loading={resumeRecurrence.isPending}>
                    <Play className="h-4 w-4" /> Resume
                  </Button>
                ) : (
                  <Button variant="outline" size="sm" onClick={() => handleAction(() => pauseRecurrence.mutateAsync(undefined), "Recurring schedule paused")} loading={pauseRecurrence.isPending}>
                    <Pause className="h-4 w-4" /> Pause
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => handleAction(() => stopRecurrence.mutateAsync(undefined), "Recurring schedule stopped")} loading={stopRecurrence.isPending}>
                  <CircleStop className="h-4 w-4" /> Stop
                </Button>
              </div>
            </div>
          )}

          {/* Mileage */}
          {expense.mileage && (
            <div className="rounded-lg border border-border bg-surface p-5 space-y-3">
              <div className="flex items-center gap-2">
                <MapPin className="h-4 w-4 text-foreground-muted" />
                <h2 className="text-sm font-semibold">Mileage</h2>
              </div>
              <div className="grid grid-cols-3 gap-4 text-sm">
                <div>
                  <p className="text-xs text-foreground-muted">Distance</p>
                  <p className="font-medium">{expense.mileage.distanceKm} km</p>
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">Rate per km</p>
                  <p className="font-medium">{formatMoney(expense.mileage.ratePerKmMinor, expense.currency)}</p>
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">Mileage Total</p>
                  <p className="font-semibold">{formatMoney(expense.mileage.totalMinor, expense.currency)}</p>
                </div>
              </div>
            </div>
          )}

          {/* Who a payroll payment paid, and how much each (2026-11-04) — salaries, so payroll's to see. */}
          {expense.payroll && can("payroll:read") && <PayrollBreakdownCard expenseId={id} />}

          {/* The payment record and its line in Banking, each a link (2026-11-05). */}
          <ExpensePaymentCard expense={expense} canPayroll={can("payroll:read")} canBanking={can("banking:read")} />

          {/* Receipts. Editable only while the claim is still the
              claimant's — the server refuses once it is with an approver. */}
          <ExpenseReceipts
            expense={expense}
            editable={expense.status === "draft" || expense.status === "rejected"}
          />

          {/* Notes */}
          {expense.notes && (
            <div className="rounded-lg border border-border bg-surface p-5">
              <h2 className="text-sm font-semibold mb-2">Notes</h2>
              <p className="text-sm text-foreground-muted whitespace-pre-wrap">{expense.notes}</p>
            </div>
          )}
        </div>

        {/* Sidebar */}
        <div className="space-y-4">
          <div className="rounded-lg border border-border bg-surface p-5 space-y-3">
            <h2 className="text-sm font-semibold">Details</h2>

            <div>
              <p className="text-xs text-foreground-muted">Category</p>
              <p className="text-sm font-medium mt-0.5">
                {expense.categoryName || expense.category}
                {expense.subcategoryName && <span className="text-foreground-muted"> › {expense.subcategoryName}</span>}
              </p>
              {expense.legacyCategoryName && (
                <p className="mt-0.5 text-xs text-foreground-muted">Before the new categories: {expense.legacyCategoryName}</p>
              )}
            </div>

            <div>
              <p className="text-xs text-foreground-muted">Expense Date</p>
              <p className="text-sm font-medium mt-0.5">{expense.expenseDate}</p>
            </div>

            {/* The day the bank statement shows it — from reconciling, or typed in here (2026-10-26). */}
            <StatementDateField expense={expense} canChange={can("expense:update") && !["voided", "rejected"].includes(expense.status)} />

            {expense.paymentMethod && (
              <div>
                <p className="text-xs text-foreground-muted">Payment Method</p>
                <p className="text-sm font-medium mt-0.5 capitalize">{expense.paymentMethod.replace("_", " ")}</p>
              </div>
            )}

            {expense.paymentAccount && (
              <div>
                <p className="text-xs text-foreground-muted">Payment Account</p>
                <p className="text-sm font-medium mt-0.5">{expense.paymentAccount}</p>
                {expense.inBank && <p className="text-xs text-foreground-muted mt-0.5">Money out in this account</p>}
                {expense.bankNote && <p className="text-xs text-warning mt-0.5">{expense.bankNote}</p>}
              </div>
            )}

            {expense.reference && (
              <div>
                <p className="text-xs text-foreground-muted">Reference</p>
                <p className="text-sm font-medium mt-0.5">{expense.reference}</p>
              </div>
            )}

            {(expense.chargesMinor ?? 0) > 0 && (
              <div>
                <p className="text-xs text-foreground-muted">Bank charges</p>
                <p className="text-sm font-medium mt-0.5">
                  {formatMoney(expense.chargesMinor ?? 0, expense.currency)}
                  {expense.paymentCharge ? (
                    <> · <Link href={`/expenses/${expense.paymentCharge.id}`} className="text-primary hover:underline">{expense.paymentCharge.number}</Link></>
                  ) : expense.paidOn ? null : <span className="font-normal text-foreground-muted"> · recorded once it is paid</span>}
                </p>
              </div>
            )}

            {(expense.projectName || expense.department || expense.costCentre || expense.salesperson) && (
              <div className="border-t border-border pt-3 space-y-2">
                {expense.projectName && (
                  <div>
                    <p className="text-xs text-foreground-muted">Project</p>
                    <p className="text-sm font-medium mt-0.5">{expense.projectName}</p>
                  </div>
                )}
                {expense.salesperson && (
                  <div>
                    <p className="text-xs text-foreground-muted">Salesperson</p>
                    {/* Their page beside this one (2026-11-07); the funnel lists their expenses. */}
                    <p className="mt-0.5 flex items-center gap-1.5 text-sm font-medium">
                      <SalespersonLink userId={expense.salesperson.id} name={expense.salesperson.name} />
                      <Link href={`/expenses?salespersonId=${expense.salesperson.id}`} className="rounded p-0.5 text-foreground-subtle hover:bg-surface-muted hover:text-foreground" title="Their expenses" aria-label="Their expenses">
                        <Filter className="h-3.5 w-3.5" />
                      </Link>
                    </p>
                  </div>
                )}
                {expense.department && (
                  <div>
                    <p className="text-xs text-foreground-muted">Department</p>
                    <p className="text-sm font-medium mt-0.5">{expense.department.name}</p>
                  </div>
                )}
                {/* Only on claims filed before departments replaced it. */}
                {expense.costCentre && (
                  <div>
                    <p className="text-xs text-foreground-muted">Cost Centre (old)</p>
                    <p className="text-sm font-medium mt-0.5">{expense.costCentre}</p>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-border bg-surface p-5 space-y-3">
            <h2 className="text-sm font-semibold">Submitted By</h2>
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-muted text-xs font-semibold text-foreground">
                {expense.submittedByName.slice(0, 2).toUpperCase()}
              </span>
              <div>
                <p className="text-sm font-medium">{expense.submittedByName}</p>
                <p className="text-xs text-foreground-muted">Submitted {expense.createdAt.slice(0, 10)}</p>
              </div>
            </div>
            {expense.approvedByName && (
              <div className="border-t border-border pt-3">
                <p className="text-xs text-foreground-muted mb-1">
                  {expense.status === "rejected" ? "Rejected by" : "Approved by"}
                </p>
                <div className="flex items-center gap-2">
                  <User className="h-4 w-4 text-foreground-muted shrink-0" />
                  <div>
                    <p className="text-sm font-medium">{expense.approvedByName}</p>
                    {expense.approvedAt && (
                      <p className="text-xs text-foreground-muted">{expense.approvedAt.slice(0, 10)}</p>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Reject Dialog */}
      {/* Marking paid asks for the date rather than assuming today: the money
          usually left before anybody got round to recording that it had. */}
      <Dialog open={payOpen} onOpenChange={setPayOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{awaitingPayment ? "Record payment" : "Mark as paid"}</DialogTitle>
            <DialogDescription>
              {awaitingPayment
                ? `Approved for ${formatMoney(expense.totalMinor, expense.currency)}. Attach the receipt; it becomes approved and paid.`
                : `${formatMoney(expense.totalMinor, expense.currency)} to ${expense.submittedByName}.`}
            </DialogDescription>
          </DialogHeader>
          {awaitingPayment && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="pay-receipt">Receipt{expense.attachments.length ? " (optional — one is attached)" : " *"}</Label>
                <Input id="pay-receipt" type="file" accept="image/*,application/pdf" onChange={(e) => setReceipt(e.target.files?.[0] ?? null)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pay-amount">What it cost ({expense.currency})</Label>
                <Input id="pay-amount" type="number" min="0" step="0.01" value={paidAmount} onChange={(e) => setPaidAmount(e.target.value)} />
              </div>
            </>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="paid-on">Paid on</Label>
            <Input
              id="paid-on"
              type="date"
              value={paidOn}
              onChange={(e) => setPaidOn(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pay-reference">
              Reference {referenceNeeded(expense.paymentMethod)
                ? <span className="text-danger">*</span>
                : <span className="font-normal text-foreground-muted">(not needed for cash)</span>}
            </Label>
            <Input id="pay-reference" value={payRef} maxLength={120} placeholder="Bank or cheque reference" onChange={(e) => setPayRef(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pay-charges">Charges <span className="font-normal text-foreground-muted">(optional, {expense.currency})</span></Label>
            <Input id="pay-charges" type="number" min="0" step="0.01" placeholder="0.00" value={payCharges} onChange={(e) => setPayCharges(e.target.value)} />
            <p className="text-xs text-foreground-muted">What the bank took on top — recorded as a Bank Charges expense, paid from the same account.</p>
          </div>
          <div className="space-y-1.5">
            <Label>Paid from</Label>
            <Select value={payAccount} onValueChange={setPayAccount}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">Not in a bank account</SelectItem>
                {accounts.map((a) => (
                  <SelectItem key={a.id} value={a.id}>{a.accountName}{a.currency !== expense.currency ? ` (${a.currency})` : ""}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-foreground-muted">It shows in that account as money out.</p>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPayOpen(false)}>Cancel</Button>
            {awaitingPayment ? (
              <Button
                loading={recordPayment.isPending || addReceipt.isPending}
                disabled={!paidOn || (!receipt && !expense.attachments.length) || !(Number(paidAmount) > 0) || (referenceNeeded(expense.paymentMethod) && !payRef.trim())}
                onClick={async () => {
                  try {
                    if (receipt) await addReceipt.mutateAsync(receipt);
                    await recordPayment.mutateAsync({
                      paidOn,
                      bankAccountId: payAccount === "__none__" ? "" : payAccount,
                      reference: payRef.trim(),
                      amountMinor: Math.round(Number(paidAmount) * 100),
                      chargesMinor,
                    });
                    toast.success(`${expense.expenseNumber} paid`);
                    setPayOpen(false);
                  } catch (e) {
                    toast.error(e instanceof ApiError ? e.message : "Could not record the payment");
                  }
                }}
              >
                Record payment
              </Button>
            ) : (
              <Button
                loading={markPaid.isPending}
                disabled={!paidOn || (referenceNeeded(expense.paymentMethod) && !payRef.trim())}
                onClick={async () => {
                  await handleAction(() => markPaid.mutateAsync({ paidOn, bankAccountId: payAccount === "__none__" ? "" : payAccount, reference: payRef.trim(), chargesMinor }), "Marked as paid");
                  setPayOpen(false);
                }}
              >
                Mark as paid
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={rejectOpen} onOpenChange={(o) => { if (!o) { setRejectOpen(false); reset(); } }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Reject Expense</DialogTitle></DialogHeader>
          <form onSubmit={handleSubmit(onRejectSubmit)} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Reason for rejection *</Label>
              <textarea
                {...register("reason")}
                rows={3}
                placeholder="Explain why this expense is being rejected…"
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm placeholder:text-foreground-subtle focus-visible:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 resize-none"
              />
              {errors.reason && <p className="text-xs text-danger">{errors.reason.message}</p>}
            </div>
            <DialogFooter>
              <DialogClose asChild><Button type="button" variant="ghost">Cancel</Button></DialogClose>
              <Button type="submit" variant="destructive" loading={isSubmitting}>Reject expense</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
