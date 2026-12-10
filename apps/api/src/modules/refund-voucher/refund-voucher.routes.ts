import { Router, type Request } from "express";
import { createRefundVoucherSchema, refundVoucherQuerySchema, voidRefundVoucherSchema } from "@delta/shared";
import { authenticate } from "../../middleware/auth";
import { requirePermission } from "../../middleware/rbac";
import { parseQuery, validateBody } from "../../middleware/validate";
import { asyncHandler, created, ok } from "../../lib/http";
import * as svc from "./refund-voucher.service";

/*
 * Refund vouchers (2026-12-10): money received back on a cancelled purchase. Reading them is reading the
 * organization's expenses; recording one is recording a payment (as Mark paid is); voiding one undoes money in an
 * account, so it is for those who approve expenses — as with payment vouchers. Cancelling the purchase itself, and
 * undoing that, are on the expense (expense.routes.ts).
 */
const router = Router();
router.use(authenticate);

const org = (req: Request) => req.auth!.organizationId;
const uid = (req: Request) => req.auth!.userId;

router.get("/", requirePermission("expense:read"), asyncHandler(async (req, res) => {
  const result = await svc.listRefundVouchers(org(req), parseQuery(refundVoucherQuerySchema, req.query));
  ok(res, result.data, result.meta);
}));
router.get("/summary", requirePermission("expense:read"), asyncHandler(async (req, res) => {
  ok(res, await svc.refundSummary(org(req), parseQuery(refundVoucherQuerySchema, req.query)));
}));
router.get("/:id", requirePermission("expense:read"), asyncHandler(async (req, res) => {
  ok(res, await svc.getRefundVoucher(org(req), req.params.id!));
}));
router.post("/", requirePermission("expense:update"), validateBody(createRefundVoucherSchema), asyncHandler(async (req, res) => {
  created(res, await svc.createRefundVoucher(org(req), uid(req), req.body));
}));
router.post("/:id/void", requirePermission("expense:approve"), validateBody(voidRefundVoucherSchema), asyncHandler(async (req, res) => {
  ok(res, await svc.voidRefundVoucher(org(req), req.params.id!, req.body, uid(req)));
}));

export default router;
