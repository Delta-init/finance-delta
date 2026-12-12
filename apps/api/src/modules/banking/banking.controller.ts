import type { Request, Response } from "express";
import {
  bankAccountQuerySchema,
  bankTransactionQuerySchema,
} from "@delta/shared";
import { asyncHandler, created, ok, AppError } from "../../lib/http";
import { parseQuery } from "../../middleware/validate";
import * as svc from "./banking.service";
import * as matchExpense from "./match-expense";

const org = (req: Request) => req.auth!.organizationId;
const uid = (req: Request) => req.auth!.userId;

// ── Bank Accounts ─────────────────────────────────────────────────────────────

export const listAccounts = asyncHandler(async (req, res) => {
  const query = parseQuery(bankAccountQuerySchema, req.query);
  const result = await svc.listBankAccounts(org(req), query);
  ok(res, result.data, result.meta);
});

export const getAccount = asyncHandler(async (req, res) => {
  ok(res, await svc.getBankAccount(org(req), req.params.id!));
});

export const createAccount = asyncHandler(async (req, res) => {
  created(res, await svc.createBankAccount(org(req), req.body));
});

export const updateAccount = asyncHandler(async (req, res) => {
  ok(res, await svc.updateBankAccount(org(req), req.params.id!, req.body));
});

/** Set balance (2026-12-08): what it would do, do it, take it off. */
export const previewSetBalance = asyncHandler(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  ok(res, await svc.previewSetBalance(org(req), req.params.id!, {
    date: String(q.date ?? ""), when: q.when === "end" ? "end" : "start",
    ...(q.balanceMinor !== undefined && Number.isFinite(Number(q.balanceMinor)) ? { balanceMinor: Math.round(Number(q.balanceMinor)) } : {}),
  }));
});
export const setBalance = asyncHandler(async (req, res) => {
  ok(res, await svc.setBalance(org(req), req.params.id!, req.body, { userId: uid(req) }));
});
export const removeSetBalance = asyncHandler(async (req, res) => {
  ok(res, await svc.removeSetBalance(org(req), req.params.id!, req.params.pointId!));
});

export const deactivateAccount = asyncHandler(async (req, res) => {
  ok(res, await svc.deactivateBankAccount(org(req), req.params.id!));
});

// ── Transactions ─────────────────────────────────────────────────────────────

export const listTransactions = asyncHandler(async (req, res) => {
  const query = parseQuery(bankTransactionQuerySchema, req.query);
  const result = await svc.listTransactions(org(req), req.params.id!, query);
  ok(res, result.data, result.meta);
});

/** The period's totals for the table's filters (2026-11-16): money in, out, net, and the balance at each end. */
export const transactionSummary = asyncHandler(async (req, res) => {
  const query = parseQuery(bankTransactionQuerySchema, req.query);
  ok(res, await svc.transactionSummary(org(req), req.params.id!, query));
});

export const createTransaction = asyncHandler(async (req, res) => {
  created(res, await svc.addTransaction(org(req), req.params.id!, req.body, "manual", undefined, { userId: req.auth!.userId, reason: req.body?.lateReason }));
});

export const bulkImport = asyncHandler(async (req, res) => {
  const result = await svc.bulkImportTransactions(org(req), req.params.id!, req.body);
  created(res, result);
});

export const expenseCandidates = asyncHandler(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  ok(res, await matchExpense.expenseCandidates(org(req), req.params.id!, req.params.txId!, { wide: q.wide === "1" || q.wide === "true", q: q.q }));
});

export const matchToExpense = asyncHandler(async (req, res) => {
  ok(res, await matchExpense.matchLineToExpense(org(req), req.params.id!, req.params.txId!, (req.body as { expenseId: string }).expenseId));
});

export const bulkDelete = asyncHandler(async (req, res) => {
  ok(res, await svc.bulkDeleteTransactions(org(req), req.params.id!, (req.body as { ids: string[] }).ids));
});

export const previewImport = asyncHandler(async (req, res) => {
  ok(res, await svc.previewImport(org(req), req.params.id!, req.body));
});

export const getTransaction = asyncHandler(async (req, res) => {
  ok(res, await svc.getTransaction(org(req), req.params.txId!));
});

export const matchTransaction = asyncHandler(async (req, res) => {
  ok(res, await svc.matchTransaction(org(req), req.params.txId!, req.body));
});

