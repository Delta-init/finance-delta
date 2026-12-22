import { Types } from "mongoose";
import type {
  AllocateUnidentifiedReceiptInput, CreateUnidentifiedReceiptInput, Paginated, ReturnUnidentifiedReceiptInput,
  UnallocateUnidentifiedReceiptInput, UnidentifiedReceipt as ReceiptDTO, UnidentifiedReceiptCandidate, UnidentifiedReceiptQuery,
  UnidentifiedReceiptSummary, UpdateUnidentifiedReceiptInput, VoidUnidentifiedReceiptInput,
} from "@delta/shared";
import { UNIDENTIFIED_AGE_BANDS, formatMoney, paymentMethodLabel } from "@delta/shared";
import { AppError } from "../../lib/http";
import { throughDay } from "../../lib/day-range";
import { buildSort, pageMeta, searchOr, skipFor } from "../../lib/paginate";
import { BankAccount } from "../banking/bank-account.model";
import { BankTransaction } from "../banking/bank-transaction.model";
import { recalculateRunningBalances } from "../banking/banking.service";
import { resolveAttachments } from "../expense/expense.service";
import { nextNumber } from "../sequence/sequence.service";
import { User } from "../user/user.model";
import { UnidentifiedReceiptModel, type UnidentifiedReceiptDoc } from "./unidentified-receipt.model";

/*
 * Unidentified receipts (the user, 2026-12-12). Money in a bank account before anybody said whose it is:
 *
 *   - made from a money-in line in the account matched to nothing (a statement line imported, or one typed), or with
 *     a line of its own (from a reconciliation's statement line, or typed here); the line is matched to the receipt, so
 *     a reconciliation ticks it at once;
 *   - held as a current liability: no revenue, no VAT, no commission while it is open;
 *   - allocated to invoice payments as Sales or CS send them and finance records them: the payment takes the receipt's
 *     line and drops its own, so the money is in the account once. Part of it may stay open; several payments may share
 *     one receipt (a PSP settlement or a transfer for several students);
 *   - an allocation is taken back with a reason: the payment gets a line of its own again and the receipt reopens;
 *   - sent back to whoever sent it: what is still open leaves the account on that day, and it is closed;
 *   - voided only with nothing allocated: a line it made goes, a line it took on is let go, unmatched.
 */

const oid = (v: unknown) => new Types.ObjectId(String(v));
const dateOnly = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const DAY = 86_400_000;
const PENDING = ["open", "part_allocated"];

const activeAllocations = (r: any) => ((r.allocations ?? []) as any[]).filter((a) => !a.reversedAt);
const allocatedOf = (r: any) => activeAllocations(r).reduce((n, a) => n + (Number(a.amountMinor) || 0), 0);
const leftOf = (r: any) => (r.status === "returned" || r.status === "voided" ? 0 : Math.max(0, (Number(r.amountMinor) || 0) - allocatedOf(r)));
/** Whole days since it came in — to today while it is pending, else to when it was settled. */
function pendingDays(r: any, now = Date.now()): number {
  const from = new Date(r.receivedOn).getTime();
  const to = PENDING.includes(r.status) ? now : new Date(r.updatedAt ?? now).getTime();
  return Math.max(0, Math.floor((to - from) / DAY));
}
function statusOf(r: any): "open" | "part_allocated" | "allocated" {
  const allocated = allocatedOf(r);
  if (allocated <= 0) return "open";
  return allocated >= (Number(r.amountMinor) || 0) ? "allocated" : "part_allocated";
}

async function userName(orgId: string, userId: string): Promise<string> {
  const u = await User.findOne({ _id: userId, "memberships.organizationId": orgId }).select("name").lean<{ name?: string }>();
  if (!u) throw new AppError("NOT_FOUND", "User not found");
  return u.name ?? "";
}

// ── Reading ───────────────────────────────────────────────────────────────────────────────────────────────────

