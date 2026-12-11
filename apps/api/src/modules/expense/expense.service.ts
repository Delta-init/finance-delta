import { Types } from "mongoose";
import type {
  CreateExpenseInput,
  UpdateExpenseInput,
  Expense as ExpenseDTO,
  ExpenseQuery,
  ExpenseSummary,
  ExpenseSummaryCurrency,
  Paginated,
  RejectExpenseInput,
  ExpensePaymentStatus,
  MarkExpensePaidInput,
  RecordProcurementPaymentInput,
  SetExpenseStatementDateInput,
  ExpenseAttachmentInput,
  UploadedExpenseFile,
  ExpenseBankLine,
  ExpenseVoucherPayment,
} from "@delta/shared";
import { EXPENSE_CATEGORY_LABELS, NO_SUBCATEGORY, computeExpenseTax, lateEntryCutoff, resolveCategoryName } from "@delta/shared";
import { throughDay } from "../../lib/day-range";
import { AppError } from "../../lib/http";
import { assertOwned, scopeFilter, type Scope } from "../../lib/ownership";
import type { ParsedFile } from "../../middleware/upload";
import {
  notifyApproversOfSubmission,
  notifyExpenseApproved,
  notifyExpenseRejected,
} from "./expense-notify.service";
import { buildSort, pageMeta, searchOr, skipFor } from "../../lib/paginate";
import { Expense, type ExpenseDoc } from "./expense.model";
import { billOfExpense } from "../bill/bill-expense";
import { User } from "../user/user.model";
import { nextNumber } from "../sequence/sequence.service";
import { pnlExpenseFilter, resolveExpenseCategory } from "../expense-category/expense-category.service";
import { assertDebitMovable, debitAccount, syncDebitLine } from "../banking/money-out";
import { BankTransaction } from "../banking/bank-transaction.model";
import { paymentAccountsOf } from "../invoice/payment-bank";
import { requireReference } from "../invoice/payment-reference";
import { lateView, isLatePending } from "../late-entry/late-entry.model";
import { lateEntryDaysOf, lateForDate, openLateEntry, withdrawLateFor, type LateActor } from "../late-entry/late-entry.service";

