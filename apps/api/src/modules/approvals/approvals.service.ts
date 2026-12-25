import { Types, type Model, type PipelineStage } from "mongoose";
import {
  categoryLabel,
  enrolmentAcademy,
  enrolmentCrm,
  hasPermission,
  type ApprovalCommission, type ApprovalGroup, type ApprovalItem, type ApprovalListQuery, type ApprovalListStatus,
  type ApprovalLms, type ApprovalRow, type ApprovalSummary, type ApprovalType, type Permission,
} from "@delta/shared";
import type { AuthContext } from "../../middleware/auth";
import { logger } from "../../lib/logger";
import { hrmsClient, type HrmsOneTimePayment, type HrmsProcurementRequest, type HrmsReimbursement, type HrmsSalaryAdvance } from "../../lib/hrms-client";
import { HiringDecision } from "../hiring/hiring-decision.model";
import { hiringRequestsOf } from "../hiring/hiring.service";
import { Invoice } from "../invoice/invoice.model";
import { Expense } from "../expense/expense.model";
import { Bill } from "../bill/bill.model";
import { PayrollRun } from "../payroll/payroll-run.model";
import { PayrollOrgLink } from "../payroll-mapping/org-link.model";
import { FundingRequestModel } from "../budget/budget.model";
import { TetraDepositModel } from "../tetra-deposit/tetra-deposit.model";
import { BalancePaymentModel } from "../balance-payment/balance-payment.model";
import { CourseChangeModel } from "../course-change/course-change.model";
import { CustomerRefundModel } from "../customer-refund/customer-refund.model";
import { Department } from "../department/department.model";
import { User } from "../user/user.model";
import { LmsProvision } from "../integrations/lms-provision.model";
import { dubaiStudTagId } from "../../lib/dubai-student";

/**
 * What is waiting on this person, across every kind of approval.
 *
 * Each kind is gated by the permission that decides it, the same one its own
 * approve route demands — so a count never points somebody at a queue they
 * would only be refused on. Counted in parallel; one kind failing to read is
 * reported on that kind and does not take the others down with it.
 */

const LATEST = 5;
const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : undefined);
/**
 * What an enrolment has brought in so far — the amount its approval shows (the
 * user, 2026-10-06: the collected amount, not the course fee): the larger of
 * what the counsellor declared at the close, every payment added up, and what
 * accounts have recorded since; for an invoice typed here, what was recorded.
 * The same figure the LMS is told is paid (enrolmentFeeSummary). The fee goes
 * beside it, as `feeMinor`.
 */
const collectedOf = (r: any): number => Math.max(r.amountPaidMinor ?? 0, r.enrolment?.declaredPaidMinor ?? 0);
/** A course change in a few words: "MBT → MBT + DWT". */
const courseMove = (r: any): string => [r.fromCourse, r.course?.name].filter(Boolean).join(" → ");
/** A CS Portal deposit paid more than one way: every payment's method ("CARD PAYMENT + Cash deposit"), else its one. */
const depositPaidBy = (r: any): string =>
  (r.payments?.length ? [...new Set(r.payments.map((p: any) => String(p.method)))].join(" + ") : r.paymentMethod);
/** A customer refund voucher in a few words: "CRV-00004 · INV-00123 · Bank transfer · Delta Bank · REF". */
const REFUND_METHOD: Record<string, string> = { bank_transfer: "Bank transfer", cash: "Cash", cheque: "Cheque", card: "Card", online: "Online" };
const refundLine = (r: any): string =>
  [r.voucherNumber, r.invoiceNumber, REFUND_METHOD[r.paymentMethod] ?? r.paymentMethod, r.bankAccountName, r.reference].filter(Boolean).join(" · ");
const RECHECK_FIELD: Record<string, string> = {
  email: "the student's email", mt5: "the MT5 login", amount: "the amount", receipt: "the receipt", other: "something else",
};
/** A CS Portal bonus approved here and sent back to recheck (2026-11-19): who, what, and why — one line. */
const recheckFlag = (rc: any): string => {
  const what = (rc.fields ?? []).map((f: string) => RECHECK_FIELD[f] ?? f).join(", ");
  const head = rc.from === "cs"
    ? `Corrected in CS Portal by ${rc.byName || "the CS"} after the broker admin sent it back`
    : `Sent back by ${rc.byName || "a broker admin"} (broker admin) to recheck`;
  return `${head}${what ? `: ${what}` : ""}${rc.note ? ` — “${rc.note}”` : ""}`;
};

/**
 * A CS Portal deposit's amount as the CS typed it — AED for most — never converted (the user, 2026-10-30: the
 * Approvals page still said USD; as the Tetra Deposits page since 2026-10-29). The stored amount when nothing else was
 * typed (a request in dollars, or one from before CS Portal sent it); an amount changed at approval, as it was entered.
 */
const depositAmount = (r: any, approvedMinor?: number): { amountMinor: number; currency: string } => {
  const currency = r.currency ?? "USD";
  if (approvedMinor !== undefined && approvedMinor !== r.amountMinor) return { amountMinor: approvedMinor, currency };
  return r.amountOriginal && r.amountCurrency
    ? { amountMinor: Math.round(Number(r.amountOriginal) * 100), currency: String(r.amountCurrency).toUpperCase() }
    : { amountMinor: r.amountMinor, currency };
};

