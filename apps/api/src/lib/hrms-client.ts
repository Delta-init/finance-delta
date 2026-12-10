import crypto from "node:crypto";
import { env } from "../config/env";
import { AppError } from "./http";
import { logger } from "./logger";
import { buildCanonical } from "./signing";

/**
 * Signed client for the HRMS integration API.
 *
 * The other half of `hrms-backend/src/middleware/serviceAuth.ts`. Every request
 * carries a timestamp, a single-use nonce and an HMAC over
 *
 *   METHOD \n PATH_WITH_QUERY \n TIMESTAMP \n NONCE \n sha256(body)
 *
 * so that a captured request cannot be replayed and an altered one cannot be
 * passed off as ours. Keep the canonical string byte-identical to the HRMS side
 * — a mismatch here shows up as a blanket 401 with no hint as to which field
 * disagreed, because the server deliberately will not say.
 */

const TIMEOUT_MS = 20_000;

function assertConfigured(): { baseUrl: string; clientId: string; secret: string } {
  // Trailing slash and a trailing /api/v1 are both stripped. The client signs
  // and sends the full path itself, so a base URL that already carries the
  // prefix produces /api/v1/api/v1/... and a 404 that says nothing useful —
  // and the same .env has NEXT_PUBLIC_API_URL, which does include it, sitting a
  // few lines away.
  const baseUrl = env.HRMS_API_URL.replace(/\/+$/, "").replace(/\/api\/v1$/, "");
  if (!baseUrl || !env.HRMS_CLIENT_ID || !env.HRMS_INTEGRATION_SECRET) {
    throw new AppError(
      "VALIDATION_ERROR",
      "HRMS integration is not configured. Set HRMS_API_URL, HRMS_CLIENT_ID and HRMS_INTEGRATION_SECRET.",
    );
  }
  return { baseUrl, clientId: env.HRMS_CLIENT_ID, secret: env.HRMS_INTEGRATION_SECRET };
}

interface HrmsEnvelope<T> {
  success: boolean;
  message: string;
  data: T;
  pagination?: { total: number; page: number; limit: number; totalPages: number };
}