/** Resolve a category's display name: denormalized value, then default label, then a humanized slug. */
function categoryDisplay(slug: string, denorm?: string): string {
  if (denorm && denorm.trim()) return denorm;
  const label = (EXPENSE_CATEGORY_LABELS as Record<string, string>)[slug];
  if (label) return label;
  return slug.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Maps a (possibly populated) departmentId to the DTO ref. */
function toDepartmentRef(raw: unknown): { id: string; name: string } | null {
  if (!raw) return null;
  const d = raw as { _id?: Types.ObjectId; name?: string };
  if (d._id && typeof d.name === "string") return { id: d._id.toString(), name: d.name };
  return null;
}

/** A salesperson has to be somebody in this organization — their name kept with the expense. */
async function requireOrgSalesperson(orgId: string, userId: string): Promise<{ id: Types.ObjectId; name: string }> {
  const u = await User.findOne({ _id: userId, memberships: { $elemMatch: { organizationId: new Types.ObjectId(orgId), status: "active" } } })
    .select("name").lean<{ _id: Types.ObjectId; name?: string } | null>();
  if (!u) throw new AppError("VALIDATION_ERROR", "Invalid salesperson selected");
  return { id: u._id, name: u.name ?? "" };
}

/** A department has to belong to this organization, or it is not one. */
async function requireOrgDepartment(orgId: string, departmentId: string) {
  const { Department } = await import("../department/department.model");
  const dept = await Department.findOne({ _id: departmentId, organizationId: orgId });
  if (!dept) throw new AppError("VALIDATION_ERROR", "Invalid department selected");
  return dept;
}

function dateOnly(d: Date | undefined): string {
  if (!d) return "";
  return d.toISOString().slice(0, 10);
}

/**
 * Whether the money has gone out, and whether it is late.
 *
 * Derived rather than stored, because "overdue" is a fact about today: a copy
 * written into the document would be right on the day it was written and wrong
 * the next morning. The same reasoning as an invoice's effective status.
 *
 * A claim with no due date is never late. That is the point of leaving it
 * blank — an expense nobody set a deadline for has not missed one.
 */
function paymentStatus(paidOn: Date | undefined, dueDate: Date | undefined): ExpensePaymentStatus {
  if (paidOn) return "paid";
  if (!dueDate) return "unpaid";
  // Compared by day, not by instant, so a claim due today is not overdue at one
  // minute past midnight.
  return dateOnly(dueDate) < new Date().toISOString().slice(0, 10) ? "overdue" : "unpaid";
}

/*
 * Its bank statement date (the user, 2026-10-23): written when its bank line is reconciled. An expense in a bank
 * account (it has a line there) paid by transfer, card, cheque or online is waiting for one until then — "pending";
 * cash and petty cash, and one in no account, have no statement — "none". The badge and the filter read the same rule.
 */
const STATEMENT_METHODS = ["bank_transfer", "card", "cheque", "online"];
const NEEDS_STATEMENT = { bankTransactionId: { $ne: null }, paymentMethod: { $in: STATEMENT_METHODS } };
function statementState(d: Record<string, unknown>): "entered" | "pending" | "none" {
  if (d.statementDate) return "entered";
  return d.bankTransactionId && STATEMENT_METHODS.includes(String(d.paymentMethod ?? "")) ? "pending" : "none";
}

function toDTO(doc: ExpenseDoc): ExpenseDTO {
  const d = doc as unknown as Record<string, unknown>;
  const rec = d.recurrence as { frequency: string; nextDate: Date; endDate?: Date; isActive?: boolean } | undefined;
  const mil = d.mileage as { distanceKm: number; ratePerKmMinor: number; totalMinor: number } | undefined;
  const atts =
    (d.attachments as {
      name: string;
      url: string;
      key?: string;
      size?: number;
      mimeType?: string;
      uploadedAt?: Date;
    }[]) ?? [];

  return {
    id: doc._id.toString(),
    expenseNumber: doc.expenseNumber,
    category: doc.category as string,
    categoryName: categoryDisplay(doc.category as string, d.categoryName as string | undefined),
    ...(d.subcategory ? { subcategory: d.subcategory as string, subcategoryName: (d.subcategoryName as string) || (d.subcategory as string) } : {}),
    ...((d.legacyCategory as { name?: string } | undefined)?.name ? { legacyCategoryName: (d.legacyCategory as { name: string }).name } : {}),
    description: doc.description,
    expenseDate: dateOnly(doc.expenseDate as unknown as Date),
    amountMinor: (doc.amountMinor as number) ?? 0,
    taxPct: (doc.taxPct as number) ?? 0,
    taxInclusive: (doc.taxInclusive as boolean) ?? false,
    taxMinor: (doc.taxMinor as number) ?? 0,
    totalMinor: (doc.totalMinor as number) ?? 0,
    currency: (doc.currency as string) ?? "AED",
    paymentAccount: (doc.paymentAccount as string) ?? "",
    bankAccountId: d.bankAccountId ? String(d.bankAccountId) : undefined,
    inBank: d.bankAccountId ? Boolean(d.bankTransactionId) : undefined,
    bankNote: (d.bankNote as string) || undefined,
    statementDate: d.statementDate ? dateOnly(d.statementDate as Date) : undefined,
    statementState: statementState(d),
    lateEntry: lateView(d.lateEntry),
    paymentMethod: (d.paymentMethod as ExpenseDTO["paymentMethod"]) ?? undefined,
    reference: (doc.reference as string) ?? "",
    submittedById: String(doc.submittedById),
    submittedByName: doc.submittedByName,
    status: doc.status as ExpenseDTO["status"],
    dueDate: d.dueDate ? dateOnly(d.dueDate as Date) : undefined,
    paidOn: d.paidOn ? dateOnly(d.paidOn as Date) : undefined,
    paymentStatus: paymentStatus(d.paidOn as Date | undefined, d.dueDate as Date | undefined),
    approvedById: d.approvedById ? String(d.approvedById) : undefined,
    approvedByName: (d.approvedByName as string) ?? undefined,
    approvedAt: d.approvedAt ? (d.approvedAt as Date).toISOString() : undefined,
    rejectedReason: (d.rejectedReason as string) ?? undefined,
    isRecurring: (doc.isRecurring as boolean) ?? false,
    recurrence: rec
      ? {
          frequency: rec.frequency as NonNullable<ExpenseDTO["recurrence"]>["frequency"],
          nextDate: dateOnly(rec.nextDate),
          endDate: rec.endDate ? dateOnly(rec.endDate) : undefined,
          isActive: rec.isActive ?? true,
        }
      : undefined,
    parentExpenseId: d.parentExpenseId ? String(d.parentExpenseId) : undefined,
    mileage: mil
      ? { distanceKm: mil.distanceKm, ratePerKmMinor: mil.ratePerKmMinor, totalMinor: mil.totalMinor }
      : undefined,
    attachments: atts.map((a) => ({
      name: a.name,
      url: a.url,
      key: a.key ?? undefined,
      size: a.size ?? undefined,
      mimeType: a.mimeType ?? undefined,
      uploadedAt: a.uploadedAt ? new Date(a.uploadedAt).toISOString() : undefined,
    })),
    projectName: (doc.projectName as string) ?? "",
    department: toDepartmentRef((doc as unknown as { departmentId?: unknown }).departmentId),
    salesperson: d.salespersonId ? { id: String(d.salespersonId), name: String(d.salespersonName ?? "") } : null,
    costCentre: (doc.costCentre as string) ?? "",
    notes: (doc.notes as string) ?? "",
    ...sourceView(doc),
    awaitingPayment: awaitingPayment(doc),
    ...voucherView(doc),
    ...cancellationView(doc),
    ...chargeView(doc),
    createdAt: doc.createdAt.toISOString(),
  };
}

/* ── Paid on payment vouchers (2026-12-10) ─────────────────────────────────────────────────────────────────────── */

/*
 * A payment voucher (payment-voucher.service.ts) pays one or more expenses with one line in Banking, each in full or
 * in part. What it paid on an expense is kept on the expense (`voucherPayments`, summed in `paidMinor`); the expense
 * is paid — `paidOn` set — only once nothing is left, so everything that asks "is it paid" reads what it always did.
 * Such an expense is the voucher's to pay and unpay: it has no line of its own, and is not marked paid, unpaid,
 * voided, deleted or given another amount while a voucher stands on it — the voucher is voided first.
 */
interface VoucherEntry {
  voucherId: unknown; voucherNumber: string; amountMinor: number; paidOn: Date; paymentMethod?: string;
  bankAccountId?: unknown; accountName?: string; bankTransactionId?: unknown; reference?: string;
}
const voucherEntries = (doc: unknown): VoucherEntry[] => ((doc as { voucherPayments?: VoucherEntry[] | null }).voucherPayments ?? []) as VoucherEntry[];
/** Whether a payment voucher has paid on it. */
export const onVoucher = (doc: unknown): boolean => voucherEntries(doc).length > 0;

/** What a voucher-paid expense shows: each voucher's payment, and — until it is paid in full — what has gone and what is left. */
function voucherView(doc: unknown): { partPaid?: ExpenseDTO["partPaid"]; voucherPayments?: ExpenseVoucherPayment[] } {
  const entries = voucherEntries(doc);
  if (!entries.length) return {};
  const d = doc as { totalMinor?: number; paidOn?: Date | null };
  const paid = entries.reduce((n, v) => n + (Number(v.amountMinor) || 0), 0);
  const left = Math.max(0, (Number(d.totalMinor) || 0) - paid);
  return {
    ...(!d.paidOn ? { partPaid: { paidMinor: paid, leftMinor: left } } : {}),
    voucherPayments: [...entries]
      .sort((a, b) => new Date(a.paidOn).getTime() - new Date(b.paidOn).getTime())
      .map((v) => ({
        voucherId: String(v.voucherId), voucherNumber: v.voucherNumber, amountMinor: Number(v.amountMinor) || 0, paidOn: dateOnly(new Date(v.paidOn)),
        ...(v.paymentMethod ? { paymentMethod: v.paymentMethod } : {}), ...(v.accountName ? { accountName: v.accountName } : {}),
        ...(v.reference ? { reference: v.reference } : {}),
      })),
  };
}

/* ── Cancelled after it was paid (2026-12-10, refund-voucher.service.ts) ───────────────────────────────────── */

interface CancellationEntry {
  cancelledOn: Date; reason: string; byName?: string; reversalId?: unknown; reversalNumber?: string; refundableMinor: number;
  unpaidMinor?: number;
  closed?: { on: Date; reason: string; byName?: string; chargeId?: unknown; chargeNumber?: string; amountMinor: number } | null;
}
interface RefundEntry { voucherId: unknown; voucherNumber: string; amountMinor: number; receivedOn: Date; paymentMethod?: string; accountName?: string; reference?: string }
const cancellationOf = (doc: unknown) => ((doc as { cancellation?: CancellationEntry | null }).cancellation ?? null) as CancellationEntry | null;
/** Whether it is a paid purchase that was cancelled — the vendor owes its money back, or has sent it. */
export const isCancelledPurchase = (doc: unknown): boolean => Boolean(cancellationOf(doc));
/** Whether it is the reversal of a cancelled purchase: made, and unmade, only from that purchase. */
export const isCancellationReversal = (doc: unknown): boolean => (doc as { source?: { kind?: string } }).source?.kind === "cancellation";
/** Whether it is what a vendor kept on a cancelled purchase closed with a deduction: made, and unmade, only from that purchase. */
export const isCancellationCharge = (doc: unknown): boolean => (doc as { source?: { kind?: string } }).source?.kind === "cancellation_charge";
/** Whether a cancelled purchase was closed with what the vendor kept — nothing more is owed back on it. */
export const isClosedWithDeduction = (doc: unknown): boolean => Boolean(cancellationOf(doc)?.closed);

/** What a cancelled purchase shows, and what its reversal shows of it. */
function cancellationView(doc: unknown): Pick<ExpenseDTO, "cancellation" | "refunds" | "cancels" | "chargeOf"> {
  const d = doc as { source?: { kind?: string; key?: string }; expenseNumber?: string; refunds?: RefundEntry[] | null };
  if (isCancellationReversal(doc)) {
    return { cancels: { id: String(d.source?.key ?? "").replace(/^cancel:/, ""), number: String(d.expenseNumber ?? "").replace(/-C\d*$/, "") } };
  }
  if (isCancellationCharge(doc)) {
    return { chargeOf: { id: String(d.source?.key ?? "").replace(/^charge:/, ""), number: String(d.expenseNumber ?? "").replace(/-D\d*$/, "") } };
  }
  const c = cancellationOf(doc);
  if (!c) return {};
  const refunds = (d.refunds ?? []) as RefundEntry[];
  const refunded = refunds.reduce((n, r) => n + (Number(r.amountMinor) || 0), 0);
  const refundable = Number(c.refundableMinor) || 0;
  const closed = c.closed ?? null;
  const unpaid = Number(c.unpaidMinor) || 0;
  return {
    cancellation: {
      cancelledOn: dateOnly(new Date(c.cancelledOn)), reason: c.reason, byName: c.byName ?? "",
      ...(c.reversalId ? { reversal: { id: String(c.reversalId), number: c.reversalNumber ?? "" } } : {}),
      refundableMinor: refundable, refundedMinor: refunded,
      // Closed with what the vendor kept (2026-12-10): nothing more is owed back, whatever came.
      leftMinor: closed ? 0 : Math.max(0, refundable - refunded),
      status: closed ? "closed_with_deduction" : refunded <= 0 ? "refund_pending" : refunded >= refundable ? "fully_refunded" : "partially_refunded",
      ...(unpaid > 0 ? { unpaidMinor: unpaid } : {}),
      ...(closed
        ? {
            closed: {
              on: dateOnly(new Date(closed.on)), reason: closed.reason, byName: closed.byName ?? "", deductedMinor: Number(closed.amountMinor) || 0,
              ...(closed.chargeId ? { charge: { id: String(closed.chargeId), number: closed.chargeNumber ?? "" } } : {}),
            },
          }
        : {}),
    },
    ...(refunds.length
      ? {
          refunds: [...refunds]
            .sort((a, b) => new Date(a.receivedOn).getTime() - new Date(b.receivedOn).getTime())
            .map((r) => ({
              voucherId: String(r.voucherId), voucherNumber: r.voucherNumber, amountMinor: Number(r.amountMinor) || 0, receivedOn: dateOnly(new Date(r.receivedOn)),
              ...(r.paymentMethod ? { paymentMethod: r.paymentMethod } : {}), ...(r.accountName ? { accountName: r.accountName } : {}),
              ...(r.reference ? { reference: r.reference } : {}),
            })),
        }
      : {}),
  };
}

/**
 * Refused on a cancelled purchase: its payment stands as the record of money that did leave, so it is not voided,
 * deleted, marked unpaid or given another amount — the cancellation is undone first (and that, only with no refund on it).
 */
export function refuseCancelled(doc: unknown, what: string): void {
  if (!isCancelledPurchase(doc)) return;
  const number = (doc as { expenseNumber?: string }).expenseNumber ?? "This expense";
  if (isClosedWithDeduction(doc)) {
    throw new AppError("CONFLICT", `${number} is a cancelled purchase closed with the vendor's deduction — it can't be ${what}. Reopen it, then undo the cancellation first.`);
  }
  throw new AppError("CONFLICT", `${number} is a cancelled purchase waiting for its refund — it can't be ${what}. Undo the cancellation first.`);
}

/** Refused while a payment voucher stands on it: what it paid is the voucher's, undone by voiding the voucher. */
function refuseVoucherPaid(doc: unknown, what: string): void {
  refuseCancelled(doc, what);
  const entries = voucherEntries(doc);
  if (!entries.length) return;
  const numbers = [...new Set(entries.map((v) => v.voucherNumber))];
  const d = doc as { expenseNumber?: string; paidOn?: Date | null };
  const rest = what === "marked paid" && !d.paidOn ? "Pay the rest on a payment voucher, or void" : "Void";
  throw new AppError(
    "CONFLICT",
    `${d.expenseNumber ?? "This expense"} has a payment on voucher ${numbers.join(", ")} — it can't be ${what} here. ${rest} ${numbers.length === 1 ? "that voucher" : "those vouchers"} first.`,
  );
}

/**
 * Brings an expense into line with the vouchers that paid on it — after one is made or voided. Paid in full: it is
 * paid on the day of the payment that completed it, by that voucher's method, from its account, and that voucher's
 * line in Banking is its line (so reconciling the line gives it its statement date). Otherwise it is not paid: no day,
 * no line. `backToWaiting`: an approved purchase with nothing paid on it any more waits for its payment again.
 */
export async function settleFromVouchers(orgId: string, id: unknown, opts: { backToWaiting?: boolean } = {}): Promise<void> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).lean<any>();
  if (!doc) return;
  const entries = voucherEntries(doc);
  const paid = entries.reduce((n, v) => n + (Number(v.amountMinor) || 0), 0);
  const set: Record<string, unknown> = { paidMinor: paid };
  if (entries.length && paid >= (Number(doc.totalMinor) || 0)) {
    const last = entries.reduce((a, b) => (new Date(b.paidOn).getTime() >= new Date(a.paidOn).getTime() ? b : a));
    Object.assign(set, {
      paidOn: last.paidOn, paymentMethod: last.paymentMethod || doc.paymentMethod, paymentAccount: last.accountName ?? "",
      bankAccountId: last.bankAccountId ?? null, bankTransactionId: last.bankTransactionId ?? null, bankNote: "",
      ...(last.reference ? { reference: last.reference } : {}),
      // Another line than the one it had has not been on a statement yet.
      ...(String(doc.bankTransactionId ?? "") !== String(last.bankTransactionId ?? "") ? { statementDate: null } : {}),
    });
    await Expense.updateOne({ _id: doc._id }, { $set: set });
    return;
  }
  Object.assign(set, { bankTransactionId: null, statementDate: null });
  if (!entries.length && opts.backToWaiting && isProcurement(doc) && doc.status === "approved") set.status = "draft";
  await Expense.updateOne({ _id: doc._id }, { $set: set, $unset: { paidOn: "" } });
}

/** Where it came from, and the bill it is when it is one (2026-10-23). */
function sourceView(doc: unknown): Pick<ExpenseDTO, "source" | "bill"> {
  const kind = String((doc as { source?: { kind?: string } }).source?.kind ?? "");
  const bill = billOfExpense(doc);
  return {
    source: kind === "bill" ? "bill" : kind === "import" ? "import" : kind.startsWith("hrms_") ? "hrms" : "typed",
    ...(bill ? { bill: { id: bill.billId, number: bill.billNumber } } : {}),
  };
}

/*
 * A purchase request finance approved (the user, 2026-10-26: "first approve time the expense will be marked as draft,
 * then after it is paid it will be updated, with the receipt, as paid"). Approving makes it a draft — counted nowhere,
 * not in totals, payables or budgets — and "Record payment", with the receipt attached, makes it approved and paid.
 * It is not sent for approval again (the approval was finance's, on the Procurement page), and it is not marked paid
 * without its receipt.
 */