export const unmatchTransaction = asyncHandler(async (req, res) => {
  ok(res, await svc.unmatchTransaction(org(req), req.params.txId!));
});

export const updateTransaction = asyncHandler(async (req, res) => {
  ok(res, await svc.updateTransaction(org(req), req.params.id!, req.params.txId!, req.body, { userId: req.auth!.userId, reason: req.body?.lateReason }));
});

/** Transfers between the organization's own accounts (2026-10-22) — both lines at once. */
export const createTransfer = asyncHandler(async (req, res) => {
  const { createTransfer } = await import("./transfer.service");
  created(res, await createTransfer(org(req), req.body, { userId: req.auth!.userId, reason: req.body?.lateReason }));
});

export const updateTransfer = asyncHandler(async (req, res) => {
  const { updateTransfer } = await import("./transfer.service");
  ok(res, await updateTransfer(org(req), req.params.transferId!, req.body, { userId: req.auth!.userId, reason: req.body?.lateReason }));
});

export const deleteTransfer = asyncHandler(async (req, res) => {
  const { deleteTransfer } = await import("./transfer.service");
  await deleteTransfer(org(req), req.params.transferId!);
  res.status(204).end();
});

export const deleteTransaction = asyncHandler(async (req, res) => {
  await svc.deleteTransaction(org(req), req.params.id!, req.params.txId!);
  res.status(204).end();
});

export const excludeTransaction = asyncHandler(async (req, res) => {
  ok(res, await svc.excludeTransaction(org(req), req.params.txId!));
});

export const restoreTransaction = asyncHandler(async (req, res) => {
  ok(res, await svc.restoreTransaction(org(req), req.params.txId!));
});

export const markDuplicate = asyncHandler(async (req, res) => {
  ok(res, await svc.markDuplicate(org(req), req.params.txId!));
});

// ── Reconciliation ────────────────────────────────────────────────────────────

export const listReconciliations = asyncHandler(async (req, res) => {
  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 10;
  const result = await svc.listReconciliations(org(req), req.params.id!, { page, pageSize });
  ok(res, result.data, result.meta);
});

export const startReconciliation = asyncHandler(async (req, res) => {
  created(res, await svc.startReconciliation(org(req), req.params.id!, req.body));
});

/** GET /bank-accounts/:id/reconciliations/opening?from=YYYY-MM-DD — what a period starting that day opens at. */
export const getReconciliationOpening = asyncHandler(async (req, res) => {
  ok(res, await svc.reconciliationOpening(org(req), req.params.id!, String(req.query.from ?? "")));
});

/** GET /bank-accounts/:id/reconciliations/:sessionId/lines[?earlier=1][?ticked=1] — the lines to tick (or only those ticked), not paged. */
export const getReconciliationLines = asyncHandler(async (req, res) => {
  const yes = (v: unknown) => v === "1" || v === "true";
  ok(res, await svc.reconciliationLines(org(req), req.params.sessionId!, yes(req.query.earlier), yes(req.query.ticked)));
});

export const getReconciliation = asyncHandler(async (req, res) => {
  ok(res, await svc.getReconciliation(org(req), req.params.sessionId!));
});

export const updateReconciliation = asyncHandler(async (req, res) => {
  ok(res, await svc.updateReconciliation(org(req), req.params.sessionId!, req.body));
});

/** PATCH /bank-accounts/:id/reconciliations/:sessionId/details — an open one's period and figures, a completed one's notes. */
export const editReconciliation = asyncHandler(async (req, res) => {
  ok(res, await svc.editReconciliation(org(req), req.params.id!, req.params.sessionId!, req.body));
});

/** POST /bank-accounts/:id/reconciliations/:sessionId/reopen — the latest completed one, open again. */
export const reopenReconciliation = asyncHandler(async (req, res) => {
  ok(res, await svc.reopenReconciliation(org(req), req.params.id!, req.params.sessionId!));
});

/** DELETE /bank-accounts/:id/reconciliations/:sessionId — an open one, or the latest completed one undone. */
export const deleteReconciliation = asyncHandler(async (req, res) => {
  ok(res, await svc.deleteReconciliation(org(req), req.params.id!, req.params.sessionId!));
});

/** Who counted it, which the session records against the count. */
async function counterName(req: Request): Promise<string> {
  const { User } = await import("../user/user.model");
  const u = await User.findOne({
    _id: uid(req),
    "memberships.organizationId": org(req),
  }).select("name");
  return u?.name ?? "Unknown";
}

