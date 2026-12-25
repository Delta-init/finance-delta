import { Router } from "express";
import { serviceAuth } from "../../middleware/service-auth";
import * as c from "./integrations.controller";

const router = Router();

// Signed machine calls only. No `authenticate`, and therefore no session and no
// organization — every handler takes the organization as an explicit header,
// checked against the database before anything is written.
router.use(serviceAuth);

router.get("/ping", c.ping);

// The catalogue, so a calling system can map its own courses onto it.
router.get("/items", c.listItems);

// A lead closed in the CRM is an enrolment here. Idempotent on the caller's own
// id, because the case this is built for is a retry after a timeout.
router.post("/enrolments", c.takeEnrolment);

// What became of them. POST because the caller sends a list of its own ids, and
// a list of ids is not a thing to put in a query string.
router.post("/enrolments/status", c.enrolmentStatuses);
// The ones finance cancelled since — refunded, or closed with a fee kept (2026-12-25). The CRMs poll it every 2 minutes
// to mark the close "Don't count in sales", and clear their mark when the cancellation is undone (the row disappears).
// Read-only.
router.get("/enrolments/cancellations", c.enrolmentCancellations);
// One of the caller's approved enrolments sent to the LMS now — never queued, or stopped (2026-12-19).
router.post("/enrolments/lms-handover", c.sendEnrolmentLmsHandover);

// The sales note changed in the CRM after the close (2026-10-17) — only the
// note, never the approval or the bill.
router.post("/enrolments/sales-note", c.updateEnrolmentSalesNote);
router.post("/enrolments/teams", c.updateEnrolmentTeamsFromCrm);

// The next payment of a part-paid enrolment, recorded in the CRM that closed it
// (2026-10-13), for accounts to approve. Idempotent on the CRM's own id; where
// it stands comes back with the enrolment's status.
router.post("/enrolments/balance-payments", c.takeBalancePayment);

// A finance-approved enrolment moved to another course, asked for in the CRM
// that closed it (2026-11-23), for accounts to approve. Idempotent on the CRM's
// own id; where it stands comes back with the enrolment's status.
router.post("/enrolments/course-changes", c.takeCourseChange);

// Media ERP asking for money out of Marketing's allocation. Lands as a
// drawdown waiting for review; idempotent on the caller's own id, like the
// enrolments above.
router.post("/funding-requests", c.takeFundingRequest);

// What became of them, by the caller's own ids.
router.post("/funding-requests/status", c.fundingRequestStatuses);

// CS Portal handing over a deposit request for the accountants to
// approve. Idempotent on its own id; the decision is sent back to it.
router.post("/tetra-deposits", c.takeTetraDeposit);

// One approved here, then rejected or deleted in CS Portal (2026-10-31): its invoice payment comes off. Safe to repeat.
router.post("/tetra-deposits/withdrawals", c.withdrawTetraDepositHandler);

// A bonus approved here, sent back to recheck from CS Portal — by its broker admin, or corrected by the CS (2026-11-19).
router.post("/tetra-deposits/recheck", c.recheckTetraDepositHandler);

// A sales CRM's My Pay asking where finance stands on its people's commission for a month (2026-10-21).
router.get("/crm-commission/payouts", c.crmCommissionPayouts);

// The old books' payments since a day, with each salesperson's email (2026-11-25): the sales CRMs and Root count
// them for the salesperson. Read-only.
router.get("/old-books/payments", c.oldBooksPayments);

// HRMS's wallet page asking what finance knows about one person's month (2026-11-04). Read-only.
router.post("/hrms/wallet", c.hrmsWallet);

// HRMS's DGO Points budget asking for a month's eligible collections, net of VAT (2026-11-21). Read-only.
router.post("/hrms/dgo-collections", c.hrmsDgoCollections);

export default router;