const isProcurement = (doc: unknown) => (doc as { source?: { kind?: string } }).source?.kind === "hrms_procurement";
function awaitingPayment(doc: unknown): boolean {
  return isProcurement(doc) && (doc as { status?: string }).status === "draft";
}

/** A bill's own expense (2026-10-23) follows its bill: it is changed, paid, approved and removed there. */
/**
 * The payroll payment that posted this expense, if one did (2026-11-05). Such an expense is paid when the payment is,
 * in its account through the payment's own bank line — it never has a line of its own (one it was given by being
 * marked paid here took the money out of the account a second time).
 */
async function payrollPaymentOf(orgId: string, doc: unknown): Promise<{ runNumber: string; paymentId: string } | null> {
  const d = doc as { _id: unknown; source?: { kind?: string } | null };
  const { PayrollRun } = await import("../payroll/payroll-run.model");
  const run = await PayrollRun.findOne({ organizationId: new Types.ObjectId(orgId), "payments.expenseId": d._id })
    .select("runNumber payments.paymentId payments.expenseId").lean<{ runNumber: string; payments: { paymentId: string; expenseId?: unknown }[] }>();
  if (run) return { runNumber: run.runNumber, paymentId: run.payments.find((p) => String(p.expenseId) === String(d._id))?.paymentId ?? "" };
  return d.source?.kind === "payroll" ? { runNumber: "", paymentId: "" } : null;
}

/** Refused for an expense a payroll payment posted: what it says is the payment's, changed only through the payment. */
async function refusePayrollExpense(orgId: string, doc: unknown, what: string): Promise<void> {
  const p = await payrollPaymentOf(orgId, doc);
  if (!p) return;
  const by = p.paymentId || p.runNumber || "its payroll run";
  throw new AppError(
    "CONFLICT",
    `${(doc as { expenseNumber?: string }).expenseNumber ?? "This expense"} was paid by payroll ${by} — it can't be ${what} here. Reverse or delete that payment on its payroll run instead.`,
  );
}

function refuseBillExpense(doc: unknown): void {
  // The bank's charges on a payment (2026-12-11): they go with that payment.
  if (isPaymentCharge(doc)) {
    const on = chargedOnOf(doc);
    const number = String((doc as { expenseNumber?: string }).expenseNumber ?? "This expense");
    throw new AppError("CONFLICT", `${number} is the bank's charges on ${on?.number || "a payment"} — change or clear the charges there.`);
  }
  // The reversal of a cancelled purchase (2026-12-10): it goes with the cancellation.
  if (isCancellationReversal(doc)) {
    const number = String((doc as { expenseNumber?: string }).expenseNumber ?? "This expense");
    throw new AppError("CONFLICT", `${number} takes the cancelled purchase ${number.replace(/-C\d*$/, "")} out of spending — undo the cancellation there to change it.`);
  }
  // What the vendor kept on a cancelled purchase (2026-12-10): it goes with the closing.
  if (isCancellationCharge(doc)) {
    const number = String((doc as { expenseNumber?: string }).expenseNumber ?? "This expense");
    throw new AppError("CONFLICT", `${number} is what the vendor kept on the cancelled purchase ${number.replace(/-D\d*$/, "")} — reopen its refund there to change it.`);
  }
  const bill = billOfExpense(doc);
  if (bill) throw new AppError("CONFLICT", `${(doc as { expenseNumber?: string }).expenseNumber ?? "This expense"} comes from bill ${bill.billNumber} — change it on the bill.`);
  // A PSP settlement's fee (2026-11-06): it goes with the settlement.
  if ((doc as { source?: { kind?: string } }).source?.kind === "psp_settlement") {
    throw new AppError("CONFLICT", `${(doc as { expenseNumber?: string }).expenseNumber ?? "This expense"} is the fee of a PSP settlement — delete the settlement on its PSP account to change it.`);
  }
}

const SORT = {
  number: "expenseNumber",
  description: "description",
  category: "category",
  date: "expenseDate",
  statementDate: "statementDate",
  status: "status",
  total: "totalMinor",
  submittedBy: "submittedByName",
  createdAt: "createdAt",
} as const;

/**
 * What the Expenses list's filters match — the table, its export and its cards (2026-10-21) read the same
 * filter, so they cannot disagree.
 */
async function expenseListFilter(orgId: string, query: ExpenseQuery, scope: Scope): Promise<Record<string, unknown>> {
  const and: Record<string, unknown>[] = [];
  // Notes too: an imported row's "[Needs review]", its old account, its accountant's note (2026-10-21).
  const or = searchOr(query.q, ["expenseNumber", "description", "submittedByName", "notes"]);
  if (or) and.push({ $or: or });
  if (query.status) and.push({ status: query.status });
  if (query.category) and.push({ category: query.category });
  // None at all (an older expense) — or one of them.
  if (query.subcategory === NO_SUBCATEGORY) and.push({ $or: [{ subcategory: null }, { subcategory: "" }] });
  else if (query.subcategory) and.push({ subcategory: query.subcategory });
  // A category budget's breakdown (2026-11-09): its currency, and only what the budget counts as spending.
  if (query.currency) and.push({ currency: query.currency.toUpperCase() });
  if (query.pnl) { const pnl = await pnlExpenseFilter(orgId); if (Object.keys(pnl).length) and.push(pnl); }
  if (query.submittedById) and.push({ submittedById: new Types.ObjectId(query.submittedById) });
  if (query.dateFrom) and.push({ expenseDate: { $gte: new Date(query.dateFrom) } });
  if (query.dateTo) and.push({ expenseDate: throughDay(query.dateTo) });
  if (query.projectName) and.push({ projectName: { $regex: query.projectName, $options: "i" } });
  if (query.costCentre) and.push({ costCentre: { $regex: query.costCentre, $options: "i" } });
  if (query.departmentId) and.push({ departmentId: new Types.ObjectId(query.departmentId) });
  if (query.salespersonId) and.push({ salespersonId: new Types.ObjectId(query.salespersonId) });
  if (query.isRecurring !== undefined) and.push({ isRecurring: query.isRecurring });
  // Where it came from (2026-10-23).
  if (query.source === "bill") and.push({ "source.kind": "bill" });
  else if (query.source === "import") and.push({ "source.kind": "import" });
  else if (query.source === "hrms") and.push({ "source.kind": { $in: ["hrms_procurement", "hrms_advance", "hrms_one_time", "hrms_reimbursement"] } });
  else if (query.source === "typed") and.push({ "source.kind": { $exists: false } });
  // Its bank statement date: entered at reconciliation, or still waiting for one (2026-10-23).
  if (query.statement === "entered") and.push({ statementDate: { $ne: null } });
  else if (query.statement === "pending") and.push({ statementDate: null, ...NEEDS_STATEMENT });
  // …or its statement date in a range (2026-10-23): one with none (pending, cash) is never in it.
  if (query.statementFrom) and.push({ statementDate: { $ne: null, $gte: new Date(query.statementFrom) } });
  if (query.statementTo) and.push({ statementDate: { $ne: null, ...throughDay(query.statementTo) } });
  // How it was paid, and from which account (2026-10-22): its link, or on an older one the account's name as typed;
  // "none" is one paid from no account.
  if (query.paymentMethod) and.push({ paymentMethod: query.paymentMethod });
  if (query.bankAccountId === "none") {
    and.push({ bankAccountId: null, $or: [{ paymentAccount: "" }, { paymentAccount: null }] });
  } else if (query.bankAccountId) {
    const { BankAccount } = await import("../banking/bank-account.model");
    const acc = await BankAccount.findOne({ _id: query.bankAccountId, organizationId: orgId }).select("accountName").lean<{ accountName?: string }>();
    const id = new Types.ObjectId(query.bankAccountId);
    and.push(acc?.accountName ? { $or: [{ bankAccountId: id }, { bankAccountId: null, paymentAccount: acc.accountName }] } : { bankAccountId: id });
  }

  // The derived status, expressed as the query that produces it, so filtering
  // and the badge on the row cannot disagree. The three are exclusive: unpaid
  // means not paid and not yet late, which is what the badge says.
  if (query.paymentStatus) {
    const todayStart = new Date(new Date().toISOString().slice(0, 10));
    if (query.paymentStatus === "paid") and.push({ paidOn: { $ne: null } });
    else if (query.paymentStatus === "overdue")
      and.push({ paidOn: null, dueDate: { $ne: null, $lt: todayStart } });
    else and.push({ paidOn: null, $or: [{ dueDate: null }, { dueDate: { $gte: todayStart } }] });
  }
  // Paid in part on a payment voucher, the rest still owed (2026-12-10).
  if (query.partPaid) and.push({ paidOn: null, paidMinor: { $gt: 0 } });
  // Cancelled after payment (2026-12-10): every one, or those whose money has not all come back.
  if (query.refund === "any") and.push({ cancellation: { $ne: null } });
  else if (query.refund === "due") and.push({ cancellation: { $ne: null }, "cancellation.closed": null, $expr: { $gt: ["$cancellation.refundableMinor", { $ifNull: ["$refundedMinor", 0] }] } });

  // Applied after the caller's own filters, and not from `query`, so asking
  // for somebody else's expenses narrows the result to nothing instead of
  // widening it.
  const filter: Record<string, unknown> = {
    organizationId: orgId,
    ...scopeFilter(scope, "submittedById"),
  };
  if (and.length) filter.$and = and;

  return filter;
}

export async function listExpenses(
  orgId: string,
  query: ExpenseQuery,
  scope: Scope,
): Promise<Paginated<ExpenseDTO>> {
  const filter = await expenseListFilter(orgId, query, scope);
  const sort = buildSort(SORT, query.sort, query.dir);
  const [rows, total] = await Promise.all([
    Expense.find(filter).sort(sort).skip(skipFor(query.page, query.pageSize)).limit(query.pageSize)
      .populate("departmentId", "name"),
    Expense.countDocuments(filter),
  ]);
  return { data: await withPayroll(orgId, rows.map((r) => toDTO(r as unknown as ExpenseDoc))), meta: pageMeta(total, query.page, query.pageSize) };
}

/** Each one a payroll payment posted, marked with which and how many people (2026-11-04) — one read for the page. */
async function withPayroll(orgId: string, list: ExpenseDTO[]): Promise<ExpenseDTO[]> {
  const ids = list.map((e) => e.id).filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
  if (!ids.length) return list;
  const { PayrollRun } = await import("../payroll/payroll-run.model");
  const runs = await PayrollRun.find({ organizationId: new Types.ObjectId(orgId), "payments.expenseId": { $in: ids } })
    .select("runNumber payments.expenseId payments.paymentId payments.allocations.lineId").lean<any[]>();
  const of = new Map<string, NonNullable<ExpenseDTO["payroll"]>>();
  for (const r of runs) for (const p of r.payments ?? []) {
    if (p.expenseId) of.set(String(p.expenseId), { runId: String(r._id), runNumber: r.runNumber, paymentId: p.paymentId, people: (p.allocations ?? []).length });
  }
  return list.map((e) => (of.has(e.id) ? { ...e, payroll: of.get(e.id)! } : e));
}

