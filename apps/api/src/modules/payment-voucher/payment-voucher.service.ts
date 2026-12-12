import { Types } from "mongoose";
import type {
  CreatePaymentVoucherInput, PayableExpense, PayableExpenseQuery, Paginated, PaymentVoucher as PaymentVoucherDTO,
  PaymentVoucherQuery, PaymentVoucherSummary, VoidPaymentVoucherInput,
} from "@delta/shared";
import { computeExpenseTax, formatMoney } from "@delta/shared";
import { AppError } from "../../lib/http";
import { throughDay } from "../../lib/day-range";
import { buildSort, pageMeta, searchOr, skipFor } from "../../lib/paginate";
import { BankAccount } from "../banking/bank-account.model";
import { BankTransaction } from "../banking/bank-transaction.model";
import { recalculateRunningBalances } from "../banking/banking.service";
import { assertDebitMovable } from "../banking/money-out";
import { Expense } from "../expense/expense.model";
import { resolveAttachments, settleFromVouchers, syncExpenseLine } from "../expense/expense.service";
import { paymentAccountsOf } from "../invoice/payment-bank";
import { requireReference } from "../invoice/payment-reference";
import { isLatePending } from "../late-entry/late-entry.model";
import { nextNumber } from "../sequence/sequence.service";
import { User } from "../user/user.model";
import { PaymentVoucherModel, type PaymentVoucherDoc } from "./payment-voucher.model";

/*
 * Payment vouchers (the user, 2026-12-10: "procurement submitted three requests, finance approved all three, and paid
 * the shop in a single bank transfer"). One voucher is one payment out of a Banking account:
 *
 *   - combined: it pays several approved expenses at once — one line in the account, matched to each of them;
 *   - partial: it may pay less than an expense owes — the expense stays "part paid" and a later voucher pays the rest;
 *   - allocation: its total is spread over its expenses line by line, whatever each one owes;
 *   - one expense paid once is still Mark paid / Record payment, as before — or a voucher with one line.
 *
 * What it may pay: an approved expense, or an approved purchase request waiting for its payment, that still owes
 * money, in the account's currency — not a bill's expense, a payroll payment's, a PSP fee or one HRMS sent already
 * paid (each is paid its own way). It needs its receipt, and its bank reference unless it was cash.
 *
 * Joined (the user, 2026-12-12: "put several paid ones under one bank transfer"): an expense paid already, on its own
 * line, may go on a voucher in full — its own line leaves the account and the voucher's one line carries it, as the
 * bank shows one transfer. Not once its line was reconciled, nor one paid on a statement line it took on. Voided, it is
 * paid again as it was, on a line of its own.
 *
 * A voucher is not edited. Voided, with a reason: its line leaves the account, each expense owes again what the
 * voucher paid, and a purchase with nothing else paid on it waits for payment again. Not once a bank statement was
 * reconciled against its line — that reconciliation is reopened first.
 */

const oid = (v: unknown) => new Types.ObjectId(String(v));
const dateOnly = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : "");

/** Expenses another part of finance pays its own way — never on a voucher. */
const OWN_WAY_KINDS = ["bill", "payroll", "psp_settlement", "hrms_advance", "hrms_one_time", "hrms_reimbursement"];
const OWN_WAY: Record<string, string> = {
  bill: "is a bill's expense — pay it on the bill",
  payroll: "was posted by a payroll payment",
  psp_settlement: "is a PSP settlement's fee",
  hrms_advance: "is a salary advance — it is paid from its own page",
  hrms_one_time: "is a one-time payment from HRMS — it is paid from its own page",
  hrms_reimbursement: "is a reimbursement from HRMS — it is paid from its own page",
};

const isWaitingPurchase = (e: any) => e?.source?.kind === "hrms_procurement" && e.status === "draft";
const paidSoFar = (e: any) => Number(e?.paidMinor) || 0;
const leftOf = (e: any) => Math.max(0, (Number(e?.totalMinor) || 0) - paidSoFar(e));

/** Why this expense can't go on a voucher — null when it can. */
function notPayable(e: any): string | null {
  const kind = String(e.source?.kind ?? "");
  if (OWN_WAY[kind]) return OWN_WAY[kind]!;
  if (e.status === "voided" || e.status === "rejected") return `is ${e.status}`;
  if (isLatePending(e.lateEntry)) return "was entered late and is waiting for a manager";
  if (e.paidOn) return "is paid already";
  if (e.status !== "approved" && !isWaitingPurchase(e)) return "is not approved yet";
  if (leftOf(e) <= 0) return "has nothing left to pay";
  return null;
}