function monthName(period: string): string {
  return new Date(`${period}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

type Kind = {
  type: ApprovalGroup["type"];
  label: string;
  href: string;
  /** Any one of these lets you decide it — all of them, for the "and" cases. */
  allowed: (can: (p: Permission) => boolean) => boolean;
  read: (org: Types.ObjectId, auth: AuthContext) => Promise<{ count: number; items: ApprovalItem[] }>;
};

const KINDS: Kind[] = [
  {
    type: "invoice",
    label: "Enrolment invoices",
    href: "/approvals",
    // Deciding is one permission and reading the queue is another.
    allowed: (can) => can("invoice:write") && can("invoice:read"),
    read: async (org) => {
      const filter = { organizationId: org, "approval.state": "pending" };
      const [count, rows] = await Promise.all([
        Invoice.countDocuments(filter),
        Invoice.find(filter).sort({ "approval.submittedAt": -1, createdAt: -1 }).limit(LATEST)
          .select("invoiceNumber customerName salespersonName totalMinor amountPaidMinor currency approval.submittedAt enrolment.course enrolment.declaredPaidMinor createdAt").lean(),
      ]);
      return {
        count,
        items: rows.map((r: any) => ({
          id: String(r._id),
          title: r.customerName ?? r.invoiceNumber,
          subtitle: [r.enrolment?.course, r.invoiceNumber, r.salespersonName].filter(Boolean).join(" · "),
          amountMinor: collectedOf(r), feeMinor: r.totalMinor ?? 0, currency: r.currency ?? "AED",
          at: iso(r.approval?.submittedAt ?? r.createdAt), href: `/invoices/${r._id}`,
        })),
      };
    },
  },
  {
    type: "fund_request",
    label: "Fund requests",
    href: "/approvals",
    allowed: (can) => can("budget:approve"),
    read: async (org, auth) => {
      // Not your own top-up: nobody may approve their own request, so it is
      // not waiting on you.
      const filter = { organizationId: org, status: "submitted", requestedById: { $ne: new Types.ObjectId(auth.userId) } };
      const [count, rows] = await Promise.all([
        FundingRequestModel.countDocuments(filter),
        FundingRequestModel.find(filter).sort({ createdAt: -1 }).limit(LATEST).populate("departmentId", "name").lean(),
      ]);
      return {
        count,
        items: rows.map((r: any) => ({
          id: String(r._id),
          title: r.title,
          subtitle: [
            r.departmentId?.name, monthName(r.period), r.requestedByName,
            r.external?.source === "media-erp" ? "Media ERP" : "", r.platform,
          ].filter(Boolean).join(" · "),
          amountMinor: r.amountMinor, currency: r.currency,
          at: iso(r.createdAt), href: "/approvals",
        })),
      };
    },
  },
  {
    type: "tetra_deposit",
    label: "CS Portal deposits",
    href: "/approvals",
    allowed: (can) => can("tetra_deposit:approve"),
    read: async (org) => {
      const filter = { organizationId: org, status: "pending" };
      const [count, rows] = await Promise.all([
        TetraDepositModel.countDocuments(filter),
        TetraDepositModel.find(filter).sort({ requestedAt: -1, createdAt: -1 }).limit(LATEST)
          .select("student amountMinor currency amountOriginal amountCurrency paymentMethod payments.method requestedBy initiatingMentor team requestedAt createdAt").lean(),
      ]);
      return {
        count,
        items: rows.map((r: any) => ({
          id: String(r._id),
          title: r.student?.name ?? "Deposit",
          subtitle: [r.student?.code, depositPaidBy(r), r.requestedBy || r.initiatingMentor, r.team].filter(Boolean).join(" · "),
          ...depositAmount(r),
          at: iso(r.requestedAt ?? r.createdAt), href: "/approvals",
        })),
      };
    },
  },
  {
    // Balance payments recorded in the sales CRMs (2026-10-13), decided by whoever approves enrolments.
    type: "balance_payment",
    label: "Balance payments",
    href: "/approvals",
    allowed: (can) => can("invoice:write") && can("invoice:read"),
    read: async (org) => {
      const filter = { organizationId: org, status: "pending" };
      const [count, rows] = await Promise.all([
        BalancePaymentModel.countDocuments(filter),
        BalancePaymentModel.find(filter).sort({ createdAt: -1 }).limit(LATEST).select("customerName invoiceNumber course amountMinor currency recordedBy createdAt").lean(),
      ]);
      return {
        count,
        items: rows.map((r: any) => ({
          id: String(r._id),
          title: r.customerName || r.invoiceNumber,
          subtitle: [r.invoiceNumber, r.course, r.recordedBy?.name].filter(Boolean).join(" · "),
          amountMinor: r.amountMinor, currency: r.currency ?? "AED",
          at: iso(r.createdAt), href: "/approvals",
        })),
      };
    },
  },
  {
    // Course changes asked for in the sales CRMs (2026-11-23), decided like balance payments.
    type: "course_change",
    label: "Course changes",
    href: "/approvals",
    allowed: (can) => can("invoice:write") && can("invoice:read"),
    read: async (org) => {
      const filter = { organizationId: org, status: "pending" };
      const [count, rows] = await Promise.all([
        CourseChangeModel.countDocuments(filter),
        CourseChangeModel.find(filter).sort({ createdAt: -1 }).limit(LATEST).select("customerName invoiceNumber fromCourse course.name priceMinor currency requestedBy createdAt").lean(),
      ]);
      return {
        count,
        items: rows.map((r: any) => ({
          id: String(r._id),
          title: r.customerName || r.invoiceNumber,
          subtitle: [r.invoiceNumber, courseMove(r), r.requestedBy?.name].filter(Boolean).join(" · "),
          amountMinor: r.priceMinor, currency: r.currency ?? "AED",
          at: iso(r.createdAt), href: "/approvals",
        })),
      };
    },
  },
  {
    // Money paid back on a cancelled enrolment (2026-12-25: "this approval need to come on the approvals section"),
    // decided by whoever approves invoices — never by whoever raised it.
    type: "customer_refund",
    label: "Customer refunds",
    href: "/approvals",
    allowed: (can) => can("invoice:approve"),
    read: async (org, auth) => {
      const filter = { organizationId: org, status: "pending", requestedById: { $ne: new Types.ObjectId(auth.userId) } };
      const [count, rows] = await Promise.all([
        CustomerRefundModel.countDocuments(filter),
        CustomerRefundModel.find(filter).sort({ createdAt: -1 }).limit(LATEST)
          .select("voucherNumber invoiceNumber customerName payeeName paymentMethod bankAccountName reference amountMinor currency createdAt").lean(),
      ]);
      return {
        count,
        items: rows.map((r: any) => ({
          id: String(r._id), title: r.customerName || r.payeeName, subtitle: refundLine(r),
          amountMinor: r.amountMinor, currency: r.currency ?? "AED", at: iso(r.createdAt), href: "/approvals",
        })),
      };
    },
  },
  {
    type: "expense",
    label: "Expense claims",
    href: "/expenses?status=submitted",
    // As the dashboard's claims panel has it: approving alone cannot read the
    // queue it is meant to work through.
    allowed: (can) => can("expense:approve") && (can("expense:read") || can("expense:read:own")),
    read: async (org) => {
      // Not a bill's own expense (2026-10-23): it is approved with its bill.
      const filter = { organizationId: org, status: "submitted", "source.kind": { $ne: "bill" } };
      const [count, rows] = await Promise.all([
        Expense.countDocuments(filter),
        Expense.find(filter).sort({ updatedAt: -1 }).limit(LATEST)
          .select("expenseNumber category categoryName subcategoryName description submittedByName totalMinor currency updatedAt createdAt").lean(),
      ]);
      return {
        count,
        items: rows.map((r: any) => ({
          id: String(r._id),
          title: r.description || r.categoryName || r.category,
          subtitle: [r.expenseNumber, categoryLabel(r.categoryName || r.category, r.subcategoryName), r.submittedByName].filter(Boolean).join(" · "),
          amountMinor: r.totalMinor ?? 0, currency: r.currency ?? "AED",
          at: iso(r.updatedAt ?? r.createdAt), href: `/expenses/${r._id}`,
        })),
      };
    },
  },
  {
    type: "bill",
    label: "Bills",
    href: "/bills",
    allowed: (can) => can("bill:approve"),
    read: async (org) => {
      const filter = { organizationId: org, status: "pending_approval" };
      const [count, rows] = await Promise.all([
        Bill.countDocuments(filter),
        Bill.find(filter).sort({ updatedAt: -1 }).limit(LATEST)
          .select("billNumber vendorName totalMinor currency dueDate updatedAt createdAt").lean(),
      ]);
      return {
        count,
        items: rows.map((r: any) => ({
          id: String(r._id),
          title: r.vendorName,
          subtitle: [r.billNumber, r.dueDate ? `due ${new Date(r.dueDate).toISOString().slice(0, 10)}` : ""].filter(Boolean).join(" · "),
          amountMinor: r.totalMinor ?? 0, currency: r.currency ?? "AED",
          at: iso(r.updatedAt ?? r.createdAt), href: `/bills/${r._id}`,
        })),
      };
    },
  },
  {
    type: "payroll",
    label: "Payroll runs",
    href: "/payroll/runs",
    allowed: (can) => can("payroll:approve"),
    read: async (org) => {
      // The two states its approve route accepts.
      const filter = { organizationId: org, status: { $in: ["imported", "additions"] } };
      const [count, rows] = await Promise.all([
        PayrollRun.countDocuments(filter),
        PayrollRun.find(filter).sort({ importedAt: -1 }).limit(LATEST)
          .select("runNumber period hrmsOrgName payableMinor hrmsNetMinor currency importedAt").lean(),
      ]);
      return {
        count,
        items: rows.map((r: any) => ({
          id: String(r._id),
          title: `${r.runNumber} · ${monthName(r.period)}`,
          subtitle: r.hrmsOrgName || "HRMS",
          amountMinor: r.payableMinor || r.hrmsNetMinor || 0, currency: r.currency ?? "AED",
          at: iso(r.importedAt), href: `/payroll/runs/${r._id}`,
        })),
      };
    },
  },
  {
    type: "procurement",
    label: "Purchase requests",
    href: "/procurement",
    allowed: (can) => can("expense:approve"),
    read: async (org) => {
      const links = await PayrollOrgLink.find({ organizationId: org, isActive: true }).select("hrmsOrgId hrmsOrgName").lean();
      const rows: Array<HrmsProcurementRequest & { from: string }> = [];
      let failed = 0;
      for (const link of links) {
        try {
          for (const r of await procurementRequests(String(link.hrmsOrgId))) rows.push({ ...r, from: String(link.hrmsOrgName ?? "") });
        } catch {
          failed++;
        }
      }
      // Every source unreadable is not "nothing waiting".
      if (links.length && failed === links.length) throw new Error("HRMS could not be reached");
      rows.sort((a, b) => String(b.hrReviewedAt ?? b.createdAt).localeCompare(String(a.hrReviewedAt ?? a.createdAt)));
      return {
        count: rows.length,
        items: rows.slice(0, LATEST).map((r) => ({
          id: r._id,
          title: `${r.quantity} × ${r.item}`,
          subtitle: [r.department?.name ?? r.from, r.requestedBy?.name].filter(Boolean).join(" · "),
          // HRMS keeps major units.
          amountMinor: Math.round((r.estimatedCost || 0) * 100), currency: r.currency || "AED",
          at: iso(r.hrReviewedAt ?? r.createdAt), href: "/procurement",
        })),
      };
    },
  },
  {
    // Salary advances HR approved, waiting on finance to pay out (2026-10-15).
    type: "salary_advance",
    label: "Salary advances",
    href: "/advances",
    allowed: (can) => can("expense:approve"),
    read: async (org) => {
      const rows = await liveFromHrms(org, salaryAdvancesOf);
      rows.sort((a, b) => String(b.r.hrReviewedAt ?? b.r.createdAt).localeCompare(String(a.r.hrReviewedAt ?? a.r.createdAt)));
      return {
        count: rows.length,
        items: rows.slice(0, LATEST).map(({ r, from }) => ({
          id: r._id,
          title: `Salary advance — ${r.employee?.name ?? "employee"}`,
          subtitle: [r.employee?.department?.name ?? from, `over ${r.months} month${r.months === 1 ? "" : "s"}`].filter(Boolean).join(" · "),
          amountMinor: Math.round((r.amount || 0) * 100), currency: r.currency || "AED",
          at: iso(r.hrReviewedAt ?? r.createdAt), href: "/advances",
        })),
      };
    },
  },
  {
    // Employees' reimbursement claims HR approved, waiting on finance to pay (2026-11-16).
    type: "reimbursement",
    label: "Reimbursements",
    href: "/reimbursements",
    allowed: (can) => can("expense:approve"),
    read: async (org) => {
      const rows = await liveFromHrms(org, reimbursementsOf);
      rows.sort((a, b) => String(b.r.hrReviewedAt ?? b.r.createdAt).localeCompare(String(a.r.hrReviewedAt ?? a.r.createdAt)));
      return {
        count: rows.length,
        items: rows.slice(0, LATEST).map(({ r, from }) => ({
          id: r._id,
          title: `${r.title} — ${r.employee?.name ?? "employee"}`,
          subtitle: [r.employee?.department?.name ?? from, r.category].filter(Boolean).join(" · "),
          amountMinor: Math.round((r.amount || 0) * 100), currency: r.currency || "AED",
          at: iso(r.hrReviewedAt ?? r.createdAt), href: "/reimbursements",
        })),
      };
    },
  },
  {
    // One-time payments HR sent for finance to pay directly (2026-11-24: the user, "not in the approvals and one time
    // payment request area is not showing any count on the side bar").
    type: "one_time_payment",
    label: "One-time payments",
    href: "/one-time-payments",
    allowed: (can) => can("expense:approve"),
    read: async (org) => {
      const rows = await liveFromHrms(org, oneTimePaymentsOf);
      rows.sort((a, b) => String(b.r.createdAt).localeCompare(String(a.r.createdAt)));
      return {
        count: rows.length,
        items: rows.slice(0, LATEST).map(({ r, from }) => ({
          id: r._id,
          title: `${r.label} — ${r.employee?.name ?? "employee"}`,
          subtitle: [r.employee?.department?.name ?? from, `for ${r.month}`].filter(Boolean).join(" · "),
          amountMinor: Math.round((r.amount || 0) * 100), currency: r.employee?.currency || "AED",
          at: iso(r.createdAt), href: "/one-time-payments",
        })),
      };
    },
  },
  {
    // Hiring requests HR approved whose cost is not budgeted (2026-10-15).
    type: "hiring",
    label: "Hiring requests",
    href: "/hiring",
    allowed: (can) => can("expense:approve"),
    read: async (org) => {
      const rows = await liveFromHrms(org, hiringRequestsOf);
      rows.sort((a, b) => String(b.r.hrApprovedAt ?? b.r.createdAt).localeCompare(String(a.r.hrApprovedAt ?? a.r.createdAt)));
      return {
        count: rows.length,
        items: rows.slice(0, LATEST).map(({ r, from }) => ({
          id: r._id,
          title: `${r.headcount > 1 ? `${r.headcount} × ` : ""}${r.title}`,
          subtitle: [r.department?.name ?? from, r.type === "new_headcount" ? "New headcount" : "Replacement"].filter(Boolean).join(" · "),
          ...(r.salaryMax ? { amountMinor: Math.round(r.salaryMax * 100), currency: r.currency || "AED" } : {}),
          at: iso(r.hrApprovedAt ?? r.createdAt), href: "/hiring",
        })),
      };
    },
  },
];

/**
 * One HRMS-held kind, read live from every linked HRMS organisation. Every one
 * unreadable is not "nothing waiting": it throws, and the kind says it could
 * not be read.
 */
async function liveFromHrms<T>(org: Types.ObjectId, read: (hrmsOrgId: string) => Promise<T[]>): Promise<Array<{ r: T; from: string }>> {
  const links = await PayrollOrgLink.find({ organizationId: org, isActive: true }).select("hrmsOrgId hrmsOrgName").lean();
  const rows: Array<{ r: T; from: string }> = [];
  let failed = 0;
  for (const link of links) {
    try {
      for (const r of await read(String(link.hrmsOrgId))) rows.push({ r, from: String(link.hrmsOrgName ?? "") });
    } catch {
      failed++;
    }
  }
  if (links.length && failed === links.length) throw new Error("HRMS could not be reached");
  return rows;
}

/* Salary advances, kept two minutes per HRMS organisation like purchase requests. */
const advanceCache = new Map<string, { at: number; value: Promise<HrmsSalaryAdvance[]> }>();
function salaryAdvancesOf(hrmsOrgId: string): Promise<HrmsSalaryAdvance[]> {
  const hit = advanceCache.get(hrmsOrgId);
  if (hit && Date.now() - hit.at < PROCUREMENT_TTL_MS) return hit.value;
  const value = hrmsClient.salaryAdvances(hrmsOrgId);
  advanceCache.set(hrmsOrgId, { at: Date.now(), value });
  return value;
}
/** An advance was just decided: the next count asks HRMS again. */
export function forgetSalaryAdvances(hrmsOrgId: string): void {
  advanceCache.delete(hrmsOrgId);
}

/* Reimbursement claims (2026-11-16), kept two minutes the same way. An HRMS without the finance step answers 404:
   nothing waits there, rather than a kind that "could not be read" on every sidebar. */
const reimbursementCache = new Map<string, { at: number; value: Promise<HrmsReimbursement[]> }>();
function reimbursementsOf(hrmsOrgId: string): Promise<HrmsReimbursement[]> {
  const hit = reimbursementCache.get(hrmsOrgId);
  if (hit && Date.now() - hit.at < PROCUREMENT_TTL_MS) return hit.value;
  const value = hrmsClient.reimbursements(hrmsOrgId).catch((err: Error) => {
    if (/\(404\)/.test(err.message ?? "")) return [] as HrmsReimbursement[];
    throw err;
  });
  reimbursementCache.set(hrmsOrgId, { at: Date.now(), value });
  return value;
}
/** A claim was just decided: the next count asks HRMS again. */
export function forgetReimbursements(hrmsOrgId: string): void {
  reimbursementCache.delete(hrmsOrgId);
}

/* One-time payments waiting on finance (2026-11-24), kept two minutes the same way. */
const oneTimeCache = new Map<string, { at: number; value: Promise<HrmsOneTimePayment[]> }>();
function oneTimePaymentsOf(hrmsOrgId: string): Promise<HrmsOneTimePayment[]> {
  const hit = oneTimeCache.get(hrmsOrgId);
  if (hit && Date.now() - hit.at < PROCUREMENT_TTL_MS) return hit.value;
  const value = hrmsClient.oneTimePayments(hrmsOrgId);
  oneTimeCache.set(hrmsOrgId, { at: Date.now(), value });
  return value;
}
/** A one-time payment was just decided: the next count asks HRMS again. */
export function forgetOneTimePayments(hrmsOrgId: string): void {
  oneTimeCache.delete(hrmsOrgId);
}

/*
 * Purchase requests live in HRMS and are read live. Asked every minute by
 * every open sidebar, that would be a call to HRMS per tab per minute — so
 * the answer is kept for two minutes, failures included (a dead HRMS must not
 * make every sidebar wait out its timeout), and concurrent askers share one
 * call.
 */
const PROCUREMENT_TTL_MS = 2 * 60 * 1000;
const procurementCache = new Map<string, { at: number; value: Promise<HrmsProcurementRequest[]> }>();

/** A decision was just made: the next count asks HRMS again rather than showing it still waiting. */
export function forgetProcurementRequests(hrmsOrgId: string): void {
  procurementCache.delete(hrmsOrgId);
}

function procurementRequests(hrmsOrgId: string): Promise<HrmsProcurementRequest[]> {
  const hit = procurementCache.get(hrmsOrgId);
  if (hit && Date.now() - hit.at < PROCUREMENT_TTL_MS) return hit.value;
  const value = hrmsClient.procurementRequests(hrmsOrgId);
  procurementCache.set(hrmsOrgId, { at: Date.now(), value });
  return value;
}

/**
 * Whether somebody holding these permissions may decide this kind — the same
 * test the summary below gates each kind on, so whoever is named as waiting
 * on a kind is somebody it would be counted for.
 */
export function decidesApproval(type: ApprovalGroup["type"], permissions: readonly string[], isSuperAdmin: boolean): boolean {
  const kind = KINDS.find((k) => k.type === type);
  return Boolean(kind?.allowed((p) => isSuperAdmin || hasPermission(permissions, p)));
}

/**
 * `without` leaves kinds out entirely — not read at all. The Root portal's
 * Pending page uses it to leave out purchase requests, which are read live
 * from HRMS.
 */
export async function approvalSummary(
  auth: AuthContext,
  options: { without?: readonly ApprovalGroup["type"][] } = {},
): Promise<ApprovalSummary> {
  const can = (p: Permission) => auth.isSuperAdmin || hasPermission(auth.permissions, p);
  const org = new Types.ObjectId(auth.organizationId);
  const kinds = KINDS.filter((k) => k.allowed(can) && !options.without?.includes(k.type));

  const groups = await Promise.all(kinds.map(async (kind): Promise<ApprovalGroup> => {
    try {
      const { count, items } = await kind.read(org, auth);
      return { type: kind.type, label: kind.label, href: kind.href, count, items };
    } catch (err) {
      logger.warn({ err, type: kind.type }, "Approvals summary: one kind could not be read");
      return { type: kind.type, label: kind.label, href: kind.href, count: 0, items: [], unavailable: (err as Error).message || "Could not be read" };
    }
  }));

  return { total: groups.reduce((sum, g) => sum + g.count, 0), groups };
}

// ── Every approval, decided or not ───────────────────────────────────────────

/**
 * The Approvals page's table: every kind the reader may decide, waiting and
 * decided, newest first, in one list.
 *
 * Each kind is read on its own — from its own collection, its own states and
 * its own record of who decided it and when — and the pages are put together
 * here. A row's `at` is when it last happened: when it was decided, or while
 * it waits, when it was sent for a decision; the date range and the order are
 * both on it. To serve page N, each kind gives its newest N pages' worth at
 * most, so a later page costs more than the first but never reads a whole
 * collection. A kind that cannot be read is named in `unavailable` and the
 * others are still answered.
 *
 * Gated per kind by the same permission as the summary, so the table shows
 * exactly the kinds the summary counts.
 */

type ListCtx = {
  org: Types.ObjectId;
  me: string;
  status: ApprovalListStatus;
  range: { $gte?: Date; $lt?: Date } | null;
  limit: number;
  /** Search and filters (2026-10-13): what is typed, and the CRM, academy and person picked. */
  search?: RegExp | null;
  crm?: string | null;
  academy?: string | null;
  raisedBy?: RegExp | null;
};

/*
 * What each kind is searched by, and whose name "raised by" means (2026-10-13).
 * The CRM and the academy are an enrolment's alone: picked, every other kind
 * has none to match.
 */
const SEARCH_FIELDS: Record<string, { text: string[]; raiser: string[] }> = {
  invoice: { text: ["invoiceNumber", "customerName", "salespersonName", "enrolment.course", "enrolment.meetingBy"], raiser: ["salespersonName"] },
  fund_request: { text: ["title", "requestedByName", "platform"], raiser: ["requestedByName"] },
  tetra_deposit: { text: ["student.name", "student.code", "student.email", "requestedBy", "initiatingMentor", "team"], raiser: ["requestedBy", "initiatingMentor"] },
  balance_payment: { text: ["customerName", "invoiceNumber", "course", "recordedBy.name"], raiser: ["recordedBy.name"] },
  course_change: { text: ["customerName", "invoiceNumber", "fromCourse", "course.name", "requestedBy.name"], raiser: ["requestedBy.name"] },
  customer_refund: { text: ["voucherNumber", "invoiceNumber", "customerName", "payeeName", "reference", "requestedByName"], raiser: ["requestedByName"] },
  expense: { text: ["description", "expenseNumber", "categoryName", "subcategoryName", "submittedByName"], raiser: ["submittedByName"] },
  bill: { text: ["vendorName", "billNumber"], raiser: [] },
  payroll: { text: ["runNumber", "hrmsOrgName", "importedByName"], raiser: ["importedByName"] },
  procurement: { text: ["description", "expenseNumber"], raiser: [] },
  salary_advance: { text: ["description", "expenseNumber"], raiser: [] },
  reimbursement: { text: ["description", "expenseNumber"], raiser: [] },
  one_time_payment: { text: ["description", "expenseNumber"], raiser: [] },
  hiring: { text: ["request.title", "request.department", "request.raisedBy", "decidedByName"], raiser: ["request.raisedBy"] },
};

const CRM_SOURCE: Record<string, string> = { delta: "crm", draw: "draw-crm", banglore: "banglore-crm" };
const NONE = { _id: { $exists: false } };
const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The words typed, each found in the field in that order — case aside. */
export const searchRe = (q?: string) => (q?.trim() ? new RegExp(q.trim().split(/\s+/).map(escapeRe).join(".*"), "i") : null);
/** Exactly this name — case aside. */
export const exactRe = (v?: string) => (v?.trim() ? new RegExp(`^${escapeRe(v.trim())}$`, "i") : null);

/** An enrolment sold by this CRM (or typed here, "finance") — by what it says, else by where it came from. */
function crmMatch(crm: string): Record<string, unknown> {
  const unset = { "enrolment.crm": { $in: [null, ""] } };
  if (crm === "finance") return { ...unset, "external.source": { $nin: Object.values(CRM_SOURCE) } };
  const src = CRM_SOURCE[crm];
  return { $or: [{ "enrolment.crm": crm }, ...(src ? [{ ...unset, "external.source": src }] : [])] };
}
const BANGALORE = { $or: [{ "enrolment.academy": "bangalore" }, { "enrolment.academy": { $in: [null, ""] }, "external.source": "banglore-crm" }] };

/** A kind's own match, narrowed to what was searched and picked — or to nothing, when it cannot have any. */
function narrowed(match: Record<string, unknown>, ctx: ListCtx, type: string): Record<string, unknown> {
  const f = SEARCH_FIELDS[type] ?? { text: [], raiser: [] };
  const and: Record<string, unknown>[] = [match];
  if ((ctx.crm || ctx.academy) && type !== "invoice") return { $and: [match, NONE] };
  if (ctx.raisedBy && !f.raiser.length) return { $and: [match, NONE] };
  if (ctx.search) and.push(f.text.length ? { $or: f.text.map((k) => ({ [k]: ctx.search })) } : NONE);
  if (ctx.raisedBy) and.push({ $or: f.raiser.map((k) => ({ [k]: ctx.raisedBy })) });
  if (ctx.crm) and.push(crmMatch(ctx.crm));
  if (ctx.academy) and.push(ctx.academy === "bangalore" ? BANGALORE : { $nor: [BANGALORE] });
  return and.length === 1 ? match : { $and: and };
}

/** A live row (HRMS's waiting purchase requests) against the same search and filters. */
const rowMatches = (row: ApprovalRow, ctx: ListCtx) =>
  !ctx.crm && !ctx.academy
  && (!ctx.raisedBy || ctx.raisedBy.test(row.raisedBy ?? ""))
  && (!ctx.search || [row.title, row.subtitle, row.raisedBy].some((v) => ctx.search!.test(v ?? "")));

type ListKind = {
  type: ApprovalType;
  label: string;
  allowed: (can: (p: Permission) => boolean) => boolean;
  list: (ctx: ListCtx) => Promise<{ total: number; rows: ApprovalRow[] }>;
};

/** The states of one kind that a status tab means. */
function statesFor(status: ApprovalListStatus, by: { pending: string[]; approved: string[]; rejected: string[]; other?: string[] }): string[] {
  if (status === "failed") return [];
  return status === "all" ? [...by.pending, ...by.approved, ...by.rejected, ...(by.other ?? [])] : by[status];
}

/** A Tetra deposit decided here that CS Portal turned down (2026-10-25): its own tab, out of Approved and Rejected. */
const DEPOSIT_TURNED_DOWN = { status: { $in: ["approved", "rejected"] }, "delivery.state": "failed" };

/** The first of these fields a document has. */
const firstOf = (...fields: string[]): unknown =>
  fields.slice(0, -1).reduceRight<unknown>((rest, f) => ({ $ifNull: [f, rest] }), fields[fields.length - 1]);

/**
 * One kind's rows: those matching `match`, with `at` worked out per row by
 * `at`, inside the date range, newest first — at most `limit` of them, only
 * `fields` of each — and how many match in all.
 */
async function newest(
  model: Model<any>,
  match: Record<string, unknown>,
  at: unknown,
  fields: string,
  ctx: ListCtx,
): Promise<{ docs: any[]; total: number }> {
  const head: PipelineStage[] = [{ $match: match }, { $addFields: { __at: at as PipelineStage.AddFields["$addFields"][string] } }];
  if (ctx.range) head.push({ $match: { __at: ctx.range } });
  const project = Object.fromEntries(["__at", ...fields.split(/\s+/).filter(Boolean)].map((f) => [f, 1]));
  const [docs, counted] = await Promise.all([
    model.aggregate([...head, { $sort: { __at: -1, _id: -1 } }, { $limit: ctx.limit }, { $project: project }]),
    model.aggregate([...head, { $count: "n" }]),
  ]);
  return { docs, total: counted[0]?.n ?? 0 };
}

const inRange = (value: string | undefined, range: ListCtx["range"]) => {
  if (!range) return true;
  if (!value) return false;
  const t = new Date(value).getTime();
  return (!range.$gte || t >= range.$gte.getTime()) && (!range.$lt || t < range.$lt.getTime());
};

const LIST_KINDS: ListKind[] = [
  {
    type: "invoice",
    label: "Enrolment invoices",
    allowed: (can) => can("invoice:write") && can("invoice:read"),
    list: async (ctx) => {
      const states = statesFor(ctx.status, { pending: ["pending"], approved: ["approved"], rejected: ["returned"] });
      const { docs, total } = await newest(
        Invoice,
        // One moved to the other academy (2026-10-26) is voided here and lives in the other organization's list.
        narrowed({ organizationId: ctx.org, "approval.state": { $in: states }, "enrolment.movedTo": { $exists: false } }, ctx, "invoice"),
        // Waiting: since it was sent. Decided: when it was — a resubmitted
        // invoice keeps its last decision's time until it is decided again.
        { $cond: [{ $eq: ["$approval.state", "pending"] }, firstOf("$approval.submittedAt", "$createdAt"), firstOf("$approval.at", "$approval.submittedAt", "$createdAt")] },
        "invoiceNumber customerName salespersonName totalMinor amountPaidMinor currency approval enrolment.course enrolment.crm enrolment.academy enrolment.declaredPaidMinor external.source external.flags tagIds createdAt",
        ctx,
      );
      // DUBAI-STUD (2026-11-20): this organization's tag, to say which rows carry it.
      const dubaiTag = await dubaiStudTagId(ctx.org, false);
      return {
        total,
        rows: docs.map((r): ApprovalRow => {
          const state = r.approval?.state as string;
          const decided = state !== "pending";
          const crm = enrolmentCrm(r.enrolment?.crm, r.external?.source);
          return {
            id: String(r._id),
            type: "invoice",
            title: r.customerName ?? r.invoiceNumber,
            subtitle: [r.enrolment?.course, r.invoiceNumber].filter(Boolean).join(" · "),
            // Which sales CRM sold it; absent for an enrolment typed here.
            crm: crm ?? undefined,
            // And the academy it was sold for, beside it; none for one typed here.
            academy: crm || r.enrolment?.academy ? enrolmentAcademy(r.enrolment?.academy, crm) : undefined,
            // Sold for Bangalore by the Dubai side: a Dubai student in the LMS and CS Portal.
            ...(dubaiTag && (r.tagIds ?? []).some((t: unknown) => String(t) === String(dubaiTag)) ? { dubaiStudent: true } : {}),
            // What finance flagged on it when the CRM handed it over, to check before deciding.
            flags: r.external?.flags?.length ? r.external.flags : undefined,
            // What was collected, and the fee it is part of.
            amountMinor: collectedOf(r),
            feeMinor: r.totalMinor ?? 0,
            currency: r.currency ?? "AED",
            raisedBy: r.salespersonName || undefined,
            status: state === "returned" ? "returned" : state === "approved" ? "approved" : "pending",
            at: iso(r.__at),
            submittedAt: iso(r.approval?.submittedAt ?? r.createdAt),
            decidedAt: decided ? iso(r.approval?.at) : undefined,
            decidedBy: decided ? r.approval?.byName || undefined : undefined,
            reason: state === "returned" ? r.approval?.returnedReason || undefined : undefined,
            href: `/invoices/${r._id}`,
          };
        }),
      };
    },
  },
  {
    type: "fund_request",
    label: "Fund requests",
    allowed: (can) => can("budget:approve"),
    list: async (ctx) => {
      const states = statesFor(ctx.status, { pending: ["submitted"], approved: ["approved"], rejected: ["rejected"] });
      const { docs, total } = await newest(
        FundingRequestModel,
        narrowed({ organizationId: ctx.org, status: { $in: states } }, ctx, "fund_request"),
        { $cond: [{ $eq: ["$status", "submitted"] }, "$createdAt", firstOf("$reviewedAt", "$updatedAt")] },
        "title period amountMinor currency requestedById requestedByName external platform departmentId status reviewedAt reviewedByName reviewNote createdAt",
        ctx,
      );
      const departments = new Map(
        (await Department.find({ _id: { $in: docs.map((d) => d.departmentId).filter(Boolean) } }).select("name").lean())
          .map((d: any) => [String(d._id), String(d.name ?? "")]),
      );
      return {
        total,
        rows: docs.map((r): ApprovalRow => {
          const waiting = r.status === "submitted";
          return {
            id: String(r._id),
            type: "fund_request",
            title: r.title,
            subtitle: [
              departments.get(String(r.departmentId)), monthName(r.period),
              r.external?.source === "media-erp" ? "Media ERP" : "", r.platform,
            ].filter(Boolean).join(" · "),
            amountMinor: r.amountMinor,
            currency: r.currency,
            raisedBy: r.requestedByName || undefined,
            status: waiting ? "pending" : r.status,
            at: iso(r.__at),
            submittedAt: iso(r.createdAt),
            decidedAt: waiting ? undefined : iso(r.reviewedAt),
            decidedBy: waiting ? undefined : r.reviewedByName || undefined,
            reason: r.status === "rejected" ? r.reviewNote || undefined : undefined,
            // Waiting ones are decided on the Approvals page; decided ones live on Budgets.
            href: waiting ? "/approvals" : "/budgets",
            decideHere: waiting || undefined,
            own: waiting && r.requestedById && String(r.requestedById) === ctx.me ? true : undefined,
          };
        }),
      };
    },
  },
  {
    type: "tetra_deposit",
    label: "CS Portal deposits",
    allowed: (can) => can("tetra_deposit:approve"),
    list: async (ctx) => {
      const states = statesFor(ctx.status, { pending: ["pending"], approved: ["approved"], rejected: ["rejected"], other: ["closed"] });
      // "Didn't go through" holds the ones CS Portal turned down; Approved and Rejected only what it took.
      const which = ctx.status === "failed"
        ? DEPOSIT_TURNED_DOWN
        : ctx.status === "approved" || ctx.status === "rejected"
          ? { status: { $in: states }, "delivery.state": { $ne: "failed" } }
          : { status: { $in: states } };
      const { docs, total } = await newest(
        TetraDepositModel,
        narrowed({ organizationId: ctx.org, ...which }, ctx, "tetra_deposit"),
        { $cond: [{ $eq: ["$status", "pending"] }, firstOf("$requestedAt", "$createdAt"), firstOf("$decision.decidedAt", "$updatedAt")] },
        "type student amountMinor currency amountOriginal amountCurrency paymentMethod payments.method requestedBy initiatingMentor team requestedAt createdAt status decision delivery closedReason recheck",
        ctx,
      );
      return {
        total,
        rows: docs.map((r): ApprovalRow => {
          const waiting = r.status === "pending";
          const undelivered = !waiting && r.status !== "closed" && r.delivery?.state && r.delivery.state !== "delivered";
          return {
            id: String(r._id),
            type: "tetra_deposit",
            title: r.student?.name ?? "Deposit",
            subtitle: [r.student?.code, depositPaidBy(r), r.team].filter(Boolean).join(" · "),
            ...depositAmount(r, r.decision?.approvedAmountMinor ?? undefined),
            raisedBy: r.requestedBy || r.initiatingMentor || undefined,
            // Sent back to its CS to correct reads as an invoice sent back does.
            status: r.status === "rejected" && r.decision?.sentBack ? "returned" : r.status,
            ...(r.type === "BONUS" ? { bonus: true } : {}),
            // Approved, then sent back from CS Portal to recheck (2026-11-19): said on the row while it waits.
            ...(r.recheck?.at ? { flags: [recheckFlag(r.recheck)] } : {}),
            at: iso(r.__at),
            submittedAt: iso(r.requestedAt ?? r.createdAt),
            decidedAt: waiting ? undefined : iso(r.decision?.decidedAt),
            decidedBy: waiting ? undefined : r.decision?.decidedByName || undefined,
            reason: r.status === "rejected" ? r.decision?.reason || undefined : r.status === "closed" ? r.closedReason || undefined : undefined,
            href: waiting ? "/approvals" : "/tetra-deposits",
            decideHere: waiting || undefined,
            delivery: undelivered ? { state: r.delivery.state, error: r.delivery.lastError || undefined } : undefined,
          };
        }),
      };
    },
  },
  {
    type: "balance_payment",
    label: "Balance payments",
    allowed: (can) => can("invoice:write") && can("invoice:read"),
    list: async (ctx) => {
      const states = statesFor(ctx.status, { pending: ["pending"], approved: ["approved"], rejected: ["rejected"] });
      const { docs, total } = await newest(
        BalancePaymentModel,
        narrowed({ organizationId: ctx.org, status: { $in: states } }, ctx, "balance_payment"),
        { $cond: [{ $eq: ["$status", "pending"] }, "$createdAt", firstOf("$decision.decidedAt", "$updatedAt")] },
        "customerName invoiceNumber course amountMinor currency method paidOn recordedBy status decision createdAt",
        ctx,
      );
      return {
        total,
        rows: docs.map((r): ApprovalRow => {
          const waiting = r.status === "pending";
          return {
            id: String(r._id),
            type: "balance_payment",
            title: r.customerName || r.invoiceNumber,
            subtitle: [r.invoiceNumber, r.course, `paid ${r.paidOn}`].filter(Boolean).join(" · "),
            amountMinor: r.amountMinor,
            currency: r.currency ?? "AED",
            raisedBy: r.recordedBy?.name || undefined,
            status: r.status,
            at: iso(r.__at),
            submittedAt: iso(r.createdAt),
            decidedAt: waiting ? undefined : iso(r.decision?.decidedAt),
            decidedBy: waiting ? undefined : r.decision?.decidedByName || undefined,
            reason: r.status === "rejected" ? r.decision?.reason || undefined : undefined,
            href: "/approvals",
            decideHere: waiting || undefined,
          };
        }),
      };
    },
  },
  {
    type: "course_change",
    label: "Course changes",
    allowed: (can) => can("invoice:write") && can("invoice:read"),
    list: async (ctx) => {
      const states = statesFor(ctx.status, { pending: ["pending"], approved: ["approved"], rejected: ["rejected"] });
      const { docs, total } = await newest(
        CourseChangeModel,
        narrowed({ organizationId: ctx.org, status: { $in: states } }, ctx, "course_change"),
        // A claim in progress is not a decision: while it waits, when it was asked for.
        { $cond: [{ $eq: ["$status", "pending"] }, "$createdAt", firstOf("$decision.decidedAt", "$updatedAt")] },
        "customerName invoiceNumber fromCourse course priceMinor currency requestedBy status decision createdAt",
        ctx,
      );
      return {
        total,
        rows: docs.map((r): ApprovalRow => {
          const waiting = r.status === "pending";
          return {
            id: String(r._id),
            type: "course_change",
            title: r.customerName || r.invoiceNumber,
            subtitle: [r.invoiceNumber, courseMove(r)].filter(Boolean).join(" · "),
            amountMinor: r.priceMinor,
            currency: r.currency ?? "AED",
            raisedBy: r.requestedBy?.name || undefined,
            status: r.status,
            at: iso(r.__at),
            submittedAt: iso(r.createdAt),
            decidedAt: waiting ? undefined : iso(r.decision?.decidedAt),
            decidedBy: waiting ? undefined : r.decision?.decidedByName || undefined,
            reason: r.status === "rejected" ? r.decision?.reason || undefined : undefined,
            href: "/approvals",
            decideHere: waiting || undefined,
          };
        }),
      };
    },
  },
  {
    type: "customer_refund",
    label: "Customer refunds",
    allowed: (can) => can("invoice:approve"),
    list: async (ctx) => {
      const states = statesFor(ctx.status, { pending: ["pending"], approved: ["paid"], rejected: ["rejected"], other: ["voided"] });
      const { docs, total } = await newest(
        CustomerRefundModel,
        narrowed({ organizationId: ctx.org, status: { $in: states } }, ctx, "customer_refund"),
        { $cond: [{ $eq: ["$status", "pending"] }, "$createdAt", firstOf("$voided.at", "$approved.at", "$rejected.at", "$updatedAt")] },
        "voucherNumber invoiceId invoiceNumber customerName payeeName paymentMethod bankAccountName reference amountMinor currency status requestedById requestedByName approved rejected voided createdAt",
        ctx,
      );
      return {
        total,
        rows: docs.map((r): ApprovalRow => {
          const waiting = r.status === "pending";
          const decision = r.status === "rejected" ? r.rejected : r.approved;
          return {
            id: String(r._id),
            type: "customer_refund",
            title: r.customerName || r.payeeName,
            subtitle: [refundLine(r), r.payeeName && r.payeeName !== r.customerName ? `to ${r.payeeName}` : ""].filter(Boolean).join(" · "),
            amountMinor: r.amountMinor,
            currency: r.currency ?? "AED",
            raisedBy: r.requestedByName || undefined,
            // Paid is its approval; a voided one was approved, paid and taken back later.
            status: r.status === "rejected" ? "rejected" : waiting ? "pending" : "approved",
            at: iso(r.__at),
            submittedAt: iso(r.createdAt),
            decidedAt: waiting ? undefined : iso(decision?.at),
            decidedBy: waiting ? undefined : decision?.byName || undefined,
            reason: r.status === "rejected" ? r.rejected?.reason || undefined : r.status === "voided" ? `Voided later — ${r.voided?.reason ?? ""}` : undefined,
            href: `/invoices/${r.invoiceId}`,
            decideHere: waiting || undefined,
            own: waiting && r.requestedById && String(r.requestedById) === ctx.me ? true : undefined,
          };
        }),
      };
    },
  },
  {
    type: "expense",
    label: "Expense claims",
    allowed: (can) => can("expense:approve") && (can("expense:read") || can("expense:read:own")),
    list: async (ctx) => {
      const states = statesFor(ctx.status, { pending: ["submitted"], approved: ["approved"], rejected: ["rejected"] });
      const { docs, total } = await newest(
        Expense,
        // A purchase request's expense is listed as the purchase request; an imported row of the old books was never decided
        // here; a bill's own expense (2026-10-23) is decided with its bill, listed as the bill.
        narrowed({ organizationId: ctx.org, status: { $in: states }, "source.kind": { $nin: ["hrms_procurement", "import", "bill"] } }, ctx, "expense"),
        { $cond: [{ $eq: ["$status", "submitted"] }, "$updatedAt", firstOf("$approvedAt", "$updatedAt")] },
        "expenseNumber category categoryName subcategoryName description submittedByName totalMinor currency status approvedByName approvedAt rejectedReason updatedAt createdAt",
        ctx,
      );
      return {
        total,
        rows: docs.map((r): ApprovalRow => {
          const waiting = r.status === "submitted";
          return {
            id: String(r._id),
            type: "expense",
            title: r.description || r.categoryName || r.category,
            subtitle: [r.expenseNumber, categoryLabel(r.categoryName || r.category, r.subcategoryName)].filter(Boolean).join(" · "),
            amountMinor: r.totalMinor ?? 0,
            currency: r.currency ?? "AED",
            raisedBy: r.submittedByName || undefined,
            status: waiting ? "pending" : r.status,
            at: iso(r.__at),
            submittedAt: waiting ? iso(r.updatedAt) : undefined,
            decidedAt: waiting ? undefined : iso(r.approvedAt),
            decidedBy: waiting ? undefined : r.approvedByName || undefined,
            reason: r.status === "rejected" ? r.rejectedReason || undefined : undefined,
            href: `/expenses/${r._id}`,
          };
        }),
      };
    },
  },
  {
    type: "bill",
    label: "Bills",
    allowed: (can) => can("bill:approve"),
    list: async (ctx) => {
      // Waiting is the state its approve route accepts, as the summary counts
      // it; decided is what the decision recorded.
      const which: Record<string, unknown>[] = [];
      if (ctx.status === "pending" || ctx.status === "all") which.push({ status: "pending_approval" });
      if (ctx.status === "approved" || ctx.status === "all") which.push({ approvalStatus: "approved", status: { $ne: "pending_approval" } });
      if (ctx.status === "rejected" || ctx.status === "all") which.push({ approvalStatus: "rejected", status: { $ne: "pending_approval" } });
      // A bill's decision keeps no time or name of its own: its last change is
      // the nearest there is.
      const { docs, total } = await newest(
        Bill,
        narrowed({ organizationId: ctx.org, $or: which }, ctx, "bill"),
        "$updatedAt",
        "billNumber vendorName totalMinor currency dueDate status approvalStatus updatedAt createdAt",
        ctx,
      );
      return {
        total,
        rows: docs.map((r): ApprovalRow => ({
          id: String(r._id),
          type: "bill",
          title: r.vendorName,
          subtitle: [r.billNumber, r.dueDate ? `due ${new Date(r.dueDate).toISOString().slice(0, 10)}` : ""].filter(Boolean).join(" · "),
          amountMinor: r.totalMinor ?? 0,
          currency: r.currency ?? "AED",
          status: r.status === "pending_approval" ? "pending" : r.approvalStatus,
          at: iso(r.__at),
          href: `/bills/${r._id}`,
        })),
      };
    },
  },
  {
    type: "payroll",
    label: "Payroll runs",
    allowed: (can) => can("payroll:approve"),
    list: async (ctx) => {
      const states = statesFor(ctx.status, {
        pending: ["imported", "additions"],
        approved: ["approved", "partially_paid", "paid"],
        rejected: ["returned"],
      });
      const { docs, total } = await newest(
        PayrollRun,
        narrowed({ organizationId: ctx.org, status: { $in: states } }, ctx, "payroll"),
        {
          $switch: {
            branches: [
              { case: { $in: ["$status", ["imported", "additions"]] }, then: firstOf("$importedAt", "$createdAt") },
              { case: { $eq: ["$status", "returned"] }, then: "$updatedAt" },
            ],
            default: firstOf("$approvedAt", "$updatedAt"),
          },
        },
        "runNumber period hrmsOrgName payableMinor hrmsNetMinor currency status importedAt importedByName approvedById approvedAt returnedReason updatedAt",
        ctx,
      );
      // A run keeps who approved it by id alone.
      const approvers = new Map(
        (await User.find({ _id: { $in: docs.map((d) => d.approvedById).filter(Boolean) } }).select("name").lean())
          .map((u: any) => [String(u._id), String(u.name ?? "")]),
      );
      return {
        total,
        rows: docs.map((r): ApprovalRow => {
          const waiting = r.status === "imported" || r.status === "additions";
          return {
            id: String(r._id),
            type: "payroll",
            title: `${r.runNumber} · ${monthName(r.period)}`,
            subtitle: r.hrmsOrgName || "HRMS",
            amountMinor: r.payableMinor || r.hrmsNetMinor || 0,
            currency: r.currency ?? "AED",
            raisedBy: r.importedByName || undefined,
            status: waiting ? "pending" : r.status === "returned" ? "rejected" : "approved",
            at: iso(r.__at),
            submittedAt: iso(r.importedAt),
            decidedAt: !waiting && r.status !== "returned" ? iso(r.approvedAt) : undefined,
            decidedBy: !waiting && r.approvedById ? approvers.get(String(r.approvedById)) || undefined : undefined,
            reason: r.status === "returned" ? r.returnedReason || undefined : undefined,
            href: `/payroll/runs/${r._id}`,
          };
        }),
      };
    },
  },
  {
    type: "procurement",
    label: "Purchase requests",
    allowed: (can) => can("expense:approve"),
    list: async (ctx) => {
      const rows: ApprovalRow[] = [];
      let total = 0;
      let unreadable = "";

      // Waiting: read live from HRMS, as the summary does — only HRMS has them.
      if (ctx.status === "pending" || ctx.status === "all") {
        const links = await PayrollOrgLink.find({ organizationId: ctx.org, isActive: true }).select("hrmsOrgId hrmsOrgName").lean();
        let failed = 0;
        const waiting: ApprovalRow[] = [];
        for (const link of links) {
          try {
            for (const r of await procurementRequests(String(link.hrmsOrgId))) {
              const at = iso(r.hrReviewedAt ?? r.createdAt);
              if (!inRange(at, ctx.range)) continue;
              const row: ApprovalRow = {
                id: r._id,
                type: "procurement",
                title: `${r.quantity} × ${r.item}`,
                subtitle: [r.department?.name ?? String(link.hrmsOrgName ?? "")].filter(Boolean).join(" · "),
                // HRMS keeps major units.
                amountMinor: Math.round((r.estimatedCost || 0) * 100),
                currency: r.currency || "AED",
                raisedBy: r.requestedBy?.name || undefined,
                status: "pending",
                at,
                submittedAt: at,
                href: "/procurement",
              };
              if (rowMatches(row, ctx)) waiting.push(row);
            }
          } catch {
            failed++;
          }
        }
        if (links.length && failed === links.length) unreadable = "the ones waiting in HRMS could not be read";
        waiting.sort((a, b) => String(b.at).localeCompare(String(a.at)));
        total += waiting.length;
        rows.push(...waiting.slice(0, ctx.limit));
      }

      // Approved: each became an expense here, which keeps the decision. A
      // rejected one is only kept in HRMS, so it is not listed.
      if (ctx.status === "approved" || ctx.status === "all") {
        const { docs, total: approved } = await newest(
          Expense,
          narrowed({ organizationId: ctx.org, "source.kind": "hrms_procurement", status: "approved" }, ctx, "procurement"),
          firstOf("$approvedAt", "$createdAt"),
          "expenseNumber description totalMinor currency approvedByName approvedAt createdAt",
          ctx,
        );
        total += approved;
        rows.push(...docs.map((r): ApprovalRow => ({
          id: String(r._id),
          type: "procurement",
          title: r.description,
          subtitle: [r.expenseNumber, "HRMS"].filter(Boolean).join(" · "),
          amountMinor: r.totalMinor ?? 0,
          currency: r.currency ?? "AED",
          status: "approved",
          at: iso(r.__at),
          decidedAt: iso(r.approvedAt),
          decidedBy: r.approvedByName || undefined,
          href: `/expenses/${r._id}`,
        })));
      }

      if (unreadable) {
        // Still answers with what finance has; says what it could not read.
        return Object.assign({ total, rows }, { unreadable });
      }
      return { total, rows };
    },
  },
  {
    // Salary advances (2026-10-15): waiting read live from HRMS; paid out is the expense it made.
    type: "salary_advance",
    label: "Salary advances",
    allowed: (can) => can("expense:approve"),
    list: async (ctx) => {
      const rows: ApprovalRow[] = [];
      let total = 0;
      let unreadable = "";
      if (ctx.status === "pending" || ctx.status === "all") {
        try {
          const waiting = (await liveFromHrms(ctx.org, salaryAdvancesOf))
            .map(({ r, from }): ApprovalRow => {
              const at = iso(r.hrReviewedAt ?? r.createdAt);
              return {
                id: r._id,
                type: "salary_advance",
                title: `Salary advance — ${r.employee?.name ?? "employee"}`,
                subtitle: [r.employee?.department?.name ?? from, `recovered over ${r.months} month${r.months === 1 ? "" : "s"} from ${r.startMonth}`].filter(Boolean).join(" · "),
                amountMinor: Math.round((r.amount || 0) * 100),
                currency: r.currency || "AED",
                raisedBy: r.hrReviewedBy?.name || r.user?.name || undefined,
                status: "pending",
                at,
                submittedAt: at,
                href: "/advances",
              };
            })
            .filter((row) => inRange(row.at, ctx.range) && rowMatches(row, ctx))
            .sort((a, b) => String(b.at).localeCompare(String(a.at)));
          total += waiting.length;
          rows.push(...waiting.slice(0, ctx.limit));
        } catch {
          unreadable = "the ones waiting in HRMS could not be read";
        }
      }
      // Paid out: each became an expense here. A refused one is kept only in HRMS.
      if (ctx.status === "approved" || ctx.status === "all") {
        const { docs, total: approved } = await newest(
          Expense,
          narrowed({ organizationId: ctx.org, "source.kind": "hrms_advance", status: { $in: ["approved", "paid"] } }, ctx, "salary_advance"),
          firstOf("$approvedAt", "$createdAt"),
          "expenseNumber description totalMinor currency approvedByName approvedAt createdAt",
          ctx,
        );
        total += approved;
        rows.push(...docs.map((r): ApprovalRow => ({
          id: String(r._id),
          type: "salary_advance",
          title: r.description,
          subtitle: [r.expenseNumber, "HRMS"].filter(Boolean).join(" · "),
          amountMinor: r.totalMinor ?? 0,
          currency: r.currency ?? "AED",
          status: "approved",
          at: iso(r.__at),
          decidedAt: iso(r.approvedAt),
          decidedBy: r.approvedByName || undefined,
          href: `/expenses/${r._id}`,
        })));
      }
      return unreadable ? Object.assign({ total, rows }, { unreadable }) : { total, rows };
    },
  },
  {
    // Reimbursement claims (2026-11-16): waiting read live from HRMS; paid is the expense it made. A refused one is
    // kept only in HRMS (the Reimbursements page's Refused tab).
    type: "reimbursement",
    label: "Reimbursements",
    allowed: (can) => can("expense:approve"),
    list: async (ctx) => {
      const rows: ApprovalRow[] = [];
      let total = 0;
      let unreadable = "";
      if (ctx.status === "pending" || ctx.status === "all") {
        try {
          const waiting = (await liveFromHrms(ctx.org, reimbursementsOf))
            .map(({ r, from }): ApprovalRow => {
              const at = iso(r.hrReviewedAt ?? r.createdAt);
              return {
                id: r._id,
                type: "reimbursement",
                title: `${r.title} — ${r.employee?.name ?? "employee"}`,
                subtitle: [r.employee?.department?.name ?? from, r.category, r.expenseDate ? `spent ${r.expenseDate}` : ""].filter(Boolean).join(" · "),
                amountMinor: Math.round((r.amount || 0) * 100),
                currency: r.currency || "AED",
                raisedBy: r.user?.name || r.employee?.name || undefined,
                status: "pending",
                at,
                submittedAt: at,
                href: "/reimbursements",
              };
            })
            .filter((row) => inRange(row.at, ctx.range) && rowMatches(row, ctx))
            .sort((a, b) => String(b.at).localeCompare(String(a.at)));
          total += waiting.length;
          rows.push(...waiting.slice(0, ctx.limit));
        } catch {
          unreadable = "the ones waiting in HRMS could not be read";
        }
      }
      if (ctx.status === "approved" || ctx.status === "all") {
        const { docs, total: approved } = await newest(
          Expense,
          narrowed({ organizationId: ctx.org, "source.kind": "hrms_reimbursement", status: { $in: ["approved", "paid"] } }, ctx, "reimbursement"),
          firstOf("$approvedAt", "$createdAt"),
          "expenseNumber description totalMinor currency approvedByName approvedAt createdAt",
          ctx,
        );
        total += approved;
        rows.push(...docs.map((r): ApprovalRow => ({
          id: String(r._id),
          type: "reimbursement",
          title: r.description,
          subtitle: [r.expenseNumber, "HRMS"].filter(Boolean).join(" · "),
          amountMinor: r.totalMinor ?? 0,
          currency: r.currency ?? "AED",
          status: "approved",
          at: iso(r.__at),
          decidedAt: iso(r.approvedAt),
          decidedBy: r.approvedByName || undefined,
          href: `/expenses/${r._id}`,
        })));
      }
      return unreadable ? Object.assign({ total, rows }, { unreadable }) : { total, rows };
    },
  },
  {
    // One-time payments (2026-11-24): waiting read live from HRMS; paid is the expense it made. One finance refused is
    // kept only in HRMS (the One-time Payments page's Rejected tab).
    type: "one_time_payment",
    label: "One-time payments",
    allowed: (can) => can("expense:approve"),
    list: async (ctx) => {
      const rows: ApprovalRow[] = [];
      let total = 0;
      let unreadable = "";
      if (ctx.status === "pending" || ctx.status === "all") {
        try {
          const waiting = (await liveFromHrms(ctx.org, oneTimePaymentsOf))
            .map(({ r, from }): ApprovalRow => {
              const at = iso(r.createdAt);
              return {
                id: r._id,
                type: "one_time_payment",
                title: `${r.label} — ${r.employee?.name ?? "employee"}`,
                subtitle: [r.employee?.department?.name ?? from, `for ${r.month}`].filter(Boolean).join(" · "),
                amountMinor: Math.round((r.amount || 0) * 100),
                currency: r.employee?.currency || "AED",
                raisedBy: r.createdBy?.name || undefined,
                status: "pending",
                at,
                submittedAt: at,
                href: "/one-time-payments",
              };
            })
            .filter((row) => inRange(row.at, ctx.range) && rowMatches(row, ctx))
            .sort((a, b) => String(b.at).localeCompare(String(a.at)));
          total += waiting.length;
          rows.push(...waiting.slice(0, ctx.limit));
        } catch {
          unreadable = "the ones waiting in HRMS could not be read";
        }
      }
      if (ctx.status === "approved" || ctx.status === "all") {
        const { docs, total: approved } = await newest(
          Expense,
          narrowed({ organizationId: ctx.org, "source.kind": "hrms_one_time", status: { $in: ["approved", "paid"] } }, ctx, "one_time_payment"),
          firstOf("$approvedAt", "$createdAt"),
          "expenseNumber description totalMinor currency approvedByName approvedAt createdAt",
          ctx,
        );
        total += approved;
        rows.push(...docs.map((r): ApprovalRow => ({
          id: String(r._id),
          type: "one_time_payment",
          title: r.description,
          subtitle: [r.expenseNumber, "HRMS"].filter(Boolean).join(" · "),
          amountMinor: r.totalMinor ?? 0,
          currency: r.currency ?? "AED",
          status: "approved",
          at: iso(r.__at),
          decidedAt: iso(r.approvedAt),
          decidedBy: r.approvedByName || undefined,
          href: `/expenses/${r._id}`,
        })));
      }
      return unreadable ? Object.assign({ total, rows }, { unreadable }) : { total, rows };
    },
  },
  {
    // Hiring requests (2026-10-15): waiting read live from HRMS; decided ones kept here.
    type: "hiring",
    label: "Hiring requests",
    allowed: (can) => can("expense:approve"),
    list: async (ctx) => {
      const rows: ApprovalRow[] = [];
      let total = 0;
      let unreadable = "";
      if (ctx.status === "pending" || ctx.status === "all") {
        try {
          const decided = new Set((await HiringDecision.find({ organizationId: ctx.org, deliveredAt: { $exists: true } }).select("requisitionId").lean()).map((d) => d.requisitionId));
          const waiting = (await liveFromHrms(ctx.org, hiringRequestsOf))
            // Decided and told a moment ago, before HRMS's cached answer caught up.
            .filter(({ r }) => !decided.has(r._id))
            .map(({ r, from }): ApprovalRow => {
              const at = iso(r.hrApprovedAt ?? r.createdAt);
              return {
                id: r._id,
                type: "hiring",
                title: `${r.headcount > 1 ? `${r.headcount} × ` : ""}${r.title}`,
                subtitle: [r.department?.name ?? from, r.type === "new_headcount" ? "New headcount" : "Replacement",
                  r.salaryMin || r.salaryMax ? `salary ${[r.salaryMin, r.salaryMax].filter(Boolean).join("–")}` : ""].filter(Boolean).join(" · "),
                ...(r.salaryMax ? { amountMinor: Math.round(r.salaryMax * 100), currency: r.currency || "AED" } : {}),
                raisedBy: r.raisedBy?.name || undefined,
                status: "pending",
                at,
                submittedAt: at,
                href: "/hiring",
              };
            })
            .filter((row) => inRange(row.at, ctx.range) && rowMatches(row, ctx))
            .sort((a, b) => String(b.at).localeCompare(String(a.at)));
          total += waiting.length;
          rows.push(...waiting.slice(0, ctx.limit));
        } catch {
          unreadable = "the ones waiting in HRMS could not be read";
        }
      }
      const done = (["approved", "rejected"] as const).filter((st) => ctx.status === st || ctx.status === "all");
      if (done.length) {
        const { docs, total: n } = await newest(
          HiringDecision,
          narrowed({ organizationId: ctx.org, decision: { $in: done }, deliveredAt: { $exists: true } }, ctx, "hiring"),
          "$decidedAt",
          "requisitionId decision note decidedByName decidedAt request",
          ctx,
        );
        total += n;
        rows.push(...docs.map((d): ApprovalRow => ({
          id: String(d.requisitionId),
          type: "hiring",
          title: `${(d.request?.headcount ?? 1) > 1 ? `${d.request.headcount} × ` : ""}${d.request?.title ?? "Hiring request"}`,
          subtitle: [d.request?.department, d.request?.type === "new_headcount" ? "New headcount" : d.request?.type ? "Replacement" : ""].filter(Boolean).join(" · "),
          ...(d.request?.salaryMax ? { amountMinor: Math.round(d.request.salaryMax * 100), currency: d.request.currency || "AED" } : {}),
          raisedBy: d.request?.raisedBy || undefined,
          status: d.decision,
          at: iso(d.__at),
          decidedAt: iso(d.decidedAt),
          decidedBy: d.decidedByName || undefined,
          ...(d.decision === "rejected" && d.note ? { reason: d.note } : {}),
          href: "/hiring",
        })));
      }
      return unreadable ? Object.assign({ total, rows }, { unreadable }) : { total, rows };
    },
  },
];

/** An approved enrolment's student, in the LMS and on CS Portal, from the provisioning record. */
function lmsOf(p: any): ApprovalLms {
  switch (p.status) {
    case "sent":
      return p.studentCreated === false
        ? { state: "existing", detail: "Already had an LMS account — the course was added to it" }
        : { state: "created", detail: p.lmsCourseTitle ? `Enrolled in ${p.lmsCourseTitle}` : undefined };
    case "failed":
      return { state: "failed", detail: p.lastError || "The LMS turned it down" };
    case "unmapped":
      return { state: "unmapped", detail: "Its course is not linked to an LMS course yet" };
    default:
      return { state: "waiting", detail: p.lastError ? `Not reached yet (${p.lastError}); trying again` : undefined };
  }
}

function commissionOf(p: any): ApprovalCommission {
  const c = p.commission;
  if (!c?.state) {
    // Only Delta's own enrolments go on, and only once the LMS has the student.
    if (p.status !== "sent") return { state: "waiting", detail: "After the LMS" };
    return { state: "not_sent", detail: "Not sent to CS Portal" };
  }
  switch (c.state) {
    case "sent":
      return c.alreadyThere
        ? { state: "existing", code: c.studentCode || undefined, detail: "Already had a CS Portal account" }
        : { state: "created", code: c.studentCode || undefined, detail: [c.team, c.mentorName].filter(Boolean).join(" · ") || undefined };
    case "skipped":
      return { state: "skipped", detail: c.reason || "Not a Forex course" };
    case "failed":
      return { state: "failed", detail: c.lastError || "CS Portal turned it down" };
    default:
      return { state: "waiting", detail: c.lastError ? `Not reached yet (${c.lastError}); trying again` : undefined };
  }
}

export async function approvalList(
  auth: AuthContext,
  q: ApprovalListQuery,
): Promise<{ rows: ApprovalRow[]; meta: { page: number; pageSize: number; total: number; pageCount: number; unavailable: string[]; failed: number } }> {
  const can = (p: Permission) => auth.isSuperAdmin || hasPermission(auth.permissions, p);
  const org = new Types.ObjectId(auth.organizationId);
  // "Didn't go through" (2026-10-25): only the kinds whose decision goes on to another system and can be turned down.
  const kinds = LIST_KINDS.filter((k) => k.allowed(can) && (!q.type || k.type === q.type) && (q.status !== "failed" || k.type === "tetra_deposit"));
  // Its count, for the tab — whatever tab is showing.
  const failed = can("tetra_deposit:approve") ? await TetraDepositModel.countDocuments({ organizationId: org, ...DEPOSIT_TURNED_DOWN }) : 0;

  const range = q.from || q.to
    ? { ...(q.from ? { $gte: new Date(q.from) } : {}), ...(q.to ? { $lt: new Date(q.to) } : {}) }
    : null;
  const ctx: ListCtx = {
    org, me: auth.userId, status: q.status, range, limit: q.page * q.pageSize,
    search: searchRe(q.q), crm: q.crm ?? null, academy: q.academy ?? null, raisedBy: exactRe(q.raisedBy),
  };

  const unavailable: string[] = [];
  const results = await Promise.all(kinds.map(async (kind) => {
    try {
      const result = await kind.list(ctx);
      const unreadable = (result as { unreadable?: string }).unreadable;
      if (unreadable) unavailable.push(`${kind.label}: ${unreadable}`);
      return result;
    } catch (err) {
      logger.warn({ err, type: kind.type }, "Approvals list: one kind could not be read");
      unavailable.push(`${kind.label}: ${(err as Error).message || "could not be read"}`);
      return { total: 0, rows: [] as ApprovalRow[] };
    }
  }));

  const total = results.reduce((n, r) => n + r.total, 0);
  const rows = results
    .flatMap((r) => r.rows)
    .sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")) || b.id.localeCompare(a.id))
    .slice((q.page - 1) * q.pageSize, q.page * q.pageSize);

  // What became of each approved enrolment on this page, from its provisioning record.
  const approvedInvoices = rows.filter((r) => r.type === "invoice" && r.status === "approved");
  if (approvedInvoices.length) {
    const provisions = await LmsProvision.find({ invoiceId: { $in: approvedInvoices.map((r) => new Types.ObjectId(r.id)) } })
      .select("invoiceId status lastError studentCreated lmsCourseTitle source commission")
      .lean();
    const byInvoice = new Map(provisions.map((p: any) => [String(p.invoiceId), p]));
    for (const row of approvedInvoices) {
      const p = byInvoice.get(row.id);
      // No record: not an enrolment the LMS takes (a plain invoice, or from before).
      if (!p) continue;
      row.lms = lmsOf(p);
      row.commission = commissionOf(p);
    }
  }

  return {
    rows,
    meta: { page: q.page, pageSize: q.pageSize, total, pageCount: Math.max(1, Math.ceil(total / q.pageSize)), unavailable, failed },
  };
}


/**
 * The people who raised what the caller approves (2026-10-13) — the Approvals
 * page's "Raised by" list: per kind they may decide, its raisers' names, once
 * each whatever the case, A to Z.
 */
const RAISER_MODELS: { type: string; model: Model<any>; match: Record<string, unknown> }[] = [
  { type: "invoice", model: Invoice, match: { approval: { $exists: true } } },
  { type: "fund_request", model: FundingRequestModel, match: {} },
  { type: "tetra_deposit", model: TetraDepositModel, match: {} },
  { type: "balance_payment", model: BalancePaymentModel, match: {} },
  { type: "course_change", model: CourseChangeModel, match: {} },
  { type: "customer_refund", model: CustomerRefundModel, match: {} },
  { type: "expense", model: Expense, match: { "source.kind": { $ne: "hrms_procurement" } } },
  { type: "payroll", model: PayrollRun, match: {} },
];

export async function approvalRaisers(auth: AuthContext): Promise<string[]> {
  const can = (p: Permission) => auth.isSuperAdmin || hasPermission(auth.permissions, p);
  const org = new Types.ObjectId(auth.organizationId);
  const allowed = new Set(LIST_KINDS.filter((k) => k.allowed(can)).map((k) => k.type as string));
  const names = new Map<string, string>();
  for (const r of RAISER_MODELS.filter((m) => allowed.has(m.type))) {
    for (const field of SEARCH_FIELDS[r.type]!.raiser) {
      for (const v of await r.model.distinct(field, { organizationId: org, ...r.match })) {
        const name = String(v ?? "").trim();
        if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
      }
    }
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}