/**
 * The Expenses list's cards (the user, 2026-10-21): how many the filters match and their money — total,
 * paid, unpaid, overdue — per currency, never added across currencies. Voided and rejected ones are
 * counted but their money left out (it was not spent), unless the status filter asks for them.
 */
export async function expenseSummary(orgId: string, query: ExpenseQuery, scope: Scope): Promise<ExpenseSummary> {
  const filter = Expense.find().cast(Expense, await expenseListFilter(orgId, query, scope));
  const todayStart = new Date(new Date().toISOString().slice(0, 10));
  const notSpent = query.status === "voided" || query.status === "rejected" ? [] : ["voided", "rejected"];
  const unpaid = { $eq: [{ $ifNull: ["$paidOn", null] }, null] };
  const overdue = { $and: [unpaid, { $ne: [{ $ifNull: ["$dueDate", null] }, null] }, { $lt: ["$dueDate", todayStart] }] };
  const sumIf = (cond: unknown, what: unknown) => ({ $sum: { $cond: [cond, what, 0] } });
  // Part paid on a payment voucher (2026-12-10): what has gone is paid, what is left is unpaid (or overdue).
  const partPaid = { $cond: [unpaid, { $ifNull: ["$paidMinor", 0] }, 0] };
  const left = { $subtract: ["$totalMinor", { $ifNull: ["$paidMinor", 0] }] };
  const [all, groups] = await Promise.all([
    Expense.countDocuments(filter),
    Expense.aggregate<{ _id: string | null } & Omit<ExpenseSummaryCurrency, "currency">>([
      { $match: { ...filter, status: { $nin: notSpent } } },
      {
        $group: {
          _id: "$currency",
          count: { $sum: 1 },
          totalMinor: { $sum: "$totalMinor" },
          paidMinor: { $sum: { $cond: [{ $not: [unpaid] }, "$totalMinor", partPaid] } },
          paidCount: sumIf({ $not: [unpaid] }, 1),
          unpaidMinor: sumIf({ $and: [unpaid, { $not: [overdue] }] }, left),
          unpaidCount: sumIf({ $and: [unpaid, { $not: [overdue] }] }, 1),
          overdueMinor: sumIf(overdue, left),
          overdueCount: sumIf(overdue, 1),
        },
      },
      { $sort: { totalMinor: -1 } },
    ]),
  ]);
  const byCurrency = groups.map(({ _id, ...g }) => ({ currency: _id || "AED", ...g }));
  return { count: all, leftOut: all - byCurrency.reduce((n, g) => n + g.count, 0), byCurrency };
}

export async function getExpense(orgId: string, id: string, scope: Scope): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  assertOwned(scope, doc.submittedById, "Expense");
  const dto = (await withPayroll(orgId, [toDTO(doc as unknown as ExpenseDoc)]))[0]!;
  return { ...dto, bankLines: await bankLinesOf(orgId, doc as unknown as { _id: Types.ObjectId; bankTransactionId?: unknown }) };
}

/**
 * Its lines in Banking (the user, 2026-11-05: "show the linked bank payment here also, with a link"): the line its
 * money went out by — its own, or the payroll payment's that posted it — and, for a reversed payroll payment, the line
 * that put the money back. An expense from before the payroll fix that still has a line of its own as well shows both.
 */
async function bankLinesOf(orgId: string, doc: { _id: Types.ObjectId; bankTransactionId?: unknown }): Promise<ExpenseBankLine[]> {
  const paid = new Set<string>(), back = new Set<string>();
  if (doc.bankTransactionId) paid.add(String(doc.bankTransactionId));
  // Each payment voucher's line (2026-12-10) — one paid in parts has more than one.
  for (const v of voucherEntries(doc)) if (v.bankTransactionId) paid.add(String(v.bankTransactionId));
  const { PayrollRun } = await import("../payroll/payroll-run.model");
  const run = await PayrollRun.findOne({ organizationId: new Types.ObjectId(orgId), "payments.expenseId": doc._id })
    .select("payments.expenseId payments.bankTransactionId payments.reversalTransactionId").lean<any>();
  const payment = run?.payments?.find((p: any) => String(p.expenseId) === String(doc._id));
  if (payment?.bankTransactionId) paid.add(String(payment.bankTransactionId));
  if (payment?.reversalTransactionId) back.add(String(payment.reversalTransactionId));
  const ids = [...paid, ...back].filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
  if (!ids.length) return [];
  const lines = await BankTransaction.find({ _id: { $in: ids }, organizationId: new Types.ObjectId(orgId) })
    .select("accountId accountName date description reference amountMinor currency isReconciled statementDate").sort({ date: 1, _id: 1 }).lean<any[]>();
  return lines.map((l) => ({
    id: String(l._id), kind: back.has(String(l._id)) ? "reversal" : "paid",
    accountId: String(l.accountId), accountName: l.accountName ?? "", date: dateOnly(l.date),
    description: l.description ?? "", reference: l.reference ?? "", amountMinor: l.amountMinor ?? 0, currency: l.currency ?? "AED",
    reconciled: Boolean(l.isReconciled), ...(l.statementDate ? { statementDate: dateOnly(l.statementDate) } : {}),
  }));
}

/* ── The Banking account it is paid from, and its line there (2026-10-16) ──────────────────────────────────────── */

/**
 * Sets the account on an expense about to be saved: the one named ("" for none), else the one it has, else its
 * method's (Settings → Where payments go — cash to petty cash). Its name goes in `paymentAccount`, which every older
 * screen shows. One named that is not this organization's, or is closed, is refused.
 */
export async function applyExpenseAccount(orgId: string, d: Record<string, unknown>, named: string | undefined): Promise<void> {
  let id: string | null;
  if (named !== undefined) {
    id = named || null;
    if (id) {
      const acc = await debitAccount(orgId, id, "");
      if ("note" in acc) throw new AppError("VALIDATION_ERROR", acc.note);
    }
  } else if (d.bankAccountId) {
    id = String(d.bankAccountId);
  } else {
    const method = d.paymentMethod as string | undefined;
    id = method ? (await paymentAccountsOf(orgId))[method] ?? null : null;
  }
  if (!id) {
    d.bankAccountId = null;
    return;
  }
  const acc = await debitAccount(orgId, id, "");
  if ("note" in acc) {
    // A method's account that has gone or closed is ignored; a named one was checked above.
    d.bankAccountId = null;
    return;
  }
  d.bankAccountId = new Types.ObjectId(acc.id);
  d.paymentAccount = acc.name;
}

/**
 * Brings a saved expense's money-out line into line with it: there while it is paid from an account in its currency
 * and not voided or rejected; gone otherwise. Never throws — what could not be done is said on the expense.
 */
export async function syncExpenseLine(orgId: string, id: unknown): Promise<void> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).lean<any>();
  if (!doc) return;
  // A payroll payment's: in the account through the payment's own line, which is the payment's to move (2026-11-05).
  if (await payrollPaymentOf(orgId, doc)) return;
  // Paid on a payment voucher (2026-12-10): in the account through the voucher's one line, which is the voucher's.
  if (onVoucher(doc)) return;
  let note = "";
  let want: Parameters<typeof syncDebitLine>[2] = null;
  // Not while it waits for a manager to approve it being entered late.
  if (doc.bankAccountId && doc.paidOn && !["voided", "rejected"].includes(doc.status) && !isLatePending(doc.lateEntry)) {
    const acc = await debitAccount(orgId, String(doc.bankAccountId), doc.currency ?? "AED");
    if ("note" in acc) note = acc.note;
    else {
      want = {
        accountId: acc.id,
        date: new Date(doc.paidOn),
        amountMinor: doc.totalMinor ?? 0,
        description: `${doc.expenseNumber} · ${doc.description ?? ""}`.trim(),
        reference: String(doc.reference || doc.expenseNumber),
        match: { type: "expense", referenceId: String(doc._id), referenceNumber: doc.expenseNumber },
      };
    }
  }
  try {
    const txId = await syncDebitLine(orgId, doc.bankTransactionId, want);
    // A new line (or none) has not been on a statement: its statement date goes until that one is reconciled.
    const replaced = String(txId ?? "") !== String(doc.bankTransactionId ?? "");
    await Expense.updateOne({ _id: doc._id }, { $set: { bankTransactionId: txId, bankNote: note, ...(replaced ? { statementDate: null } : {}) } });
  } catch (err) {
    await Expense.updateOne({ _id: doc._id }, { $set: { bankNote: `Not put in the account: ${(err as Error).message}`.slice(0, 300) } });
  }
}

/**
 * An expense another part of finance made already paid — a salary advance or a one-time payment HR sent — put in its
 * method's account (unless it has one), with its money-out line. Never throws.
 */
export async function placeExpenseInBank(orgId: string, id: unknown): Promise<void> {
  try {
    const doc = await Expense.findOne({ _id: id, organizationId: orgId });
    if (!doc) return;
    const d = doc as unknown as Record<string, unknown>;
    if (!d.bankAccountId) {
      await applyExpenseAccount(orgId, d, undefined);
      if (doc.isModified()) await doc.save();
    }
    await syncExpenseLine(orgId, doc._id);
  } catch {
    /* the payment is recorded; its line can be put in by editing it */
  }
}

/** The expense as saved, its line in its account brought into line first. */
async function syncedDTO(orgId: string, id: unknown): Promise<ExpenseDTO> {
  await syncExpenseLine(orgId, id);
  await syncExpenseCharge(orgId, id);
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  return toDTO(doc as unknown as ExpenseDoc);
}

/* ── The bank's charges on a payment (2026-12-11) ───────────────────────────
 *
 * The user: "we can mark charges … when we edit, and at payroll record payment". What the bank took on top of a
 * payment is not the expense itself: it is spending of its own, filed under Bank fees → Bank charges, paid from the
 * same account on the same day — so the account shows two lines going out, as the statement does. One Bank Charges
 * expense per payment (source "payment_charge", keyed by the payment), made, changed and removed only with it.
 */

export const isPaymentCharge = (doc: unknown): boolean => (doc as { source?: { kind?: string } }).source?.kind === "payment_charge";