/** What the mongo query for payable expenses matches — the same rules as `notPayable`, as a filter. */
function payableFilter(orgId: string): Record<string, unknown> {
  return {
    organizationId: oid(orgId),
    paidOn: null,
    "source.kind": { $nin: OWN_WAY_KINDS },
    "lateEntry.state": { $ne: "pending" },
    $or: [{ status: "approved" }, { status: "draft", "source.kind": "hrms_procurement" }],
    $expr: { $gt: ["$totalMinor", { $ifNull: ["$paidMinor", 0] }] },
  };
}

/** Expenses a payroll payment posted — some from before they were marked so. */
async function payrollPosted(orgId: string, ids: Types.ObjectId[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { PayrollRun } = await import("../payroll/payroll-run.model");
  const runs = await PayrollRun.find({ organizationId: oid(orgId), "payments.expenseId": { $in: ids } }).select("payments.expenseId").lean<any[]>();
  return new Set(runs.flatMap((r) => (r.payments ?? []).map((p: any) => String(p.expenseId ?? ""))).filter(Boolean));
}

// ── Reading ───────────────────────────────────────────────────────────────────────────────────────────────────

type LineView = { _id: Types.ObjectId; accountId: Types.ObjectId; accountName: string; amountMinor: number; isReconciled?: boolean; statementDate?: Date | null };

function toDTO(doc: PaymentVoucherDoc, line: LineView | undefined, vendorName?: string): PaymentVoucherDTO {
  const d = doc as unknown as Record<string, any>;
  return {
    id: String(doc._id),
    voucherNumber: d.voucherNumber,
    status: d.status,
    payeeName: d.payeeName,
    ...(d.vendorId ? { vendor: { id: String(d.vendorId), name: vendorName || d.payeeName } } : {}),
    paidOn: dateOnly(d.paidOn),
    paymentMethod: d.paymentMethod,
    bankAccountId: String(d.bankAccountId),
    bankAccountName: d.bankAccountName ?? "",
    reference: d.reference ?? "",
    currency: d.currency,
    totalMinor: Number(d.totalMinor) || 0,
    lines: (d.lines ?? []).map((l: any) => ({
      expenseId: String(l.expenseId), expenseNumber: l.expenseNumber, description: l.description ?? "", categoryName: l.categoryName ?? "",
      expenseTotalMinor: Number(l.expenseTotalMinor) || 0, amountMinor: Number(l.amountMinor) || 0, leftMinor: Number(l.leftMinor) || 0,
      ...(l.joined ? { joined: { paidOn: dateOnly(l.joined.paidOn), paymentMethod: l.joined.paymentMethod ?? "", accountName: l.joined.accountName ?? "", reference: l.joined.reference ?? "" } } : {}),
    })),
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
    ...(d.bankNote ? { bankNote: d.bankNote } : {}),
    ...(d.status === "voided" ? { voided: { at: d.voidedAt ? new Date(d.voidedAt).toISOString() : "", byName: d.voidedByName ?? "", reason: d.voidReason ?? "" } } : {}),
    createdByName: d.createdByName ?? "",
    createdAt: doc.createdAt.toISOString(),
  };
}

async function linesOf(orgId: string, docs: PaymentVoucherDoc[]): Promise<Map<string, LineView>> {
  const ids = docs.map((d) => (d as any).bankTransactionId).filter(Boolean);
  if (!ids.length) return new Map();
  const lines = await BankTransaction.find({ _id: { $in: ids }, organizationId: oid(orgId) })
    .select("accountId accountName amountMinor isReconciled statementDate").lean<LineView[]>();
  return new Map(lines.map((l) => [String(l._id), l]));
}

const SORT = { number: "voucherNumber", date: "paidOn", payee: "payeeName", total: "totalMinor", createdAt: "createdAt" } as const;

function listFilter(orgId: string, query: PaymentVoucherQuery): Record<string, unknown> {
  const and: Record<string, unknown>[] = [];
  const or = searchOr(query.q, ["voucherNumber", "payeeName", "reference", "lines.expenseNumber", "lines.description"]);
  if (or) and.push({ $or: or });
  if (query.status) and.push({ status: query.status });
  if (query.paymentMethod) and.push({ paymentMethod: query.paymentMethod });
  if (query.bankAccountId) and.push({ bankAccountId: oid(query.bankAccountId) });
  if (query.dateFrom) and.push({ paidOn: { $gte: new Date(query.dateFrom) } });
  if (query.dateTo) and.push({ paidOn: throughDay(query.dateTo) });
  return { organizationId: oid(orgId), ...(and.length ? { $and: and } : {}) };
}

export async function listVouchers(orgId: string, query: PaymentVoucherQuery): Promise<Paginated<PaymentVoucherDTO>> {
  const filter = listFilter(orgId, query);
  const sort = buildSort(SORT, query.sort, query.dir, { paidOn: -1, createdAt: -1 });
  const [rows, total] = await Promise.all([
    PaymentVoucherModel.find(filter).sort(sort).skip(skipFor(query.page, query.pageSize)).limit(query.pageSize).lean<PaymentVoucherDoc[]>(),
    PaymentVoucherModel.countDocuments(filter),
  ]);
  const lines = await linesOf(orgId, rows);
  return { data: rows.map((r) => toDTO(r, lines.get(String((r as any).bankTransactionId ?? "")))), meta: pageMeta(total, query.page, query.pageSize) };
}

/** The list's cards: what the same filters match — vouchers standing and their money per currency; voided ones counted apart. */
export async function voucherSummary(orgId: string, query: PaymentVoucherQuery): Promise<PaymentVoucherSummary> {
  const filter = PaymentVoucherModel.find().cast(PaymentVoucherModel, listFilter(orgId, query));
  const groups = await PaymentVoucherModel.aggregate<{ _id: { currency: string; status: string }; count: number; totalMinor: number }>([
    { $match: filter },
    { $group: { _id: { currency: "$currency", status: "$status" }, count: { $sum: 1 }, totalMinor: { $sum: "$totalMinor" } } },
  ]);
  const standing = groups.filter((g) => g._id.status !== "voided");
  return {
    count: standing.reduce((n, g) => n + g.count, 0),
    voided: groups.filter((g) => g._id.status === "voided").reduce((n, g) => n + g.count, 0),
    byCurrency: standing.map((g) => ({ currency: g._id.currency || "AED", count: g.count, totalMinor: g.totalMinor })).sort((a, b) => b.totalMinor - a.totalMinor),
  };
}

export async function getVoucher(orgId: string, id: string): Promise<PaymentVoucherDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Payment voucher not found");
  const doc = await PaymentVoucherModel.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<PaymentVoucherDoc>();
  if (!doc) throw new AppError("NOT_FOUND", "Payment voucher not found");
  const lines = await linesOf(orgId, [doc]);
  let vendorName: string | undefined;
  if ((doc as any).vendorId) {
    const { Vendor } = await import("../vendor/vendor.model");
    vendorName = (await Vendor.findOne({ _id: (doc as any).vendorId, organizationId: oid(orgId) }).select("name").lean<{ name?: string }>())?.name;
  }
  return toDTO(doc, lines.get(String((doc as any).bankTransactionId ?? "")), vendorName);
}

