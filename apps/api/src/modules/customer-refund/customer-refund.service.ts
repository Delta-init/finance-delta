import { Types } from "mongoose";
import type {
  ApproveCustomerRefundInput, CancelEnrolmentInput, CloseWithFeeInput, CreateCustomerRefundInput, CustomerRefund as CustomerRefundDTO,
  CustomerRefundQuery, CustomerRefundSummary, Invoice as InvoiceDTO, InvoiceCancellation, Paginated, ReasonedCustomerRefundInput,
} from "@delta/shared";
import { formatMoney } from "@delta/shared";
import { AppError } from "../../lib/http";
import { throughDay } from "../../lib/day-range";
import { buildSort, pageMeta, searchOr, skipFor } from "../../lib/paginate";
import { BankAccount } from "../banking/bank-account.model";
import { BankTransaction } from "../banking/bank-transaction.model";
import { recalculateRunningBalances } from "../banking/banking.service";
import { assertDebitMovable } from "../banking/money-out";
import { CreditNote } from "../credit-note/credit-note.model";
import { resolveAttachments } from "../expense/expense.service";
import { Invoice } from "../invoice/invoice.model";
import { paymentAccountsOf } from "../invoice/payment-bank";
import { requireReference } from "../invoice/payment-reference";
import { nextNumber } from "../sequence/sequence.service";
import { User } from "../user/user.model";
import { CustomerRefundModel, type CustomerRefundDoc } from "./customer-refund.model";

/*
 * An invoice cancelled after money was paid on it, and that money going back to the customer (the user, 2026-12-17:
 * "income returning system … same as the expense refund style"). The income side of refund-voucher.service.ts.
 *
 *   Cancel enrolment — on an invoice with money paid on it. Nothing about the payments changes: they stand, with their
 *   receipts, tax invoices and lines in Banking, because the money did come in. What changes is income: a credit note
 *   for the invoice, issued on the day of the cancellation, takes it out of income and output VAT from that day —
 *   never out of a month already counted. The same note settles what was still unpaid, so the customer no longer owes
 *   it; what they paid is owed back. A pro-forma's note carries only the VAT its payments' tax invoices charged.
 *
 *   Customer refund voucher (CRV-) — money going back: raised by somebody who records payments, then approved by
 *   somebody else before anything leaves. Approved, it is one line out of a Banking account, matched to the invoice,
 *   so the Financial position reads it as money back to a customer and the account reconciles as for any line.
 *   Part of what is owed, or all of it; several over time; never more than is owed, counting those waiting.
 *
 *   None is edited. One waiting is rejected; one paid is voided, with a reason — its line leaves the account and the
 *   customer is owed it again (not once a bank statement was reconciled against the line). A cancellation is undone
 *   while no voucher stands on it — its credit note goes, and the invoice reads as it did.
 *
 *   Close, keep a fee — the academy keeps what is still owed back (a cancellation or admin fee) and has told the
 *   customer in writing. It is income again on that day: a credit note the other way ("<its note>-F", negative),
 *   which the Profit & Loss shows as "Cancellation fees kept". Reopened, the fee goes and the money is owed again.
 *
 *   Nothing on a cancelled invoice opens more of a course in the LMS (invoice.service: syncLmsAccess), and it takes no
 *   new payment, edit or void until the cancellation is undone.
 */

const oid = (v: unknown) => new Types.ObjectId(String(v));
const dateOnly = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const everything = { all: true } as const;
const num = (v: unknown) => Number(v) || 0;

async function userName(orgId: string, userId: string): Promise<string> {
  const user = await User.findOne({ _id: userId, "memberships.organizationId": orgId }).select("name").lean<{ name?: string }>();
  if (!user) throw new AppError("NOT_FOUND", "User not found");
  return user.name ?? "";
}

async function invoiceOf(orgId: string, id: string): Promise<any> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Invoice not found");
  const inv = await Invoice.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<any>();
  if (!inv) throw new AppError("NOT_FOUND", "Invoice not found");
  return inv;
}

async function invoiceDTO(orgId: string, id: string): Promise<InvoiceDTO> {
  const { getInvoice } = await import("../invoice/invoice.service");
  return getInvoice(orgId, id, everything as never);
}

/** Money received on it, in its own currency: its payments (credit applied is not money, and is not paid back). */
function receivedOn(inv: any): { paid: number; lastDay: string } {
  const payments = (inv.payments ?? []) as { amountMinor?: number; paidOn?: Date }[];
  return {
    paid: payments.reduce((n, p) => n + num(p.amountMinor), 0),
    lastDay: payments.map((p) => dateOnly(p.paidOn)).filter(Boolean).sort().pop() ?? "",
  };
}

