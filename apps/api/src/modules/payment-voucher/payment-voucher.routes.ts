import { Router } from "express";
import { createPaymentVoucherSchema, voidPaymentVoucherSchema } from "@delta/shared";
import { authenticate } from "../../middleware/auth";
import { requirePermission } from "../../middleware/rbac";
import { validateBody } from "../../middleware/validate";
import * as c from "./payment-voucher.controller";

/*
 * Payment vouchers (2026-12-10): one payment out of a bank account for one or more approved expenses. Reading them is
 * reading the organization's expenses; making one is recording that expenses were paid (as Mark paid is); voiding one
 * undoes a payment on every expense it paid, so it is for those who approve expenses.
 */
const router = Router();
router.use(authenticate);

router.get("/", requirePermission("expense:read"), c.list);
// Before "/:id", or these are read as a voucher's id.
router.get("/summary", requirePermission("expense:read"), c.summary);
router.get("/payable", requirePermission("expense:update"), c.payable);
router.get("/:id", requirePermission("expense:read"), c.get);
router.post("/", requirePermission("expense:update"), validateBody(createPaymentVoucherSchema), c.create);
router.post("/:id/void", requirePermission("expense:approve"), validateBody(voidPaymentVoucherSchema), c.voidVoucher);

export default router;