/** The expenses a new voucher may pay: oldest first, in one currency when asked, searched by number or description. */
export async function payableExpenses(orgId: string, query: PayableExpenseQuery): Promise<PayableExpense[]> {
  if (query.paid) return joinableExpenses(orgId, query);
  const filter: Record<string, unknown> = payableFilter(orgId);
  if (query.currency) filter.currency = query.currency.toUpperCase();
  const or = searchOr(query.q, ["expenseNumber", "description", "submittedByName", "categoryName"]);
  if (or) filter.$and = [{ $or: or }];
  const rows = await Expense.find(filter).sort({ expenseDate: 1, _id: 1 }).limit(300)
    .select("expenseNumber description category categoryName expenseDate currency totalMinor paidMinor status source.kind submittedByName departmentId")
    .populate("departmentId", "name").lean<any[]>();
  const payroll = await payrollPosted(orgId, rows.map((r) => r._id));
  return rows.filter((r) => !payroll.has(String(r._id))).map((e) => ({
    id: String(e._id), expenseNumber: e.expenseNumber, description: e.description ?? "", categoryName: e.categoryName || e.category || "",
    expenseDate: dateOnly(e.expenseDate), currency: e.currency ?? "AED", totalMinor: Number(e.totalMinor) || 0,
    paidMinor: paidSoFar(e), leftMinor: leftOf(e), awaitingPayment: isWaitingPurchase(e) && paidSoFar(e) === 0,
    submittedByName: e.submittedByName ?? "", ...(e.departmentId?.name ? { departmentName: e.departmentId.name } : {}),
  }));
}

