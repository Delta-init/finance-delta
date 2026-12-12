import { Types } from "mongoose";
import type { AddStatementLineInput, CheckStatementInput, MatchStatementGroupInput, ReconciliationSession as ReconciliationSessionDTO, StatementCheck, StatementCheckBookLine, StatementCheckLine } from "@delta/shared";
import { createExpenseSchema } from "@delta/shared";
import { AppError } from "../../lib/http";
import { BankAccount } from "./bank-account.model";
import { BankTransaction } from "./bank-transaction.model";
import { ReconciliationSession } from "./reconciliation.model";
import { matchStatement, type BookLine, type StatementLine } from "./statement-match";

/**
 * Reconciling by uploading the bank statement (the user, 2026-11-07: "we provide a template, they upload it on the
 * form, we check it ourselves — if it is correct it reconciles, otherwise how much and which transaction is not
 * correct"). The browser reads the file (template or the bank's own export) into lines; here they are kept with the
 * session, checked against the account's lines (statement-match.ts), and what matched is ticked with the statement's
 * day — the session's difference worked out as for lines ticked by hand. What doesn't match is listed: an amount
 * that differs (its difference recordable as a bank charge, one click), a line the books lack (added to them, one
 * click), a book line the statement lacks. Bank, card and loan accounts: a petty cash tin is counted, not statemented.
 */

/** How far apart a statement line's day and its book line's may be: banks often post a day or two later. */
export const STATEMENT_WINDOW_DAYS = 3;
const DAY = 86_400_000;
const dayOf = (d: Date) => new Date(d).toISOString().slice(0, 10);
const oid = (id: string) => new Types.ObjectId(id);

async function openSession(orgId: string, accountId: string, sessionId: string) {
  const session = await ReconciliationSession.findOne({ _id: oid(sessionId), organizationId: oid(orgId), accountId: oid(accountId) });
  if (!session) throw new AppError("NOT_FOUND", "Reconciliation not found");
  if (session.status !== "open") throw new AppError("CONFLICT", "This reconciliation is completed — reopen it to check a statement against it");
  const account = await BankAccount.findOne({ _id: oid(accountId), organizationId: oid(orgId) }).select("accountType accountName currency").lean<any>();
  if (!account) throw new AppError("NOT_FOUND", "Bank account not found");
  if (account.accountType === "petty_cash") throw new AppError("CONFLICT", "A petty cash tin is counted, not reconciled against a statement — use Count the cash");
  return { session, account };
}

/** The statement file, kept with the reconciliation as evidence. */
export async function uploadStatementFile(orgId: string, accountId: string, sessionId: string, file: { buffer: Buffer; originalName: string; mimeType: string }) {
  const { session } = await openSession(orgId, accountId, sessionId);
  const { uploadFile, storageConfigured } = await import("../../lib/storage");
  if (!storageConfigured()) throw new AppError("VALIDATION_ERROR", "File storage is not configured");
  const safe = file.originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  const up = await uploadFile({ key: `bank-statements/${orgId}/${sessionId}/${Date.now()}-${safe}`, buffer: file.buffer, mimeType: file.mimeType, originalName: file.originalName });
  session.set("statementFile", { name: file.originalName.slice(0, 200), key: up.key, url: up.url, uploadedAt: new Date() });
  await session.save();
  return { name: file.originalName, url: up.url };
}