function toDTO(r: any, line?: { _id: unknown; isReconciled?: boolean; statementDate?: Date | null } | null): ReceiptDTO {
  return {
    id: String(r._id),
    receiptNumber: r.receiptNumber,
    status: r.status,
    receivedOn: dateOnly(r.receivedOn),
    bankAccountId: String(r.bankAccountId),
    accountName: r.accountName ?? "",
    currency: r.currency,
    amountMinor: Number(r.amountMinor) || 0,
    allocatedMinor: allocatedOf(r),
    leftMinor: leftOf(r),
    pendingDays: pendingDays(r),
    reference: r.reference ?? "",
    pspReference: r.pspReference ?? "",
    description: r.description ?? "",
    notes: r.notes ?? "",
    ...(r.departmentId ? { department: { id: String(r.departmentId), name: r.departmentName ?? "" } } : {}),
    ...(r.assignedToId ? { assignedTo: { id: String(r.assignedToId), name: r.assignedToName ?? "" } } : {}),
    ...(r.customerId ? { customer: { id: String(r.customerId), name: r.customerName ?? "" } } : {}),
    ...(line ? { bankLine: { id: String(line._id), reconciled: Boolean(line.isReconciled), ...(line.statementDate ? { statementDate: dateOnly(line.statementDate) } : {}) } } : {}),
    allocations: ((r.allocations ?? []) as any[]).map((a) => ({
      id: String(a._id), invoiceId: String(a.invoiceId), invoiceNumber: a.invoiceNumber ?? "", paymentId: String(a.paymentId),
      customerName: a.customerName ?? "", amountMinor: Number(a.amountMinor) || 0,
      allocatedAt: a.allocatedAt ? new Date(a.allocatedAt).toISOString() : "", allocatedByName: a.allocatedByName ?? "",
      ...(a.reversedAt ? { reversed: { at: new Date(a.reversedAt).toISOString(), byName: a.reversedByName ?? "", reason: a.reversedReason ?? "" } } : {}),
    })),
    attachments: ((r.attachments ?? []) as any[]).map((a) => ({
      name: a.name, url: a.url, ...(a.key ? { key: a.key } : {}), ...(a.size ? { size: a.size } : {}), ...(a.mimeType ? { mimeType: a.mimeType } : {}),
    })),
    ...(r.returned?.on ? { returned: { on: dateOnly(r.returned.on), reference: r.returned.reference ?? "", reason: r.returned.reason ?? "", byName: r.returned.byName ?? "" } } : {}),
    ...(r.status === "voided" ? { voided: { at: r.voidedAt ? new Date(r.voidedAt).toISOString() : "", byName: r.voidedByName ?? "", reason: r.voidReason ?? "" } } : {}),
    createdByName: r.createdByName ?? "",
    createdAt: new Date(r.createdAt ?? Date.now()).toISOString(),
  };
}

async function linesOf(orgId: string, rows: any[]) {
  const ids = rows.map((r) => r.bankTransactionId).filter(Boolean);
  if (!ids.length) return new Map<string, any>();
  const lines = await BankTransaction.find({ _id: { $in: ids }, organizationId: oid(orgId) }).select("isReconciled statementDate").lean<any[]>();
  return new Map(lines.map((l) => [String(l._id), l]));
}