/** The refund card on an invoice, as the invoice's own DTO carries it (invoice.service: toDTO). */
export function cancellationView(doc: unknown): InvoiceCancellation | null {
  const d = doc as Record<string, any>;
  const c = d?.cancellation;
  if (!c) return null;
  const refundable = num(c.refundableMinor);
  const refunded = num(d.refundedMinor);
  const held = num(d.refundHeldMinor);
  const closed = c.closed ?? null;
  const status = closed ? "closed_with_fee" : refunded >= refundable ? "fully_refunded" : refunded > 0 ? "partially_refunded" : "refund_due";
  return {
    status,
    cancelledOn: dateOnly(c.cancelledOn),
    reason: c.reason ?? "",
    byName: c.byName ?? "",
    creditNote: c.creditNoteId ? { id: String(c.creditNoteId), number: c.creditNoteNumber ?? "" } : null,
    refundableMinor: refundable,
    unpaidMinor: num(c.unpaidMinor),
    refundedMinor: refunded,
    pendingMinor: Math.max(0, held - refunded),
    leftMinor: closed ? 0 : Math.max(0, refundable - held),
    closed: closed ? {
      on: dateOnly(closed.on), reason: closed.reason ?? "", byName: closed.byName ?? "", feeMinor: num(closed.amountMinor),
      feeNote: closed.feeNoteId ? { id: String(closed.feeNoteId), number: closed.feeNoteNumber ?? "" } : null,
    } : null,
  };
}

/** The refusal for anything that would change a cancelled invoice's money from elsewhere. */
export function refuseIfCancelled(doc: unknown, doing: string): void {
  const d = doc as Record<string, any>;
  if (d?.cancellation) {
    throw new AppError("CONFLICT", `${d.invoiceNumber ?? "This invoice"} was cancelled on ${dateOnly(d.cancellation.cancelledOn)} — undo the cancellation on its refund card before ${doing}`);
  }
}

/**
 * The student's LMS courses from the invoice close with its cancellation and open again with its undo (2026-12-25) —
 * not with "close, keep a fee" or its reopening: the invoice stays cancelled through both. Queued on the invoice's
 * LMS row and sent by the LMS worker (jobs/lms-provision.worker: drainLmsCancellations), which retries until the LMS
 * answers; a row not in the LMS yet carries it there. Never fails the cancellation: caught and logged. No row, no
 * LMS enrolment: nothing to do.
 */
async function queueLmsCancellation(invoiceId: unknown, cancelled: boolean): Promise<void> {
  try {
    const { LmsProvision } = await import("../integrations/lms-provision.model");
    const queued = await LmsProvision.updateOne(
      { invoiceId: oid(invoiceId) },
      { $set: { "cancellation.pending": cancelled, "cancellation.attempts": 0, "cancellation.nextAttemptAt": new Date() }, $unset: { "cancellation.lastError": 1 } },
    );
    if (!queued.matchedCount) return;
    // Now rather than on the next tick; the timer retries if it cannot.
    const { kickLmsProvisioning } = await import("../../jobs/lms-provision.worker");
    kickLmsProvisioning();
  } catch (err) {
    const { logger } = await import("../../lib/logger");
    logger.error({ err, invoiceId: String(invoiceId), cancelled }, "Could not queue an LMS enrolment cancellation");
  }
}

// ── Cancelling a paid invoice ──────────────────────────────────────────────────────────────────────

