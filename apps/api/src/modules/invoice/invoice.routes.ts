import { Router } from "express";
import {
  createInvoiceSchema,
  recordPaymentSchema,
  returnInvoiceSchema,
  updateInvoiceSchema,
} from "@delta/shared";
import { authenticate } from "../../middleware/auth";
import { requireAnyPermission, requirePermission } from "../../middleware/rbac";
import { validateBody } from "../../middleware/validate";
import { parseUpload } from "../../middleware/upload";
import * as c from "./invoice.controller";

const router = Router();
router.use(authenticate);

router.get("/", requireAnyPermission("invoice:read", "invoice:read:own"), c.list);
// Before "/:id", or "summary" is read as an invoice id.
router.get("/summary", requireAnyPermission("invoice:read", "invoice:read:own"), c.summary);
// The list's cards, with the list's filters (2026-10-22) — also before "/:id".
router.get("/list-summary", requireAnyPermission("invoice:read", "invoice:read:own"), c.listSummary);
// Sales → Pro-formas & tax invoices (VAT on payments received): org-wide, as the VAT report is.
router.get("/tax-invoices", requirePermission("invoice:read"), c.taxInvoices);
// …and every tax document in one list: invoices with the payment tax invoices (2026-11-12). Also before "/:id".
router.get("/tax-documents", requirePermission("invoice:read"), c.taxDocuments);
router.get("/:id", requireAnyPermission("invoice:read", "invoice:read:own"), c.get);
router.get("/:id/logo", requireAnyPermission("invoice:read", "invoice:read:own"), c.logo);
router.get("/:id/emails", requireAnyPermission("invoice:read", "invoice:read:own"), c.emails);
router.post("/", requireAnyPermission("invoice:write", "invoice:write:own"), validateBody(createInvoiceSchema), c.create);
router.patch("/:id", requireAnyPermission("invoice:write", "invoice:write:own"), validateBody(updateInvoiceSchema), c.update);
router.delete("/:id", requirePermission("invoice:write"), c.remove);
// Bringing one back out of void, which only accounts may do — the same
// permission that put it there.
router.post("/:id/restore", requirePermission("invoice:write"), c.restore);

router.post("/:id/send", requireAnyPermission("invoice:write", "invoice:write:own"), c.send);
router.post("/:id/resend", requireAnyPermission("invoice:write", "invoice:write:own"), c.resend);
// Approving an enrolment is what lets its invoice be sent and paid, so it sits
// behind the same permission as those — which the counsellor who raised it
// does not have.
router.post("/:id/approval/approve", requirePermission("invoice:write"), c.approveInvoice);
// The LMS hand-over that follows an approval: where it stands, and — for whoever may approve — sent now (2026-12-19).
router.get("/:id/lms-handover", requirePermission("invoice:read"), c.lmsHandover);
router.post("/:id/lms-handover", requirePermission("invoice:write"), c.sendLmsHandover);
router.post(
  "/:id/approval/return",
  requirePermission("invoice:write"),
  validateBody(returnInvoiceSchema),
  c.returnInvoice,
);
// The one transition whoever raised it may make: putting a corrected invoice
// back in front of an approver.
router.post(
  "/:id/approval/resubmit",
  requireAnyPermission("invoice:write", "invoice:write:own"),
  c.resubmitInvoice,
);

// Supporting documents for an enrolment — an ID, a signed form, a payment slip.
// Same permission as editing the invoice; the service additionally refuses once
// it is with an approver, since the evidence it is approved against should not
// change underneath them.
router.post(
  "/:id/attachments",
  requireAnyPermission("invoice:write", "invoice:write:own"),
  parseUpload,
  c.addAttachment,
);
router.delete(
  "/:id/attachments/:key(*)",
  requireAnyPermission("invoice:write", "invoice:write:own"),
  c.removeAttachment,
);

router.post("/:id/void", requirePermission("invoice:write"), c.voidInvoice);
router.post("/:id/payments", requirePermission("invoice:write"), parseUpload, validateBody(recordPaymentSchema), c.recordPayment);
// With a new receipt for it too, as a form (the user, 2026-11-04).
router.patch("/:id/payments/:paymentId", requirePermission("invoice:write"), parseUpload, validateBody(recordPaymentSchema), c.updatePayment);
// Removing one entered by mistake. Behind the same permission as recording
// it: whoever may put money on an invoice may take an error back off.
router.delete("/:id/payments/:paymentId", requirePermission("invoice:write"), c.deletePayment);

export default router;
