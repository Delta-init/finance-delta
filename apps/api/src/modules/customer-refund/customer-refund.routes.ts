import { Router, type Request } from "express";
import {
  approveCustomerRefundSchema, cancelEnrolmentSchema, closeWithFeeSchema, createCustomerRefundSchema, customerRefundQuerySchema, reasonedCustomerRefundSchema,
} from "@delta/shared";
import { authenticate } from "../../middleware/auth";
import { requirePermission } from "../../middleware/rbac";
import { parseQuery, validateBody } from "../../middleware/validate";
import { asyncHandler, created, ok } from "../../lib/http";
import * as svc from "./customer-refund.service";

/*
 * Customer refunds (2026-12-17): money going back on an invoice cancelled after it was paid. Reading them is reading
 * invoices; raising a voucher is recording money on an invoice (invoice:write); everything that changes income or
 * sends money out — cancelling, approving, rejecting, voiding, keeping a fee — is invoice:approve. Approving is never
 * done by the person who raised the voucher (the service refuses it).
 */
const router = Router();
router.use(authenticate);

const org = (req: Request) => req.auth!.organizationId;
const uid = (req: Request) => req.auth!.userId;
const APPROVE = requirePermission("invoice:approve");

router.get("/", requirePermission("invoice:read"), asyncHandler(async (req, res) => {
  const result = await svc.listCustomerRefunds(org(req), parseQuery(customerRefundQuerySchema, req.query));
  ok(res, result.data, result.meta);
}));
router.get("/summary", requirePermission("invoice:read"), asyncHandler(async (req, res) => {
  ok(res, await svc.customerRefundSummary(org(req), parseQuery(customerRefundQuerySchema, req.query)));
}));
router.get("/:id", requirePermission("invoice:read"), asyncHandler(async (req, res) => {
  ok(res, await svc.getCustomerRefund(org(req), req.params.id!));
}));
router.post("/", requirePermission("invoice:write"), validateBody(createCustomerRefundSchema), asyncHandler(async (req, res) => {
  created(res, await svc.createCustomerRefund(org(req), uid(req), req.body));
}));
router.post("/:id/approve", APPROVE, validateBody(approveCustomerRefundSchema), asyncHandler(async (req, res) => {
  ok(res, await svc.approveCustomerRefund(org(req), req.params.id!, req.body, uid(req)));
}));
router.post("/:id/reject", APPROVE, validateBody(reasonedCustomerRefundSchema), asyncHandler(async (req, res) => {
  ok(res, await svc.rejectCustomerRefund(org(req), req.params.id!, req.body, uid(req)));
}));
router.post("/:id/void", APPROVE, validateBody(reasonedCustomerRefundSchema), asyncHandler(async (req, res) => {
  ok(res, await svc.voidCustomerRefund(org(req), req.params.id!, req.body, uid(req)));
}));

// On the invoice: cancelling it, and what becomes of the money.
router.post("/invoices/:invoiceId/cancel-enrolment", APPROVE, validateBody(cancelEnrolmentSchema), asyncHandler(async (req, res) => {
  ok(res, await svc.cancelEnrolment(org(req), req.params.invoiceId!, req.body, uid(req)));
}));
router.post("/invoices/:invoiceId/undo-cancellation", APPROVE, asyncHandler(async (req, res) => {
  ok(res, await svc.undoCancellation(org(req), req.params.invoiceId!));
}));
router.post("/invoices/:invoiceId/close-with-fee", APPROVE, validateBody(closeWithFeeSchema), asyncHandler(async (req, res) => {
  ok(res, await svc.closeWithFee(org(req), req.params.invoiceId!, req.body, uid(req)));
}));
router.post("/invoices/:invoiceId/reopen-refund", APPROVE, asyncHandler(async (req, res) => {
  ok(res, await svc.reopenRefund(org(req), req.params.invoiceId!));
}));

export default router;