/** The statement checked against the books; what matched ticked. Lines left out: the ones uploaded last. */
export async function checkStatement(orgId: string, accountId: string, sessionId: string, input: CheckStatementInput): Promise<{ check: StatementCheck; session: ReconciliationSessionDTO }> {
  const { session } = await openSession(orgId, accountId, sessionId);
  const s = session as unknown as {
    statementLines?: Array<{ date: string; description: string; reference: string; amountMinor: number; balanceMinor: number | null }>;
    statementPairs?: Array<{ index: number; indexes?: number[]; bookLineIds: Types.ObjectId[] }>;
    statementFileName?: string; periodFrom?: Date; periodTo?: Date; statementBalanceMinor: number;
  };
  if (input.lines?.length) {
    // A new statement: its lines replace the last, and pairs recorded against the last go with them.
    session.set("statementLines", input.lines.map((l) => ({
      date: l.date, description: l.description ?? "", reference: l.reference ?? "", amountMinor: l.amountMinor, balanceMinor: l.balanceMinor ?? null,
    })));
    session.set("statementPairs", []);
    session.set("statementFileName", input.fileName ?? "");
    await session.save();
  }
  // As plain values: a stored line is a sub-document, whose fields a spread doesn't copy.
  const stored = (session.toObject() as unknown as { statementLines?: typeof s.statementLines; statementPairs?: typeof s.statementPairs });
  const lines = (stored.statementLines ?? []).map((l, index) => ({
    date: l.date, description: l.description ?? "", reference: l.reference ?? "", amountMinor: l.amountMinor, balanceMinor: l.balanceMinor ?? null, index,
  }));
  if (!lines.length) throw new AppError("VALIDATION_ERROR", "Upload the statement first");

  // The period: the reconciliation's, else the statement's own first and last day.
  const sorted = lines.map((l) => l.date).sort();
  const from = s.periodFrom ? dayOf(s.periodFrom) : sorted[0]!;
  const to = s.periodTo ? dayOf(s.periodTo) : sorted[sorted.length - 1]!;
  const lo = new Date(Date.parse(`${from}T00:00:00Z`) - STATEMENT_WINDOW_DAYS * DAY);
  const hi = new Date(Date.parse(`${to}T00:00:00Z`) + (STATEMENT_WINDOW_DAYS + 1) * DAY);
  const docs = await BankTransaction.find({
    organizationId: oid(orgId), accountId: oid(accountId),
    $or: [
      { isReconciled: { $ne: true }, date: { $gte: lo, $lt: hi } },
      { _id: { $in: session.reconciledTransactionIds ?? [] } },
    ],
  }).select("date description reference amountMinor").lean<any[]>();
  const book: BookLine[] = docs.map((d) => ({ id: String(d._id), date: dayOf(d.date), amountMinor: d.amountMinor ?? 0, reference: d.reference ?? "", description: d.description ?? "" }));
  const bookById = new Map(book.map((b) => [b.id, b]));

  const stmt: StatementLine[] = lines.map((l) => ({ index: l.index, date: l.date, amountMinor: l.amountMinor, reference: l.reference, description: l.description }));
  const pairs = (stored.statementPairs ?? []).map((p) => ({ index: p.index, ...(p.indexes?.length ? { indexes: [...p.indexes] } : {}), bookLineIds: p.bookLineIds.map(String) }));
  const { results, unmatchedBookIds } = matchStatement(stmt, book, { windowDays: STATEMENT_WINDOW_DAYS, pairs });

  // What matched is ticked, each with the statement's day where it isn't the line's own; the difference follows.
  const ticked: string[] = [];
  const statementDates: Record<string, string> = {};
  for (const r of results) {
    if (r.status !== "matched") continue;
    const day = lines[r.index]!.date;
    for (const id of r.bookLineIds) {
      if (ticked.includes(id)) continue; // a group: its book lines once
      ticked.push(id);
      const b = bookById.get(id);
      if (b && b.date !== day && day <= dayOf(session.statementDate as unknown as Date)) statementDates[id] = day;
    }
  }
  const { updateReconciliation } = await import("./banking.service");
  const updated = await updateReconciliation(orgId, sessionId, { reconciledTransactionIds: ticked, statementDates });

  const view = (b: BookLine): StatementCheckBookLine => ({ id: b.id, date: b.date, description: b.description, reference: b.reference, amountMinor: b.amountMinor });
  const checkLines: StatementCheckLine[] = results.map((r) => {
    const l = lines[r.index]!;
    return {
      index: r.index, date: l.date, description: l.description, reference: l.reference, amountMinor: l.amountMinor, balanceMinor: l.balanceMinor ?? null,
      status: r.status, bookLines: r.bookLineIds.map((id) => bookById.get(id)).filter((b): b is BookLine => !!b).map(view),
      ...(r.differenceMinor !== undefined ? { differenceMinor: r.differenceMinor } : {}),
      ...(r.groupIndexes ? { groupIndexes: r.groupIndexes } : {}),
    };
  });
  const notOnStatement = unmatchedBookIds.map((id) => bookById.get(id)!).filter((b) => b.date >= from && b.date <= to).sort((a, b) => a.date.localeCompare(b.date)).map(view);
  const balances = lines.filter((l) => l.balanceMinor !== null && l.balanceMinor !== undefined);
  const fileClosingMinor = balances.length ? balances[balances.length - 1]!.balanceMinor! : null;
  const count = (st: StatementCheckLine["status"]) => checkLines.filter((l) => l.status === st).length;
  const unexplainedMinor = checkLines.reduce((t, l) => t + (l.status === "amount_differs" ? l.differenceMinor ?? 0 : l.status === "not_in_books" ? l.amountMinor : 0), 0)
    - notOnStatement.reduce((t, b) => t + b.amountMinor, 0);
  const check: StatementCheck = {
    checkedAt: new Date().toISOString(),
    fileName: s.statementFileName ?? "",
    windowDays: STATEMENT_WINDOW_DAYS,
    lines: checkLines,
    notOnStatement,
    summary: {
      statementLines: checkLines.length, matched: count("matched"), amountDiffers: count("amount_differs"), notInBooks: count("not_in_books"),
      notOnStatement: notOnStatement.length,
      inMinor: lines.filter((l) => l.amountMinor > 0).reduce((t, l) => t + l.amountMinor, 0),
      outMinor: -lines.filter((l) => l.amountMinor < 0).reduce((t, l) => t + l.amountMinor, 0),
      unexplainedMinor,
      fileClosingMinor,
      closingAgrees: fileClosingMinor === null ? null : fileClosingMinor === s.statementBalanceMinor,
    },
    allMatch: count("matched") === checkLines.length && notOnStatement.length === 0 && updated.differenceMinor === 0,
  };
  await ReconciliationSession.updateOne({ _id: session._id }, { $set: { statementCheck: check } });
  return { check, session: { ...updated, statementCheck: check } };
}