/** On a Bank Charges expense: the payment it was charged on, from its key. */
function chargedOnOf(doc: unknown): ExpenseDTO["chargedOn"] {
  if (!isPaymentCharge(doc)) return undefined;
  const key = String((doc as { source?: { key?: string } }).source?.key ?? "");
  const number = String((doc as { expenseNumber?: string }).expenseNumber ?? "").replace(/-BC$/, "");
  const [kind, id, paymentId] = key.split(":");
  if (kind === "expense" && id) return { kind: "expense", id, number };
  if (kind === "payroll" && id) return { kind: "payroll", id, number: paymentId || number };
  return undefined;
}

function chargeView(doc: unknown): Pick<ExpenseDTO, "chargesMinor" | "paymentCharge" | "chargedOn"> {
  const d = doc as { chargesMinor?: number; paymentChargeId?: unknown; expenseNumber?: string };
  const charges = Number(d.chargesMinor) || 0;
  return {
    ...(charges > 0 ? { chargesMinor: charges } : {}),
    ...(d.paymentChargeId ? { paymentCharge: { id: String(d.paymentChargeId), number: `${d.expenseNumber}-BC` } } : {}),
    ...(isPaymentCharge(doc) ? { chargedOn: chargedOnOf(doc) } : {}),
  };
}

/** What a payment's Bank Charges expense should say. */
export interface WantedCharge {
  amountMinor: number;
  currency: string;
  date: Date;
  bankAccountId: string | null;
  paymentMethod?: string;
  reference: string;
  /** Its number: the payment's, with "-BC". */
  number: string;
  description: string;
  by: { id: unknown; name: string };
  departmentId?: unknown;
  notes: string;
}

/**
 * Brings one payment's Bank Charges expense into line: made, changed, or gone (with its line in the account) when
 * there are none. Answers it, or null. Throws when its line was reconciled against a statement and would have to move.
 */
export async function syncPaymentCharge(orgId: string, key: string, want: WantedCharge | null): Promise<{ id: string; number: string } | null> {
  const have = await Expense.findOne({ organizationId: new Types.ObjectId(orgId), "source.kind": "payment_charge", "source.key": key });
  const h = have as unknown as Record<string, any> | null;
  if (!want || !(want.amountMinor > 0)) {
    if (have && h) {
      const line = h.bankTransactionId;
      await assertDebitMovable(orgId, line);
      await have.deleteOne();
      if (line) await syncDebitLine(orgId, line, null);
    }
    return null;
  }
  const acc: Record<string, unknown> = { paymentMethod: want.paymentMethod, paymentAccount: "" };
  if (want.bankAccountId) await applyExpenseAccount(orgId, acc, want.bankAccountId);
  const fields = {
    description: want.description.slice(0, 500),
    expenseDate: want.date, paidOn: want.date,
    amountMinor: want.amountMinor, taxPct: 0, taxMinor: 0, totalMinor: want.amountMinor, taxInclusive: false,
    currency: want.currency,
    bankAccountId: acc.bankAccountId ?? null, paymentAccount: String(acc.paymentAccount ?? ""),
    ...(want.paymentMethod ? { paymentMethod: want.paymentMethod } : {}),
    reference: want.reference.slice(0, 120),
    ...(want.departmentId ? { departmentId: want.departmentId } : {}),
    notes: want.notes,
  };
  if (have && h) {
    const moved = h.totalMinor !== want.amountMinor || h.currency !== want.currency
      || new Date(h.paidOn).getTime() !== want.date.getTime() || String(h.bankAccountId ?? "") !== String(fields.bankAccountId ?? "");
    if (moved && h.bankTransactionId) await assertDebitMovable(orgId, h.bankTransactionId);
    Object.assign(h, fields);
    await have.save();
    await syncExpenseLine(orgId, have._id);
    return { id: String(have._id), number: String(h.expenseNumber) };
  }
  const cat = await resolveExpenseCategory(orgId, "bank_fees", "bank_charges");
  let made;
  try {
    made = await Expense.create({
      organizationId: new Types.ObjectId(orgId), expenseNumber: want.number,
      category: cat.category, categoryName: cat.categoryName, subcategory: cat.subcategory, subcategoryName: cat.subcategoryName,
      ...fields,
      submittedById: want.by.id, submittedByName: want.by.name || "finance",
      status: "approved", approvedById: want.by.id, approvedByName: want.by.name || "finance", approvedAt: new Date(),
      source: { kind: "payment_charge", key },
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new AppError("CONFLICT", `${want.number} exists already — check it before giving charges again`);
    throw err;
  }
  await syncExpenseLine(orgId, made._id);
  return { id: String(made._id), number: want.number };
}

/** Refused before an expense is saved when its charges' line would have to move and a statement was reconciled against it. */
async function assertChargeMovable(orgId: string, doc: { isModified(paths: string[]): boolean }, force = false): Promise<void> {
  const d = doc as unknown as Record<string, any>;
  if (!d.paymentChargeId) return;
  if (!force && !doc.isModified(["chargesMinor", "paidOn", "bankAccountId", "currency", "status"])) return;
  const charge = await Expense.findOne({ _id: d.paymentChargeId, organizationId: new Types.ObjectId(orgId) }).select("bankTransactionId expenseNumber").lean<any>();
  if (charge?.bankTransactionId) {
    try {
      await assertDebitMovable(orgId, charge.bankTransactionId);
    } catch (err) {
      throw new AppError("CONFLICT", `Its charges (${charge.expenseNumber}): ${(err as Error).message}`);
    }
  }
}

/**
 * An expense's charges brought into line with it: while it is paid (and not voided, rejected or waiting to be let in
 * late) and has charges, its Bank Charges expense says them; otherwise there is none. Never throws — what could not be
 * done is said on the expense.
 */
export async function syncExpenseCharge(orgId: string, id: unknown): Promise<void> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).lean<any>();
  if (!doc || isPaymentCharge(doc)) return;
  const charges = Number(doc.chargesMinor) || 0;
  if (!charges && !doc.paymentChargeId) return;
  const live = charges > 0 && doc.paidOn && !["voided", "rejected"].includes(doc.status) && !isLatePending(doc.lateEntry);
  try {
    const made = await syncPaymentCharge(orgId, `expense:${String(doc._id)}`, live ? {
      amountMinor: charges, currency: doc.currency ?? "AED", date: new Date(doc.paidOn),
      bankAccountId: doc.bankAccountId ? String(doc.bankAccountId) : null, paymentMethod: doc.paymentMethod,
      reference: String(doc.reference || doc.expenseNumber), number: `${doc.expenseNumber}-BC`,
      description: `Bank charges — ${doc.expenseNumber}${doc.description ? ` · ${doc.description}` : ""}`,
      by: { id: doc.submittedById ?? doc.approvedById, name: doc.submittedByName ?? "" },
      departmentId: doc.departmentId, notes: `The bank's charges on paying ${doc.expenseNumber}.`,
    } : null);
    await Expense.updateOne({ _id: doc._id }, { $set: { paymentChargeId: made ? new Types.ObjectId(made.id) : null } });
  } catch (err) {
    await Expense.updateOne({ _id: doc._id }, { $set: { bankNote: `Charges not put in: ${(err as Error).message}`.slice(0, 300) } });
  }
}

export async function createExpense(
  orgId: string,
  userId: string,
  input: CreateExpenseInput,
  /** Who is typing it in — only the Expenses screen passes it: dated too far back, it waits for a manager. */
  late?: LateActor,
): Promise<ExpenseDTO> {
  const user = await User.findOne({ _id: userId, "memberships.organizationId": orgId });
  if (!user) throw new AppError("NOT_FOUND", "User not found");

  // The claimed figure is read as gross or net depending on the receipt; what
  // gets stored is the same either way — net in amountMinor, gross in
  // totalMinor — so nothing downstream has to know which was typed.
  const taxInclusive = input.taxInclusive ?? false;
  const { netMinor, taxMinor, totalMinor } = computeExpenseTax(
    input.amountMinor,
    input.taxPct ?? 0,
    taxInclusive,
  );
  const expenseNumber = await nextNumber(orgId, "expense", "EXP-");

  const mileage = input.mileage
    ? {
        distanceKm: input.mileage.distanceKm,
        ratePerKmMinor: input.mileage.ratePerKmMinor,
        totalMinor: Math.round(input.mileage.distanceKm * input.mileage.ratePerKmMinor),
      }
    : undefined;

  const status = input.requiresApproval ? "submitted" : "approved";

  const cat = await resolveExpenseCategory(orgId, input.category, input.subcategory);
  const displayName = resolveCategoryName(cat.category, cat.categoryName, input.categoryOther);

  if (input.departmentId) await requireOrgDepartment(orgId, input.departmentId);
  const salesperson = input.salespersonId ? await requireOrgSalesperson(orgId, input.salespersonId) : null;

  const lateNow = await lateForDate(orgId, late, input.expenseDate, null, null);
  const doc = await Expense.create({
    organizationId: new Types.ObjectId(orgId),
    expenseNumber,
    lateEntry: lateNow.next ?? null,
    category: cat.category,
    categoryName: displayName,
    subcategory: cat.subcategory,
    subcategoryName: cat.subcategoryName,
    description: input.description,
    expenseDate: new Date(input.expenseDate),
    amountMinor: netMinor,
    taxPct: input.taxPct ?? 0,
    taxInclusive,
    taxMinor,
    totalMinor,
    currency: input.currency ?? "AED",
    ...(await (async () => {
      const acc: Record<string, unknown> = { paymentMethod: input.paymentMethod, paymentAccount: input.paymentAccount ?? "" };
      await applyExpenseAccount(orgId, acc, input.bankAccountId);
      return { bankAccountId: acc.bankAccountId ?? null, paymentAccount: acc.paymentAccount };
    })()),
    paymentMethod: input.paymentMethod,
    reference: input.reference ?? "",
    chargesMinor: input.chargesMinor ?? 0,
    dueDate: input.dueDate ? new Date(input.dueDate) : undefined,
    submittedById: new Types.ObjectId(userId),
    submittedByName: user.name,
    status,
    isRecurring: input.isRecurring ?? false,
    recurrence: input.recurrence
      ? {
          frequency: input.recurrence.frequency,
          nextDate: new Date(input.recurrence.nextDate),
          endDate: input.recurrence.endDate ? new Date(input.recurrence.endDate) : undefined,
          isActive: input.recurrence.isActive ?? true,
        }
      : undefined,
    mileage,
    // Paid already from its account (2026-10-22): money out there at once (syncedDTO below puts the line in). Not one
    // that waits for approval — that is paid once approved.
    ...(input.paidOn && status === "approved" ? { paidOn: new Date(input.paidOn) } : {}),
    attachments: await resolveAttachments(orgId, input.attachments ?? [], []),
    projectName: input.projectName ?? "",
    departmentId: input.departmentId ? new Types.ObjectId(input.departmentId) : undefined,
    ...(salesperson ? { salespersonId: salesperson.id, salespersonName: salesperson.name } : {}),
    costCentre: input.costCentre ?? "",
    notes: input.notes ?? "",
  });

  if (lateNow.pending) await openLateEntry(orgId, lateNow.pending, lateInfo(doc));
  // A freshly created document holds the raw id, so the DTO would report no
  // department on the one response that shows what was just saved.
  return syncedDTO(orgId, doc._id);
}

