import { Router } from "express";
import { createExpenseSchema, updateExpenseSchema, rejectExpenseSchema, markExpensePaidSchema, setExpenseStatementDateSchema, recordProcurementPaymentSchema, expenseImportSchema, cancelPurchaseSchema, closeWithDeductionSchema } from "@delta/shared";
import { authenticate } from "../../middleware/auth";
import { requireAnyPermission, requirePermission } from "../../middleware/rbac";
import { validateBody } from "../../middleware/validate";
import { parseUpload } from "../../middleware/upload";
import * as c from "./expense.controller";
import * as imports from "../bulk-import/import.controller";

const router = Router();
router.use(authenticate);

router.get("/", requireAnyPermission("expense:read", "expense:read:own"), c.list);
// Before "/:id", or "summary" is read as an expense id.
router.get("/summary", requireAnyPermission("expense:read", "expense:read:own"), c.summary);
router.get("/:id", requireAnyPermission("expense:read", "expense:read:own"), c.get);
// What deleting one a payroll payment posted would do (2026-11-04) — for the delete dialog.
router.get("/:id/payroll-payment", requirePermission("expense:delete"), c.payrollPayment);
// Who a payroll payment paid and how much each (2026-11-04) — salaries, so payroll's to see.
router.get("/:id/payroll-breakdown", requirePermission("payroll:read"), c.payrollBreakdown);
router.post("/", requireAnyPermission("expense:create", "expense:write:own"), validateBody(createExpenseSchema), c.create);
// From a spreadsheet (2026-11-11): checked (nothing written), then made — the organization's expenses, so expense:create.
router.post("/import/preview", requirePermission("expense:create"), validateBody(expenseImportSchema), imports.previewExpenses);
router.post("/import", requirePermission("expense:create"), validateBody(expenseImportSchema), imports.runExpenses);
// Supporting documents are uploaded, never pasted (2026-10-20): the form stores each file here, then saves the expense with it.
// Also for a customer refund's documents (2026-12-17): whoever raises or approves one attaches its files here.
router.post("/uploads", requireAnyPermission("expense:create", "expense:write:own", "invoice:write", "invoice:approve"), parseUpload, c.uploadFormFile);
router.patch("/:id", requireAnyPermission("expense:update", "expense:write:own"), validateBody(updateExpenseSchema), c.update);
router.post("/:id/submit", requireAnyPermission("expense:create", "expense:write:own"), c.submit);

// Receipts. Held to the same permission as editing the claim, and the service
// additionally refuses once it has gone to an approver — the evidence a claim
// was approved against should not change afterwards.
router.post(
  "/:id/attachments",
  requireAnyPermission("expense:update", "expense:write:own"),
  parseUpload,
  c.addAttachment,
);
router.delete(
  "/:id/attachments/:key(*)",
  requireAnyPermission("expense:update", "expense:write:own"),
  c.removeAttachment,
);
router.post("/:id/approve", requirePermission("expense:approve"), c.approve);
router.post("/:id/reject", requirePermission("expense:approve"), validateBody(rejectExpenseSchema), c.reject);
router.post("/:id/void", requirePermission("expense:delete"), c.voidExpense);
// A purchase cancelled after it was paid (2026-12-10, refund-voucher.service.ts): decided by those who approve expenses.
router.post("/:id/cancel-purchase", requirePermission("expense:approve"), validateBody(cancelPurchaseSchema), c.cancelPurchase);
router.post("/:id/undo-cancellation", requirePermission("expense:approve"), c.undoCancellation);
// …and one closed with what the vendor kept, the vendor's confirmation attached — or reopened.
router.post("/:id/close-with-deduction", requirePermission("expense:approve"), validateBody(closeWithDeductionSchema), c.closeWithDeduction);
router.post("/:id/reopen-refund", requirePermission("expense:approve"), c.reopenRefund);
// Removing one outright (2026-10-16) — the same right as voiding it.
router.delete("/:id", requirePermission("expense:delete"), c.remove);
// Settling a claim is updating it, not approving it: the approver decides
// whether it is owed, whoever pays it records that it went.
router.post("/:id/mark-paid", requirePermission("expense:update"), validateBody(markExpensePaidSchema), c.markPaid);
router.post("/:id/mark-unpaid", requirePermission("expense:update"), c.markUnpaid);
// An approved purchase request paid, with its receipt (2026-10-26).
router.post("/:id/record-payment", requirePermission("expense:update"), validateBody(recordProcurementPaymentSchema), c.recordPayment);
router.post("/:id/statement-date", requirePermission("expense:update"), validateBody(setExpenseStatementDateSchema), c.setStatementDate);
// Recurring template controls
router.post("/:id/recurrence/pause", requirePermission("expense:update"), c.pauseRecurrence);
router.post("/:id/recurrence/resume", requirePermission("expense:update"), c.resumeRecurrence);
router.post("/:id/recurrence/stop", requirePermission("expense:update"), c.stopRecurrence);

export default router;