export async function cancelEnrolment(orgId: string, id: string, input: CancelEnrolmentInput, userId: string): Promise<InvoiceDTO> {
  const inv = await invoiceOf(orgId, id);
  if (inv.cancellation) throw new AppError("CONFLICT", `${inv.invoiceNumber} is cancelled already`);
  if (inv.status === "void") throw new AppError("CONFLICT", `${inv.invoiceNumber} is void — nothing on it counts`);
  if (inv.status === "draft") throw new AppError("CONFLICT", `${inv.invoiceNumber} is a draft — delete it instead`);
  if (inv.approval?.state === "pending") throw new AppError("CONFLICT", `${inv.invoiceNumber} is with an approver — wait for it to come back`);
  const { paid, lastDay } = receivedOn(inv);
  if (paid <= 0) throw new AppError("CONFLICT", `Nothing was paid on ${inv.invoiceNumber} — void it instead: no money has to go back`);

  const cancelledOn = new Date(input.cancelledOn);
  if (Number.isNaN(cancelledOn.getTime())) throw new AppError("VALIDATION_ERROR", "Pick the day it was cancelled");
  if (input.cancelledOn > tomorrow()) throw new AppError("VALIDATION_ERROR", "The cancellation date is in the future");
  if (lastDay && input.cancelledOn < lastDay) {
    throw new AppError("VALIDATION_ERROR", `${inv.invoiceNumber} was last paid on ${lastDay} — it can't have been cancelled before that`);
  }
  const by = await userName(orgId, userId);

  const balance = Math.max(0, num(inv.balanceMinor));
  const settled = num(inv.amountPaidMinor);
  const total = num(inv.totalMinor);
  // VAT the note takes back: a pro-forma's is what its payments' tax invoices charged; any other's, the invoice's.
  const taxCharged = inv.proforma
    ? ((inv.payments ?? []) as any[]).reduce((n, p) => n + num(p.taxInvoice?.taxMinor), 0)
    : num(inv.taxTotalMinor);
  const noteTotal = total - num(inv.taxTotalMinor) + taxCharged;
  const creditNoteNumber = await nextNumber(orgId, "credit-note", "CN");

  // Marked first, so two people cancelling it at once cancel it once — and only on the money that was read: a payment
  // recorded in the same moment finds it cancelled, or this finds it changed.
  const claimed = await Invoice.updateOne(
    { _id: inv._id, organizationId: oid(orgId), cancellation: null, status: inv.status, balanceMinor: inv.balanceMinor ?? 0, amountPaidMinor: inv.amountPaidMinor ?? 0 },
    {
      $set: {
        cancellation: {
          cancelledOn, reason: input.reason, byId: oid(userId), byName: by, at: new Date(), creditNoteId: null, creditNoteNumber,
          refundableMinor: paid, unpaidMinor: balance,
          prev: { status: inv.status, balanceMinor: inv.balanceMinor ?? 0, amountPaidMinor: inv.amountPaidMinor ?? 0 },
          closed: null,
        },
        refundHeldMinor: 0, refundedMinor: 0,
        // What was still owed is settled by the note: nobody chases it, and nothing reads the invoice as unpaid.
        balanceMinor: 0, amountPaidMinor: settled + balance, ...(balance > 0 ? { status: "paid" } : {}),
      },
      $inc: { __v: 1 },
    },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${inv.invoiceNumber} was changed a moment ago — check it and try again`);

  try {
    const note = await CreditNote.create({
      organizationId: oid(orgId), creditNoteNumber, invoiceId: inv._id, invoiceNumber: inv.invoiceNumber,
      customerId: inv.customerId, customerName: inv.customerName,
      reason: `Cancelled: ${input.reason}`.slice(0, 500), status: "issued", issuedAt: cancelledOn,
      lineItems: ((inv.lineItems ?? []) as any[]).map((l) => ({
        description: l.description, quantity: num(l.quantity) || 1, unitPriceMinor: num(l.unitPriceMinor), discountPct: num(l.discountPct),
        taxPct: inv.proforma ? 0 : ((l.taxes ?? []) as any[]).reduce((n, t) => n + num(t.rate), 0), lineTotalMinor: num(l.lineTotalMinor),
      })),
      subtotalMinor: num(inv.subtotalMinor), discountTotalMinor: num(inv.discountTotalMinor), taxTotalMinor: taxCharged, totalMinor: noteTotal,
      amountAppliedMinor: balance, applications: balance > 0 ? [{ invoiceId: inv._id, amountMinor: balance, appliedAt: new Date() }] : [],
      currency: inv.currency ?? "AED", source: { kind: "cancellation", invoiceId: inv._id },
    });
    await Invoice.updateOne({ _id: inv._id }, { $set: { "cancellation.creditNoteId": note._id } });
  } catch (err) {
    await Invoice.updateOne(
      { _id: inv._id },
      { $set: { cancellation: null, balanceMinor: inv.balanceMinor ?? 0, amountPaidMinor: inv.amountPaidMinor ?? 0, status: inv.status }, $inc: { __v: 1 } },
    );
    if ((err as { code?: number }).code === 11000) throw new AppError("CONFLICT", `${creditNoteNumber} exists already — try again`);
    throw err;
  }
  void queueLmsCancellation(inv._id, true);
  return invoiceDTO(orgId, id);
}

/** A cancellation taken back — only while no refund voucher stands on it. Its credit note goes; the invoice reads as it did. */
export async function undoCancellation(orgId: string, id: string): Promise<InvoiceDTO> {
  const inv = await invoiceOf(orgId, id);
  const c = inv.cancellation;
  if (!c) throw new AppError("CONFLICT", `${inv.invoiceNumber} is not cancelled`);
  if (c.closed) throw new AppError("CONFLICT", `${inv.invoiceNumber} was closed with a fee kept — reopen it first`);
  const standing = await CustomerRefundModel.find({ organizationId: oid(orgId), invoiceId: inv._id, status: { $in: ["pending", "paid"] } }).select("voucherNumber").lean<any[]>();
  if (standing.length || num(inv.refundHeldMinor) > 0) {
    const numbers = standing.map((v) => v.voucherNumber).join(", ");
    throw new AppError("CONFLICT", `${inv.invoiceNumber} has money going back on ${numbers || "a refund voucher"} — reject or void ${standing.length === 1 ? "it" : "them"} first`);
  }
  const prev = c.prev ?? {};
  const claimed = await Invoice.updateOne(
    { _id: inv._id, cancellation: { $ne: null }, "cancellation.closed": null, refundHeldMinor: { $in: [0, null] } },
    {
      $set: {
        cancellation: null, refundHeldMinor: 0, refundedMinor: 0,
        balanceMinor: prev.balanceMinor ?? num(inv.totalMinor) - num(inv.amountPaidMinor), amountPaidMinor: prev.amountPaidMinor ?? inv.amountPaidMinor, status: prev.status ?? inv.status,
      },
      $inc: { __v: 1 },
    },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${inv.invoiceNumber} was changed a moment ago — check it and try again`);
  await CreditNote.deleteOne({ organizationId: oid(orgId), "source.kind": "cancellation", "source.invoiceId": inv._id });
  void queueLmsCancellation(inv._id, false);
  return invoiceDTO(orgId, id);
}