export async function updateExpense(
  orgId: string,
  id: string,
  input: UpdateExpenseInput,
  scope: Scope,
  late?: LateActor,
): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  assertOwned(scope, doc.submittedById, "Expense");
  if (doc.status === "voided")
    throw new AppError("CONFLICT", "A voided expense can't be edited");
  // Someone editing their own claim may do so until it is with an approver.
  // Afterwards the amount has been approved, and changing it would mean the
  // approval was given to something else.
  if (!scope.all && !["draft", "rejected"].includes(doc.status as string)) {
    throw new AppError("CONFLICT", "A submitted expense can't be edited");
  }
  // Paid on a payment voucher (2026-12-10): how and from where is the voucher's — what the form sends for them is left.
  if (onVoucher(doc)) input = { ...input, paymentAccount: undefined, paymentMethod: undefined, bankAccountId: undefined, reference: undefined };

  const d = doc as unknown as Record<string, unknown>;

  if (input.category !== undefined || input.subcategory !== undefined || input.categoryOther !== undefined) {
    const category = input.category ?? (d.category as string);
    const same = category === d.category;
    // Its category kept: its subcategory stays unless changed, and an older expense without one may stay so.
    const sub = input.subcategory !== undefined ? input.subcategory : same ? (d.subcategory as string | null) : null;
    const cat = await resolveExpenseCategory(orgId, category, sub, { optionalSub: same && input.subcategory === undefined });
    d.category = cat.category;
    d.categoryName = resolveCategoryName(cat.category, cat.categoryName, input.categoryOther);
    d.subcategory = cat.subcategory;
    d.subcategoryName = cat.subcategoryName;
  }
  if (input.description !== undefined) doc.description = input.description;
  // Its date moved: too far back and it waits for a manager; back within the days and it no longer does.
  const lateNow = input.expenseDate !== undefined
    ? await lateForDate(orgId, late, input.expenseDate, d.expenseDate as Date, d.lateEntry as never)
    : null;
  if (lateNow && lateNow.next !== undefined) d.lateEntry = lateNow.next;
  if (input.expenseDate !== undefined) d.expenseDate = new Date(input.expenseDate);
  if (input.currency !== undefined) d.currency = input.currency;
  if (input.paymentAccount !== undefined) d.paymentAccount = input.paymentAccount;
  if (input.paymentMethod !== undefined) d.paymentMethod = input.paymentMethod;
  if (input.bankAccountId !== undefined || (input.paymentMethod !== undefined && !d.bankAccountId)) {
    await applyExpenseAccount(orgId, d, input.bankAccountId);
  }
  if (input.reference !== undefined) d.reference = input.reference;
  if (input.chargesMinor !== undefined) d.chargesMinor = input.chargesMinor;
  // Clearable: an empty string means "no date to meet", which is a real answer
  // and different from not mentioning the field at all.
  if (input.dueDate !== undefined) d.dueDate = input.dueDate ? new Date(input.dueDate) : undefined;
  if (input.notes !== undefined) doc.notes = input.notes;
  if (input.projectName !== undefined) d.projectName = input.projectName;
  if (input.salespersonId !== undefined) {
    if (input.salespersonId) {
      const sp = await requireOrgSalesperson(orgId, input.salespersonId);
      d.salespersonId = sp.id;
      d.salespersonName = sp.name;
    } else {
      d.salespersonId = undefined;
      d.salespersonName = undefined;
    }
  }
  if (input.departmentId !== undefined) {
    if (input.departmentId) {
      await requireOrgDepartment(orgId, input.departmentId);
      d.departmentId = new Types.ObjectId(input.departmentId);
    } else {
      d.departmentId = undefined;
    }
  }
  if (input.costCentre !== undefined) d.costCentre = input.costCentre;
  if (input.isRecurring !== undefined) d.isRecurring = input.isRecurring;
  if (input.recurrence !== undefined) {
    d.recurrence = input.recurrence
      ? {
          frequency: input.recurrence.frequency,
          nextDate: new Date(input.recurrence.nextDate),
          endDate: input.recurrence.endDate ? new Date(input.recurrence.endDate) : undefined,
          isActive: input.recurrence.isActive ?? true,
        }
      : undefined;
  }
  // Kept whole — key, size, type. One taken off stays in storage (2026-11-10): nothing in finance deletes a stored
  // file (lib/storage.ts).
  if (input.attachments !== undefined) {
    // Plain copies: Mongoose subdocuments would carry their own fields along.
    const before = JSON.parse(JSON.stringify(d.attachments ?? [])) as StoredAttachment[];
    d.attachments = await resolveAttachments(orgId, input.attachments, before);
  }

  if (
    input.amountMinor !== undefined ||
    input.taxPct !== undefined ||
    input.taxInclusive !== undefined
  ) {
    const inclusive = input.taxInclusive ?? ((doc.taxInclusive as boolean | undefined) ?? false);
    const tax = input.taxPct ?? ((doc.taxPct as number) ?? 0);
    // What was typed, not what was stored: amountMinor holds the net, so an
    // edit that only changes the rate has to start from the gross again when
    // the claim was entered tax-inclusive, or the figure would shrink each time.
    const typed =
      input.amountMinor ??
      (inclusive ? ((doc.totalMinor as number) ?? 0) : ((doc.amountMinor as number) ?? 0));

    const r = computeExpenseTax(typed, tax, inclusive);
    doc.amountMinor = r.netMinor;
    doc.taxPct = tax;
    doc.set("taxInclusive", inclusive);
    doc.taxMinor = r.taxMinor;
    doc.totalMinor = r.totalMinor;
  }

  if (input.mileage !== undefined) {
    d.mileage = input.mileage
      ? {
          distanceKm: input.mileage.distanceKm,
          ratePerKmMinor: input.mileage.ratePerKmMinor,
          totalMinor: Math.round(input.mileage.distanceKm * input.mileage.ratePerKmMinor),
        }
      : undefined;
  }

  // A payroll payment's: its money, day and account are the payment's (2026-11-05) — its category and words may change.
  if (doc.isModified(["amountMinor", "taxPct", "taxMinor", "totalMinor", "currency", "expenseDate", "paidOn", "paymentMethod", "bankAccountId", "chargesMinor"])) {
    await refusePayrollExpense(orgId, doc, "given another amount, date, method or account");
  }
  // …and what a voucher paid against stands (2026-12-10): another amount or currency after the voucher is voided.
  if (isCancelledPurchase(doc) && doc.isModified(["amountMinor", "taxPct", "taxMinor", "totalMinor", "currency", "category", "subcategory", "departmentId"])) {
    refuseCancelled(doc, "given another amount, category or department");
  }
  if (onVoucher(doc) && doc.isModified(["amountMinor", "taxPct", "taxMinor", "totalMinor", "currency"])) {
    refuseVoucherPaid(doc, "given another amount or currency");
  }
  if (onVoucher(doc) && doc.isModified(["chargesMinor"])) refuseVoucherPaid(doc, "given charges");
  await assertChargeMovable(orgId, doc);
  // Its statement date typed while editing (2026-11-07): not on a line a reconciliation dated — that one is its own.
  const typedStatement = (input as { statementDate?: string | null }).statementDate;
  if (typedStatement !== undefined) {
    const { reconciledStatementDate } = await import("../banking/banking.service");
    const fixed = await reconciledStatementDate(orgId, d.bankTransactionId);
    const had = d.statementDate ? new Date(d.statementDate as Date).toISOString().slice(0, 10) : null;
    if (fixed && (typedStatement ?? null) !== had && typedStatement !== fixed) {
      throw new AppError("CONFLICT", `Its line in Banking was reconciled with the statement date ${fixed} — reopen that reconciliation to change it.`);
    }
  }
  // Its line in the bank follows — unless a bank statement was reconciled against it.
  if (d.bankTransactionId && doc.isModified(["totalMinor", "paidOn", "bankAccountId", "currency"])) await assertDebitMovable(orgId, d.bankTransactionId);
  // Waiting for a manager again, a paid one leaves its account until it is approved.
  if (d.bankTransactionId && lateNow?.pending) await assertDebitMovable(orgId, d.bankTransactionId);
  await doc.save();
  if (lateNow?.pending) await openLateEntry(orgId, lateNow.pending, lateInfo(doc));
  else if (lateNow?.withdraw) await withdrawLateFor(orgId, "expense", doc._id);
  if (typedStatement !== undefined) {
    // After its line is in step — a new line (or none) would have cleared it.
    await syncExpenseLine(orgId, doc._id);
    await applyExpenseStatementDate(orgId, doc._id, typedStatement ?? null);
  }
  return syncedDTO(orgId, doc._id);
}

/** The statement date on the expense and on its line in Banking, unless a reconciliation dated that line (2026-11-07). */
async function applyExpenseStatementDate(orgId: string, id: unknown, day: string | null): Promise<void> {
  const date = day ? new Date(`${day}T00:00:00.000Z`) : null;
  const doc = await Expense.findOneAndUpdate({ _id: id, organizationId: orgId }, { $set: { statementDate: date } }, { new: true })
    .select("bankTransactionId").lean<{ bankTransactionId?: unknown } | null>();
  const { stampLineStatementDate } = await import("../banking/banking.service");
  await stampLineStatementDate(orgId, doc?.bankTransactionId, date);
}

/** What the managers are shown of it. */
function lateInfo(doc: unknown) {
  const x = doc as Record<string, any>;
  return {
    kind: "expense" as const, refId: x._id, number: String(x.expenseNumber ?? ""), title: String(x.description ?? ""),
    amountMinor: Number(x.totalMinor ?? 0), currency: String(x.currency ?? "AED"),
  };
}

/** Refused while a manager has still to approve it being entered late. */
function assertNotWaiting(doc: unknown, what: string): void {
  if (isLatePending((doc as { lateEntry?: unknown }).lateEntry)) {
    throw new AppError("CONFLICT", `It was entered late and is waiting for a manager — it can't be ${what} until one approves it`);
  }
}