// ── Paid already, joined into one transfer (2026-12-12) ──────────────────────────────────────────────────────

/** Why this paid expense can't be joined into a voucher — null when it can. `line`: its own line in the account. */
function notJoinable(e: any, line: any): string | null {
  const kind = String(e.source?.kind ?? "");
  if (OWN_WAY[kind]) return OWN_WAY[kind]!;
  if (e.status !== "approved") return `is ${e.status || "not approved"}`;
  if (!e.paidOn) return "is not paid";
  if ((e.voucherPayments ?? []).length) return "is paid on a voucher already";
  if (isLatePending(e.lateEntry)) return "was entered late and is waiting for a manager";
  if (line?.isReconciled && !line.pettyCash) return "has its line reconciled against a bank statement — reopen that reconciliation first";
  if (line && (line.adopted === true || line.source === "import")) return "was paid on a statement line from the bank — that line is the bank's own";
  return null;
}

/** The expenses' own lines, with whether each account is petty cash (a tin's count can be redone). */
async function ownLines(orgId: string, expenses: any[]): Promise<Map<string, any>> {
  const ids = expenses.map((e) => e.bankTransactionId).filter(Boolean);
  if (!ids.length) return new Map();
  const lines = await BankTransaction.find({ _id: { $in: ids }, organizationId: oid(orgId) }).select("accountId isReconciled adopted source").lean<any[]>();
  const petty = new Set((await BankAccount.find({ _id: { $in: lines.map((l) => l.accountId) }, accountType: "petty_cash" }).select("_id").lean<any[]>()).map((a) => String(a._id)));
  return new Map(lines.map((l) => [String(l._id), { ...l, pettyCash: petty.has(String(l.accountId)) }]));
}

async function joinableExpenses(orgId: string, query: PayableExpenseQuery): Promise<PayableExpense[]> {
  const filter: Record<string, unknown> = {
    organizationId: oid(orgId), status: "approved", paidOn: { $ne: null }, "source.kind": { $nin: OWN_WAY_KINDS },
    "voucherPayments.0": { $exists: false }, "lateEntry.state": { $ne: "pending" },
  };
  if (query.currency) filter.currency = query.currency.toUpperCase();
  const or = searchOr(query.q, ["expenseNumber", "description", "submittedByName", "categoryName", "reference"]);
  if (or) filter.$and = [{ $or: or }];
  const rows = await Expense.find(filter).sort({ paidOn: -1, _id: -1 }).limit(300)
    .select("expenseNumber description category categoryName expenseDate currency totalMinor status source.kind submittedByName departmentId paidOn paymentMethod paymentAccount reference bankTransactionId lateEntry")
    .populate("departmentId", "name").lean<any[]>();
  const payroll = await payrollPosted(orgId, rows.map((r) => r._id));
  const lines = await ownLines(orgId, rows);
  return rows.filter((r) => !payroll.has(String(r._id)) && !notJoinable(r, lines.get(String(r.bankTransactionId ?? "")))).map((e) => ({
    id: String(e._id), expenseNumber: e.expenseNumber, description: e.description ?? "", categoryName: e.categoryName || e.category || "",
    expenseDate: dateOnly(e.expenseDate), currency: e.currency ?? "AED", totalMinor: Number(e.totalMinor) || 0,
    paidMinor: 0, leftMinor: Number(e.totalMinor) || 0, awaitingPayment: false,
    submittedByName: e.submittedByName ?? "", ...(e.departmentId?.name ? { departmentName: e.departmentId.name } : {}),
    paid: { paidOn: dateOnly(e.paidOn), paymentMethod: e.paymentMethod ?? "", accountName: e.paymentAccount ?? "", reference: e.reference ?? "" },
  }));
}

