import { Types } from "mongoose";
import type {
  CancelPurchaseInput, CloseWithDeductionInput, CreateRefundVoucherInput, Expense as ExpenseDTO, Paginated, RefundSummary, RefundVoucher as RefundVoucherDTO,
  RefundVoucherQuery, VoidRefundVoucherInput,
} from "@delta/shared";
import { formatMoney } from "@delta/shared";
import { AppError } from "../../lib/http";
import { throughDay } from "../../lib/day-range";
import { buildSort, pageMeta, searchOr, skipFor } from "../../lib/paginate";
import { BankAccount } from "../banking/bank-account.model";
import { BankTransaction } from "../banking/bank-transaction.model";
import { recalculateRunningBalances } from "../banking/banking.service";
import { assertDebitMovable } from "../banking/money-out";
import { Expense } from "../expense/expense.model";
import { getExpense, isCancellationCharge, isCancellationReversal, isCancelledPurchase, isClosedWithDeduction, resolveAttachments } from "../expense/expense.service";
import { resolveExpenseCategory } from "../expense-category/expense-category.service";
import { paymentAccountsOf } from "../invoice/payment-bank";
import { requireReference } from "../invoice/payment-reference";
import { isLatePending } from "../late-entry/late-entry.model";
import { tellHrmsPurchaseState } from "../procurement/hrms-purchase-state";
import { nextNumber } from "../sequence/sequence.service";
import { User } from "../user/user.model";
import { RefundVoucherModel, type RefundVoucherDoc } from "./refund-voucher.model";

/*
 * A purchase cancelled after it was paid, and its money coming back (the user, 2026-12-10: the vendor was paid, the
 * order was cancelled, the refund arrived days later — and sometimes less a cancellation charge).
 *
 *   Cancel purchase — on an approved expense paid in full, or in part on payment vouchers. Nothing about the
 *   payment changes: the expense, its payment voucher and its line in Banking stand, because the money did leave.
 *   What changes is spending: a reversal expense (the same amounts, minus; number "<its number>-C") dated the day of
 *   the cancellation takes it out of every total and budget from that day — never out of a month already counted.
 *   The vendor now owes what was paid. On a part-paid one that is what the vouchers paid; the rest is no longer owed
 *   to the vendor, so the expense is settled on the cancellation day (`paidOn`) and nothing reads it as unpaid.
 *
 *   Refund voucher (RV-) — money that came back on it: one line into a Banking account, tied to the expense, so the
 *   account reconciles as it would for any line. Part of what is owed, or all of it; several over time. Never more
 *   than is owed. It is not revenue: the cash reports show it as the expense's money back.
 *
 *   Neither is edited. A refund voucher is voided, with a reason — its line leaves the account and the vendor owes
 *   it again (not once a bank statement was reconciled against the line). A cancellation is undone while no refund
 *   stands on it — its reversal goes, and the purchase is an ordinary paid expense again.
 *
 *   Close with deduction — what the vendor keeps (a cancellation charge) stays owed until the vendor confirms it
 *   in writing. Then what is still owed back becomes a charge expense ("<its number>-D", dated that day, the
 *   confirmation attached): spending again, by that much. No more refunds are taken and none is voided while it is
 *   closed; reopened, the charge goes and the money is owed back again.
 */

const oid = (v: unknown) => new Types.ObjectId(String(v));
const dateOnly = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const everything = { all: true } as const;

/** Expenses another part of finance owns — cancelled there, never here. */
const OWN_WAY: Record<string, string> = {
  bill: "is a bill's expense — cancel it on the bill, with a vendor credit",
  payroll: "was posted by a payroll payment",
  psp_settlement: "is a PSP settlement's fee",
  hrms_advance: "is a salary advance — what comes back is a repayment, on its own page",
};

/** Why this expense's purchase can't be cancelled here — null when it can. */
function notCancellable(e: any): string | null {
  if (isCancellationReversal(e)) return "is itself the reversal of a cancelled purchase";
  if (isCancellationCharge(e)) return "is what a vendor kept on a cancelled purchase";
  if (isCancelledPurchase(e)) return "is cancelled already";
  const kind = String(e.source?.kind ?? "");
  if (OWN_WAY[kind]) return OWN_WAY[kind]!;
  if (e.status === "voided" || e.status === "rejected") return `is ${e.status}`;
  if (e.status !== "approved") return "is not approved — nothing was bought on it yet";
  if (isLatePending(e.lateEntry)) return "was entered late and is waiting for a manager";
  // Part paid on payment vouchers (2026-12-10): cancelled too — the vendor owes back what was paid.
  if (!e.paidOn && !((Number(e.paidMinor) || 0) > 0)) return "is not paid — void it instead: no money has to come back";
  return null;
}