/**
 * Lines matched by hand (the user, 2026-12-12: one bank transaction against several records, several against one, or
 * several against several): statement lines with the account's lines they are, when both sides add up to the same.
 * A line already in another match by hand leaves it. Refused when a Bank Charges expense would be matched beside a
 * payment that already carries its charges — the charges counted twice.
 */
export async function matchStatementGroup(orgId: string, accountId: string, sessionId: string, input: MatchStatementGroupInput) {
  const { session, account } = await openSession(orgId, accountId, sessionId);
  const stored = session.toObject() as unknown as {
    statementLines?: Array<{ amountMinor: number }>; statementPairs?: Array<{ index: number; indexes?: number[]; bookLineIds: Types.ObjectId[] }>;
  };
  const indexes = [...new Set(input.indexes)].sort((a, b) => a - b);
  const ids = [...new Set(input.bookLineIds)];
  if (indexes.some((i) => !stored.statementLines?.[i])) throw new AppError("NOT_FOUND", "That statement line isn't in the statement — check it again");
  const lines = await BankTransaction.find({ _id: { $in: ids.map(oid) }, organizationId: oid(orgId), accountId: oid(accountId) })
    .select("amountMinor isReconciled description").lean<any[]>();
  if (lines.length !== ids.length) throw new AppError("NOT_FOUND", "A line picked isn't in this account");
  const mine = new Set((session.reconciledTransactionIds ?? []).map(String));
  const elsewhere = lines.find((l) => l.isReconciled && !mine.has(String(l._id)));
  if (elsewhere) throw new AppError("CONFLICT", `"${elsewhere.description}" is reconciled already, in another reconciliation`);
  // A charge counted twice first: it is why such lines don't add up.
  await refuseDoubleCharges(orgId, ids);
  const statementSum = indexes.reduce((t, i) => t + stored.statementLines![i]!.amountMinor, 0);
  const bookSum = lines.reduce((t, l) => t + (l.amountMinor ?? 0), 0);
  if (statementSum !== bookSum) {
    const { formatMinor } = await import("../payroll/money");
    const cur = String((account as { currency?: string }).currency || "AED");
    throw new AppError("VALIDATION_ERROR", `They don't add up: the statement ${formatMinor(statementSum, cur)}, the books ${formatMinor(bookSum, cur)} — off by ${formatMinor(Math.abs(statementSum - bookSum), cur)}`);
  }
  // Out of any other match by hand that had one of these.
  const pairs = (stored.statementPairs ?? []).filter((p) => {
    const pi = p.indexes?.length ? p.indexes : [p.index];
    return !pi.some((i) => indexes.includes(i)) && !p.bookLineIds.some((b) => ids.includes(String(b)));
  });
  pairs.push({ index: indexes[0]!, indexes, bookLineIds: ids.map(oid) });
  session.set("statementPairs", pairs);
  await session.save();
  return checkStatement(orgId, accountId, sessionId, {} as CheckStatementInput);
}