// ── Closing with a fee kept ──────────────────────────────────────────────────────────────────────────

export async function closeWithFee(orgId: string, id: string, input: CloseWithFeeInput, userId: string): Promise<InvoiceDTO> {
  const inv = await invoiceOf(orgId, id);
  const c = inv.cancellation;
  if (!c) throw new AppError("CONFLICT", `${inv.invoiceNumber} is not cancelled`);
  if (c.closed) throw new AppError("CONFLICT", `${inv.invoiceNumber} is closed with a fee already`);
  const held = num(inv.refundHeldMinor), refunded = num(inv.refundedMinor);
  if (held > refunded) {
    const waiting = await CustomerRefundModel.find({ organizationId: oid(orgId), invoiceId: inv._id, status: "pending" }).select("voucherNumber").lean<any[]>();
    throw new AppError("CONFLICT", `${waiting.map((v) => v.voucherNumber).join(", ") || "A refund voucher"} is waiting for approval on ${inv.invoiceNumber} — approve or reject it first`);
  }
  const fee = num(c.refundableMinor) - refunded;
  if (fee <= 0) throw new AppError("CONFLICT", `Everything paid on ${inv.invoiceNumber} has gone back — there is no fee to keep`);

  const closedOn = new Date(input.closedOn);
  if (Number.isNaN(closedOn.getTime())) throw new AppError("VALIDATION_ERROR", "Pick the day the fee was confirmed");
  if (input.closedOn > tomorrow()) throw new AppError("VALIDATION_ERROR", "That day is in the future");
  const cancelledDay = dateOnly(c.cancelledOn);
  if (input.closedOn < cancelledDay) throw new AppError("VALIDATION_ERROR", `${inv.invoiceNumber} was cancelled on ${cancelledDay} — the fee can't have been kept before that`);
  const lastPaid = dateOnly((await CustomerRefundModel.findOne({ organizationId: oid(orgId), invoiceId: inv._id, status: "paid" }).sort({ paidOn: -1 }).select("paidOn").lean<any>())?.paidOn);
  if (lastPaid && input.closedOn < lastPaid) throw new AppError("VALIDATION_ERROR", `Money went back on ${inv.invoiceNumber} on ${lastPaid} — close it on that day or after`);
  const by = await userName(orgId, userId);
  const attachments = await resolveAttachments(orgId, input.attachments, []);

  // The fee carries VAT as the income it puts back did: the cancellation note's share.
  const note = c.creditNoteId ? await CreditNote.findById(c.creditNoteId).select("taxTotalMinor totalMinor").lean<any>() : null;
  const share = note && num(note.totalMinor) > 0 ? num(note.taxTotalMinor) / num(note.totalMinor) : 0;
  const feeTax = Math.round(fee * share);
  const feeNet = fee - feeTax;
  const feeNoteNumber = `${c.creditNoteNumber || inv.invoiceNumber}-F`;

  // Marked first, so it is closed once — and on exactly what had gone back when it was read.
  const claimed = await Invoice.updateOne(
    { _id: inv._id, organizationId: oid(orgId), cancellation: { $ne: null }, "cancellation.closed": null, refundHeldMinor: held, refundedMinor: refunded },
    { $set: { "cancellation.closed": { on: closedOn, reason: input.reason, byId: oid(userId), byName: by, at: new Date(), amountMinor: fee, feeNoteId: null, feeNoteNumber, attachments } } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${inv.invoiceNumber} was changed a moment ago — check it and try again`);

  try {
    // Income again, by what was kept: a credit note the other way, on the day it was closed. No money moves.
    const feeNote = await CreditNote.create({
      organizationId: oid(orgId), creditNoteNumber: feeNoteNumber, invoiceId: inv._id, invoiceNumber: inv.invoiceNumber,
      customerId: inv.customerId, customerName: inv.customerName,
      reason: `Cancellation fee kept: ${input.reason}`.slice(0, 500), status: "issued", issuedAt: closedOn,
      lineItems: [{
        description: `Cancellation fee kept on ${inv.invoiceNumber}`, quantity: 1, unitPriceMinor: -feeNet, discountPct: 0,
        taxPct: feeNet ? Math.round((feeTax / feeNet) * 10_000) / 100 : 0, lineTotalMinor: -fee,
      }],
      subtotalMinor: -feeNet, discountTotalMinor: 0, taxTotalMinor: -feeTax, totalMinor: -fee, amountAppliedMinor: 0,
      currency: inv.currency ?? "AED", source: { kind: "cancellation_fee", invoiceId: inv._id },
    });
    await Invoice.updateOne({ _id: inv._id }, { $set: { "cancellation.closed.feeNoteId": feeNote._id } });
  } catch (err) {
    await Invoice.updateOne({ _id: inv._id }, { $set: { "cancellation.closed": null } });
    if ((err as { code?: number }).code === 11000) throw new AppError("CONFLICT", `${feeNoteNumber} exists already — ${inv.invoiceNumber} was closed before; check it`);
    throw err;
  }
  return invoiceDTO(orgId, id);
}

/** A closing taken back: the fee goes, and what was kept is owed back again. */
export async function reopenRefund(orgId: string, id: string): Promise<InvoiceDTO> {
  const inv = await invoiceOf(orgId, id);
  if (!inv.cancellation?.closed) throw new AppError("CONFLICT", `${inv.invoiceNumber} is not closed with a fee`);
  const claimed = await Invoice.updateOne({ _id: inv._id, "cancellation.closed": { $ne: null } }, { $set: { "cancellation.closed": null } });
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${inv.invoiceNumber} was changed a moment ago — check it and try again`);
  await CreditNote.deleteOne({ organizationId: oid(orgId), "source.kind": "cancellation_fee", "source.invoiceId": inv._id });
  return invoiceDTO(orgId, id);
}

// ── Reading vouchers ─────────────────────────────────────────────────────────────────────────────────

type LineView = { _id: Types.ObjectId; accountId: Types.ObjectId; accountName: string; amountMinor: number; isReconciled?: boolean; statementDate?: Date | null };
const byView = (b: any) => ({ at: b?.at ? new Date(b.at).toISOString() : "", byName: b?.byName ?? "" });

function toDTO(doc: CustomerRefundDoc, line: LineView | undefined): CustomerRefundDTO {
  const d = doc as unknown as Record<string, any>;
  return {
    id: String(doc._id),
    voucherNumber: d.voucherNumber,
    status: d.status,
    invoiceId: String(d.invoiceId),
    invoiceNumber: d.invoiceNumber,
    customerName: d.customerName ?? "",
    payeeName: d.payeeName,
    paidOn: dateOnly(d.paidOn),
    paymentMethod: d.paymentMethod,
    bankAccountId: String(d.bankAccountId),
    bankAccountName: d.bankAccountName ?? "",
    reference: d.reference ?? "",
    currency: d.currency,
    amountMinor: num(d.amountMinor),
    attachments: (d.attachments ?? []).map((a: any) => ({
      name: a.name, url: a.url, ...(a.key ? { key: a.key } : {}), ...(a.size ? { size: a.size } : {}), ...(a.mimeType ? { mimeType: a.mimeType } : {}),
    })),
    notes: d.notes ?? "",
    ...(line ? {
      bankLine: {
        id: String(line._id), accountId: String(line.accountId), accountName: line.accountName ?? "", amountMinor: num(line.amountMinor),
        reconciled: Boolean(line.isReconciled), ...(line.statementDate ? { statementDate: dateOnly(line.statementDate) } : {}),
      },
    } : {}),
    requestedByName: d.requestedByName ?? "",
    requestedById: String(d.requestedById),
    ...(d.approved ? { approved: byView(d.approved) } : {}),
    ...(d.rejected ? { rejected: { ...byView(d.rejected), reason: d.rejected.reason ?? "" } } : {}),
    ...(d.voided ? { voided: { ...byView(d.voided), reason: d.voided.reason ?? "" } } : {}),
    createdAt: doc.createdAt.toISOString(),
  };
}

async function linesOf(orgId: string, docs: CustomerRefundDoc[]): Promise<Map<string, LineView>> {
  const ids = docs.map((d) => (d as any).bankTransactionId).filter(Boolean);
  if (!ids.length) return new Map();
  const lines = await BankTransaction.find({ _id: { $in: ids }, organizationId: oid(orgId) })
    .select("accountId accountName amountMinor isReconciled statementDate").lean<LineView[]>();
  return new Map(lines.map((l) => [String(l._id), l]));
}

const SORT = { number: "voucherNumber", date: "paidOn", payee: "payeeName", amount: "amountMinor", createdAt: "createdAt" } as const;

function listFilter(orgId: string, query: CustomerRefundQuery): Record<string, unknown> {
  const and: Record<string, unknown>[] = [];
  const or = searchOr(query.q, ["voucherNumber", "payeeName", "customerName", "reference", "invoiceNumber"]);
  if (or) and.push({ $or: or });
  if (query.status) and.push({ status: query.status });
  if (query.paymentMethod) and.push({ paymentMethod: query.paymentMethod });
  if (query.bankAccountId) and.push({ bankAccountId: oid(query.bankAccountId) });
  if (query.invoiceId) and.push({ invoiceId: oid(query.invoiceId) });
  if (query.dateFrom) and.push({ paidOn: { $gte: new Date(query.dateFrom) } });
  if (query.dateTo) and.push({ paidOn: throughDay(query.dateTo) });
  return { organizationId: oid(orgId), ...(and.length ? { $and: and } : {}) };
}

export async function listCustomerRefunds(orgId: string, query: CustomerRefundQuery): Promise<Paginated<CustomerRefundDTO>> {
  const filter = listFilter(orgId, query);
  const sort = buildSort(SORT, query.sort, query.dir, { paidOn: -1, createdAt: -1 });
  const [rows, total] = await Promise.all([
    CustomerRefundModel.find(filter).sort(sort).skip(skipFor(query.page, query.pageSize)).limit(query.pageSize).lean<CustomerRefundDoc[]>(),
    CustomerRefundModel.countDocuments(filter),
  ]);
  const lines = await linesOf(orgId, rows);
  return { data: rows.map((r) => toDTO(r, lines.get(String((r as any).bankTransactionId ?? "")))), meta: pageMeta(total, query.page, query.pageSize) };
}

/** The cards: paid vouchers the filters match; and — whatever the filters — what waits, what is owed, what was kept. */
export async function customerRefundSummary(orgId: string, query: CustomerRefundQuery): Promise<CustomerRefundSummary> {
  const filter = CustomerRefundModel.find().cast(CustomerRefundModel, listFilter(orgId, query));
  const org = oid(orgId);
  const [groups, pending, due, kept] = await Promise.all([
    CustomerRefundModel.aggregate<{ _id: { currency: string; status: string }; count: number; totalMinor: number }>([
      { $match: filter },
      { $group: { _id: { currency: "$currency", status: "$status" }, count: { $sum: 1 }, totalMinor: { $sum: "$amountMinor" } } },
    ]),
    CustomerRefundModel.aggregate<{ _id: string; count: number; totalMinor: number }>([
      { $match: { organizationId: org, status: "pending" } },
      { $group: { _id: "$currency", count: { $sum: 1 }, totalMinor: { $sum: "$amountMinor" } } },
    ]),
    // Still owed: not yet paid back (waiting ones included), and not kept as a fee.
    Invoice.aggregate<{ _id: string; count: number; leftMinor: number }>([
      { $match: { organizationId: org, cancellation: { $ne: null }, "cancellation.closed": null } },
      { $project: { currency: 1, left: { $subtract: ["$cancellation.refundableMinor", { $ifNull: ["$refundedMinor", 0] }] } } },
      { $match: { left: { $gt: 0 } } },
      { $group: { _id: "$currency", count: { $sum: 1 }, leftMinor: { $sum: "$left" } } },
    ]),
    Invoice.aggregate<{ _id: string; count: number; feeMinor: number }>([
      { $match: { organizationId: org, "cancellation.closed": { $ne: null } } },
      { $group: { _id: "$currency", count: { $sum: 1 }, feeMinor: { $sum: "$cancellation.closed.amountMinor" } } },
    ]),
  ]);
  const paid = groups.filter((g) => g._id.status === "paid");
  const cur = (c: string | undefined) => c || "AED";
  return {
    count: paid.reduce((n, g) => n + g.count, 0),
    voided: groups.filter((g) => g._id.status === "voided").reduce((n, g) => n + g.count, 0),
    byCurrency: paid.map((g) => ({ currency: cur(g._id.currency), count: g.count, totalMinor: g.totalMinor })).sort((a, b) => b.totalMinor - a.totalMinor),
    pending: pending.map((g) => ({ currency: cur(g._id), count: g.count, totalMinor: g.totalMinor })).sort((a, b) => b.totalMinor - a.totalMinor),
    due: due.map((d) => ({ currency: cur(d._id), count: d.count, leftMinor: d.leftMinor })).sort((a, b) => b.leftMinor - a.leftMinor),
    feesKept: kept.map((d) => ({ currency: cur(d._id), count: d.count, feeMinor: d.feeMinor })).sort((a, b) => b.feeMinor - a.feeMinor),
  };
}

export async function getCustomerRefund(orgId: string, id: string): Promise<CustomerRefundDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Refund voucher not found");
  const doc = await CustomerRefundModel.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<CustomerRefundDoc>();
  if (!doc) throw new AppError("NOT_FOUND", "Refund voucher not found");
  const lines = await linesOf(orgId, [doc]);
  return toDTO(doc, lines.get(String((doc as any).bankTransactionId ?? "")));
}