/** The days an age band covers, as a receivedOn range (pending ones only). */
function ageRange(key: string, now = Date.now()): Record<string, Date> {
  const band = UNIDENTIFIED_AGE_BANDS.find((b) => b.key === key);
  if (!band) return {};
  const startOfToday = new Date(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z").getTime();
  const range: Record<string, Date> = { $lte: new Date(startOfToday - band.min * DAY + DAY - 1) };
  if (band.max !== Infinity) range.$gte = new Date(startOfToday - band.max * DAY);
  return range;
}

function listFilter(orgId: string, query: UnidentifiedReceiptQuery): Record<string, unknown> {
  const and: Record<string, unknown>[] = [];
  const or = searchOr(query.q, ["receiptNumber", "reference", "pspReference", "description", "notes", "customerName", "assignedToName", "allocations.invoiceNumber", "allocations.customerName"]);
  if (or) and.push({ $or: or });
  if (query.status === "pending") and.push({ status: { $in: PENDING } });
  else if (query.status) and.push({ status: query.status });
  if (query.bankAccountId) and.push({ bankAccountId: oid(query.bankAccountId) });
  if (query.departmentId) and.push({ departmentId: oid(query.departmentId) });
  if (query.assignedToId) and.push({ assignedToId: oid(query.assignedToId) });
  if (query.dateFrom) and.push({ receivedOn: { $gte: new Date(query.dateFrom) } });
  if (query.dateTo) and.push({ receivedOn: throughDay(query.dateTo) });
  if (query.age) and.push({ status: { $in: PENDING }, receivedOn: ageRange(query.age) });
  return { organizationId: oid(orgId), ...(and.length ? { $and: and } : {}) };
}

const SORT = { number: "receiptNumber", date: "receivedOn", amount: "amountMinor", left: "amountMinor", age: "receivedOn" } as const;

export async function listReceipts(orgId: string, query: UnidentifiedReceiptQuery): Promise<Paginated<ReceiptDTO>> {
  const filter = listFilter(orgId, query);
  // Oldest pending first by age; otherwise newest first.
  const sort = query.sort === "age"
    ? { receivedOn: query.dir === "asc" ? -1 : 1 } as Record<string, 1 | -1>
    : buildSort(SORT, query.sort, query.dir, { receivedOn: -1, createdAt: -1 });
  const [rows, total] = await Promise.all([
    UnidentifiedReceiptModel.find(filter).sort(sort).skip(skipFor(query.page, query.pageSize)).limit(query.pageSize).lean<any[]>(),
    UnidentifiedReceiptModel.countDocuments(filter),
  ]);
  const lines = await linesOf(orgId, rows);
  return { data: rows.map((r) => toDTO(r, lines.get(String(r.bankTransactionId ?? "")))), meta: pageMeta(total, query.page, query.pageSize) };
}

/** The cards: what is still unidentified per currency, and how old. Filters other than status and age apply. */
export async function receiptSummary(orgId: string, query: UnidentifiedReceiptQuery): Promise<UnidentifiedReceiptSummary> {
  const filter = listFilter(orgId, { ...query, status: "pending", age: undefined });
  const rows = await UnidentifiedReceiptModel.find(filter).select("currency amountMinor allocations status receivedOn updatedAt").lean<any[]>();
  const by = new Map<string, UnidentifiedReceiptSummary["byCurrency"][number]>();
  for (const r of rows) {
    const cur = String(r.currency || "AED");
    const left = leftOf(r);
    if (left <= 0) continue;
    const c = by.get(cur) ?? { currency: cur, count: 0, leftMinor: 0, bands: UNIDENTIFIED_AGE_BANDS.map((b) => ({ key: b.key, label: b.label, count: 0, leftMinor: 0 })) };
    c.count++;
    c.leftMinor += left;
    const days = pendingDays(r);
    const band = c.bands[UNIDENTIFIED_AGE_BANDS.findIndex((b) => days >= b.min && days <= b.max)];
    if (band) { band.count++; band.leftMinor += left; }
    by.set(cur, c);
  }
  return { byCurrency: [...by.values()].sort((a, b) => b.leftMinor - a.leftMinor) };
}

export async function getReceipt(orgId: string, id: string): Promise<ReceiptDTO> {
  const r = await find(orgId, id);
  const lines = await linesOf(orgId, [r]);
  return toDTO(r, lines.get(String(r.bankTransactionId ?? "")));
}

async function find(orgId: string, id: string): Promise<any> {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Unidentified receipt not found");
  const r = await UnidentifiedReceiptModel.findOne({ _id: oid(id), organizationId: oid(orgId) }).lean<any>();
  if (!r) throw new AppError("NOT_FOUND", "Unidentified receipt not found");
  return r;
}

/** The receipt that owns a bank line (its money in, or the money it sent back) — for Banking's "whose line is it". */
export async function receiptOfLine(orgId: string, lineId: unknown): Promise<{ id: string; receiptNumber: string } | null> {
  const r = await UnidentifiedReceiptModel.findOne({
    organizationId: oid(orgId), status: { $ne: "voided" }, $or: [{ bankTransactionId: oid(lineId) }, { "returned.bankTransactionId": oid(lineId) }],
  }).select("receiptNumber").lean<any>();
  return r ? { id: String(r._id), receiptNumber: r.receiptNumber } : null;
}

/** Money-in lines matched to nothing — what a receipt can be made from. Newest first. */
export async function unmatchedLines(orgId: string, query: { bankAccountId?: string; q?: string }) {
  const filter: Record<string, unknown> = {
    organizationId: oid(orgId), amountMinor: { $gt: 0 }, "matches.0": { $exists: false }, status: { $ne: "duplicate" },
    $or: [{ transfer: null }, { transfer: { $exists: false } }, { "transfer.id": null }],
  };
  if (query.bankAccountId && Types.ObjectId.isValid(query.bankAccountId)) filter.accountId = oid(query.bankAccountId);
  const or = searchOr(query.q, ["description", "reference"]);
  if (or) filter.$and = [{ $or: or }];
  const lines = await BankTransaction.find(filter).sort({ date: -1, _id: -1 }).limit(200)
    .select("accountId accountName currency date description reference amountMinor isReconciled").lean<any[]>();
  return lines.map((l) => ({
    id: String(l._id), accountId: String(l.accountId), accountName: l.accountName ?? "", currency: l.currency ?? "AED", date: dateOnly(l.date),
    description: l.description ?? "", reference: l.reference ?? "", amountMinor: Number(l.amountMinor) || 0, reconciled: Boolean(l.isReconciled),
  }));
}

// ── Making one ────────────────────────────────────────────────────────────────────────────────────────────────

const matchOf = (r: { _id: unknown; receiptNumber: string; amountMinor: number }) =>
  ({ type: "unidentified_receipt", referenceId: String(r._id), referenceNumber: r.receiptNumber, amountMinor: r.amountMinor });

export async function createReceipt(orgId: string, userId: string, input: CreateUnidentifiedReceiptInput): Promise<ReceiptDTO> {
  const byName = await userName(orgId, userId);
  const attachments = await resolveAttachments(orgId, input.attachments ?? [], []);
  const _id = new Types.ObjectId();
  let line: any = null;
  let account: any;
  if (input.bankTransactionId) {
    line = await BankTransaction.findOne({ _id: oid(input.bankTransactionId), organizationId: oid(orgId) }).lean<any>();
    if (!line) throw new AppError("NOT_FOUND", "That bank line was not found");
    if (!(Number(line.amountMinor) > 0)) throw new AppError("VALIDATION_ERROR", "Only money in can be an unidentified receipt");
    if ((line.matches ?? []).length) throw new AppError("CONFLICT", "That line is matched to a record already — it is identified");
    if (line.transfer?.id) throw new AppError("CONFLICT", "That line is a transfer between your own accounts");
    if (line.status === "duplicate") throw new AppError("CONFLICT", "That line is marked duplicate");
    account = await BankAccount.findOne({ _id: line.accountId, organizationId: oid(orgId) }).select("accountName currency").lean<any>();
  } else {
    account = await BankAccount.findOne({ _id: oid(input.bankAccountId), organizationId: oid(orgId) }).select("accountName currency isActive").lean<any>();
    if (!account) throw new AppError("VALIDATION_ERROR", "That bank account is not one of this organization's");
    if (account.isActive === false) throw new AppError("VALIDATION_ERROR", `${account.accountName} is closed`);
    if (input.receivedOn! > new Date(Date.now() + DAY).toISOString().slice(0, 10)) throw new AppError("VALIDATION_ERROR", "The day it came in is in the future");
  }
  if (!account) throw new AppError("NOT_FOUND", "Its bank account was not found");
  const receiptNumber = await nextNumber(orgId, "unidentified_receipt", "UR-");
  const amountMinor = line ? Number(line.amountMinor) : input.amountMinor!;
  const receivedOn = line ? new Date(line.date) : new Date(input.receivedOn!);
  const reference = input.reference ?? line?.reference ?? "";
  const description = input.description ?? line?.description ?? "";

  // The line first: one taken on is claimed only if nobody matched it a moment ago.
  let lineId: Types.ObjectId;
  if (line) {
    const claimed = await BankTransaction.updateOne(
      { _id: line._id, "matches.0": { $exists: false } },
      { $set: { matches: [matchOf({ _id, receiptNumber, amountMinor })], status: "matched", adopted: true } },
    );
    if (!claimed.modifiedCount) throw new AppError("CONFLICT", "That line was matched a moment ago — look at it again");
    lineId = line._id;
  } else {
    const tx = await BankTransaction.create({
      organizationId: oid(orgId), accountId: account._id, accountName: account.accountName, currency: account.currency,
      date: receivedOn, description: `${receiptNumber} · ${description || "Unidentified receipt"}`.slice(0, 300), reference: String(reference || receiptNumber).slice(0, 200),
      amountMinor, type: "credit", runningBalanceMinor: 0, source: "manual", status: "matched",
      matches: [matchOf({ _id, receiptNumber, amountMinor })],
      notes: `Unidentified receipt ${receiptNumber} — it goes with the receipt`,
    });
    lineId = tx._id as Types.ObjectId;
    await recalculateRunningBalances(orgId, account._id);
  }
  try {
    await UnidentifiedReceiptModel.create({
      _id, organizationId: oid(orgId), receiptNumber, status: "open", receivedOn, bankAccountId: account._id, accountName: account.accountName,
      currency: String(account.currency || "AED"), amountMinor, bankTransactionId: lineId, lineMadeHere: !line,
      reference, pspReference: input.pspReference ?? "", description, notes: input.notes ?? "", attachments,
      createdById: oid(userId), createdByName: byName,
    });
  } catch (err) {
    if (line) await BankTransaction.updateOne({ _id: lineId }, { $set: { matches: [], status: "unmatched", adopted: false } });
    else {
      await BankTransaction.deleteOne({ _id: lineId });
      await recalculateRunningBalances(orgId, account._id);
    }
    throw err;
  }
  return getReceipt(orgId, String(_id));
}

export async function updateReceipt(orgId: string, id: string, input: UpdateUnidentifiedReceiptInput): Promise<ReceiptDTO> {
  const r = await find(orgId, id);
  if (r.status === "voided") throw new AppError("CONFLICT", `${r.receiptNumber} is voided`);
  const set: Record<string, unknown> = {};
  if (input.departmentId !== undefined) {
    if (input.departmentId) {
      const { Department } = await import("../department/department.model");
      const d = await Department.findOne({ _id: oid(input.departmentId), organizationId: oid(orgId) }).select("name").lean<any>();
      if (!d) throw new AppError("VALIDATION_ERROR", "That department is not one of this organization's");
      Object.assign(set, { departmentId: d._id, departmentName: d.name ?? "" });
    } else Object.assign(set, { departmentId: null, departmentName: "" });
  }
  if (input.assignedToId !== undefined) {
    if (input.assignedToId) {
      const u = await User.findOne({ _id: oid(input.assignedToId), "memberships.organizationId": orgId }).select("name").lean<any>();
      if (!u) throw new AppError("VALIDATION_ERROR", "That person is not in this organization");
      Object.assign(set, { assignedToId: u._id, assignedToName: u.name ?? "" });
    } else Object.assign(set, { assignedToId: null, assignedToName: "" });
  }
  if (input.customerId !== undefined) {
    if (input.customerId) {
      const { Customer } = await import("../customer/customer.model");
      const c = await Customer.findOne({ _id: oid(input.customerId), organizationId: oid(orgId) }).select("name displayName").lean<any>();
      if (!c) throw new AppError("VALIDATION_ERROR", "That customer is not one of this organization's");
      Object.assign(set, { customerId: c._id, customerName: c.displayName || c.name || "" });
    } else Object.assign(set, { customerId: null, customerName: "" });
  }
  for (const k of ["pspReference", "description", "notes"] as const) if (input[k] !== undefined) set[k] = input[k];
  if (input.attachments !== undefined) set.attachments = await resolveAttachments(orgId, input.attachments, r.attachments ?? []);
  await UnidentifiedReceiptModel.updateOne({ _id: r._id }, { $set: set });
  return getReceipt(orgId, id);
}

// ── Allocating ────────────────────────────────────────────────────────────────────────────────────────────────

/** What a payment brings into its account, in the receipt's currency — or why it can't be allocated from it. */
function landedFor(inv: any, p: any, currency: string): { amountMinor: number } | { blocked: string } {
  if (p.unidentifiedReceiptId) return { blocked: "allocated from an unidentified receipt already" };
  if (p.lateEntry?.state === "pending") return { blocked: "entered late and waiting for a manager" };
  const net = (Number(p.amountMinor) || 0) - (Number(p.chargesMinor) || 0);
  if (p.bankAccountId && Number(p.bankAmountMinor) > 0) {
    const cur = String(p.bankCurrency || inv.currency || "AED");
    if (cur === currency) return { amountMinor: Number(p.bankAmountMinor) };
  }
  if (String(inv.currency || "AED") === currency && net > 0) return { amountMinor: net };
  const paidIn = p.original?.currency ? String(p.original.currency) : "";
  if (paidIn === currency && Number(p.original.amountMinor) > 0) return { amountMinor: Number(p.original.amountMinor) };
  return { blocked: `paid in ${inv.currency}, the receipt is in ${currency}` };
}

/** Invoice payments that could be this receipt's money: same amount and account within 5 days first, then the rest. */
export async function receiptCandidates(orgId: string, id: string, q?: string): Promise<UnidentifiedReceiptCandidate[]> {
  const r = await find(orgId, id);
  const { Invoice } = await import("../invoice/invoice.model");
  const around = new Date(r.receivedOn).getTime();
  const filter: Record<string, unknown> = { organizationId: oid(orgId), status: { $nin: ["void", "voided", "draft"] }, "payments.0": { $exists: true } };
  const or = searchOr(q, ["invoiceNumber", "customerName", "payments.reference", "payments.receiptNumber"]);
  if (or) filter.$or = or;
  else filter.payments = { $elemMatch: { paidOn: { $gte: new Date(around - 30 * DAY), $lte: new Date(around + 30 * DAY) } } };
  const invoices = await Invoice.find(filter).sort({ updatedAt: -1 }).limit(300)
    .select("invoiceNumber customerName currency payments").lean<any[]>();
  const accounts = new Map((await BankAccount.find({ organizationId: oid(orgId) }).select("accountName").lean<any[]>()).map((a) => [String(a._id), a.accountName as string]));
  const out: UnidentifiedReceiptCandidate[] = [];
  for (const inv of invoices) {
    for (const p of inv.payments ?? []) {
      const t = new Date(p.paidOn).getTime();
      if (!or && Math.abs(t - around) > 30 * DAY) continue;
      const landed = landedFor(inv, p, r.currency);
      const amount = "amountMinor" in landed ? landed.amountMinor : 0;
      const strong = "amountMinor" in landed && amount === leftOf(r) && String(p.bankAccountId ?? "") === String(r.bankAccountId) && Math.abs(t - around) <= 5 * DAY;
      out.push({
        invoiceId: String(inv._id), invoiceNumber: inv.invoiceNumber ?? "", paymentId: String(p._id), customerName: inv.customerName ?? "",
        paidOn: dateOnly(p.paidOn), method: paymentMethodLabel(p.method) || p.method || "", reference: p.reference || p.receiptNumber || "",
        accountName: p.bankAccountId ? accounts.get(String(p.bankAccountId)) ?? "" : "", amountMinor: amount, currency: r.currency, strong,
        ...("blocked" in landed ? { blocked: landed.blocked } : amount > leftOf(r) ? { blocked: `more than the ${formatMoney(leftOf(r), r.currency)} still open` } : {}),
      });
    }
  }
  return out
    .sort((a, b) => Number(b.strong) - Number(a.strong) || Number(!!a.blocked) - Number(!!b.blocked) || Math.abs(new Date(a.paidOn).getTime() - around) - Math.abs(new Date(b.paidOn).getTime() - around))
    .slice(0, 60);
}

/** Open receipts that could be a payment's money — shown on the invoice when a payment is recorded. */
export async function openReceiptsFor(orgId: string, input: { amountMinor: number; currency: string; bankAccountId?: string; paidOn?: string }) {
  const filter: Record<string, unknown> = { organizationId: oid(orgId), status: { $in: PENDING }, currency: String(input.currency || "AED").toUpperCase() };
  const rows = await UnidentifiedReceiptModel.find(filter).sort({ receivedOn: 1 }).limit(200).lean<any[]>();
  const when = input.paidOn ? new Date(input.paidOn).getTime() : Date.now();
  return rows.filter((r) => leftOf(r) >= input.amountMinor).map((r) => ({
    ...toDTO(r),
    strong: leftOf(r) === input.amountMinor && (!input.bankAccountId || String(r.bankAccountId) === input.bankAccountId) && Math.abs(new Date(r.receivedOn).getTime() - when) <= 5 * DAY,
  })).sort((a, b) => Number(b.strong) - Number(a.strong)).slice(0, 20);
}

export async function allocateReceipt(orgId: string, userId: string, id: string, input: AllocateUnidentifiedReceiptInput): Promise<ReceiptDTO> {
  const byName = await userName(orgId, userId);
  const r = await find(orgId, id);
  if (!PENDING.includes(r.status)) throw new AppError("CONFLICT", `${r.receiptNumber} is ${r.status.replace("_", " ")} — nothing left to allocate`);
  const { Invoice } = await import("../invoice/invoice.model");
  const inv = await Invoice.findOne({ _id: oid(input.invoiceId), organizationId: oid(orgId) }).lean<any>();
  if (!inv) throw new AppError("NOT_FOUND", "Invoice not found");
  const p = (inv.payments ?? []).find((x: any) => String(x._id) === input.paymentId);
  if (!p) throw new AppError("NOT_FOUND", "That payment is not on the invoice");
  const landed = landedFor(inv, p, r.currency);
  if ("blocked" in landed) throw new AppError("CONFLICT", `${inv.invoiceNumber}'s payment is ${landed.blocked}`);
  if (landed.amountMinor > leftOf(r)) {
    throw new AppError("VALIDATION_ERROR", `${inv.invoiceNumber}'s payment is ${formatMoney(landed.amountMinor, r.currency)} — ${r.receiptNumber} has ${formatMoney(leftOf(r), r.currency)} left`);
  }
  // Its own line goes: not once a bank statement was reconciled against it.
  const { assertLineMovable, syncPaymentLine } = await import("../invoice/payment-bank");
  await assertLineMovable(orgId, p);

  const allocationId = new Types.ObjectId();
  // The receipt first, only if nobody allocated from it a moment ago (what is left is what it was).
  const before = r.allocations ?? [];
  const pushed = await UnidentifiedReceiptModel.updateOne(
    { _id: r._id, status: { $in: PENDING }, allocations: { $size: before.length } },
    { $push: { allocations: {
      _id: allocationId, invoiceId: inv._id, invoiceNumber: inv.invoiceNumber ?? "", paymentId: p._id, customerName: inv.customerName ?? "",
      amountMinor: landed.amountMinor, previousAccountId: p.bankAccountId ?? null, allocatedAt: new Date(), allocatedById: oid(userId), allocatedByName: byName,
    } } },
  );
  if (!pushed.modifiedCount) throw new AppError("CONFLICT", `${r.receiptNumber} was changed a moment ago — look at it again`);
  const claimed = await Invoice.updateOne(
    { _id: inv._id, payments: { $elemMatch: { _id: p._id, unidentifiedReceiptId: null } } },
    { $set: { "payments.$.unidentifiedReceiptId": r._id, "payments.$.bankAccountId": r.bankAccountId, "payments.$.bankNote": "" } },
  );
  if (!claimed.modifiedCount) {
    await UnidentifiedReceiptModel.updateOne({ _id: r._id }, { $pull: { allocations: { _id: allocationId } } });
    throw new AppError("CONFLICT", `${inv.invoiceNumber}'s payment was allocated a moment ago — look at it again`);
  }
  await syncPaymentLine(inv, p._id);
  await settle(orgId, String(r._id));
  return getReceipt(orgId, id);
}

/** Status, and the receipt line's matches: the receipt, then each invoice it gave money to. */
async function settle(orgId: string, id: string): Promise<void> {
  const r = await UnidentifiedReceiptModel.findById(id).lean<any>();
  if (!r) return;
  const status = r.status === "returned" || r.status === "voided" ? r.status : statusOf(r);
  await UnidentifiedReceiptModel.updateOne({ _id: r._id }, { $set: { status } });
  if (!r.bankTransactionId || r.status === "voided") return;
  const matches = [
    matchOf(r),
    ...activeAllocations(r).map((a) => ({ type: "invoice", referenceId: String(a.invoiceId), referenceNumber: a.invoiceNumber || "", amountMinor: Number(a.amountMinor) || 0 })),
  ];
  await BankTransaction.updateOne({ _id: r.bankTransactionId, organizationId: oid(orgId) }, { $set: { matches, status: "matched" } });
}

export async function unallocateReceipt(orgId: string, userId: string, id: string, allocationId: string, input: UnallocateUnidentifiedReceiptInput): Promise<ReceiptDTO> {
  const byName = await userName(orgId, userId);
  const r = await find(orgId, id);
  if (r.status === "voided") throw new AppError("CONFLICT", `${r.receiptNumber} is voided`);
  const a = (r.allocations ?? []).find((x: any) => String(x._id) === allocationId);
  if (!a) throw new AppError("NOT_FOUND", "That allocation is not on the receipt");
  if (a.reversedAt) throw new AppError("CONFLICT", "That allocation was taken back already");
  if (r.status === "returned") throw new AppError("CONFLICT", `${r.receiptNumber} was sent back — its allocations stay as they were`);
  const marked = await UnidentifiedReceiptModel.updateOne(
    { _id: r._id, allocations: { $elemMatch: { _id: a._id, reversedAt: null } } },
    { $set: { "allocations.$.reversedAt": new Date(), "allocations.$.reversedByName": byName, "allocations.$.reversedReason": input.reason } },
  );
  if (!marked.modifiedCount) throw new AppError("CONFLICT", "That allocation was taken back a moment ago");
  // The payment gets a line of its own again, in the account it had before.
  const { Invoice } = await import("../invoice/invoice.model");
  await Invoice.updateOne(
    { _id: a.invoiceId, payments: { $elemMatch: { _id: a.paymentId, unidentifiedReceiptId: r._id } } },
    { $set: { "payments.$.unidentifiedReceiptId": null, "payments.$.bankAccountId": a.previousAccountId ?? r.bankAccountId } },
  );
  const inv = await Invoice.findById(a.invoiceId).lean<any>();
  if (inv) {
    const { syncPaymentLine } = await import("../invoice/payment-bank");
    await syncPaymentLine(inv, a.paymentId);
  }
  await settle(orgId, String(r._id));
  return getReceipt(orgId, id);
}

/** The allocation behind a payment — so a deleted invoice or payment can tell its receipt. */
export async function receiptOfPayment(orgId: string, paymentId: unknown) {
  return UnidentifiedReceiptModel.findOne({ organizationId: oid(orgId), allocations: { $elemMatch: { paymentId: oid(paymentId), reversedAt: null } } })
    .select("receiptNumber").lean<any>();
}

// ── Sent back, voided ─────────────────────────────────────────────────────────────────────────────────────────

export async function returnReceipt(orgId: string, userId: string, id: string, input: ReturnUnidentifiedReceiptInput): Promise<ReceiptDTO> {
  const byName = await userName(orgId, userId);
  const r = await find(orgId, id);
  if (!PENDING.includes(r.status)) throw new AppError("CONFLICT", `${r.receiptNumber} is ${r.status.replace("_", " ")}`);
  const left = leftOf(r);
  if (left <= 0) throw new AppError("CONFLICT", `Nothing of ${r.receiptNumber} is still open`);
  if (input.returnedOn < dateOnly(r.receivedOn)) throw new AppError("VALIDATION_ERROR", "It can't go back before it came in");
  if (input.returnedOn > new Date(Date.now() + DAY).toISOString().slice(0, 10)) throw new AppError("VALIDATION_ERROR", "The day it went back is in the future");
  const claimed = await UnidentifiedReceiptModel.updateOne(
    { _id: r._id, status: { $in: PENDING }, allocations: { $size: (r.allocations ?? []).length } },
    { $set: { status: "returned", returned: { on: new Date(input.returnedOn), amountMinor: left, reference: input.reference ?? "", reason: input.reason, byName, bankTransactionId: null } } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${r.receiptNumber} was changed a moment ago — look at it again`);
  const tx = await BankTransaction.create({
    organizationId: oid(orgId), accountId: r.bankAccountId, accountName: r.accountName, currency: r.currency,
    date: new Date(input.returnedOn), description: `${r.receiptNumber} sent back · ${input.reason}`.slice(0, 300), reference: String(input.reference || r.receiptNumber).slice(0, 200),
    amountMinor: -left, type: "debit", runningBalanceMinor: 0, source: "manual", status: "matched",
    matches: [matchOf({ _id: r._id, receiptNumber: r.receiptNumber, amountMinor: left })],
    notes: `Unidentified receipt ${r.receiptNumber} sent back to the sender — it goes with the receipt`,
  });
  await recalculateRunningBalances(orgId, r.bankAccountId);
  await UnidentifiedReceiptModel.updateOne({ _id: r._id }, { $set: { "returned.bankTransactionId": tx._id } });
  return getReceipt(orgId, id);
}

export async function voidReceipt(orgId: string, userId: string, id: string, input: VoidUnidentifiedReceiptInput): Promise<ReceiptDTO> {
  const byName = await userName(orgId, userId);
  const r = await find(orgId, id);
  if (r.status === "voided") throw new AppError("CONFLICT", `${r.receiptNumber} is voided already`);
  if (activeAllocations(r).length) throw new AppError("CONFLICT", `${r.receiptNumber} has money allocated — take those back first`);
  if (r.status === "returned") throw new AppError("CONFLICT", `${r.receiptNumber} was sent back — it stays as it is`);
  const line = r.bankTransactionId ? await BankTransaction.findOne({ _id: r.bankTransactionId, organizationId: oid(orgId) }).lean<any>() : null;
  if (line && r.lineMadeHere && line.isReconciled) {
    const acc = await BankAccount.findById(line.accountId).select("accountType").lean<any>();
    if (acc?.accountType !== "petty_cash") throw new AppError("CONFLICT", `Its line in ${line.accountName} has been reconciled against a bank statement — reopen that reconciliation first`);
  }
  const claimed = await UnidentifiedReceiptModel.updateOne(
    { _id: r._id, status: { $in: PENDING }, allocations: { $size: (r.allocations ?? []).length } },
    { $set: { status: "voided", voidedAt: new Date(), voidedByName: byName, voidReason: input.reason } },
  );
  if (!claimed.modifiedCount) throw new AppError("CONFLICT", `${r.receiptNumber} was changed a moment ago — look at it again`);
  if (line) {
    if (r.lineMadeHere) {
      await BankTransaction.deleteOne({ _id: line._id });
      await recalculateRunningBalances(orgId, line.accountId);
    } else {
      // Let go, not deleted: it stays in the account as it was, matched to nothing.
      await BankTransaction.updateOne({ _id: line._id }, { $set: { matches: [], status: "unmatched", adopted: false } });
    }
  }
  return getReceipt(orgId, id);
}

/**
 * For Root's Report Org (2026-12-22, "unrecognised receipts"): what is still unidentified now, per currency and by age,
 * the oldest of it, and what came in and was cleared in the period asked. Read only. Receipts say no CRM, so this is
 * the organization's whole.
 */
export async function unidentifiedOverview(orgId: string, period: { from: string; to: string }, now = Date.now()) {
  const org = oid(orgId);
  const [pending, inPeriod] = await Promise.all([
    UnidentifiedReceiptModel.find({ organizationId: org, status: { $in: PENDING } })
      .select("receiptNumber currency amountMinor allocations status receivedOn updatedAt accountName assignedToName departmentName reference")
      .lean<any[]>(),
    UnidentifiedReceiptModel.find({ organizationId: org, receivedOn: { $gte: new Date(period.from), ...throughDay(period.to) } })
      .select("currency amountMinor allocations status receivedOn updatedAt")
      .lean<any[]>(),
  ]);
  const by = new Map<string, UnidentifiedReceiptSummary["byCurrency"][number] & { oldestDays: number }>();
  for (const r of pending) {
    const left = leftOf(r);
    if (left <= 0) continue;
    const cur = String(r.currency || "AED");
    const c = by.get(cur) ?? { currency: cur, count: 0, leftMinor: 0, oldestDays: 0, bands: UNIDENTIFIED_AGE_BANDS.map((b) => ({ key: b.key, label: b.label, count: 0, leftMinor: 0 })) };
    const days = pendingDays(r, now);
    c.count++; c.leftMinor += left; c.oldestDays = Math.max(c.oldestDays, days);
    const band = c.bands[UNIDENTIFIED_AGE_BANDS.findIndex((b) => days >= b.min && days <= b.max)];
    if (band) { band.count++; band.leftMinor += left; }
    by.set(cur, c);
  }
  const oldest = pending
    .filter((r) => leftOf(r) > 0)
    .sort((a, b) => new Date(a.receivedOn).getTime() - new Date(b.receivedOn).getTime())
    .slice(0, 5)
    .map((r) => ({
      receiptNumber: r.receiptNumber, receivedOn: dateOnly(r.receivedOn), days: pendingDays(r, now), status: r.status as "open" | "part_allocated",
      currency: r.currency, amountMinor: Number(r.amountMinor) || 0, leftMinor: leftOf(r), accountName: r.accountName ?? "",
      reference: r.reference ?? "", assignedTo: r.assignedToName ?? "", department: r.departmentName ?? "",
    }));
  // Came in during the period, per currency; and of that, how much is now identified (allocated to a payment).
  const period$ = new Map<string, { currency: string; receivedCount: number; receivedMinor: number; identifiedMinor: number; returnedMinor: number }>();
  for (const r of inPeriod) {
    if (r.status === "voided") continue;
    const cur = String(r.currency || "AED");
    const p = period$.get(cur) ?? { currency: cur, receivedCount: 0, receivedMinor: 0, identifiedMinor: 0, returnedMinor: 0 };
    p.receivedCount++;
    p.receivedMinor += Number(r.amountMinor) || 0;
    p.identifiedMinor += allocatedOf(r);
    if (r.status === "returned") p.returnedMinor += Math.max(0, (Number(r.amountMinor) || 0) - allocatedOf(r));
    period$.set(cur, p);
  }
  return {
    asOf: new Date(now).toISOString().slice(0, 10),
    byCurrency: [...by.values()].sort((a, b) => b.leftMinor - a.leftMinor),
    oldest,
    period: [...period$.values()].sort((a, b) => b.receivedMinor - a.receivedMinor),
  };
}