export async function submitExpense(orgId: string, id: string, scope: Scope): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  assertOwned(scope, doc.submittedById, "Expense");
  if (!["draft", "rejected"].includes(doc.status as string))
    throw new AppError("CONFLICT", "Only draft or rejected expenses can be submitted");
  if (awaitingPayment(doc)) {
    throw new AppError("CONFLICT", `${doc.expenseNumber} is a purchase finance already approved — record its payment, with the receipt, instead`);
  }
  // Not "enter it again": that made a second expense for the same money (2026-10-22). Its date changed to one that is
  // not late, the rejection no longer stands (lateForDate) and it can be sent.
  if ((doc as unknown as { lateEntry?: { state?: string } }).lateEntry?.state === "rejected") {
    throw new AppError("CONFLICT", `A manager rejected it being entered late — give it a date from ${lateEntryCutoff(await lateEntryDaysOf(orgId))} on to send it again`);
  }
  doc.status = "submitted";
  await doc.save();
  // Not awaited: the claim is submitted either way, and a mail outage must not
  // hold up the response or turn into a failure to submit.
  void notifyApproversOfSubmission(doc as unknown as ExpenseDoc);
  return toDTO(doc as unknown as ExpenseDoc);
}

export async function approveExpense(
  orgId: string,
  id: string,
  approverId: string,
  approverName: string,
): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  if (doc.status !== "submitted") throw new AppError("CONFLICT", "Only submitted expenses can be approved");
  assertNotWaiting(doc, "approved");

  const d = doc as unknown as Record<string, unknown>;
  doc.status = "approved";
  d.approvedById = new Types.ObjectId(approverId);
  d.approvedByName = approverName;
  d.approvedAt = new Date();
  d.rejectedReason = undefined;
  await doc.save();
  void notifyExpenseApproved(doc as unknown as ExpenseDoc, approverName);
  return toDTO(doc as unknown as ExpenseDoc);
}

export async function rejectExpense(
  orgId: string,
  id: string,
  approverId: string,
  approverName: string,
  input: RejectExpenseInput,
): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  if (doc.status !== "submitted") throw new AppError("CONFLICT", "Only submitted expenses can be rejected");

  const d = doc as unknown as Record<string, unknown>;
  doc.status = "rejected";
  d.approvedById = new Types.ObjectId(approverId);
  d.approvedByName = approverName;
  d.approvedAt = new Date();
  d.rejectedReason = input.reason;
  await doc.save();
  void notifyExpenseRejected(doc as unknown as ExpenseDoc, approverName, input.reason);
  return toDTO(doc as unknown as ExpenseDoc);
}

export async function voidExpense(orgId: string, id: string): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  if (doc.status === "voided")
    throw new AppError("CONFLICT", "Expense is already voided");
  refuseVoucherPaid(doc, "voided");
  await refusePayrollExpense(orgId, doc, "voided");
  doc.status = "voided";
  await assertDebitMovable(orgId, (doc as unknown as { bankTransactionId?: unknown }).bankTransactionId);
  await assertChargeMovable(orgId, doc);
  await doc.save();
  await withdrawLateFor(orgId, "expense", doc._id);
  // An HRMS purchase request's: HRMS hears it is cancelled (2026-12-10) — sent, not waited for.
  if (isProcurement(doc)) {
    const { tellHrmsPurchaseState } = await import("../procurement/hrms-purchase-state");
    tellHrmsPurchaseState(orgId, doc._id);
  }
  return syncedDTO(orgId, doc._id);
}

/**
 * Remove an expense that should not be on the books at all (the user,
 * 2026-10-16: "expense delete also") — entered twice, against the wrong
 * department, left by a test. Any status, paid ones too; voiding, which keeps
 * it on the record as cancelled, remains the ordinary way to cancel a real one.
 *
 * Not one that came from somewhere else, which keeps its number: a purchase
 * request, salary advance or one-time payment from HRMS (HRMS holds its EXP
 * number, and a resend would record it a second time), or one a payroll payment
 * posted. Those are voided. Its receipts go from storage with it.
 */
export async function deleteExpense(
  orgId: string,
  id: string,
  /** One a payroll payment posted (2026-11-04): why, when the payment is still standing and is reversed first. */
  opts: { reason?: string; actor?: { name: string } } = {},
): Promise<void> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId });
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  refuseVoucherPaid(doc, "deleted");
  const kind = String((doc as unknown as { source?: { kind?: string } }).source?.kind ?? "");
  if (kind.startsWith("hrms_")) {
    throw new AppError("CONFLICT", `${doc.expenseNumber} came from HRMS, which keeps its number — void it instead.`);
  }
  // Posted by a payroll payment: the payment goes with it, from everywhere it reached (payroll/payment.service).
  const { PayrollRun } = await import("../payroll/payroll-run.model");
  if (await PayrollRun.exists({ organizationId: orgId, "payments.expenseId": doc._id })) {
    const { deletePayrollPayment } = await import("../payroll/payment.service");
    await deletePayrollPayment(orgId, String(doc._id), { reason: opts.reason }, opts.actor ?? { name: "" });
    return;
  }
  await removeExpense(orgId, id);
}

/**
 * The expense gone, with its bank line (not once a statement was reconciled against it), its late-entry wait and the
 * receipts nothing else holds. Answers its number. The checks of what may be deleted are the caller's.
 */
export async function removeExpense(orgId: string, id: string): Promise<string> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId });
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  if (isCancellationReversal(doc) || isCancellationCharge(doc) || isPaymentCharge(doc)) refuseBillExpense(doc);
  refuseVoucherPaid(doc, "deleted");
  // Its line in the bank goes with it — not once a bank statement was reconciled against it.
  const line = (doc as unknown as { bankTransactionId?: unknown }).bankTransactionId;
  await assertDebitMovable(orgId, line);
  // …and the bank's charges on its payment (2026-12-11), with theirs.
  await syncPaymentCharge(orgId, `expense:${String(doc._id)}`, null);
  await doc.deleteOne();
  if (line) await syncDebitLine(orgId, line, null);
  await withdrawLateFor(orgId, "expense", doc._id);
  // Its files stay in storage (2026-11-10): nothing in finance deletes a stored file (lib/storage.ts).
  return doc.expenseNumber;
}

// ── Recurring template controls ────────────────────────────────────────────────

/** Pause (isActive=false) or resume (isActive=true) a recurring expense template.
 *  A paused template is skipped by the generator until resumed. */
/**
 * Recording that a claim was settled.
 *
 * The approval status says whether the claim was agreed to; this says whether
 * the money left. They are different questions and were previously the same
 * one, so an approved claim from March and one paid yesterday read alike.
 *
 * A voided or rejected claim cannot be paid, because both mean it was decided
 * against. Everything else can: a draft is often a spend that has already
 * happened, and refusing to record what the bank statement plainly shows would
 * make the field a worse record than the statement.
 *
 * Method, account and reference are optional and only overwrite when given —
 * the expense may already carry them from when it was created, and passing
 * nothing should not blank what is there.
 */
export async function markExpensePaid(
  orgId: string,
  id: string,
  input: MarkExpensePaidInput,
  /** `reference`: required unless paid in cash (2026-11-18) — what the expense has, else what is typed now. The page asks it. */
  checks: { reference?: boolean } = {},
): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);

  const status = doc.status as string;
  if (status === "voided") throw new AppError("CONFLICT", "A voided expense cannot be marked paid");
  if (status === "rejected") throw new AppError("CONFLICT", "A rejected expense cannot be marked paid");
  refuseVoucherPaid(doc, "marked paid");
  if (awaitingPayment(doc)) {
    throw new AppError("CONFLICT", `${doc.expenseNumber} is an approved purchase — record its payment with the receipt`);
  }
  await refusePayrollExpense(orgId, doc, "marked paid");
  assertNotWaiting(doc, "marked paid");
  await applyPayment(orgId, doc, input, checks);
  await doc.save();
  return syncedDTO(orgId, doc._id);
}

/** How and when it was paid, onto the expense — Mark paid's and Record payment's one way of doing it. Not saved. */
async function applyPayment(orgId: string, doc: { isModified(paths: string[]): boolean }, input: MarkExpensePaidInput, checks: { reference?: boolean } = {}): Promise<void> {
  const d = doc as unknown as Record<string, unknown>;
  d.paidOn = new Date(input.paidOn);
  if (input.paymentMethod !== undefined) d.paymentMethod = input.paymentMethod;
  if (input.paymentAccount !== undefined) d.paymentAccount = input.paymentAccount;
  await applyExpenseAccount(orgId, d, input.bankAccountId);
  if (input.reference !== undefined) d.reference = input.reference;
  if (input.chargesMinor !== undefined) d.chargesMinor = input.chargesMinor;
  // The money that went has its bank or cheque reference (2026-11-18) — not needed for cash.
  if (checks.reference) requireReference(d.paymentMethod as string | undefined, d.reference);
  if (d.bankTransactionId && doc.isModified(["totalMinor", "paidOn", "bankAccountId", "currency"])) await assertDebitMovable(orgId, d.bankTransactionId);
  await assertChargeMovable(orgId, doc);
}

/**
 * An approved purchase request paid (2026-10-26): its receipt must be on it first; it becomes approved and paid — in
 * the totals, payables, budgets and its bank account's cash book from now — at what it actually cost, when that is
 * given and differs from what was approved (noted on it).
 */
export async function recordProcurementPayment(
  orgId: string, id: string, input: RecordProcurementPaymentInput, userId: string,
  /** `reference`: required unless paid in cash (2026-11-18). The page asks it. */
  checks: { reference?: boolean } = {},
): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseVoucherPaid(doc, "marked paid");
  if (!awaitingPayment(doc)) {
    throw new AppError("CONFLICT", isProcurement(doc) ? `${doc.expenseNumber} is not waiting for payment` : "Only an approved purchase request is paid this way — use Mark paid");
  }
  if (!((doc as unknown as { attachments?: unknown[] }).attachments ?? []).length) {
    throw new AppError("VALIDATION_ERROR", "Attach the receipt first");
  }
  assertNotWaiting(doc, "marked paid");
  const d = doc as unknown as Record<string, unknown>;
  if (input.amountMinor && input.amountMinor !== d.totalMinor) {
    const approved = Number(d.totalMinor) || 0;
    const { netMinor, taxMinor, totalMinor } = computeExpenseTax(input.amountMinor, Number(d.taxPct) || 0, Boolean(d.taxInclusive));
    Object.assign(d, { amountMinor: netMinor, taxMinor, totalMinor });
    const cur = String(d.currency ?? "AED");
    const by = (await User.findById(userId).select("name").lean<{ name?: string }>())?.name || "finance";
    d.notes = [String(d.notes ?? ""), `Paid ${cur} ${(totalMinor / 100).toFixed(2)} — approved ${cur} ${(approved / 100).toFixed(2)} (${by}).`].filter(Boolean).join("\n");
  }
  doc.status = "approved";
  await applyPayment(orgId, doc, input, checks);
  await doc.save();
  return syncedDTO(orgId, doc._id);
}