/** A match by hand (or a charge pair) taken apart: its lines are matched afresh. */
export async function unmatchStatementGroup(orgId: string, accountId: string, sessionId: string, index: number) {
  const { session } = await openSession(orgId, accountId, sessionId);
  const stored = session.toObject() as unknown as { statementPairs?: Array<{ index: number; indexes?: number[]; bookLineIds: Types.ObjectId[] }> };
  const pairs = (stored.statementPairs ?? []).filter((p) => !(p.indexes?.length ? p.indexes : [p.index]).includes(index));
  session.set("statementPairs", pairs);
  await session.save();
  return checkStatement(orgId, accountId, sessionId, {} as CheckStatementInput);
}

/** A Bank Charges expense matched beside a payment that carries its own charges: the charges would count twice. */
async function refuseDoubleCharges(orgId: string, ids: string[]): Promise<void> {
  if (ids.length < 2) return;
  const { Expense } = await import("../expense/expense.model");
  const { PayrollRun } = await import("../payroll/payroll-run.model");
  const lineIds = ids.map(oid);
  const [expenses, runs] = await Promise.all([
    Expense.find({ organizationId: oid(orgId), bankTransactionId: { $in: lineIds }, status: { $ne: "voided" } }).select("expenseNumber category subcategory chargesMinor").lean<any[]>(),
    PayrollRun.find({ organizationId: oid(orgId), "payments.bankTransactionId": { $in: lineIds } }).select("payments.paymentId payments.bankTransactionId payments.chargesMinor").lean<any[]>(),
  ]);
  const chargeExpense = expenses.find((e) => e.category === "bank_fees" && String(e.subcategory ?? "").startsWith("bank_charges") && !(Number(e.chargesMinor) > 0));
  if (!chargeExpense) return;
  const carrying = [
    ...expenses.filter((e) => Number(e.chargesMinor) > 0).map((e) => e.expenseNumber as string),
    ...runs.flatMap((r) => (r.payments ?? []).filter((p: any) => ids.includes(String(p.bankTransactionId)) && Number(p.chargesMinor) > 0).map((p: any) => p.paymentId as string)),
  ];
  if (carrying.length) {
    throw new AppError("CONFLICT", `${carrying.join(", ")} already carries its bank charges — ${chargeExpense.expenseNumber} would count them twice. Clear one of them first.`);
  }
}