/** The last day money left for it: the day it was paid, or — part paid — its latest voucher payment. */
function lastPaidDay(e: any): string {
  if (e.paidOn) return dateOnly(e.paidOn);
  const days = ((e.voucherPayments ?? []) as { paidOn?: Date }[]).map((v) => dateOnly(v.paidOn)).filter(Boolean).sort();
  return days[days.length - 1] ?? "";
}

async function payrollPosted(orgId: string, id: Types.ObjectId): Promise<boolean> {
  const { PayrollRun } = await import("../payroll/payroll-run.model");
  return Boolean(await PayrollRun.exists({ organizationId: oid(orgId), "payments.expenseId": id }));
}

// ── Cancelling a paid purchase ───────────────────────────────────────────────────────────────────────

export async function cancelPurchase(orgId: string, id: string, input: CancelPurchaseInput, userId: string): Promise<ExpenseDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Expense not found");
  const e = await Expense.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<any>();
  if (!e) throw new AppError("NOT_FOUND", "Expense not found");
  const why = (await payrollPosted(orgId, e._id)) ? OWN_WAY.payroll! : notCancellable(e);
  if (why) throw new AppError("CONFLICT", `${e.expenseNumber} ${why}`);

  const cancelledOn = new Date(input.cancelledOn);
  if (Number.isNaN(cancelledOn.getTime())) throw new AppError("VALIDATION_ERROR", "Pick the day it was cancelled");
  if (input.cancelledOn > tomorrow()) throw new AppError("VALIDATION_ERROR", "The cancellation date is in the future");
  const partPaid = !e.paidOn;
  const lastPaid = lastPaidDay(e);
  if (lastPaid && input.cancelledOn < lastPaid) {
    throw new AppError("VALIDATION_ERROR", `${e.expenseNumber} was ${partPaid ? "last paid" : "paid"} on ${lastPaid} — it can't have been cancelled before that`);
  }
  const user = await User.findOne({ _id: userId, "memberships.organizationId": orgId }).select("name").lean<{ name?: string }>();
  if (!user) throw new AppError("NOT_FOUND", "User not found");

  const total = Number(e.totalMinor) || 0;
  if (total <= 0) throw new AppError("CONFLICT", `${e.expenseNumber} has no amount to get back`);
  // What the vendor owes back is what was paid: all of it, or — part paid — what the vouchers paid.
  const paid = partPaid ? Math.min(total, Number(e.paidMinor) || 0) : total;
  const reversalNumber = `${e.expenseNumber}-C`;

  // Marked first, so two people cancelling it at once cancel it once — and a voucher paying on it in the same moment
  // finds it settled. A part-paid one is settled on the cancellation day: its unpaid rest is no longer owed.
  const claimed = await Expense.updateOne(
    {
      _id: e._id, organizationId: oid(orgId), cancellation: null, status: "approved", totalMinor: total,
      ...(partPaid ? { paidOn: null, paidMinor: paid } : { paidOn: { $ne: null } }),
    },
    { $set: {
      cancellation: {
        cancelledOn, reason: input.reason, byId: oid(userId), byName: user.name ?? "", at: new Date(), reversalId: null, reversalNumber,
        refundableMinor: paid, unpaidMinor: total - paid, closed: null,
      },
      refundedMinor: 0, refunds: [],
      ...(partPaid ? { paidOn: cancelledOn } : {}),
    } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${e.expenseNumber} was changed a moment ago — check it and try again`);

  try {
    // Out of spending from the day it was cancelled: the same expense, minus. Settled on that day — nothing is owed
    // on it and nothing is paid from an account for it, so it never has a line in Banking.
    const reversal = await Expense.create({
      organizationId: oid(orgId), expenseNumber: reversalNumber,
      category: e.category, categoryName: e.categoryName ?? "", subcategory: e.subcategory ?? null, subcategoryName: e.subcategoryName ?? "",
      description: `Cancelled: ${e.description ?? ""}`.slice(0, 500), expenseDate: cancelledOn,
      amountMinor: -(Number(e.amountMinor) || 0), taxPct: Number(e.taxPct) || 0, taxMinor: -(Number(e.taxMinor) || 0), totalMinor: -total,
      currency: e.currency ?? "AED", taxInclusive: Boolean(e.taxInclusive), paymentAccount: "", reference: "",
      submittedById: oid(userId), submittedByName: user.name ?? "",
      status: "approved", approvedById: oid(userId), approvedByName: user.name ?? "", approvedAt: new Date(), paidOn: cancelledOn,
      projectName: e.projectName ?? "", costCentre: e.costCentre ?? "",
      ...(e.departmentId ? { departmentId: e.departmentId } : {}),
      ...(e.salespersonId ? { salespersonId: e.salespersonId, salespersonName: e.salespersonName ?? "" } : {}),
      notes: `Takes ${e.expenseNumber} out of spending — its purchase was cancelled after it was paid: ${input.reason}`,
      source: { kind: "cancellation", key: `cancel:${String(e._id)}` },
    });
    await Expense.updateOne({ _id: e._id }, { $set: { "cancellation.reversalId": reversal._id } });
  } catch (err) {
    await Expense.updateOne({ _id: e._id }, { $set: { cancellation: null }, ...(partPaid ? { $unset: { paidOn: "" } } : {}) });
    if ((err as { code?: number }).code === 11000) throw new AppError("CONFLICT", `${reversalNumber} exists already — ${e.expenseNumber} was cancelled before; check it`);
    throw err;
  }
  tellHrmsPurchaseState(orgId, e._id);
  return getExpense(orgId, id, everything);
}

/** A cancellation taken back — only while no refund stands on it. Its reversal goes; the purchase is an ordinary paid expense again. */
export async function undoCancellation(orgId: string, id: string): Promise<ExpenseDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Expense not found");
  const e = await Expense.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<any>();
  if (!e) throw new AppError("NOT_FOUND", "Expense not found");
  if (!isCancelledPurchase(e)) throw new AppError("CONFLICT", `${e.expenseNumber} is not a cancelled purchase`);
  if (isClosedWithDeduction(e)) throw new AppError("CONFLICT", `${e.expenseNumber} was closed with the vendor's deduction — reopen it first`);
  const standing = await RefundVoucherModel.find({ organizationId: oid(orgId), expenseId: e._id, status: "received" }).select("voucherNumber").lean<any[]>();
  if (standing.length || (e.refunds ?? []).length) {
    const numbers = standing.map((v) => v.voucherNumber).join(", ");
    throw new AppError("CONFLICT", `${e.expenseNumber} has money back on ${numbers || "a refund voucher"} — void ${standing.length === 1 ? "that refund voucher" : "those refund vouchers"} first`);
  }
  // Claimed first: a refund recorded in the same moment finds no cancellation to land on.
  // One cancelled while part paid is part paid again: it was the cancellation that settled it.
  const wasPartPaid = (Number(e.cancellation.unpaidMinor) || 0) > 0;
  const claimed = await Expense.updateOne(
    { _id: e._id, cancellation: { $ne: null }, "cancellation.closed": null, "refunds.0": { $exists: false } },
    { $set: { cancellation: null, refundedMinor: 0, refunds: [] }, ...(wasPartPaid ? { $unset: { paidOn: "" } } : {}) },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${e.expenseNumber} was changed a moment ago — check it and try again`);
  await Expense.deleteOne({ organizationId: oid(orgId), "source.kind": "cancellation", "source.key": `cancel:${String(e._id)}` });
  tellHrmsPurchaseState(orgId, e._id);
  return getExpense(orgId, id, everything);
}

// ── Closing with what the vendor kept ────────────────────────────────────────────────────────────────

/**
 * The vendor confirmed a deduction: what is still owed back becomes a charge expense on that day, and nothing more is
 * owed. The amount is never typed — it is what is left. The vendor's confirmation is the charge's document.
 */
export async function closeWithDeduction(orgId: string, id: string, input: CloseWithDeductionInput, userId: string): Promise<ExpenseDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Expense not found");
  const e = await Expense.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<any>();
  if (!e) throw new AppError("NOT_FOUND", "Expense not found");
  if (!isCancelledPurchase(e)) throw new AppError("CONFLICT", `${e.expenseNumber} is not a cancelled purchase`);
  if (isClosedWithDeduction(e)) throw new AppError("CONFLICT", `${e.expenseNumber} is closed with a deduction already`);

  const currency = String(e.currency || "AED");
  const refunded = Number(e.refundedMinor) || 0;
  const left = (Number(e.cancellation.refundableMinor) || 0) - refunded;
  if (left <= 0) throw new AppError("CONFLICT", `${e.expenseNumber} has had all its money back — the vendor kept nothing`);

  const closedOn = new Date(input.closedOn);
  if (Number.isNaN(closedOn.getTime())) throw new AppError("VALIDATION_ERROR", "Pick the day the vendor confirmed the deduction");
  if (input.closedOn > tomorrow()) throw new AppError("VALIDATION_ERROR", "That day is in the future");
  const cancelledDay = dateOnly(e.cancellation.cancelledOn);
  if (input.closedOn < cancelledDay) throw new AppError("VALIDATION_ERROR", `${e.expenseNumber} was cancelled on ${cancelledDay} — the deduction can't have been confirmed before that`);
  const lastRefund = ((e.refunds ?? []) as { receivedOn?: Date }[]).map((r) => dateOnly(r.receivedOn)).filter(Boolean).sort().pop() ?? "";
  if (lastRefund && input.closedOn < lastRefund) {
    throw new AppError("VALIDATION_ERROR", `Money came back on ${e.expenseNumber} on ${lastRefund} — close it on that day or after`);
  }
  const user = await User.findOne({ _id: userId, "memberships.organizationId": orgId }).select("name").lean<{ name?: string }>();
  if (!user) throw new AppError("NOT_FOUND", "User not found");

  // Where the charge is filed: the category picked, else the purchase's own.
  const cat = input.category
    ? await resolveExpenseCategory(orgId, input.category, input.subcategory)
    : { category: e.category, categoryName: e.categoryName ?? "", subcategory: e.subcategory ?? null, subcategoryName: e.subcategoryName ?? "" };
  // VAT only when the vendor billed the charge with it: then it is inside what they kept.
  const taxPct = Number(input.taxPct) || 0;
  const net = taxPct > 0 ? Math.round(left / (1 + taxPct / 100)) : left;
  const attachments = await resolveAttachments(orgId, input.attachments, []);
  const chargeNumber = `${e.expenseNumber}-D`;

  // Marked first, so it is closed once — and on exactly what had come back when it was read.
  const claimed = await Expense.updateOne(
    {
      _id: e._id, organizationId: oid(orgId), cancellation: { $ne: null }, "cancellation.closed": null,
      $expr: { $eq: [{ $ifNull: ["$refundedMinor", 0] }, refunded] },
    },
    { $set: { "cancellation.closed": { on: closedOn, reason: input.reason, byId: oid(userId), byName: user.name ?? "", at: new Date(), chargeId: null, chargeNumber, amountMinor: left } } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${e.expenseNumber} was changed a moment ago — check it and try again`);

  try {
    // Spending again, by what the vendor kept. Settled that day — the money left with the purchase's own payment, so
    // the charge never has a line in Banking.
    const charge = await Expense.create({
      organizationId: oid(orgId), expenseNumber: chargeNumber,
      category: cat.category, categoryName: cat.categoryName ?? "", subcategory: cat.subcategory ?? null, subcategoryName: cat.subcategoryName ?? "",
      description: `Cancellation charge: ${e.description ?? ""}`.slice(0, 500), expenseDate: closedOn,
      amountMinor: net, taxPct, taxMinor: left - net, totalMinor: left,
      currency, taxInclusive: taxPct > 0, paymentAccount: "", reference: "",
      submittedById: oid(userId), submittedByName: user.name ?? "",
      status: "approved", approvedById: oid(userId), approvedByName: user.name ?? "", approvedAt: new Date(), paidOn: closedOn,
      projectName: e.projectName ?? "", costCentre: e.costCentre ?? "",
      ...(e.departmentId ? { departmentId: e.departmentId } : {}),
      attachments,
      notes: `What the vendor kept when the purchase on ${e.expenseNumber} was cancelled: ${input.reason}`,
      source: { kind: "cancellation_charge", key: `charge:${String(e._id)}` },
    });
    await Expense.updateOne({ _id: e._id }, { $set: { "cancellation.closed.chargeId": charge._id } });
  } catch (err) {
    await Expense.updateOne({ _id: e._id }, { $set: { "cancellation.closed": null } });
    if ((err as { code?: number }).code === 11000) throw new AppError("CONFLICT", `${chargeNumber} exists already — ${e.expenseNumber} was closed before; check it`);
    throw err;
  }
  tellHrmsPurchaseState(orgId, e._id);
  return getExpense(orgId, id, everything);
}

/** A closing taken back: its charge goes, and what the vendor kept is owed back again. */
export async function reopenRefund(orgId: string, id: string): Promise<ExpenseDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Expense not found");
  const e = await Expense.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<any>();
  if (!e) throw new AppError("NOT_FOUND", "Expense not found");
  if (!isCancelledPurchase(e) || !isClosedWithDeduction(e)) throw new AppError("CONFLICT", `${e.expenseNumber} is not closed with a deduction`);
  const claimed = await Expense.updateOne({ _id: e._id, "cancellation.closed": { $ne: null } }, { $set: { "cancellation.closed": null } });
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${e.expenseNumber} was changed a moment ago — check it and try again`);
  await Expense.deleteOne({ organizationId: oid(orgId), "source.kind": "cancellation_charge", "source.key": `charge:${String(e._id)}` });
  tellHrmsPurchaseState(orgId, e._id);
  return getExpense(orgId, id, everything);
}

// ── Reading refund vouchers ──────────────────────────────────────────────────────────────────────────

type LineView = { _id: Types.ObjectId; accountId: Types.ObjectId; accountName: string; amountMinor: number; isReconciled?: boolean; statementDate?: Date | null };

function toDTO(doc: RefundVoucherDoc, line: LineView | undefined): RefundVoucherDTO {
  const d = doc as unknown as Record<string, any>;
  return {
    id: String(doc._id),
    voucherNumber: d.voucherNumber,
    status: d.status,
    expenseId: String(d.expenseId),
    expenseNumber: d.expenseNumber,
    payerName: d.payerName,
    receivedOn: dateOnly(d.receivedOn),
    paymentMethod: d.paymentMethod,
    bankAccountId: String(d.bankAccountId),
    bankAccountName: d.bankAccountName ?? "",
    reference: d.reference ?? "",
    currency: d.currency,
    amountMinor: Number(d.amountMinor) || 0,
    attachments: (d.attachments ?? []).map((a: any) => ({
      name: a.name, url: a.url, ...(a.key ? { key: a.key } : {}), ...(a.size ? { size: a.size } : {}), ...(a.mimeType ? { mimeType: a.mimeType } : {}),
    })),
    notes: d.notes ?? "",
    ...(line ? {
      bankLine: {
        id: String(line._id), accountId: String(line.accountId), accountName: line.accountName ?? "", amountMinor: Number(line.amountMinor) || 0,
        reconciled: Boolean(line.isReconciled), ...(line.statementDate ? { statementDate: dateOnly(line.statementDate) } : {}),
      },
    } : {}),
    ...(d.status === "voided" ? { voided: { at: d.voidedAt ? new Date(d.voidedAt).toISOString() : "", byName: d.voidedByName ?? "", reason: d.voidReason ?? "" } } : {}),
    createdByName: d.createdByName ?? "",
    createdAt: doc.createdAt.toISOString(),
  };
}

async function linesOf(orgId: string, docs: RefundVoucherDoc[]): Promise<Map<string, LineView>> {
  const ids = docs.map((d) => (d as any).bankTransactionId).filter(Boolean);
  if (!ids.length) return new Map();
  const lines = await BankTransaction.find({ _id: { $in: ids }, organizationId: oid(orgId) })
    .select("accountId accountName amountMinor isReconciled statementDate").lean<LineView[]>();
  return new Map(lines.map((l) => [String(l._id), l]));
}

const SORT = { number: "voucherNumber", date: "receivedOn", payer: "payerName", amount: "amountMinor", createdAt: "createdAt" } as const;

function listFilter(orgId: string, query: RefundVoucherQuery): Record<string, unknown> {
  const and: Record<string, unknown>[] = [];
  const or = searchOr(query.q, ["voucherNumber", "payerName", "reference", "expenseNumber"]);
  if (or) and.push({ $or: or });
  if (query.status) and.push({ status: query.status });
  if (query.paymentMethod) and.push({ paymentMethod: query.paymentMethod });
  if (query.bankAccountId) and.push({ bankAccountId: oid(query.bankAccountId) });
  if (query.expenseId) and.push({ expenseId: oid(query.expenseId) });
  if (query.dateFrom) and.push({ receivedOn: { $gte: new Date(query.dateFrom) } });
  if (query.dateTo) and.push({ receivedOn: throughDay(query.dateTo) });
  return { organizationId: oid(orgId), ...(and.length ? { $and: and } : {}) };
}

export async function listRefundVouchers(orgId: string, query: RefundVoucherQuery): Promise<Paginated<RefundVoucherDTO>> {
  const filter = listFilter(orgId, query);
  const sort = buildSort(SORT, query.sort, query.dir, { receivedOn: -1, createdAt: -1 });
  const [rows, total] = await Promise.all([
    RefundVoucherModel.find(filter).sort(sort).skip(skipFor(query.page, query.pageSize)).limit(query.pageSize).lean<RefundVoucherDoc[]>(),
    RefundVoucherModel.countDocuments(filter),
  ]);
  const lines = await linesOf(orgId, rows);
  return { data: rows.map((r) => toDTO(r, lines.get(String((r as any).bankTransactionId ?? "")))), meta: pageMeta(total, query.page, query.pageSize) };
}

/** The cards: the refund vouchers the filters match, and — whatever the filters — what vendors still owe back. */
export async function refundSummary(orgId: string, query: RefundVoucherQuery): Promise<RefundSummary> {
  const filter = RefundVoucherModel.find().cast(RefundVoucherModel, listFilter(orgId, query));
  const [groups, due] = await Promise.all([
    RefundVoucherModel.aggregate<{ _id: { currency: string; status: string }; count: number; totalMinor: number }>([
      { $match: filter },
      { $group: { _id: { currency: "$currency", status: "$status" }, count: { $sum: 1 }, totalMinor: { $sum: "$amountMinor" } } },
    ]),
    // Still expected: not what a vendor kept on one closed with a deduction.
    Expense.aggregate<{ _id: string; count: number; leftMinor: number }>([
      { $match: { organizationId: oid(orgId), cancellation: { $ne: null }, "cancellation.closed": null } },
      { $project: { currency: 1, left: { $subtract: ["$cancellation.refundableMinor", { $ifNull: ["$refundedMinor", 0] }] } } },
      { $match: { left: { $gt: 0 } } },
      { $group: { _id: "$currency", count: { $sum: 1 }, leftMinor: { $sum: "$left" } } },
    ]),
  ]);
  const deducted = await Expense.aggregate<{ _id: string; count: number; deductedMinor: number }>([
    { $match: { organizationId: oid(orgId), "cancellation.closed": { $ne: null } } },
    { $group: { _id: "$currency", count: { $sum: 1 }, deductedMinor: { $sum: "$cancellation.closed.amountMinor" } } },
  ]);
  const standing = groups.filter((g) => g._id.status !== "voided");
  return {
    count: standing.reduce((n, g) => n + g.count, 0),
    voided: groups.filter((g) => g._id.status === "voided").reduce((n, g) => n + g.count, 0),
    byCurrency: standing.map((g) => ({ currency: g._id.currency || "AED", count: g.count, totalMinor: g.totalMinor })).sort((a, b) => b.totalMinor - a.totalMinor),
    due: due.map((d) => ({ currency: d._id || "AED", count: d.count, leftMinor: d.leftMinor })).sort((a, b) => b.leftMinor - a.leftMinor),
    deducted: deducted.map((d) => ({ currency: d._id || "AED", count: d.count, deductedMinor: d.deductedMinor })).sort((a, b) => b.deductedMinor - a.deductedMinor),
  };
}

export async function getRefundVoucher(orgId: string, id: string): Promise<RefundVoucherDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Refund voucher not found");
  const doc = await RefundVoucherModel.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<RefundVoucherDoc>();
  if (!doc) throw new AppError("NOT_FOUND", "Refund voucher not found");
  const lines = await linesOf(orgId, [doc]);
  return toDTO(doc, lines.get(String((doc as any).bankTransactionId ?? "")));
}

// ── Recording money back ─────────────────────────────────────────────────────────────────────────────

async function writeLine(orgId: string, v: Record<string, any>): Promise<Types.ObjectId> {
  const tx = await BankTransaction.create({
    organizationId: oid(orgId), accountId: v.bankAccountId, accountName: v.bankAccountName, currency: v.currency,
    date: v.receivedOn, description: `${v.voucherNumber} · Refund from ${v.payerName} · ${v.expenseNumber}`.slice(0, 300),
    reference: String(v.reference || v.voucherNumber).slice(0, 200),
    amountMinor: v.amountMinor, type: "credit", runningBalanceMinor: 0, source: "manual", status: "matched",
    // Tied to the expense, as its payment was: the cash reports read it as that expense's money back, never as income.
    matches: [{ type: "expense", referenceId: String(v.expenseId), referenceNumber: v.expenseNumber, amountMinor: v.amountMinor }],
    notes: `Money back on refund voucher ${v.voucherNumber} — it goes with the voucher`,
  });
  await recalculateRunningBalances(orgId, v.bankAccountId);
  return tx._id as Types.ObjectId;
}

async function removeLine(orgId: string, v: { bankTransactionId?: unknown; bankAccountId: unknown }): Promise<void> {
  if (!v.bankTransactionId) return;
  await BankTransaction.deleteOne({ _id: v.bankTransactionId, organizationId: oid(orgId) });
  await recalculateRunningBalances(orgId, v.bankAccountId as Types.ObjectId);
}

export async function createRefundVoucher(orgId: string, userId: string, input: CreateRefundVoucherInput): Promise<RefundVoucherDTO> {
  const user = await User.findOne({ _id: userId, "memberships.organizationId": orgId }).select("name").lean<{ name?: string }>();
  if (!user) throw new AppError("NOT_FOUND", "User not found");
  const e = await Expense.findOne({ _id: oid(input.expenseId), organizationId: oid(orgId) }).lean<any>();
  if (!e) throw new AppError("NOT_FOUND", "Expense not found");
  if (!isCancelledPurchase(e)) throw new AppError("CONFLICT", `${e.expenseNumber} is not a cancelled purchase — cancel the purchase first, then record its refund`);
  if (isClosedWithDeduction(e)) throw new AppError("CONFLICT", `${e.expenseNumber} was closed with the vendor's deduction — reopen it to record more money back`);

  const receivedOn = new Date(input.receivedOn);
  if (Number.isNaN(receivedOn.getTime())) throw new AppError("VALIDATION_ERROR", "Pick the day it came back");
  if (input.receivedOn > tomorrow()) throw new AppError("VALIDATION_ERROR", "The refund date is in the future");
  if (input.receivedOn < dateOnly(e.paidOn)) {
    // One cancelled while part paid was settled by its cancellation: that day is the earliest its refund can be.
    const how = (Number(e.cancellation.unpaidMinor) || 0) > 0 ? "cancelled" : "paid";
    throw new AppError("VALIDATION_ERROR", `${e.expenseNumber} was ${how} on ${dateOnly(e.paidOn)} — its refund can't have come before that`);
  }
  requireReference(input.paymentMethod, input.reference);

  const currency = String(e.currency || "AED");
  const refundable = Number(e.cancellation.refundableMinor) || 0;
  const left = Math.max(0, refundable - (Number(e.refundedMinor) || 0));
  if (left <= 0) throw new AppError("CONFLICT", `${e.expenseNumber} has had all its money back already`);
  if (input.amountMinor > left) {
    throw new AppError("VALIDATION_ERROR", `${formatMoney(left, currency)} is still owed back on ${e.expenseNumber} — ${formatMoney(input.amountMinor, currency)} is more than that`);
  }

  // The account: the one picked, else the method's (Settings → Where payments go). Open, this organization's, in the expense's currency.
  const accountId = input.bankAccountId ?? (await paymentAccountsOf(orgId))[input.paymentMethod] ?? "";
  if (!accountId || !Types.ObjectId.isValid(accountId)) throw new AppError("VALIDATION_ERROR", "Pick the account it came into");
  const account = await BankAccount.findOne({ _id: oid(accountId), organizationId: oid(orgId) }).select("accountName currency isActive").lean<any>();
  if (!account) throw new AppError("VALIDATION_ERROR", "That bank account is not one of this organization's");
  if (account.isActive === false) throw new AppError("VALIDATION_ERROR", `${account.accountName} is closed`);
  if (String(account.currency || "AED") !== currency) {
    throw new AppError("CONFLICT", `${e.expenseNumber} is in ${currency}, ${account.accountName} in ${account.currency} — record it in an account in ${currency}`);
  }

  const attachments = await resolveAttachments(orgId, input.attachments ?? [], []);
  const voucherNumber = await nextNumber(orgId, "refund_voucher", "RV-");
  const doc = await RefundVoucherModel.create({
    organizationId: oid(orgId), voucherNumber, status: "received", expenseId: e._id, expenseNumber: e.expenseNumber,
    payerName: input.payerName, receivedOn, paymentMethod: input.paymentMethod, bankAccountId: account._id, bankAccountName: account.accountName,
    reference: input.reference ?? "", currency, amountMinor: input.amountMinor, attachments, notes: input.notes ?? "",
    createdById: oid(userId), createdByName: user.name ?? "",
  });

  // The expense first — it refuses more than is owed, whatever somebody else recorded in the same moment — then the
  // line. Nothing here is one transaction, so what was done is undone if a later step fails.
  const entry = {
    voucherId: doc._id, voucherNumber, amountMinor: input.amountMinor, receivedOn, paymentMethod: input.paymentMethod,
    accountName: account.accountName, reference: input.reference ?? "",
  };
  const applied = await Expense.updateOne(
    {
      _id: e._id, organizationId: oid(orgId), cancellation: { $ne: null }, "cancellation.closed": null,
      $expr: { $lte: [{ $add: [{ $ifNull: ["$refundedMinor", 0] }, input.amountMinor] }, "$cancellation.refundableMinor"] },
    },
    { $inc: { refundedMinor: input.amountMinor }, $push: { refunds: entry } },
  );
  if (!applied.modifiedCount) {
    await RefundVoucherModel.deleteOne({ _id: doc._id });
    throw new AppError("CONFLICT", `${e.expenseNumber} was changed a moment ago — check it and record the refund again`);
  }
  try {
    const lineId = await writeLine(orgId, doc.toObject() as Record<string, any>);
    await RefundVoucherModel.updateOne({ _id: doc._id }, { $set: { bankTransactionId: lineId } });
  } catch (err) {
    await Expense.updateOne({ _id: e._id }, { $inc: { refundedMinor: -input.amountMinor }, $pull: { refunds: { voucherId: doc._id } } });
    await RefundVoucherModel.deleteOne({ _id: doc._id });
    throw err;
  }
  tellHrmsPurchaseState(orgId, e._id);
  return getRefundVoucher(orgId, String(doc._id));
}

// ── Voiding one ──────────────────────────────────────────────────────────────────────────────────────

export async function voidRefundVoucher(orgId: string, id: string, input: VoidRefundVoucherInput, userId: string): Promise<RefundVoucherDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Refund voucher not found");
  const doc = await RefundVoucherModel.findOne({ _id: oid(id), organizationId: oid(orgId) });
  if (!doc) throw new AppError("NOT_FOUND", "Refund voucher not found");
  if (doc.status === "voided") throw new AppError("CONFLICT", `${doc.voucherNumber} is voided already`);
  const v = doc as unknown as Record<string, any>;
  // Not while its purchase is closed with a deduction: what the vendor kept was worked out with this refund in it.
  const closedOver = (number: string) => new AppError("CONFLICT", `${number} was closed with the vendor's deduction — reopen it before voiding ${doc.voucherNumber}`);
  const purchase = await Expense.findOne({ _id: v.expenseId, organizationId: oid(orgId) }).select("expenseNumber cancellation").lean<any>();
  if (purchase && isClosedWithDeduction(purchase)) throw closedOver(purchase.expenseNumber);
  // Not once a bank statement was reconciled against its line (a petty cash tin's count can be redone).
  await assertDebitMovable(orgId, v.bankTransactionId);
  const by = (await User.findById(userId).select("name").lean<{ name?: string }>())?.name ?? "";

  // Marked first, so two people voiding it at once undo it once.
  const claimed = await RefundVoucherModel.updateOne(
    { _id: doc._id, status: "received" },
    { $set: { status: "voided", voidedAt: new Date(), voidedById: Types.ObjectId.isValid(userId) ? oid(userId) : null, voidedByName: by, voidReason: input.reason } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${doc.voucherNumber} is voided already`);

  // The vendor owes it again — only if the expense still holds this voucher's money.
  const back = await Expense.updateOne(
    { _id: v.expenseId, organizationId: oid(orgId), "refunds.voucherId": doc._id, "cancellation.closed": null },
    { $inc: { refundedMinor: -(Number(v.amountMinor) || 0) }, $pull: { refunds: { voucherId: doc._id } } },
  );
  // Closed in the same moment: the voucher stands after all.
  if (!back.modifiedCount && (await Expense.exists({ _id: v.expenseId, organizationId: oid(orgId), "refunds.voucherId": doc._id }))) {
    await RefundVoucherModel.updateOne({ _id: doc._id }, { $set: { status: "received", voidedAt: null, voidedById: null, voidedByName: "", voidReason: "" } });
    throw closedOver(purchase?.expenseNumber ?? v.expenseNumber);
  }
  await removeLine(orgId, { bankTransactionId: v.bankTransactionId, bankAccountId: v.bankAccountId });
  await RefundVoucherModel.updateOne({ _id: doc._id }, { $set: { bankTransactionId: null } });
  tellHrmsPurchaseState(orgId, v.expenseId);
  return getRefundVoucher(orgId, id);
}

/** The refund voucher behind a line in Banking, for the line's owner (banking/line-owner.ts) — null when none. */
export async function refundVoucherOfLine(orgId: string, lineId: unknown): Promise<{ id: string; voucherNumber: string; paymentMethod: string } | null> {
  const v = await RefundVoucherModel.findOne({ organizationId: oid(orgId), bankTransactionId: oid(lineId) }).select("voucherNumber paymentMethod").lean<any>();
  return v ? { id: String(v._id), voucherNumber: v.voucherNumber, paymentMethod: v.paymentMethod } : null;
}

/** The payment vouchers' own check: none of these expenses is a cancelled purchase (its payment is what is being refunded). */
export async function refuseVoidOverCancelled(orgId: string, expenseIds: unknown[], voucherNumber: string): Promise<void> {
  if (!expenseIds.length) return;
  const hit = await Expense.findOne({ organizationId: oid(orgId), _id: { $in: expenseIds.map(oid) }, cancellation: { $ne: null } }).select("expenseNumber").lean<any>();
  if (hit) {
    throw new AppError("CONFLICT", `${voucherNumber} paid ${hit.expenseNumber}, a cancelled purchase waiting for its refund — undo the cancellation on ${hit.expenseNumber} before voiding the voucher`);
  }
}