/**
 * Undoing that, for when it was marked paid by mistake.
 *
 * Only the date goes. Method, account and reference are left alone: they were
 * often filled in when the claim was created, describing how it was meant to be
 * paid, and clearing them here would throw away something this never set.
 */
/**
 * An expense paid through a line already in a Banking account (the user, 2026-11-11: "Bank and expenses required
 * matching only") — a statement line imported, or one typed in the cash book: the expense becomes paid on that line's
 * day from that account, and that line is its line, so the money is counted once. Same amount and currency only.
 */
export async function adoptBankLine(
  orgId: string,
  id: string,
  line: { id: string; accountId: string; accountName: string; date: Date; amountMinor: number; currency: string },
): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  const d = doc as unknown as Record<string, any>;
  if (["voided", "rejected"].includes(String(d.status))) throw new AppError("CONFLICT", `A ${d.status} expense can't be matched`);
  if (awaitingPayment(doc)) throw new AppError("CONFLICT", `${d.expenseNumber} is an approved purchase — record its payment with the receipt`);
  await refusePayrollExpense(orgId, doc, "matched");
  refuseVoucherPaid(doc, "matched to a bank line");
  assertNotWaiting(doc, "matched");
  if (d.bankTransactionId) throw new AppError("CONFLICT", `${d.expenseNumber} is in Banking already (${d.paymentAccount || "its account"}) — match the line to another expense, or change this one`);
  if (String(d.currency ?? "") !== line.currency) throw new AppError("CONFLICT", `${d.expenseNumber} is in ${d.currency}, the line in ${line.currency}`);
  if (Number(d.totalMinor ?? 0) !== line.amountMinor) {
    throw new AppError("CONFLICT", `${d.expenseNumber} is ${(Number(d.totalMinor ?? 0) / 100).toFixed(2)} and the line ${(line.amountMinor / 100).toFixed(2)} — the amounts have to agree`);
  }
  d.paidOn = line.date;
  d.bankAccountId = new Types.ObjectId(line.accountId);
  d.paymentAccount = line.accountName;
  d.bankTransactionId = new Types.ObjectId(line.id);
  await doc.save();
  return syncedDTO(orgId, doc._id);
}

export async function markExpenseUnpaid(orgId: string, id: string): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  refuseVoucherPaid(doc, "marked unpaid");
  await refusePayrollExpense(orgId, doc, "marked unpaid");
  if (!(doc as unknown as Record<string, unknown>).paidOn) {
    throw new AppError("CONFLICT", "This expense is not marked paid");
  }
  (doc as unknown as Record<string, unknown>).paidOn = undefined;
  // An approved purchase not paid after all waits for its payment again (2026-10-26) — its receipts stay on it.
  if (isProcurement(doc) && doc.status === "approved") doc.status = "draft";
  await assertDebitMovable(orgId, (doc as unknown as { bankTransactionId?: unknown }).bankTransactionId);
  await assertChargeMovable(orgId, doc, true);
  await doc.save();
  return syncedDTO(orgId, doc._id);
}

/**
 * Its statement date typed in, changed or taken off by hand (the user, 2026-10-26: "we can edit the statement date of
 * the expense"). Only the expense: its bank line and any reconciliation stay as they are, and reconciling that line
 * later writes over this. A voided or rejected expense was never paid, so it has none.
 */
export async function setExpenseStatementDate(orgId: string, id: string, input: SetExpenseStatementDateInput): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).select("status").lean<{ _id: Types.ObjectId; status: string }>();
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  if (["voided", "rejected"].includes(doc.status)) throw new AppError("CONFLICT", "A voided or rejected expense has no statement date");
  await applyExpenseStatementDate(orgId, doc._id, input.statementDate ?? null);
  const fresh = await Expense.findOne({ _id: doc._id, organizationId: orgId }).populate("departmentId", "name");
  return toDTO(fresh as unknown as ExpenseDoc);
}

export async function setRecurrenceActive(
  orgId: string,
  id: string,
  isActive: boolean,
): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  const d = doc as unknown as Record<string, unknown>;
  if (!doc.isRecurring || !d.recurrence)
    throw new AppError("CONFLICT", "This expense is not a recurring template");
  (d.recurrence as { isActive?: boolean }).isActive = isActive;
  doc.markModified("recurrence");
  await doc.save();
  return toDTO(doc as unknown as ExpenseDoc);
}

/** Stop a recurring template for good — no further expenses will be generated.
 *  Past generated expenses are untouched. */
export async function stopRecurrence(orgId: string, id: string): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  refuseBillExpense(doc);
  if (!doc.isRecurring)
    throw new AppError("CONFLICT", "This expense is not a recurring template");
  doc.isRecurring = false;
  await doc.save();
  return toDTO(doc as unknown as ExpenseDoc);
}


/**
 * How many receipts one claim may carry.
 *
 * A claim needs a receipt, sometimes a few. It does not need hundreds, and
 * without a ceiling an account with `expense:write:own` is an unmetered place
 * to put files.
 */
const MAX_ATTACHMENTS = 10;

// ── Supporting documents: uploaded, never pasted (2026-10-20) ─────────────────

export interface StoredAttachment { name: string; url: string; key?: string; size?: number; mimeType?: string; uploadedAt?: Date }

/** Where the expense form's uploads wait until the expense is saved with them. */
const uploadPrefix = (orgId: string) => `expenses/${orgId}/uploads/`;

/**
 * A file picked on the New / Edit Expense form, stored before the expense is saved — so whoever only enters their
 * own claims can attach documents too (a claim created submitted or approved takes no receipts afterwards).
 */
export async function uploadFormFile(orgId: string, file: ParsedFile): Promise<UploadedExpenseFile> {
  const { uploadFile, storageConfigured } = await import("../../lib/storage");
  if (!storageConfigured()) throw new AppError("VALIDATION_ERROR", "File storage is not configured");
  // The uploader's filename never becomes the key on its own (see addAttachment).
  const safe = file.originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  const key = `${uploadPrefix(orgId)}${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safe}`;
  const up = await uploadFile({ key, buffer: file.buffer, mimeType: file.mimeType, originalName: file.originalName });
  return { name: file.originalName.slice(0, 200), key: up.key, url: up.url, size: up.size, mimeType: up.mimeType };
}

/**
 * The documents to save: each one already on the expense (by key, or an old link by its url) as it was stored, and
 * each new one uploaded through uploadFormFile for this organization — its address built here. A pasted link, or a
 * key from anywhere else, is refused.
 */
export async function resolveAttachments(orgId: string, input: ExpenseAttachmentInput[], existing: StoredAttachment[]): Promise<StoredAttachment[]> {
  if (input.length > MAX_ATTACHMENTS) throw new AppError("VALIDATION_ERROR", `An expense can hold at most ${MAX_ATTACHMENTS} documents`);
  const { publicUrlFor } = await import("../../lib/storage");
  const out: StoredAttachment[] = [];
  for (const a of input) {
    const name = a.name.trim().slice(0, 200);
    const had = existing.find((e) => (a.key ? e.key === a.key : !e.key && e.url === a.url));
    if (had) { out.push({ ...had, name: name || had.name }); continue; }
    if (!a.key) throw new AppError("VALIDATION_ERROR", "Upload the document — links are not accepted");
    if (!a.key.startsWith(uploadPrefix(orgId)) || a.key.includes("..")) {
      throw new AppError("VALIDATION_ERROR", "That document was not uploaded here — upload it again");
    }
    out.push({ name, url: publicUrlFor(a.key), key: a.key, size: a.size, mimeType: a.mimeType, uploadedAt: new Date() });
  }
  return out;
}

/**
 * A claim only takes receipts while it is still the claimant's.
 *
 * Once submitted it is with an approver, and once approved the amount has been
 * agreed against the evidence attached at the time. Adding to or removing from
 * it afterwards changes what was approved.
 */
function assertAttachable(status: string, scope: Scope): void {
  if (scope.all) return;
  if (!["draft", "rejected"].includes(status)) {
    throw new AppError("CONFLICT", "Receipts can only be changed while the claim is a draft");
  }
}

export async function addAttachment(
  orgId: string,
  id: string,
  file: ParsedFile,
  scope: Scope,
): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  assertOwned(scope, doc.submittedById, "Expense");
  assertAttachable(doc.status as string, scope);

  const existing = (doc.attachments as unknown as unknown[]) ?? [];
  if (existing.length >= MAX_ATTACHMENTS) {
    throw new AppError("CONFLICT", `A claim can hold at most ${MAX_ATTACHMENTS} receipts`);
  }

  const { uploadFile, storageConfigured } = await import("../../lib/storage");
  if (!storageConfigured()) throw new AppError("VALIDATION_ERROR", "File storage is not configured");

  // The uploader's filename never becomes the key. It is theirs to choose, and
  // a key built from it could otherwise reach outside this expense's prefix.
  const safe = file.originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  const key = `expenses/${orgId}/${id}/${Date.now()}-${safe}`;
  const uploaded = await uploadFile({
    key,
    buffer: file.buffer,
    mimeType: file.mimeType,
    originalName: file.originalName,
  });

  (doc.attachments as unknown as Record<string, unknown>[]).push({
    name: file.originalName.slice(0, 200),
    url: uploaded.url,
    key: uploaded.key,
    size: uploaded.size,
    mimeType: uploaded.mimeType,
    uploadedAt: new Date(),
  });
  await doc.save();
  return toDTO(doc as unknown as ExpenseDoc);
}

export async function removeAttachment(
  orgId: string,
  id: string,
  key: string,
  scope: Scope,
): Promise<ExpenseDTO> {
  const doc = await Expense.findOne({ _id: id, organizationId: orgId }).populate("departmentId", "name");
  if (!doc) throw new AppError("NOT_FOUND", "Expense not found");
  assertOwned(scope, doc.submittedById, "Expense");
  assertAttachable(doc.status as string, scope);

  const list = doc.attachments as unknown as { key?: string }[];
  const idx = list.findIndex((a) => a.key === key);
  if (idx === -1) throw new AppError("NOT_FOUND", "Receipt not found");

  list.splice(idx, 1);
  await doc.save();
  // The file stays in storage (2026-11-10): only this expense's link to it goes — nothing in finance deletes a stored
  // file (lib/storage.ts).

  return toDTO(doc as unknown as ExpenseDoc);
}