function lineAt(session: { toObject(): unknown }, index: number) {
  const s = session.toObject() as { statementLines?: Array<{ date: string; description: string; reference: string; amountMinor: number }>; statementCheck?: StatementCheck };
  const line = s.statementLines?.[index];
  const checked = s.statementCheck?.lines.find((l) => l.index === index);
  if (!line || !checked) throw new AppError("NOT_FOUND", "That statement line isn't in the last check — check the statement again");
  return { line, checked };
}

/** An expense paid from the account, as the statement shows it — dated by the statement, no late-entry approval asked. */
async function paidExpense(orgId: string, userId: string, account: { _id: unknown; currency?: string }, x: {
  date: string; amountMinor: number; description: string; reference: string; category: string; subcategory: string;
}): Promise<string> {
  const { createExpense } = await import("../expense/expense.service");
  const { Expense } = await import("../expense/expense.model");
  const made = await createExpense(orgId, userId, createExpenseSchema.parse({
    category: x.category, subcategory: x.subcategory, description: x.description.slice(0, 500) || "From the bank statement",
    expenseDate: x.date, amountMinor: x.amountMinor, currency: account.currency ?? "AED", paymentMethod: "bank_transfer",
    bankAccountId: String(account._id), paidOn: x.date, reference: x.reference.slice(0, 100), requiresApproval: false,
    notes: "Recorded from the bank statement, on reconciling.",
  }));
  const line = (await Expense.findById(made.id).select("bankTransactionId").lean<{ bankTransactionId?: unknown } | null>())?.bankTransactionId;
  if (!line) throw new AppError("CONFLICT", `${made.expenseNumber} was recorded but has no line in the account (${made.bankNote ?? "its account is closed or in another currency"})`);
  return String(line);
}

/**
 * An amount that differs because the bank took a charge (the statement shows more going out, or less coming in): the
 * difference recorded as a Bank Charges expense paid from the account on the statement's day, and paired with the
 * book line — the two then match the statement line together.
 */
export async function recordStatementDifference(orgId: string, accountId: string, sessionId: string, index: number, userId: string) {
  const { session, account } = await openSession(orgId, accountId, sessionId);
  const { line, checked } = lineAt(session, index);
  if (checked.status !== "amount_differs" || !checked.bookLines[0]) throw new AppError("CONFLICT", "Only a line whose amount differs has a difference to record");
  const diff = checked.differenceMinor ?? 0;
  if (diff >= 0) throw new AppError("CONFLICT", "The statement shows more coming in (or less going out) than the books — that isn't a bank charge; correct the entry instead");
  // Into the payment the line is (2026-12-12: "added during bank reconciliation" — one payment, one line): an expense
  // paid from the account, or a payroll payment, carries them as its charges and its line becomes the statement's.
  if (await chargesIntoPayment(orgId, checked.bookLines[0].id, -diff)) {
    return checkStatement(orgId, accountId, sessionId, {} as CheckStatementInput);
  }
  // Anything else (a bill or invoice payment, a voucher, a line typed in): their own expense beside it, as before.
  const chargeLine = await paidExpense(orgId, userId, account, {
    date: line.date, amountMinor: -diff, description: `Bank charges — ${line.description || checked.bookLines[0].description}`,
    reference: line.reference, category: "bank_fees", subcategory: "bank_charges",
  });
  const pairs = ((session.toObject() as unknown as { statementPairs?: Array<{ index: number; bookLineIds: Types.ObjectId[] }> }).statementPairs ?? []).filter((p) => p.index !== index);
  pairs.push({ index, bookLineIds: [oid(checked.bookLines[0].id), oid(chargeLine)] });
  session.set("statementPairs", pairs);
  await session.save();
  return checkStatement(orgId, accountId, sessionId, {} as CheckStatementInput);
}

/**
 * A bank line's own payment takes `extraMinor` more charges (2026-12-12), when it is one that can: a payroll payment
 * (not reversed), or an expense paid from the account on its own (not a bill's, not one of a voucher's). False when it
 * is neither — the caller records the charges apart.
 */