// ── Raising, approving, rejecting, voiding ───────────────────────────────────────────────────────────

export async function createCustomerRefund(orgId: string, userId: string, input: CreateCustomerRefundInput): Promise<CustomerRefundDTO> {
  const by = await userName(orgId, userId);
  const inv = await invoiceOf(orgId, input.invoiceId);
  const c = inv.cancellation;
  if (!c) throw new AppError("CONFLICT", `${inv.invoiceNumber} is not cancelled — cancel the enrolment first, then raise its refund`);
  if (c.closed) throw new AppError("CONFLICT", `${inv.invoiceNumber} was closed with a fee kept — reopen it to send more money back`);

  const paidOn = new Date(input.paidOn);
  if (Number.isNaN(paidOn.getTime())) throw new AppError("VALIDATION_ERROR", "Pick the day it is paid");
  if (input.paidOn > tomorrow()) throw new AppError("VALIDATION_ERROR", "The refund date is in the future");
  if (input.paidOn < dateOnly(c.cancelledOn)) {
    throw new AppError("VALIDATION_ERROR", `${inv.invoiceNumber} was cancelled on ${dateOnly(c.cancelledOn)} — its refund can't be paid before that`);
  }

  const currency = String(inv.currency || "AED");
  const left = Math.max(0, num(c.refundableMinor) - num(inv.refundHeldMinor));
  if (left <= 0) throw new AppError("CONFLICT", `Everything paid on ${inv.invoiceNumber} is on refund vouchers already`);
  if (input.amountMinor > left) {
    throw new AppError("VALIDATION_ERROR", `${formatMoney(left, currency)} is still owed back on ${inv.invoiceNumber} — ${formatMoney(input.amountMinor, currency)} is more than that`);
  }

  // The account: the one picked, else the method's (Settings → Where payments go). Open, this organization's, in the invoice's currency.
  const accountId = input.bankAccountId ?? (await paymentAccountsOf(orgId))[input.paymentMethod] ?? "";
  if (!accountId || !Types.ObjectId.isValid(accountId)) throw new AppError("VALIDATION_ERROR", "Pick the account it is paid from");
  const account = await BankAccount.findOne({ _id: oid(accountId), organizationId: oid(orgId) }).select("accountName currency isActive").lean<any>();
  if (!account) throw new AppError("VALIDATION_ERROR", "That bank account is not one of this organization's");
  if (account.isActive === false) throw new AppError("VALIDATION_ERROR", `${account.accountName} is closed`);
  if (String(account.currency || "AED") !== currency) {
    throw new AppError("CONFLICT", `${inv.invoiceNumber} is in ${currency}, ${account.accountName} in ${account.currency} — pay it from an account in ${currency}`);
  }

  const attachments = await resolveAttachments(orgId, input.attachments ?? [], []);
  const voucherNumber = await nextNumber(orgId, "customer_refund", "CRV-");
  const doc = await CustomerRefundModel.create({
    organizationId: oid(orgId), voucherNumber, status: "pending", invoiceId: inv._id, invoiceNumber: inv.invoiceNumber, customerName: inv.customerName ?? "",
    payeeName: input.payeeName, paidOn, paymentMethod: input.paymentMethod, bankAccountId: account._id, bankAccountName: account.accountName,
    reference: input.reference ?? "", currency, amountMinor: input.amountMinor, attachments, notes: input.notes ?? "",
    requestedById: oid(userId), requestedByName: by,
  });
  // Held on the invoice — it refuses more than is owed, whatever somebody else raised in the same moment.
  const held = await Invoice.updateOne(
    {
      _id: inv._id, organizationId: oid(orgId), cancellation: { $ne: null }, "cancellation.closed": null,
      $expr: { $lte: [{ $add: [{ $ifNull: ["$refundHeldMinor", 0] }, input.amountMinor] }, "$cancellation.refundableMinor"] },
    },
    { $inc: { refundHeldMinor: input.amountMinor } },
  );
  if (!held.modifiedCount) {
    await CustomerRefundModel.deleteOne({ _id: doc._id });
    throw new AppError("CONFLICT", `${inv.invoiceNumber} was changed a moment ago — check it and raise the refund again`);
  }
  return getCustomerRefund(orgId, String(doc._id));
}

