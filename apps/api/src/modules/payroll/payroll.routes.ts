import { Router } from "express";
import { authenticate } from "../../middleware/auth";
import { requirePermission } from "../../middleware/rbac";
import { validateBody } from "../../middleware/validate";
import {
  addAdjustmentsSchema, holdLineSchema, importRunSchema, payRunSchema, paymentChargesSchema, returnRunSchema, reversePaymentSchema,
  createManualRunSchema, addManualLinesSchema, updateManualLineSchema, undoPullSchema, correctSlabsSchema,
} from "./payroll.schemas";
import { withReference } from "@delta/shared";
import * as c from "./payroll.controller";

const router = Router();
router.use(authenticate);

// What HR is offering, and what a given month would bring in.
router.get("/available", requirePermission("payroll:read"), c.listAvailable);
router.get("/import/preview", requirePermission("payroll:read"), c.previewImport);
router.post("/import", requirePermission("payroll:write"), validateBody(importRunSchema), c.importRun);

router.get("/reconciliation", requirePermission("payroll:read"), c.reconciliation);

// Who earned what and who cost what. Ahead of "/runs/:id" so the words are not
// read as run identifiers.
router.get("/people-report", requirePermission("payroll:read"), c.peopleReport_);
router.get("/people-report/departments", requirePermission("payroll:read"), c.departmentReport);
router.get("/people-report/:employeeId", requirePermission("payroll:read"), c.personDetail);
// Their ledger: every invoice, payroll month, expense and payment in one list (2026-11-05).
router.get("/people-report/:employeeId/ledger", requirePermission("payroll:read"), c.personLedger);
router.get("/runs", requirePermission("payroll:read"), c.listRuns);
router.get("/runs/:id", requirePermission("payroll:read"), c.getRun);

// Manual payroll (2026-11-11): an organization not run through HRMS creates its months here and puts its people on
// them — typed or imported — until the month is approved. Nothing on these routes calls HRMS.
router.get("/setup", requirePermission("payroll:read"), c.payrollSetup);
router.post("/manual/runs", requirePermission("payroll:write"), validateBody(createManualRunSchema), c.createManualRun);
router.delete("/runs/:id", requirePermission("payroll:write"), c.deleteManualRun);
router.post("/runs/:id/lines", requirePermission("payroll:write"), validateBody(addManualLinesSchema), c.addManualLines);
router.patch("/runs/:id/lines/:lineId", requirePermission("payroll:write"), validateBody(updateManualLineSchema), c.updateManualLine);
router.delete("/runs/:id/lines/:lineId", requirePermission("payroll:write"), c.removeManualLine);

// Step two of the handover: what accounts add or take off. Every one of these
// writes through to HRMS, so the payslip matches what is actually paid.
router.post("/runs/:id/adjustments", requirePermission("payroll:write"), validateBody(addAdjustmentsSchema), c.addAdjustments);
router.post("/runs/:id/commissions/pull", requirePermission("payroll:write"), c.pullCommissions);
router.post("/runs/:id/cs-commission/pull", requirePermission("payroll:write"), c.pullCsCommission);
router.post("/runs/:id/mentor-commission/pull", requirePermission("payroll:write"), c.pullMentorCommission);
router.post("/runs/:id/slabs/pull", requirePermission("payroll:write"), c.pullSlabSalaries);
// A salary slab put right for the payslip as HR has it now (2026-12-04).
router.post("/runs/:id/slabs/correct", requirePermission("payroll:write"), validateBody(correctSlabsSchema), c.correctSlabs);
router.post("/runs/:id/pulls/undo", requirePermission("payroll:write"), validateBody(undoPullSchema), c.undoPull);
router.post("/runs/:id/lines/refresh", requirePermission("payroll:write"), c.refreshLines);
router.delete("/runs/:id/adjustments/:externalId", requirePermission("payroll:write"), c.removeAdjustment);

// Sign-off and payment. "pay" is its own permission, separate from approve and
// from write: the person who signs a payroll off should not be the same one who
// moves the money unless somebody deliberately decided so.
router.post("/runs/:id/approve", requirePermission("payroll:approve"), c.approveRun);
router.post("/runs/:id/unapprove", requirePermission("payroll:approve"), c.unapproveRun);
router.post("/runs/:id/return", requirePermission("payroll:approve"), validateBody(returnRunSchema), c.returnRun);
// Hold one person back from payment, or release them (somebody who has left; 2026-10-30).
router.post("/runs/:id/lines/:lineId/hold", requirePermission("payroll:write"), validateBody(holdLineSchema), c.holdLine);
router.post("/runs/:id/pay", requirePermission("payroll:pay"), validateBody(withReference(payRunSchema, "method")), c.payRun);
// Retrying a lost acknowledgement moves no money, so it sits with write.
router.post("/runs/:id/payments/:paymentId/retry-sync", requirePermission("payroll:write"), c.retrySync);
// Reversing moves money back, so it sits with pay rather than write.
router.post("/runs/:id/payments/:paymentId/charges", requirePermission("payroll:pay"), validateBody(paymentChargesSchema), c.setPaymentCharges);
router.post("/runs/:id/payments/:paymentId/reverse", requirePermission("payroll:pay"), validateBody(reversePaymentSchema), c.reversePayment);

export default router;