/** A joined expense paid again as it was, on a line of its own (voided voucher, or a voucher not made after all). */
async function unjoin(orgId: string, expenseId: unknown, joined: any): Promise<void> {
  await Expense.updateOne({ _id: expenseId, organizationId: oid(orgId) }, {
    $set: {
      paidOn: joined.paidOn, paymentMethod: joined.paymentMethod || undefined, bankAccountId: joined.bankAccountId ?? null,
      paymentAccount: joined.accountName ?? "", reference: joined.reference ?? "", bankTransactionId: null,
    },
  });
  await syncExpenseLine(orgId, expenseId);
  if (joined.statementDate) {
    const e = await Expense.findById(expenseId).select("bankTransactionId").lean<any>();
    await Expense.updateOne({ _id: expenseId }, { $set: { statementDate: joined.statementDate } });
    if (e?.bankTransactionId) await BankTransaction.updateOne({ _id: e.bankTransactionId }, { $set: { statementDate: joined.statementDate } });
  }
}

// ── Its line in Banking ───────────────────────────────────────────────────────────────────────────────────────

/** The voucher's one money-out line: its total, matched to every expense it pays. Answers the line's id. */
async function writeLine(orgId: string, v: Record<string, any>): Promise<Types.ObjectId> {
  const tx = await BankTransaction.create({
    organizationId: oid(orgId), accountId: v.bankAccountId, accountName: v.bankAccountName, currency: v.currency,
    date: v.paidOn, description: `${v.voucherNumber} · ${v.payeeName}`.slice(0, 300), reference: String(v.reference || v.voucherNumber).slice(0, 200),
    amountMinor: -v.totalMinor, type: "debit", runningBalanceMinor: 0, source: "manual", status: "matched",
    matches: (v.lines as any[]).map((l) => ({ type: "expense", referenceId: String(l.expenseId), referenceNumber: l.expenseNumber, amountMinor: l.amountMinor })),
    notes: `Paid on payment voucher ${v.voucherNumber} — it goes with the voucher`,
  });
  await recalculateRunningBalances(orgId, v.bankAccountId);
  return tx._id as Types.ObjectId;
}

async function removeLine(orgId: string, v: { bankTransactionId?: unknown; bankAccountId: unknown }): Promise<void> {
  if (!v.bankTransactionId) return;
  await BankTransaction.deleteOne({ _id: v.bankTransactionId, organizationId: oid(orgId) });
  await recalculateRunningBalances(orgId, v.bankAccountId as Types.ObjectId);
}

// ── Making one ────────────────────────────────────────────────────────────────────────────────────────────────