export const addTransactionAttachment = asyncHandler(async (req: Request, res: Response) => {
  if (!req.file) throw new AppError("VALIDATION_ERROR", "No file was uploaded");
  ok(res, await svc.addTransactionAttachment(org(req), req.params.id!, req.params.txId!, req.file));
});

export const removeTransactionAttachment = asyncHandler(async (req: Request, res: Response) => {
  // The key arrives as a path segment, so it is encoded on the way in.
  ok(res, await svc.removeTransactionAttachment(
    org(req),
    req.params.id!,
    req.params.txId!,
    decodeURIComponent(req.params.key!),
  ));
});

export const updateCashCount = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await svc.updateCashCount(
    org(req),
    req.params.id!,
    req.params.sessionId!,
    req.body,
    await counterName(req),
  ));
});

export const deleteCashCount = asyncHandler(async (req: Request, res: Response) => {
  await svc.deleteCashCount(org(req), req.params.id!, req.params.sessionId!);
  res.status(204).end();
});

export const recordCashCount = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await svc.recordCashCount(org(req), req.params.id!, req.body, await counterName(req)));
});

export const completeReconciliation = asyncHandler(async (req: Request, res: Response) => {
  const user = await import("../user/user.model").then(({ User }) =>
    User.findOne({ _id: uid(req), "memberships.organizationId": org(req) }),
  );
  const completedByName = user?.name ?? "Unknown";
  ok(res, await svc.completeReconciliation(org(req), req.params.sessionId!, completedByName));
});

// ── Reconciling by uploading the statement (2026-11-07) ──────────────────────────────────────────────────────────

/** POST /bank-accounts/:id/reconciliations/:sessionId/statement/file — the statement file, kept as evidence. */
export const uploadStatementFile = asyncHandler(async (req, res) => {
  if (!req.file) throw new AppError("VALIDATION_ERROR", "No file was uploaded");
  const { uploadStatementFile } = await import("./statement-reconcile.service");
  ok(res, await uploadStatementFile(org(req), req.params.id!, req.params.sessionId!, {
    buffer: req.file.buffer, originalName: req.file.originalName, mimeType: req.file.mimeType,
  }));
});

/** POST …/statement/check { lines?, fileName? } — checked against the books; what matched is ticked. */
export const checkStatement = asyncHandler(async (req, res) => {
  const { checkStatement } = await import("./statement-reconcile.service");
  ok(res, await checkStatement(org(req), req.params.id!, req.params.sessionId!, req.body));
});

/** POST …/statement/lines/:index/charge — an amount that differs: its difference recorded as a bank charge. */
export const matchStatementGroup = asyncHandler(async (req, res) => {
  const { matchStatementGroup } = await import("./statement-reconcile.service");
  ok(res, await matchStatementGroup(org(req), req.params.id!, req.params.sessionId!, req.body));
});

export const unmatchStatementGroup = asyncHandler(async (req, res) => {
  const { unmatchStatementGroup } = await import("./statement-reconcile.service");
  ok(res, await unmatchStatementGroup(org(req), req.params.id!, req.params.sessionId!, Number(req.params.index)));
});

export const recordStatementDifference = asyncHandler(async (req, res) => {
  const { recordStatementDifference } = await import("./statement-reconcile.service");
  ok(res, await recordStatementDifference(org(req), req.params.id!, req.params.sessionId!, Number(req.params.index), req.auth!.userId));
});

/** POST …/statement/lines/:index/unidentified — money in the books lack, held as an unidentified receipt (2026-12-12). */
export const statementLineUnidentified = asyncHandler(async (req, res) => {
  const { statementLineAsUnidentified } = await import("./statement-reconcile.service");
  ok(res, await statementLineAsUnidentified(org(req), req.params.id!, req.params.sessionId!, Number(req.params.index), req.auth!.userId));
});

/** POST …/statement/lines/:index/add { category?, subcategory? } — a line the books lack, put in them. */
export const addStatementLine = asyncHandler(async (req, res) => {
  const { addStatementLineToBooks } = await import("./statement-reconcile.service");
  ok(res, await addStatementLineToBooks(org(req), req.params.id!, req.params.sessionId!, Number(req.params.index), req.auth!.userId, req.body));
});