async function request<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  opts: {
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    /** Longer for an answer HRMS asks finance for first — the wallet (2026-11-04). */
    timeoutMs?: number;
    /** Pass HRMS's own 404 on as it is ("No HRMS employee has this email."), rather than as a failure here. */
    relayNotFound?: boolean;
  } = {},
): Promise<HrmsEnvelope<T>> {
  const { baseUrl, clientId, secret } = assertConfigured();

  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== "") search.set(k, String(v));
  }
  const qs = search.toString();

  // Signed exactly as the server will see it in `req.originalUrl`: the API
  // prefix included, the query string included, nothing normalised away.
  const signedPath = `/api/v1/integrations${path}${qs ? `?${qs}` : ""}`;
  const rawBody = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const timestamp = String(Date.now());
  const nonce = crypto.randomBytes(16).toString("hex");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(buildCanonical(method, signedPath, timestamp, nonce, rawBody))
    .digest("hex");

  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}${signedPath}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Delta-Client": clientId,
        "X-Delta-Timestamp": timestamp,
        "X-Delta-Nonce": nonce,
        "X-Delta-Signature": signature,
      },
      body: rawBody === "" ? undefined : rawBody,
      signal: controller.signal,
    });

    const text = await res.text();
    let parsed: HrmsEnvelope<T> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as HrmsEnvelope<T>) : undefined;
    } catch {
      // Falls through to the error below with the raw text for diagnosis.
    }

    if (!res.ok || !parsed?.success) {
      const detail = parsed?.message ?? text.slice(0, 300);
      logger.warn(`HRMS ${method} ${signedPath} → ${res.status}: ${detail}`);
      if (res.status === 401) {
        throw new AppError(
          "FORBIDDEN",
          "HRMS rejected our credentials. Check HRMS_CLIENT_ID / HRMS_INTEGRATION_SECRET and that both servers' clocks are within 5 minutes.",
        );
      }
      if (res.status === 503) {
        throw new AppError("VALIDATION_ERROR", "The HRMS integration API is disabled on that server.");
      }
      if (res.status === 404 && opts.relayNotFound && parsed?.message) {
        throw new AppError("NOT_FOUND", parsed.message);
      }
      throw new AppError("INTERNAL", `HRMS request failed (${res.status}): ${detail}`);
    }
    return parsed;
  } catch (err) {
    if (err instanceof AppError) throw err;
    if ((err as Error).name === "AbortError") {
      throw new AppError("INTERNAL", `HRMS did not respond within ${timeoutMs / 1000}s.`);
    }
    throw new AppError("INTERNAL", `Could not reach HRMS: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

export interface HrmsOrganization {
  id: string;
  name: string;
  code: string;
  currency: string;
  timeZone: string;
  status: string;
}

export interface HrmsDepartment {
  id: string;
  organizationId: string | null;
  name: string;
  code: string;
  status: string;
}

export interface HrmsEmployee {
  id: string;
  organizationId: string | null;
  employeeCode: string;
  name: string;
  email: string;
  departmentId: string | null;
  designation: string;
  employmentType: string;
  status: string;
  joiningDate: string | null;
  currency: string;
  hasBankDetails: boolean;
  updatedAt: string;
}


export interface HrmsHandoverLine {
  payslipId: string;
  employeeId: string;
  employeeCode: string;
  name: string;
  departmentId: string | null;
  departmentName: string;
  designation: string;
  /** What this person is paid in. Need not match the batch's own currency. */
  currency?: string;
  grossPay: number;
  totalDeductions: number;
  netPay: number;
  earnings: Array<{ label: string; amount: number }>;
  deductions: Array<{ label: string; amount: number }>;
  /**
   * The contract salary in force for the month and how much of it this payslip pays (less for a part month) — what a
   * salesperson's CRM salary slab is put in place of (2026-11-01). Absent from an older HRMS.
   */
  salary?: { monthly: number; paid: number };
  status: string;
  paidAt: string | null;
  bank: { iban: string; accountNumber: string; bankName: string; nameInBank: string };
  payable: boolean;
  /**
   * The payslip's employee record has been deleted in HRMS.
   *
   * Optional because an older HRMS does not send it; absent is read as false,
   * which is the behaviour there was before.
   */
  employeeMissing?: boolean;
}

export interface HrmsBatchSummary {
  month: string;
  status: string;
  currency: string;
  /**
   * From an HRMS since 2026-10-30, these four are `currency`'s people alone; the
   * rest of the month is in `byCurrency`. Before that, and on a month submitted
   * before then, they add every payslip together whatever its currency.
   */
  employeeCount: number;
  grossTotal: number;
  deductionTotal: number;
  netTotal: number;
  /**
   * The same per currency, the batch's own first. Absent from an older HRMS and
   * empty on a month submitted before HRMS split its totals.
   */
  byCurrency?: Array<{ currency: string; employeeCount: number; grossTotal: number; deductionTotal: number; netTotal: number }>;
  submittedAt: string | null;
  financeRunId: string;
}

export interface HrmsAdjustmentOutcome {
  externalId: string;
  employeeId: string;
  payslipId: string;
  label: string;
  kind: "payment" | "deduction";
  amount: number;
  /** What the month could actually take. Below `amount` when it could not afford it. */
  appliedAmount: number;
  outstanding: number;
  netBefore: number;
  netAfter: number;
  deferred: number;
  /** Paid or issued after it, for somebody already paid some of theirs — from an HRMS that knows (2026-11-06). */
  payslipStatus?: "paid" | "issued" | null;
}

/**
 * What finance has paid somebody so far, sent with a change to their payslip once some of it is paid (2026-11-06):
 * HRMS marks the payslip paid when nothing is left owed — closed by `paymentId`, finance's last payment that paid them
 * — and issued again when an addition leaves some unpaid.
 */
export interface HrmsSettle {
  employeeId: string;
  paidSoFar: number;
  paymentId: string;
  paidOn?: string;
  reference?: string;
  method?: string;
}

export interface HrmsAdjustmentResult {
  month: string;
  applied: number;
  outcomes: HrmsAdjustmentOutcome[];
}

export interface HrmsPaymentResult {
  duplicate: boolean;
  message: string;
  month: string;
  status: string;
  paidCount: number;
  skipped?: number;
  outstanding?: number;
}

export interface HrmsBatch {
  month: string;
  organizationId: string;
  status: string;
  currency: string;
  submittedAt: string | null;
  financeRunId: string;
  lines: HrmsHandoverLine[];
  totals: {
    employeeCount: number; grossTotal: number; deductionTotal: number;
    netTotal: number; unpayable: number;
  };
  snapshot: { employeeCount: number; grossTotal: number; deductionTotal: number; netTotal: number };
}

/** A purchase request HR has approved and passed to finance. */
export interface HrmsProcurementRequest {
  _id: string;
  item: string;
  category?: string;
  quantity: number;
  /** Major units, as HR entered it — convert before writing money here. */
  estimatedCost: number;
  currency: string;
  vendor?: string;
  justification?: string;
  neededBy?: string | null;
  resubmitCount: number;
  department?: { _id: string; name: string } | null;
  requestedBy?: { _id: string; name: string; email?: string } | null;
  hrReviewedAt?: string | null;
  hrNote?: string;
  createdAt: string;
}

/** Which procurement finance's full record asks HRMS for (2026-10-23): one status, or all. */
export type HrmsProcurementHistoryStatus = "requested" | "hr_approved" | "approved" | "rejected" | "ordered" | "received" | "cancelled" | "all";

/** A procurement request as finance's full record has it — any status or kind, with both decisions. */
export interface HrmsProcurementRecord extends HrmsProcurementRequest {
  kind: "existing" | "new";
  status: "requested" | "hr_approved" | "approved" | "rejected" | "ordered" | "received" | "cancelled";
  hrReviewedBy?: { _id: string; name: string } | null;
  rejectedBy?: "hr" | "finance" | null;
  financeReviewedAt?: string | null;
  financeNote?: string;
  purchaseOrderRef?: string;
  notes?: string;
  reportUrl?: string;
  updatedAt?: string;
}

/** A salary advance HR has approved, waiting on finance to pay it out. */
export interface HrmsSalaryAdvance {
  _id: string;
  /** Major units, as approved by HR — recovered from pay at exactly this. */
  amount: number;
  currency: string;
  reason: string;
  neededBy?: string | null;
  monthlySalary: number;
  months: number;
  startMonth: string;
  employee?: { _id: string; name: string; employeeCode?: string; designation?: string; department?: { _id: string; name: string } | null } | null;
  user?: { _id: string; name: string; email?: string } | null;
  hrReviewedBy?: { _id: string; name: string } | null;
  hrReviewedAt?: string | null;
  hrNote?: string;
  /**
   * What was asked, when finance paid a different amount (`amount` is then what was paid); null when paid as asked.
   * Absent from an HRMS older than 2026-11-10, which can't take a changed amount.
   */
  requestedAmount?: number | null;
  createdAt: string;
}

/** Which advances finance's full record asks HRMS for (2026-10-20): still with HR, paid out, refused, or all. */
export type HrmsAdvanceHistoryStatus = "pending" | "approved" | "rejected" | "all";

/** A salary advance as finance's full record has it — any status, with both decisions. */
export interface HrmsSalaryAdvanceRecord extends Omit<HrmsSalaryAdvance, "months" | "startMonth"> {
  status: "pending" | "hr_approved" | "approved" | "rejected";
  /** HR sets the recovery when it approves; none yet while it is with HR, or when HR refused it. */
  months: number | null;
  startMonth: string | null;
  rejectedBy?: "hr" | "finance" | null;
  financeReviewedAt?: string | null;
  financeNote?: string;
  /** What finance gave HRMS when it paid — the expense number. */
  financeRef?: string;
  paidOn?: string | null;
  paymentMethod?: string;
  /** HR, when HR raised it for the employee. */
  raisedBy?: { _id: string; name: string } | null;
  overLimit?: boolean;
  updatedAt?: string;
}

/** A hiring request HR has approved whose cost is not budgeted, waiting on finance (2026-10-15). */
export interface HrmsHiringRequest {
  _id: string;
  title: string;
  type: "replacement" | "new_headcount";
  headcount: number;
  /** Major units. */
  salaryMin?: number | null;
  salaryMax?: number | null;
  currency: string;
  department?: { name: string } | null;
  designation?: string;
  location?: string;
  employmentType?: string;
  justification?: string;
  targetStartDate?: string | null;
  jdText?: string;
  jdFileName?: string;
  /** A short-lived link to the attached job description, when there is one. */
  jdUrl?: string;
  raisedBy?: { name: string; email?: string } | null;
  replacing?: { name: string; designation?: string; salary?: number | null } | null;
  hrApprovedAt?: string | null;
  hrApprovedBy?: string;
  createdAt: string;
}

/** A one-time payment HR sent from HRMS for finance to pay directly (not on a payslip). */
export interface HrmsOneTimePayment {
  _id: string;
  label: string;
  /** Major units, as HR entered it. */
  amount: number;
  month: string;
  notes?: string;
  employee?: { _id: string; name: string; employeeCode?: string; designation?: string; currency?: string; department?: { _id: string; name: string } | null } | null;
  createdBy?: { _id: string; name: string } | null;
  createdAt: string;
}

/** Which one-time payments finance's full record asks HRMS for (2026-10-21): paid, refused, or all sent to finance. */
export type HrmsOneTimeHistoryStatus = "paid" | "rejected" | "all";

/** A one-time payment as finance's full record has it — any status, with finance's decision. */
export interface HrmsOneTimePaymentRecord extends HrmsOneTimePayment {
  financeStatus: "with_finance" | "paid" | "rejected";
  paidOn?: string | null;
  paymentMethod?: string;
  paymentRef?: string;
  financeNote?: string;
  financeDecidedAt?: string | null;
  updatedAt?: string;
}

/**
 * An employee's reimbursement claim HR approved, waiting on finance to pay it (2026-11-16, REIMBURSEMENT_FINANCE_STEP
 * in HRMS) — or, in finance's record, one it paid or refused.
 */
export interface HrmsReimbursement {
  _id: string;
  title: string;
  /** HRMS's category: travel, food, accommodation, medical, communication, fuel, supplies, other. */
  category: string;
  /** Major units: as claimed — or, once finance paid a different amount, what was paid. */
  amount: number;
  /**
   * What was claimed, when finance paid a different amount (2026-11-16); null when paid as claimed. Absent from an
   * HRMS from before then, which can't take a changed amount.
   */
  requestedAmount?: number | null;
  /** The employee's pay currency. */
  currency: string;
  /** YYYY-MM-DD, when it was spent. */
  expenseDate: string | null;
  month: string;
  description: string;
  receiptUrl: string;
  status: "hr_approved" | "paid" | "rejected";
  employee: { _id: string; name: string; employeeCode: string; designation: string; department: { _id: string; name: string } | null } | null;
  user: { name: string; email: string } | null;
  hrReviewedBy: { name: string } | null;
  hrReviewedAt: string | null;
  hrNote: string;
  createdAt: string;
  rejectedBy: "hr" | "finance" | null;
  /** Finance's expense number, once paid. */
  financeRef: string;
  paidOn: string | null;
  paymentMethod: string;
  financeNote: string;
  financeReviewedBy: string;
  financeReviewedAt: string | null;
}

/** Finance's record of claims: paid by it, refused by it, or all that reached it. */
export type HrmsReimbursementHistoryStatus = "paid" | "rejected" | "all";

export const hrmsClient = {
  isConfigured(): boolean {
    return Boolean(env.HRMS_API_URL && env.HRMS_CLIENT_ID && env.HRMS_INTEGRATION_SECRET);
  },

  async ping() {
    return (await request<{ service: string; time: string }>("GET", "/ping")).data;
  },

  /**
   * Somebody's wallet by the email they sign in with (My Wallet, 2026-11-04) — the same figures HRMS's own wallet
   * page shows. HRMS asks finance (and finance the CRMs) before it answers, hence the longer wait.
   */
  async wallet(email: string, month?: string): Promise<unknown> {
    return (await request<unknown>("GET", "/wallet", { query: { email, month }, timeoutMs: 30_000, relayNotFound: true })).data;
  },

  async organizations(): Promise<HrmsOrganization[]> {
    return (await request<HrmsOrganization[]>("GET", "/directory/organizations")).data;
  },

  async departments(organizationId: string): Promise<HrmsDepartment[]> {
    return (await request<HrmsDepartment[]>("GET", "/directory/departments", { query: { organizationId } })).data;
  },

  async payrollBatches(organizationId: string, status?: string): Promise<HrmsBatchSummary[]> {
    return (await request<HrmsBatchSummary[]>("GET", "/payroll/batches", { query: { organizationId, status } })).data;
  },

  async payrollBatch(organizationId: string, month: string): Promise<HrmsBatch> {
    return (await request<HrmsBatch>("GET", `/payroll/batches/${month}`, { query: { organizationId } })).data;
  },

  /**
   * Push additions and deductions onto a month HR has handed over, and get back
   * what each one actually did to the payslip.
   *
   * Idempotent on each item's `externalId`, which is what makes a retry after a
   * timeout safe — the alternative is paying somebody twice because a response
   * was lost.
   */
  async applyAdjustments(
    organizationId: string,
    month: string,
    items: Array<{
      externalId: string; employeeId: string;
      kind: "payment" | "deduction"; label: string; amount: number; notes?: string;
    }>,
    settle: HrmsSettle[] = [],
  ): Promise<HrmsAdjustmentResult> {
    return (
      await request<HrmsAdjustmentResult>("POST", `/payroll/batches/${month}/adjustments`, {
        query: { organizationId },
        body: { organizationId, items, ...(settle.length ? { settle } : {}) },
      })
    ).data;
  },

  async removeAdjustment(organizationId: string, month: string, externalId: string, settle?: Omit<HrmsSettle, "employeeId">) {
    return (
      await request<{ externalId: string; payslipStatus?: "paid" | "issued" | null }>(
        "DELETE",
        `/payroll/batches/${month}/adjustments/${externalId}`,
        { query: { organizationId }, ...(settle ? { body: { organizationId, settle } } : {}) },
      )
    ).data;
  },

  async approveBatch(organizationId: string, month: string, note?: string) {
    return (
      await request<{ month: string; status: string }>("POST", `/payroll/batches/${month}/approve`, {
        query: { organizationId },
        body: { organizationId, note },
      })
    ).data;
  },

  /** Finance undoing its approval (2026-11-01): the month back with accounts — refused by HRMS once any of it is paid. */
  async unapproveBatch(organizationId: string, month: string, reason: string) {
    return (
      await request<{ month: string; status: string }>("POST", `/payroll/batches/${month}/unapprove`, {
        query: { organizationId },
        body: { organizationId, reason },
      })
    ).data;
  },

  async returnBatch(organizationId: string, month: string, reason: string) {
    return (
      await request<{ month: string; status: string }>("POST", `/payroll/batches/${month}/return`, {
        query: { organizationId },
        body: { organizationId, reason },
      })
    ).data;
  },

  /**
   * Tell HRMS that money has left the bank.
   *
   * Idempotent on `paymentId`, and that matters more here than anywhere else:
   * by the time this is called the transfer has already happened, so a retry
   * after a lost response must be recognised rather than argued with.
   */
  async recordPayment(
    organizationId: string,
    month: string,
    input: {
      paymentId: string; paidOn: string; reference?: string; method?: string;
      lines: Array<{ payslipId: string; amount: number }>;
    },
  ): Promise<HrmsPaymentResult> {
    return (
      await request<HrmsPaymentResult>("POST", `/payroll/batches/${month}/payments`, {
        query: { organizationId },
        body: { organizationId, ...input },
      })
    ).data;
  },

  async reversePayment(organizationId: string, month: string, paymentId: string, reason: string) {
    return (
      await request<{ month: string; status: string; reversed: number }>(
        "POST",
        `/payroll/batches/${month}/payments/${paymentId}/reverse`,
        { query: { organizationId }, body: { organizationId, reason } },
      )
    ).data;
  },

  /** Take possession of a month. Idempotent on `financeRunId`. */
  async claimPayrollBatch(organizationId: string, month: string, financeRunId: string) {
    return (
      await request<{ month: string; status: string }>("POST", `/payroll/batches/${month}/claim`, {
        query: { organizationId },
        body: { organizationId, financeRunId },
      })
    ).data;
  },

  /**
   * The whole roster, paged through to the end.
   *
   * Bounded by `maxPages` rather than trusting the server's own count: a sync
   * that silently loops is worse than one that stops and says the roster is
   * larger than expected.
   */
  async allEmployees(organizationId: string, opts: { updatedSince?: string; includeInactive?: boolean } = {}) {
    const limit = 200;
    const maxPages = 50;
    const out: HrmsEmployee[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const res = await request<HrmsEmployee[]>("GET", "/directory/employees", {
        query: { organizationId, page, limit, updatedSince: opts.updatedSince, includeInactive: opts.includeInactive },
      });
      out.push(...res.data);
      const totalPages = res.pagination?.totalPages ?? 1;
      if (page >= totalPages) return out;
      if (page === maxPages) {
        throw new AppError("INTERNAL", `HRMS roster exceeded ${maxPages * limit} employees; sync aborted rather than truncated.`);
      }
    }
    return out;
  },

  // ── Procurement ────────────────────────────────────────────────────────────

  /** What HR has approved and is waiting on the money decision. */
  async procurementRequests(organizationId: string): Promise<HrmsProcurementRequest[]> {
    return (await request<HrmsProcurementRequest[]>("GET", "/procurement/requests", { query: { organizationId } })).data;
  },

  /** Finance's full record (2026-10-23): every request of one status, or all — newest first. HRMS before then answers only its queue. */
  async procurementHistory(organizationId: string, status: HrmsProcurementHistoryStatus): Promise<HrmsProcurementRecord[]> {
    return (await request<HrmsProcurementRecord[]>("GET", "/procurement/requests", { query: { organizationId, status } })).data;
  },

  /**
   * Sign one off, naming the purchase order raised against it.
   *
   * The reference travels back so somebody reading the request in HRMS months
   * later can find the order without being told which system to look in.
   */
  async approveProcurement(organizationId: string, id: string, opts: { purchaseOrderRef?: string; note?: string } = {}) {
    return (
      await request<HrmsProcurementRequest>("POST", `/procurement/requests/${id}/approve`, {
        query: { organizationId },
        body: { organizationId, ...opts },
      })
    ).data;
  },

  async rejectProcurement(organizationId: string, id: string, opts: { note?: string } = {}) {
    return (
      await request<HrmsProcurementRequest>("POST", `/procurement/requests/${id}/reject`, {
        query: { organizationId },
        body: { organizationId, ...opts },
      })
    ).data;
  },

  /**
   * How an approved request stands in finance now (2026-12-10): cancelled (its expense voided, or its purchase
   * cancelled after payment) or not, why, and how far the refund has come. The whole state each time.
   */
  async procurementFinanceState(
    organizationId: string,
    id: string,
    state: { cancelled: boolean; reason: string; cancelledOn: string; expenseNumber: string; refundStatus: string; round: number },
  ) {
    return (
      await request<HrmsProcurementRequest>("POST", `/procurement/requests/${id}/finance-state`, {
        query: { organizationId },
        body: { organizationId, ...state },
      })
    ).data;
  },

  // ── Salary advances ────────────────────────────────────────────────────────

  /** Advances HR has approved and set the recovery for, waiting on finance. */
  async salaryAdvances(organizationId: string): Promise<HrmsSalaryAdvance[]> {
    return (await request<HrmsSalaryAdvance[]>("GET", "/advances/requests", { query: { organizationId } })).data;
  },

  /** Finance's full record (2026-10-20): advances of one status, or all — newest first. HRMS before then answers only its queue. */
  async salaryAdvanceHistory(organizationId: string, status: HrmsAdvanceHistoryStatus): Promise<HrmsSalaryAdvanceRecord[]> {
    return (await request<HrmsSalaryAdvanceRecord[]>("GET", "/advances/requests", { query: { organizationId, status } })).data;
  },

  /** Finance agreed to pay it: HRMS starts recovering it from the employee's pay. */
  /** `amount` (major units): what finance paid, when it isn't what was asked (2026-11-10). */
  async approveAdvance(organizationId: string, id: string, opts: { reference?: string; note?: string; paidOn?: string; method?: string; amount?: number } = {}) {
    return (
      await request<HrmsSalaryAdvance>("POST", `/advances/requests/${id}/approve`, {
        query: { organizationId },
        body: { organizationId, ...opts },
      })
    ).data;
  },

  async rejectAdvance(organizationId: string, id: string, opts: { note?: string } = {}) {
    return (
      await request<HrmsSalaryAdvance>("POST", `/advances/requests/${id}/reject`, {
        query: { organizationId },
        body: { organizationId, ...opts },
      })
    ).data;
  },

  // ── Hiring requests (2026-10-15) ───────────────────────────────────────────

  /** Hiring requests HR approved that need finance's budget approval. */
  async hiringRequests(organizationId: string): Promise<HrmsHiringRequest[]> {
    return (await request<HrmsHiringRequest[]>("GET", "/hiring/requisitions", { query: { organizationId } })).data;
  },

  /** Finance approved the budget: HRMS marks the request approved and tells the raiser. */
  async approveHiring(organizationId: string, id: string, opts: { note?: string; by?: string } = {}) {
    return (await request<unknown>("POST", `/hiring/requisitions/${id}/approve`, { query: { organizationId }, body: { organizationId, ...opts } })).data;
  },

  async rejectHiring(organizationId: string, id: string, opts: { note: string; by?: string }) {
    return (await request<unknown>("POST", `/hiring/requisitions/${id}/reject`, { query: { organizationId }, body: { organizationId, ...opts } })).data;
  },

  // ── Reimbursement claims finance pays directly (2026-11-16) ────────────────

  /** Claims HR approved, waiting on finance — oldest HR approval first. An HRMS without the step answers 404. */
  async reimbursements(organizationId: string): Promise<HrmsReimbursement[]> {
    return (await request<HrmsReimbursement[]>("GET", "/reimbursements/requests", { query: { organizationId } })).data;
  },

  /** Finance's record: paid, refused, or all that reached finance — newest first. */
  async reimbursementHistory(organizationId: string, status: HrmsReimbursementHistoryStatus): Promise<HrmsReimbursement[]> {
    return (await request<HrmsReimbursement[]>("GET", "/reimbursements/requests", { query: { organizationId, status } })).data;
  },

  /** Paid: HRMS marks the claim Paid with the expense number and tells the employee. `amount`: what was paid — HRMS keeps
   *  the claimed one when it differs (an HRMS from before 2026-11-16 refuses a different one). */
  async payReimbursement(organizationId: string, id: string, opts: { reference: string; paidOn: string; method: string; amount: number; note?: string; by?: string }) {
    return (
      await request<HrmsReimbursement>("POST", `/reimbursements/requests/${id}/approve`, {
        query: { organizationId },
        body: { organizationId, ...opts },
      })
    ).data;
  },

  async rejectReimbursement(organizationId: string, id: string, opts: { note: string; by?: string }) {
    return (
      await request<HrmsReimbursement>("POST", `/reimbursements/requests/${id}/reject`, {
        query: { organizationId },
        body: { organizationId, ...opts },
      })
    ).data;
  },

  // ── One-time payments finance pays directly ────────────────────────────────

  /** One-time payments HR sent to finance to pay, not yet paid or refused. */
  async oneTimePayments(organizationId: string): Promise<HrmsOneTimePayment[]> {
    return (await request<HrmsOneTimePayment[]>("GET", "/one-time-payments/requests", { query: { organizationId } })).data;
  },

  /** Finance's full record (2026-10-21): payments of one status, or all sent to finance — newest first. HRMS before then answers only its queue. */
  async oneTimePaymentHistory(organizationId: string, status: HrmsOneTimeHistoryStatus): Promise<HrmsOneTimePaymentRecord[]> {
    return (await request<HrmsOneTimePaymentRecord[]>("GET", "/one-time-payments/requests", { query: { organizationId, status } })).data;
  },

  /** Paid: HRMS marks it Paid and tells the employee. */
  async markOneTimePaid(organizationId: string, id: string, opts: { paidOn: string; method: string; reference?: string; note?: string }) {
    return (
      await request<HrmsOneTimePayment>("POST", `/one-time-payments/requests/${id}/paid`, {
        query: { organizationId },
        body: { organizationId, ...opts },
      })
    ).data;
  },

  async rejectOneTimePayment(organizationId: string, id: string, opts: { note?: string } = {}) {
    return (
      await request<HrmsOneTimePayment>("POST", `/one-time-payments/requests/${id}/reject`, {
        query: { organizationId },
        body: { organizationId, ...opts },
      })
    ).data;
  },
};
