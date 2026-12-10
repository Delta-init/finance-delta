import type { Request, Response } from "express";
import { expenseQuerySchema } from "@delta/shared";
import { hasPermission } from "@delta/shared";
import { AppError, asyncHandler, created, ok } from "../../lib/http";
import { parseQuery } from "../../middleware/validate";
import { resolveScope } from "../../lib/ownership";
import * as svc from "./expense.service";

const org = (req: Request) => req.auth!.organizationId;
const uid = (req: Request) => req.auth!.userId;

/**
 * Whose expenses this caller may touch. `expense:read` is org-wide; somebody
 * holding only `expense:read:own` sees their own claims and nothing else.
 */
const readScope = (req: Request) => resolveScope(req.auth!, "expense:read", "expense:read:own");
const writeScope = (req: Request) => resolveScope(req.auth!, "expense:update", "expense:write:own");

export const list = asyncHandler(async (req, res) => {
  const query = parseQuery(expenseQuerySchema, req.query);
  const result = await svc.listExpenses(org(req), query, readScope(req));
  ok(res, result.data, result.meta);
});

/** The list's cards: what the same filters match, per currency (2026-10-21). */
export const summary = asyncHandler(async (req, res) => {
  const query = parseQuery(expenseQuerySchema, req.query);
  ok(res, await svc.expenseSummary(org(req), query, readScope(req)));
});

export const get = asyncHandler(async (req, res) => {
  ok(res, await svc.getExpense(org(req), req.params.id!, readScope(req)));
});

export const create = asyncHandler(async (req, res) => {
  created(res, await svc.createExpense(org(req), uid(req), req.body, { userId: uid(req), reason: req.body?.lateReason }));
});

export const update = asyncHandler(async (req, res) => {
  ok(res, await svc.updateExpense(org(req), req.params.id!, req.body, writeScope(req), { userId: uid(req), reason: req.body?.lateReason }));
});

export const submit = asyncHandler(async (req, res) => {
  ok(res, await svc.submitExpense(org(req), req.params.id!, writeScope(req)));
});

export const approve = asyncHandler(async (req: Request, res: Response) => {
  const user = await import("../user/user.model").then(({ User }) =>
    User.findOne({ _id: uid(req), "memberships.organizationId": org(req) }),
  );
  const approverName = user?.name ?? "Unknown";
  ok(res, await svc.approveExpense(org(req), req.params.id!, uid(req), approverName));
});

export const reject = asyncHandler(async (req: Request, res: Response) => {
  const user = await import("../user/user.model").then(({ User }) =>
    User.findOne({ _id: uid(req), "memberships.organizationId": org(req) }),
  );
  const approverName = user?.name ?? "Unknown";
  ok(res, await svc.rejectExpense(org(req), req.params.id!, uid(req), approverName, req.body));
});

export const remove = asyncHandler(async (req, res) => {
  // One a payroll payment posted that still stands is reversed first — paying people back and forth is payroll's.
  const { payrollPaymentOfExpense } = await import("../payroll/payment.service");
  const payroll = await payrollPaymentOfExpense(org(req), req.params.id!);
  if (payroll && !payroll.reversed && !req.auth!.isSuperAdmin && !hasPermission(req.auth!.permissions, "payroll:pay")) {
    throw new AppError("FORBIDDEN", `Deleting it reverses payroll payment ${payroll.paymentId} — that needs the right to pay payroll.`);
  }
  const { User } = await import("../user/user.model");
  const name = (await User.findById(req.auth!.userId).select("name").lean<{ name?: string }>())?.name ?? "";
  await svc.deleteExpense(org(req), req.params.id!, {
    reason: typeof req.query.reason === "string" ? req.query.reason.slice(0, 500) : undefined,
    actor: { name },
  });
  res.status(204).end();
});

/** Who the payroll payment that posted it paid, and how much each — null when none did. */
export const payrollBreakdown = asyncHandler(async (req, res) => {
  const { payrollBreakdownOfExpense } = await import("../payroll/payment.service");
  ok(res, await payrollBreakdownOfExpense(org(req), req.params.id!));
});

/** The payroll payment that posted it, and what deleting it would take with it — null when none did. */
export const payrollPayment = asyncHandler(async (req, res) => {
  const { payrollPaymentOfExpense } = await import("../payroll/payment.service");
  ok(res, await payrollPaymentOfExpense(org(req), req.params.id!));
});

export const voidExpense = asyncHandler(async (req, res) => {
  ok(res, await svc.voidExpense(org(req), req.params.id!));
});

/** A purchase cancelled after it was paid, and that taken back (2026-12-10, refund-voucher.service.ts). */
export const cancelPurchase = asyncHandler(async (req, res) => {
  const { cancelPurchase: cancel } = await import("../refund-voucher/refund-voucher.service");
  ok(res, await cancel(org(req), req.params.id!, req.body, req.auth!.userId));
});
export const undoCancellation = asyncHandler(async (req, res) => {
  const { undoCancellation: undo } = await import("../refund-voucher/refund-voucher.service");
  ok(res, await undo(org(req), req.params.id!));
});
/** Closed with what the vendor kept, and that taken back (2026-12-10). */
export const closeWithDeduction = asyncHandler(async (req, res) => {
  const { closeWithDeduction: close } = await import("../refund-voucher/refund-voucher.service");
  ok(res, await close(org(req), req.params.id!, req.body, req.auth!.userId));
});
export const reopenRefund = asyncHandler(async (req, res) => {
  const { reopenRefund: reopen } = await import("../refund-voucher/refund-voucher.service");
  ok(res, await reopen(org(req), req.params.id!));
});

export const markPaid = asyncHandler(async (req, res) => {
  ok(res, await svc.markExpensePaid(org(req), req.params.id!, req.body, { reference: true }));
});

export const markUnpaid = asyncHandler(async (req, res) => {
  ok(res, await svc.markExpenseUnpaid(org(req), req.params.id!));
});

export const recordPayment = asyncHandler(async (req, res) => {
  ok(res, await svc.recordProcurementPayment(org(req), req.params.id!, req.body, req.auth!.userId, { reference: true }));
});

export const setStatementDate = asyncHandler(async (req, res) => {
  ok(res, await svc.setExpenseStatementDate(org(req), req.params.id!, req.body));
});

export const pauseRecurrence = asyncHandler(async (req, res) => {
  ok(res, await svc.setRecurrenceActive(org(req), req.params.id!, false));
});

export const resumeRecurrence = asyncHandler(async (req, res) => {
  ok(res, await svc.setRecurrenceActive(org(req), req.params.id!, true));
});

export const stopRecurrence = asyncHandler(async (req, res) => {
  ok(res, await svc.stopRecurrence(org(req), req.params.id!));
});

/** A document picked on the expense form, stored before the expense is saved with it (2026-10-20). */
export const uploadFormFile = asyncHandler(async (req: Request, res: Response) => {
  if (!req.file) throw new AppError("VALIDATION_ERROR", "No file was uploaded");
  ok(res, await svc.uploadFormFile(org(req), req.file));
});

export const addAttachment = asyncHandler(async (req: Request, res: Response) => {
  if (!req.file) throw new AppError("VALIDATION_ERROR", "No file was uploaded");
  ok(res, await svc.addAttachment(org(req), req.params.id!, req.file, writeScope(req)));
});

export const removeAttachment = asyncHandler(async (req: Request, res: Response) => {
  // The key arrives as a path segment, so it is encoded on the way in.
  ok(res, await svc.removeAttachment(
    org(req),
    req.params.id!,
    decodeURIComponent(req.params.key!),
    writeScope(req),
  ));
});