export async function chargesIntoPayment(orgId: string, txId: string, extraMinor: number): Promise<boolean> {
  if (!(extraMinor > 0) || !Types.ObjectId.isValid(txId)) return false;
  const id = oid(txId), org = oid(orgId);
  const { PayrollRun } = await import("../payroll/payroll-run.model");
  const run = await PayrollRun.findOne({ organizationId: org, "payments.bankTransactionId": id }).select("payments").lean<any>();
  const pay = run?.payments?.find((p: any) => String(p.bankTransactionId) === txId);
  if (run && pay && !pay.reversedAt) {
    const { setPaymentCharges } = await import("../payroll/payment.service");
    await setPaymentCharges(orgId, { runId: String(run._id), paymentId: pay.paymentId }, (Number(pay.chargesMinor) || 0) + extraMinor);
    return true;
  }
  const { voucherOfLine } = await import("../payment-voucher/payment-voucher.service");
  if (await voucherOfLine(orgId, id)) return false;
  const { Expense } = await import("../expense/expense.model");
  const e = await Expense.findOne({ organizationId: org, bankTransactionId: id }).select("chargesMinor status source.kind").lean<any>();
  if (!e || e.status === "voided" || e.source?.kind === "bill") return false;
  const { updateExpense } = await import("../expense/expense.service");
  await updateExpense(orgId, String(e._id), { chargesMinor: (Number(e.chargesMinor) || 0) + extraMinor } as never, { all: true });
  return true;
}

/**
 * A statement line the books lack, put in them: money out as an expense paid from the account (its category, else
 * Bank Charges), money in as an entry in the account — dated and worded as the statement has it. Then checked again,
 * when it matches.
 */
/**
 * Money in on the statement that the books lack and nobody can name yet (the user, 2026-12-12): an unidentified
 * receipt, with its own line — held as a liability, so the line matches now and revenue waits for the payment.
 */
export async function statementLineAsUnidentified(orgId: string, accountId: string, sessionId: string, index: number, userId: string) {
  const { session } = await openSession(orgId, accountId, sessionId);
  const { line, checked } = lineAt(session, index);
  if (checked.status !== "not_in_books") throw new AppError("CONFLICT", "That statement line is in the books already");
  if (!(line.amountMinor > 0)) throw new AppError("VALIDATION_ERROR", "Only money in can be an unidentified receipt");
  const { createReceipt } = await import("../unidentified-receipt/unidentified-receipt.service");
  await createReceipt(orgId, userId, {
    bankAccountId: accountId, receivedOn: String(line.date).slice(0, 10), amountMinor: line.amountMinor,
    reference: line.reference ?? "", description: line.description ?? "",
  });
  return checkStatement(orgId, accountId, sessionId, {} as CheckStatementInput);
}

export async function addStatementLineToBooks(orgId: string, accountId: string, sessionId: string, index: number, userId: string, input: AddStatementLineInput) {
  const { session, account } = await openSession(orgId, accountId, sessionId);
  const { line, checked } = lineAt(session, index);
  if (checked.status !== "not_in_books") throw new AppError("CONFLICT", "That statement line is in the books already");
  if (line.amountMinor < 0) {
    await paidExpense(orgId, userId, account, {
      date: line.date, amountMinor: -line.amountMinor, description: line.description, reference: line.reference,
      category: input.category || "bank_fees", subcategory: input.category ? input.subcategory ?? "" : "bank_charges",
    });
  } else {
    const { addTransaction } = await import("./banking.service");
    await addTransaction(orgId, accountId, {
      date: line.date, description: line.description || "From the bank statement", reference: line.reference, amountMinor: line.amountMinor,
      notes: "Recorded from the bank statement, on reconciling.",
    } as never);
  }
  return checkStatement(orgId, accountId, sessionId, {} as CheckStatementInput);
}