export async function createVoucher(orgId: string, userId: string, input: CreatePaymentVoucherInput): Promise<PaymentVoucherDTO> {
  const user = await User.findOne({ _id: userId, "memberships.organizationId": orgId }).select("name").lean<{ name?: string }>();
  if (!user) throw new AppError("NOT_FOUND", "User not found");
  const paidOn = new Date(input.paidOn);
  if (Number.isNaN(paidOn.getTime())) throw new AppError("VALIDATION_ERROR", "Pick the payment date");
  if (input.paidOn > new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)) throw new AppError("VALIDATION_ERROR", "The payment date is in the future");
  requireReference(input.paymentMethod, input.reference);

  // The account: the one picked, else the method's (Settings → Where payments go). Open, and this organization's.
  const accountId = input.bankAccountId ?? (await paymentAccountsOf(orgId))[input.paymentMethod] ?? "";
  if (!accountId || !Types.ObjectId.isValid(accountId)) throw new AppError("VALIDATION_ERROR", "Pick the account it was paid from");
  const account = await BankAccount.findOne({ _id: oid(accountId), organizationId: oid(orgId) }).select("accountName currency isActive").lean<any>();
  if (!account) throw new AppError("VALIDATION_ERROR", "That bank account is not one of this organization's");
  if (account.isActive === false) throw new AppError("VALIDATION_ERROR", `${account.accountName} is closed`);
  const currency = String(account.currency || "AED");

  let vendorId: Types.ObjectId | null = null;
  if (input.vendorId) {
    const { Vendor } = await import("../vendor/vendor.model");
    const vendor = await Vendor.findOne({ _id: oid(input.vendorId), organizationId: oid(orgId) }).select("_id").lean();
    if (!vendor) throw new AppError("VALIDATION_ERROR", "That vendor is not one of this organization's");
    vendorId = oid(input.vendorId);
  }

  // Its expenses: each once, each payable, in the account's currency, none paid more than it owes.
  const ids = input.lines.map((l) => l.expenseId);
  if (new Set(ids).size !== ids.length) throw new AppError("VALIDATION_ERROR", "An expense is on the voucher twice");
  const expenses = await Expense.find({ _id: { $in: ids.map(oid) }, organizationId: oid(orgId) }).lean<any[]>();
  const byId = new Map(expenses.map((e) => [String(e._id), e]));
  const payroll = await payrollPosted(orgId, expenses.map((e) => e._id));
  const own = await ownLines(orgId, expenses.filter((e) => e.paidOn));
  const plan = input.lines.map((l) => {
    const e = byId.get(l.expenseId);
    if (!e) throw new AppError("NOT_FOUND", "One of the expenses was not found");
    // Paid already on its own line: joined into this transfer, in full (2026-12-12).
    if (e.paidOn && !(e.voucherPayments ?? []).length) {
      const why = payroll.has(String(e._id)) ? OWN_WAY.payroll! : notJoinable(e, own.get(String(e.bankTransactionId ?? "")));
      if (why) throw new AppError("CONFLICT", `${e.expenseNumber} ${why} — take it off the voucher`);
      if (String(e.currency ?? "AED") !== currency) {
        throw new AppError("CONFLICT", `${e.expenseNumber} is in ${e.currency}, ${account.accountName} in ${currency} — it can't join this transfer`);
      }
      const total = Number(e.totalMinor) || 0;
      if (l.amountMinor !== total || l.costMinor !== undefined) {
        throw new AppError("VALIDATION_ERROR", `${e.expenseNumber} is paid already — it joins the transfer in full, ${formatMoney(total, currency)}`);
      }
      const joined = {
        paidOn: e.paidOn, paymentMethod: e.paymentMethod ?? "", bankAccountId: e.bankAccountId ?? null, accountName: e.paymentAccount ?? "",
        reference: e.reference ?? "", statementDate: e.statementDate ?? null,
      };
      return { e, amountMinor: total, cost: null, total, leftMinor: 0, wasAwaiting: false, joined };
    }
    const why = payroll.has(String(e._id)) ? OWN_WAY.payroll! : notPayable(e);
    if (why) throw new AppError("CONFLICT", `${e.expenseNumber} ${why} — take it off the voucher`);
    if (String(e.currency ?? "AED") !== currency) {
      throw new AppError("CONFLICT", `${e.expenseNumber} is in ${e.currency}, ${account.accountName} in ${currency} — pay it from an account in ${e.currency}`);
    }
    // What a purchase actually cost, when that is not what was approved — only before anything is paid on it.
    let cost: ReturnType<typeof computeExpenseTax> | null = null;
    if (l.costMinor !== undefined && l.costMinor !== Number(e.totalMinor)) {
      if (!isWaitingPurchase(e) || paidSoFar(e) > 0) {
        throw new AppError("CONFLICT", `${e.expenseNumber}: only an approved purchase nothing has been paid on yet can be given what it actually cost`);
      }
      cost = computeExpenseTax(l.costMinor, Number(e.taxPct) || 0, Boolean(e.taxInclusive));
    }
    const total = cost ? cost.totalMinor : Number(e.totalMinor) || 0;
    const owes = Math.max(0, total - paidSoFar(e));
    if (l.amountMinor > owes) {
      throw new AppError("VALIDATION_ERROR", `${e.expenseNumber} owes ${formatMoney(owes, currency)} — ${formatMoney(l.amountMinor, currency)} is more than that`);
    }
    return { e, amountMinor: l.amountMinor, cost, total, leftMinor: owes - l.amountMinor, wasAwaiting: isWaitingPurchase(e), joined: null as any };
  });
  const totalMinor = plan.reduce((n, p) => n + p.amountMinor, 0);

  const attachments = await resolveAttachments(orgId, input.attachments, []);
  if (!attachments.length) throw new AppError("VALIDATION_ERROR", "Attach the receipt");

  const voucherNumber = await nextNumber(orgId, "payment_voucher", "PV-");
  const doc = await PaymentVoucherModel.create({
    organizationId: oid(orgId), voucherNumber, status: "paid", payeeName: input.payeeName, vendorId,
    paidOn, paymentMethod: input.paymentMethod, bankAccountId: account._id, bankAccountName: account.accountName,
    reference: input.reference ?? "", currency, totalMinor,
    lines: plan.map((p) => ({
      expenseId: p.e._id, expenseNumber: p.e.expenseNumber, description: p.e.description ?? "", categoryName: p.e.categoryName || p.e.category || "",
      expenseTotalMinor: p.total, amountMinor: p.amountMinor, leftMinor: p.leftMinor, wasAwaiting: p.wasAwaiting,
      ...(p.joined ? { joined: p.joined } : {}),
    })),
    attachments, notes: input.notes ?? "", createdById: oid(userId), createdByName: user.name ?? "",
  });
  const v = doc.toObject() as Record<string, any>;

  // Its line, then each expense. Nothing here is one transaction, so what was done is undone if a later step fails —
  // an expense somebody else paid in the same moment refuses its update, and the voucher is not left half made.
  const applied: Types.ObjectId[] = [];
  const released: typeof plan = [];
  let lineId: Types.ObjectId | null = null;
  try {
    // The joined ones first: each leaves its own line — only if nobody changed it a moment ago.
    for (const p of plan.filter((x) => x.joined)) {
      const freed = await Expense.updateOne(
        { _id: p.e._id, organizationId: oid(orgId), status: "approved", paidOn: p.e.paidOn, totalMinor: p.total, "voucherPayments.0": { $exists: false } },
        { $unset: { paidOn: "" } },
      );
      if (!freed.matchedCount) throw new AppError("CONFLICT", `${p.e.expenseNumber} was changed a moment ago — check it and make the voucher again`);
      released.push(p);
      await syncExpenseLine(orgId, p.e._id);
    }
    lineId = await writeLine(orgId, v);
    await PaymentVoucherModel.updateOne({ _id: doc._id }, { $set: { bankTransactionId: lineId } });
    for (const p of plan) {
      if (p.cost || p.wasAwaiting) {
        // A purchase waiting for payment counts from its first payment, at what it cost (noted against what was approved).
        const approved = Number(p.e.totalMinor) || 0;
        const note = p.cost ? `Paid ${formatMoney(p.cost.totalMinor, currency)} — approved ${formatMoney(approved, currency)} (${user.name ?? "finance"}).` : "";
        const waiting = await Expense.updateOne(
          { _id: p.e._id, organizationId: oid(orgId), status: "draft", paidOn: null, "voucherPayments.0": { $exists: false } },
          { $set: {
            status: "approved",
            ...(p.cost ? { amountMinor: p.cost.netMinor, taxMinor: p.cost.taxMinor, totalMinor: p.cost.totalMinor, notes: [String(p.e.notes ?? ""), note].filter(Boolean).join("\n") } : {}),
          } },
        );
        if (!waiting.matchedCount) throw new AppError("CONFLICT", `${p.e.expenseNumber} was changed a moment ago — check it and make the voucher again`);
      }
      const entry = {
        voucherId: doc._id, voucherNumber, amountMinor: p.amountMinor, paidOn, paymentMethod: input.paymentMethod,
        bankAccountId: account._id, accountName: account.accountName, bankTransactionId: lineId, reference: input.reference ?? "",
      };
      const paid = await Expense.updateOne(
        {
          _id: p.e._id, organizationId: oid(orgId), paidOn: null, status: "approved",
          $expr: { $lte: [{ $add: [{ $ifNull: ["$paidMinor", 0] }, p.amountMinor] }, "$totalMinor"] },
        },
        { $inc: { paidMinor: p.amountMinor }, $push: { voucherPayments: entry } },
      );
      if (!paid.matchedCount) throw new AppError("CONFLICT", `${p.e.expenseNumber} was paid or changed a moment ago — check it and make the voucher again`);
      applied.push(p.e._id);
      await settleFromVouchers(orgId, p.e._id);
    }
  } catch (err) {
    for (const id of applied) {
      await Expense.updateOne({ _id: id }, { $pull: { voucherPayments: { voucherId: doc._id } } });
      await settleFromVouchers(orgId, id, { backToWaiting: plan.find((p) => String(p.e._id) === String(id))?.wasAwaiting });
    }
    // A purchase made "approved" for a payment that never landed waits again.
    for (const p of plan) {
      if (p.wasAwaiting && !applied.some((id) => String(id) === String(p.e._id))) {
        await Expense.updateOne({ _id: p.e._id, status: "approved", paidOn: null, "voucherPayments.0": { $exists: false }, "source.kind": "hrms_procurement" }, { $set: { status: "draft" } });
      }
    }
    if (lineId) await removeLine(orgId, { bankTransactionId: lineId, bankAccountId: account._id });
    // The joined ones paid again as they were.
    for (const p of released) await unjoin(orgId, p.e._id, p.joined);
    await PaymentVoucherModel.deleteOne({ _id: doc._id });
    throw err;
  }
  return getVoucher(orgId, String(doc._id));
}

