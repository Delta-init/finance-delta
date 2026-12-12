import { Router } from "express";
import {
  allocateUnidentifiedReceiptSchema, createUnidentifiedReceiptSchema, returnUnidentifiedReceiptSchema,
  unallocateUnidentifiedReceiptSchema, updateUnidentifiedReceiptSchema, voidUnidentifiedReceiptSchema,
} from "@delta/shared";
import { authenticate } from "../../middleware/auth";
import { requirePermission } from "../../middleware/rbac";
import { validateBody } from "../../middleware/validate";
import * as c from "./unidentified-receipt.controller";

/*
 * Unidentified receipts (2026-12-12): reading them is reading Banking; making, assigning, sending back and voiding one
 * is reconciling; allocating one to an invoice payment (or taking that back) changes the payment, so it is also
 * recording payments on invoices.
 */
const router = Router();
router.use(authenticate);

router.get("/", requirePermission("banking:read"), c.list);
// Before "/:id", or these are read as a receipt's id.
router.get("/summary", requirePermission("banking:read"), c.summary);
router.get("/unmatched-lines", requirePermission("banking:read"), c.unmatchedLines);
router.get("/for-payment", requirePermission("banking:read"), c.forPayment);
router.get("/:id", requirePermission("banking:read"), c.get);
router.get("/:id/candidates", requirePermission("banking:read"), c.candidates);
router.post("/", requirePermission("banking:reconcile"), validateBody(createUnidentifiedReceiptSchema), c.create);
router.patch("/:id", requirePermission("banking:reconcile"), validateBody(updateUnidentifiedReceiptSchema), c.update);
router.post("/:id/allocate", requirePermission("banking:reconcile"), requirePermission("invoice:write"), validateBody(allocateUnidentifiedReceiptSchema), c.allocate);
router.post("/:id/allocations/:allocationId/reverse", requirePermission("banking:reconcile"), requirePermission("invoice:write"), validateBody(unallocateUnidentifiedReceiptSchema), c.unallocate);
router.post("/:id/return", requirePermission("banking:reconcile"), validateBody(returnUnidentifiedReceiptSchema), c.returnReceipt);
router.post("/:id/void", requirePermission("banking:reconcile"), validateBody(voidUnidentifiedReceiptSchema), c.voidReceipt);

export default router;