/** Approved, it is paid: its line goes out of the account, dated the day it was raised for. Never by who raised it. */
export async function approveCustomerRefund(orgId: string, id: string, input: ApproveCustomerRefundInput, userId: string): Promise<CustomerRefundDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Refund voucher not found");
  const doc = await CustomerRefundModel.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<any>();
  if (!doc) throw new AppError("NOT_FOUND", "Refund voucher not found");
  if (doc.status !== "pending") throw new AppError("CONFLICT", `${doc.voucherNumber} is ${doc.status} — only one waiting for approval is approved`);
  if (String(doc.requestedById) === String(userId)) {
    throw new AppError("FORBIDDEN", `You raised ${doc.voucherNumber} — somebody else approves money going out`);
  }
  const reference = (input.reference ?? "").trim() || doc.reference || "";
  requireReference(doc.paymentMethod, reference);
  const by = await userName(orgId, userId);
  const account = await BankAccount.findOne({ _id: doc.bankAccountId, organizationId: oid(orgId) }).select("accountName currency isActive").lean<any>();
  if (!account) throw new AppError("CONFLICT", `${doc.bankAccountName || "Its account"} is no longer one of this organization's — reject ${doc.voucherNumber} and raise it again`);
  if (account.isActive === false) throw new AppError("CONFLICT", `${account.accountName} is closed — reject ${doc.voucherNumber} and raise it from another account`);

  // Marked first, so two people approving it at once pay it once.
  const claimed = await CustomerRefundModel.updateOne(
    { _id: doc._id, status: "pending" },
    { $set: { status: "paid", reference, approved: { byId: oid(userId), byName: by, at: new Date() } } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${doc.voucherNumber} was decided a moment ago`);
  try {
    const tx = await BankTransaction.create({
      organizationId: oid(orgId), accountId: account._id, accountName: account.accountName, currency: account.currency,
      date: doc.paidOn, description: `${doc.voucherNumber} · Refund to ${doc.payeeName} · ${doc.invoiceNumber}`.slice(0, 300),
      reference: String(reference || doc.voucherNumber).slice(0, 200),
      amountMinor: -num(doc.amountMinor), type: "debit", runningBalanceMinor: 0, source: "manual", status: "matched",
      // Tied to the invoice, as its payments are: the Financial position reads money out on an invoice as money back to a customer.
      matches: [{ type: "invoice", referenceId: String(doc.invoiceId), referenceNumber: doc.invoiceNumber, amountMinor: num(doc.amountMinor) }],
      notes: `Money back to the customer on refund voucher ${doc.voucherNumber} — it goes with the voucher`,
    });
    await recalculateRunningBalances(orgId, account._id);
    await CustomerRefundModel.updateOne({ _id: doc._id }, { $set: { bankTransactionId: tx._id } });
    await Invoice.updateOne({ _id: doc.invoiceId, organizationId: oid(orgId) }, { $inc: { refundedMinor: num(doc.amountMinor) } });
  } catch (err) {
    await CustomerRefundModel.updateOne({ _id: doc._id }, { $set: { status: "pending", approved: null, bankTransactionId: null } });
    throw err;
  }
  return getCustomerRefund(orgId, id);
}

/** One waiting, turned down: nothing moved; what it held is owed back again, free for another voucher. */
export async function rejectCustomerRefund(orgId: string, id: string, input: ReasonedCustomerRefundInput, userId: string): Promise<CustomerRefundDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Refund voucher not found");
  const doc = await CustomerRefundModel.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<any>();
  if (!doc) throw new AppError("NOT_FOUND", "Refund voucher not found");
  if (doc.status !== "pending") throw new AppError("CONFLICT", `${doc.voucherNumber} is ${doc.status} — only one waiting for approval is rejected`);
  const by = await userName(orgId, userId);
  const claimed = await CustomerRefundModel.updateOne(
    { _id: doc._id, status: "pending" },
    { $set: { status: "rejected", rejected: { byId: oid(userId), byName: by, at: new Date(), reason: input.reason } } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${doc.voucherNumber} was decided a moment ago`);
  await Invoice.updateOne({ _id: doc.invoiceId, organizationId: oid(orgId) }, { $inc: { refundHeldMinor: -num(doc.amountMinor) } });
  return getCustomerRefund(orgId, id);
}