// ── Voiding one ───────────────────────────────────────────────────────────────────────────────────────────────

export async function voidVoucher(orgId: string, id: string, input: VoidPaymentVoucherInput, userId: string): Promise<PaymentVoucherDTO> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Payment voucher not found");
  const doc = await PaymentVoucherModel.findOne({ _id: oid(id), organizationId: oid(orgId) });
  if (!doc) throw new AppError("NOT_FOUND", "Payment voucher not found");
  if (doc.status === "voided") throw new AppError("CONFLICT", `${doc.voucherNumber} is voided already`);
  const v = doc as unknown as Record<string, any>;
  // Not while one of its expenses is a cancelled purchase (2026-12-10): this payment is what its refund answers.
  const { refuseVoidOverCancelled } = await import("../refund-voucher/refund-voucher.service");
  await refuseVoidOverCancelled(orgId, ((v.lines ?? []) as any[]).map((l) => l.expenseId), doc.voucherNumber);
  // Not once a bank statement was reconciled against its line (a petty cash tin's count can be redone).
  await assertDebitMovable(orgId, v.bankTransactionId);
  const by = (await User.findById(userId).select("name").lean<{ name?: string }>())?.name ?? "";

  // Marked first, so two people voiding it at once undo it once.
  const claimed = await PaymentVoucherModel.updateOne(
    { _id: doc._id, status: "paid" },
    { $set: { status: "voided", voidedAt: new Date(), voidedById: Types.ObjectId.isValid(userId) ? oid(userId) : null, voidedByName: by, voidReason: input.reason } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${doc.voucherNumber} is voided already`);

  // A purchase that was waiting for payment waits again once nothing is paid on it — whichever of its vouchers first
  // made it "approved": that one may have been voided earlier, while another still stood.
  const expenseIds = ((v.lines ?? []) as any[]).map((l) => l.expenseId);
  const waited = new Set<string>(
    (await PaymentVoucherModel.find({ organizationId: oid(orgId), lines: { $elemMatch: { expenseId: { $in: expenseIds }, wasAwaiting: true } } }).select("lines.expenseId lines.wasAwaiting").lean<any[]>())
      .flatMap((o) => (o.lines ?? []).filter((l: any) => l.wasAwaiting).map((l: any) => String(l.expenseId))),
  );
  for (const l of (v.lines ?? []) as any[]) {
    await Expense.updateOne({ _id: l.expenseId, organizationId: oid(orgId) }, { $pull: { voucherPayments: { voucherId: doc._id } } });
    await settleFromVouchers(orgId, l.expenseId, { backToWaiting: Boolean(l.wasAwaiting) || waited.has(String(l.expenseId)) });
  }
  await removeLine(orgId, { bankTransactionId: v.bankTransactionId, bankAccountId: v.bankAccountId });
  // Joined ones are paid again as they were, each on a line of its own — unless something else paid them since.
  for (const l of (v.lines ?? []) as any[]) {
    if (!l.joined) continue;
    const e = await Expense.findOne({ _id: l.expenseId, organizationId: oid(orgId) }).select("paidOn voucherPayments status").lean<any>();
    if (e && !e.paidOn && !(e.voucherPayments ?? []).length && e.status === "approved") await unjoin(orgId, l.expenseId, l.joined);
  }
  await PaymentVoucherModel.updateOne({ _id: doc._id }, { $set: { bankTransactionId: null, bankNote: "" } });
  return getVoucher(orgId, id);
}

/** The voucher behind a line in Banking, for the line's owner (banking/line-owner.ts) — null when none. */
export async function voucherOfLine(orgId: string, lineId: unknown): Promise<{ id: string; voucherNumber: string; paymentMethod: string } | null> {
  const v = await PaymentVoucherModel.findOne({ organizationId: oid(orgId), bankTransactionId: oid(lineId) }).select("voucherNumber paymentMethod").lean<any>();
  return v ? { id: String(v._id), voucherNumber: v.voucherNumber, paymentMethod: v.paymentMethod } : null;
}