/** One paid, undone: its line leaves the account and the customer is owed it again. */
export async function voidCustomerRefund(orgId: string, id: string, input: ReasonedCustomerRefundInput, userId: string): Promise<CustomerRefundDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Refund voucher not found");
  const doc = await CustomerRefundModel.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<any>();
  if (!doc) throw new AppError("NOT_FOUND", "Refund voucher not found");
  if (doc.status === "pending") throw new AppError("CONFLICT", `${doc.voucherNumber} is waiting for approval — reject it instead`);
  if (doc.status !== "paid") throw new AppError("CONFLICT", `${doc.voucherNumber} is ${doc.status} already`);
  // Not while its invoice is closed with a fee: the fee was worked out with this refund in it.
  const inv = await Invoice.findOne({ _id: doc.invoiceId, organizationId: oid(orgId) }).select("invoiceNumber cancellation").lean<any>();
  const closedOver = () => new AppError("CONFLICT", `${inv?.invoiceNumber ?? doc.invoiceNumber} was closed with a fee kept — reopen it before voiding ${doc.voucherNumber}`);
  if (inv?.cancellation?.closed) throw closedOver();
  // Not once a bank statement was reconciled against its line (a petty cash tin's count can be redone).
  await assertDebitMovable(orgId, doc.bankTransactionId);
  const by = await userName(orgId, userId);

  const claimed = await CustomerRefundModel.updateOne(
    { _id: doc._id, status: "paid" },
    { $set: { status: "voided", voided: { byId: oid(userId), byName: by, at: new Date(), reason: input.reason } } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${doc.voucherNumber} is voided already`);
  const amount = num(doc.amountMinor);
  const back = await Invoice.updateOne(
    { _id: doc.invoiceId, organizationId: oid(orgId), cancellation: { $ne: null }, "cancellation.closed": null },
    { $inc: { refundHeldMinor: -amount, refundedMinor: -amount } },
  );
  if (!back.modifiedCount) {
    // Closed in the same moment: the voucher stands after all.
    await CustomerRefundModel.updateOne({ _id: doc._id }, { $set: { status: "paid", voided: null } });
    throw closedOver();
  }
  if (doc.bankTransactionId) {
    await BankTransaction.deleteOne({ _id: doc.bankTransactionId, organizationId: oid(orgId) });
    await recalculateRunningBalances(orgId, doc.bankAccountId);
  }
  await CustomerRefundModel.updateOne({ _id: doc._id }, { $set: { bankTransactionId: null } });
  return getCustomerRefund(orgId, id);
}

/** The customer refund voucher behind a line in Banking, for the line's owner (banking/line-owner.ts) — null when none. */
export async function customerRefundOfLine(orgId: string, lineId: unknown): Promise<{ id: string; voucherNumber: string } | null> {
  const v = await CustomerRefundModel.findOne({ organizationId: oid(orgId), bankTransactionId: oid(lineId) }).select("voucherNumber").lean<any>();
  return v ? { id: String(v._id), voucherNumber: v.voucherNumber } : null;
}
