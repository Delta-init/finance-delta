import { env } from "../config/env";
import { logger } from "./logger";
import type { EnrolmentFeeSummary } from "./lms-client";

/**
 * Client for CS Portal's student intake.
 *
 * The other half of `backend/src/finance/students.ts` in the commission
 * portal (Delta-init/tetracapitals). The same shared-secret header as the LMS
 * link, so the two outbound student links work — and fail — the same way.
 *
 * Never throws for being switched off: unset, the LMS provisioning carries on
 * exactly as before and nobody is sent.
 */

const TIMEOUT_MS = 20_000;

export function commissionConfigured(): boolean {
  return Boolean(env.COMMISSION_API_URL && env.COMMISSION_S2S_SECRET);
}

export interface CommissionStudentResult {
  /** Whether this call made the student. */
  created: boolean;
  /** Why not: "invoice" — sent before, still ours; "email" — somebody already there, left alone. */
  existing: "invoice" | "email" | null;
  studentId: string;
  studentCode: string;
  assignment: "assigned" | "open_pool";
  /** Their primary mentor there: the leader of the team they went to, or whoever has them already. */
  mentorName: string;
  /** The team this call gave them to; empty when it gave them to nobody. */
  teamName: string;
  detail: string;
}

/** Refused in a way that will not come right on its own — a bad secret, a malformed student. */
export class CommissionPermanentError extends Error {
  readonly permanent = true;
}

/**
 * CS Portal is up but not ready for this yet: its server is still on
 * code from before the route existed (404), or its side of the secret is not
 * set (503). Both come right when somebody deploys or configures it, so the
 * student waits for that rather than being given up on — finance switched on
 * first must not lose the students that arrive in between.
 */
export class CommissionNotReadyError extends Error {
  readonly notReady = true;
}

export async function sendStudentToCommission(input: {
  invoiceId: string;
  invoiceNumber?: string;
  email: string;
  name?: string;
  phone?: string;
  country?: string;
  course?: string;
  /** The language they study in, as the sales CRM asked it at the close: English, Malayalam, Hindi/Urdu or Tamil. */
  language?: string;
  /** The student's MT5 login, if the salesperson gave it at the close (2026-12-18). */
  mt5Login?: string;
  /** Which sales CRM sold the enrolment: "delta" (Sales CRM), "remote" (Remote CRM), "draw" or "banglore" (Banglore CRM, since 2026-10-10). */
  crm?: string;
  /**
   * The academy it was sold for, picked at the close: "dubai" or "bangalore".
   * CS Portal gives the student only to that academy's teams.
   */
  academy?: "dubai" | "bangalore";
  /**
   * DUBAI-STUD (2026-11-20): sold for the Bangalore academy by the Sales CRM, Draw or Remote. CS Portal gives them
   * to a Dubai team; their money stays Bangalore's (the academy above).
   */
  dubaiStudent?: true;
  /** Who closed it: the sales CRM's rep, by their email there — on the student there, for their Sales account. */
  closedBy?: { email: string; name: string; crm: string };
  lmsUserId?: string;
  /**
   * What the enrolment was at approval: fee, paid, balance, bonus and the
   * receipt. For the mentors' information only — the bonus here is what the
   * counsellor promised at the close, not a BONUS request, and creates none.
   */
  feeSummary?: EnrolmentFeeSummary;
}): Promise<CommissionStudentResult> {
  const baseUrl = env.COMMISSION_API_URL.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/api/v1/integrations/finance/students`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-finance-secret": env.COMMISSION_S2S_SECRET },
      body: JSON.stringify(input),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => ({}))) as {
      data?: CommissionStudentResult;
      error?: { code?: string; message?: string } | string;
    };
    if (!res.ok) {
      const message =
        (typeof body.error === "object" ? body.error?.message : body.error) ?? `CS Portal refused with ${res.status}`;
      if (res.status === 404 || res.status === 503) throw new CommissionNotReadyError(message);
      // Any other 4xx is ours to fix and will not fix itself; 5xx and a timeout might.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new CommissionPermanentError(message);
      throw new Error(message);
    }
    if (!body.data) throw new Error("CS Portal returned no result");
    return body.data;
  } finally {
    clearTimeout(timer);
  }
}

/* ── Decisions on the deposit requests CS Portal sent for approval ── */

export interface CommissionFundingDecision {
  /** CS Portal's own id for the request. */
  fundingId: string;
  /** Ours. */
  financeId: string;
  decision: "approved" | "rejected";
  amountMinor?: number;
  /** What `amountMinor` is in — the request's currency: USD, or INR for a Bangalore team's bonus (2026-10-15). */
  currency?: string;
  transactionId?: string;
  paymentMethod?: string;
  mt5Login?: string;
  note?: string;
  reason?: string;
  /** Rejected to be corrected and sent again, not refused (the user, 2026-10-13): CS Portal says so to its CS. */
  sentBack?: boolean;
  /**
   * A balance payment a CS recorded (type ENROLMENT_PAYMENT): approved, it is
   * recorded on this invoice here — `paymentId` — and the new figures follow
   * as a fee update.
   */
  type?: "ENROLMENT_PAYMENT";
  invoiceId?: string;
  paymentId?: string;
  paidOn?: string;
  /**
   * A course payment (a course upgrade's, or a bonus's course payment), approved: the invoice it was
   * recorded on here — made for it, or the student's open one for the course — and its receipt
   * (the user, 2026-10-12). Amounts in fils of `currency` (AED).
   */
  courseInvoice?: {
    invoiceId: string;
    invoiceNumber: string;
    paymentId: string;
    receiptNumber: string;
    amountMinor: number;
    currency: string;
    totalMinor: number;
    paidMinor: number;
    balanceMinor: number;
    created: boolean;
  };
  decidedBy: { name: string; email: string };
  decidedAt: string;
}

export interface CommissionFundingDecisionResult {
  fundingId: string;
  status: string;
  amountUsd: number;
  transactionId: string;
  /** It had this decision already — a repeat. */
  already: boolean;
  credited: number;
  levelUpgraded: boolean;
}

/**
 * CS Portal will not take this decision, and sending it again will not
 * change that: the request is gone (410), decided there already, not sent to
 * us, or approved under a transaction ID another request has (409), or the
 * decision is malformed (400/422). `code` says which.
 */
export class CommissionRefusedError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
  }
}

/**
 * Send an accountant's decision on a deposit request back to CS Portal
 * (backend/src/finance/funding.ts there), on the same secret as the students.
 *
 * Anything but a refusal is thrown as a plain Error and waited out — a
 * decision is never dropped because CS Portal was down, not yet
 * deployed, or holding a different secret for a while.
 */
export async function sendFundingDecisionToCommission(input: CommissionFundingDecision): Promise<CommissionFundingDecisionResult> {
  const baseUrl = env.COMMISSION_API_URL.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/api/v1/integrations/finance/funding-decisions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-finance-secret": env.COMMISSION_S2S_SECRET },
      body: JSON.stringify(input),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => ({}))) as {
      data?: CommissionFundingDecisionResult;
      error?: { code?: string; message?: string } | string;
    };
    if (!res.ok) {
      const code = typeof body.error === "object" ? body.error?.code ?? "" : "";
      const message =
        (typeof body.error === "object" ? body.error?.message : body.error) ?? `CS Portal refused with ${res.status}`;
      if ([400, 409, 410, 422].includes(res.status)) throw new CommissionRefusedError(message, res.status, code);
      throw new Error(message);
    }
    if (!body.data) throw new Error("CS Portal returned no result");
    return body.data;
  } catch (err) {
    if ((err as Error).name === "AbortError") throw new Error("CS Portal did not answer in time");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ── A request deleted here ─────────────────────────────────────────────── */

export interface CommissionFundingDeletedResult { outcome: "deleted" | "already" | "unknown" | "kept"; message: string }

/**
 * A pending or rejected CS Portal request deleted here by a Super Admin or a Manager (2026-11-12): CS Portal takes it off
 * too (backend/src/finance/fundingDelete.ts there). A refusal is thrown as CommissionRefusedError; anything else (down,
 * an older CS Portal answering 404) as a plain Error and tried again.
 */
export async function sendFundingDeletedToCommission(input: { fundingId: string; byName: string; reason: string }): Promise<CommissionFundingDeletedResult> {
  const baseUrl = env.COMMISSION_API_URL.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/api/v1/integrations/finance/funding-deleted`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-finance-secret": env.COMMISSION_S2S_SECRET },
      body: JSON.stringify(input),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => ({}))) as { data?: CommissionFundingDeletedResult; error?: { code?: string; message?: string } | string };
    if (!res.ok) {
      const code = typeof body.error === "object" ? body.error?.code ?? "" : "";
      const message = (typeof body.error === "object" ? body.error?.message : body.error) ?? `CS Portal refused with ${res.status}`;
      if ([400, 422].includes(res.status)) throw new CommissionRefusedError(message, res.status, code);
      throw new Error(message);
    }
    if (!body.data) throw new Error("CS Portal returned no result");
    return body.data;
  } catch (err) {
    if ((err as Error).name === "AbortError") throw new Error("CS Portal did not answer in time");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ── An enrolment's money, as it changes ─────────────────────────────────── */

/**
 * What CS Portal is told when an enrolment's money changes — a payment
 * recorded, edited or removed, the invoice voided or deleted, a credit note,
 * a new due date (the user, 2026-10-11). The whole picture each time, so the
 * newest one is all CS Portal needs; `updatedAt` lets it ignore one
 * that arrives after a newer one.
 */
export interface CommissionFeeUpdate {
  invoiceId: string;
  invoiceNumber: string;
  email: string;
  course: string;
  currency: string;
  totalMinor: number;
  paidMinor: number;
  balanceMinor: number;
  status: "partial" | "paid" | "void" | "deleted";
  /** The next instalment's due date, "YYYY-MM-DD"; null when nothing is owed. */
  nextDueOn: string | null;
  /** Each recorded payment, with its receipt when it has one (2026-10-27). */
  payments: { amountMinor: number; paidOn: string; method: string; receipt?: { url: string; name: string } | null }[];
  updatedAt: string;
  /** The close as the counsellor declared it — CS Portal's "Collected by counsellor" and the salesperson's receipts. */
  declaredPaidMinor?: number;
  declaredPaymentMethod?: string;
  declaredPayments?: { method: string; amountMinor: number; paidOn: string; receipt: { url: string; name: string } | null }[];
  receipt?: { url: string; name: string } | null;
}

/**
 * Send one fee update (backend/src/finance/feeUpdates there), on the same
 * secret as the students. Any 200 is done — applied, a repeat ({ already }) or
 * older than what it has ({ ignored: "older" }). 404 UNKNOWN_INVOICE — no student or course fee
 * there for this invoice — is a CommissionRefusedError and stops it; a 400 or
 * 422 too (malformed, and will stay so). Anything else — down, not deployed
 * yet (a 404 without that code), a secret not set there yet — is a plain Error
 * and waited out.
 */
export async function sendFeeUpdateToCommission(input: CommissionFeeUpdate): Promise<{ applied: boolean }> {
  const baseUrl = env.COMMISSION_API_URL.replace(/\/+$/, "");
  try {
    const res = await fetch(`${baseUrl}/api/v1/integrations/finance/fee-updates`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-finance-secret": env.COMMISSION_S2S_SECRET },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as {
      data?: { applied?: boolean };
      applied?: boolean;
      error?: { code?: string; message?: string } | string;
    };
    if (!res.ok) {
      const code = typeof body.error === "object" ? body.error?.code ?? "" : "";
      const message =
        (typeof body.error === "object" ? body.error?.message : body.error) ?? `CS Portal refused with ${res.status}`;
      if (res.status === 404 && code === "UNKNOWN_INVOICE") throw new CommissionRefusedError(message, 404, code);
      if (res.status === 400 || res.status === 422) throw new CommissionRefusedError(message, res.status, code);
      throw new Error(message);
    }
    return { applied: Boolean(body.data?.applied ?? body.applied) };
  } catch (err) {
    const name = (err as Error).name;
    if (name === "AbortError" || name === "TimeoutError") throw new Error("CS Portal did not answer in time");
    throw err;
  }
}

/** Who looks after a student there now, as CS Portal answers it. */
export interface CommissionStudentLookup {
  /** The code or email asked about, as CS Portal read it. */
  asked: string;
  found: boolean;
  code: string;
  /** Their CS — their primary mentor; "" while they wait in Delta Open Students. */
  cs: string;
  team: string;
  assignment: "assigned" | "open_pool" | "";
  /** Their welcome went (absent from a CS Portal before it said). */
  onboarded?: boolean;
  onboarded_at?: string | null;
  onboarded_by?: string;
  /** Onboarding verification: none (no bonus promised), else where its broker-admin approval stands. */
  verification?: "none" | "pending" | "rejected" | "approved";
  /** Each MT5 bonus promised at a sales close, by our invoice id. */
  bonuses?: CommissionBonusCheck[];
}

/** One sales-close MT5 bonus, as CS Portal's broker admins decide it. */
export interface CommissionBonusCheck {
  invoice_id: string;
  amount: number;
  currency: string;
  state: "not_requested" | "pending" | "approved" | "rejected";
  requested_at?: string;
  decided_at?: string;
  decided_by?: string;
  reason?: string;
}

const LOOKUP_TIMEOUT_MS = 5_000;

/**
 * Who looks after these students now, by their CS Portal code — for the
 * sales CRMs' My Enrolments. Read-only, on the same secret as the students
 * finance sends.
 *
 * Never throws: null when CS Portal cannot be asked (switched off, down,
 * slow, or on code from before the route), so whoever asked can fall back on
 * what finance was told when it sent them. A page of enrolments must not wait
 * on a second system to say what finance already knows.
 */
export async function lookupCommissionStudents(codes: string[]): Promise<Map<string, CommissionStudentLookup> | null> {
  const wanted = [...new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))];
  if (!wanted.length) return new Map();
  if (!commissionConfigured()) return null;
  const baseUrl = env.COMMISSION_API_URL.replace(/\/+$/, "");
  try {
    const res = await fetch(`${baseUrl}/api/v1/integrations/finance/students/lookup`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-finance-secret": env.COMMISSION_S2S_SECRET },
      body: JSON.stringify({ codes: wanted }),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => ({}))) as { data?: { students?: CommissionStudentLookup[] } };
    const list = body.data?.students;
    if (!Array.isArray(list)) return null;
    return new Map(list.map((s) => [String(s.asked ?? "").toUpperCase(), s]));
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "CS Portal could not be asked who looks after students");
    return null;
  }
}

/* ── The CS commission finance pays (2026-11-03) ─────────────────────────── */

/** Who held the meeting behind a payment, and what it paid them, in USD (2026-12-03) — from a CS Portal that sends it. */
export interface PortalCsMeeting {
  name: string; none: boolean; chief: boolean; stopped: boolean;
  percentage: number; base_usd: number; amount_usd: number; chief_percentage: number; chief_usd: number;
}

/** A CS's credits for a period as the CS Portal gives them (backend finance/csCommission.ts there), in USD. */
export interface PortalCsCommissionPerson {
  recipient_id: string;
  name: string;
  email: string;
  location: "dubai" | "bangalore";
  total_usd: number;
  /**
   * Of total_usd, what came from rupee payments (2026-12-04) — from a CS Portal that knows: in rupees, and the dollars
   * that stands for. The same of their pools' share, of each credit (amount_inr, inr_usd; base_inr the rupees it is on).
   */
  total_inr?: number;
  total_inr_usd?: number;
  pool_inr?: number;
  pool_inr_usd?: number;
  /** Their share of the pools not split yet — from a CS Portal that knows (2026-11-07). */
  pool_usd?: number;
  pool?: PortalCsPoolShare[];
  credits: Array<{
    id: string; date: string; student: string; method: string; level: number; position: string; percentage: number;
    base_usd: number; amount_usd: number; status: string; txn_id: string; initiator: string;
    base_inr?: number; amount_inr?: number; inr_usd?: number;
    /** The funding request it came from (2026-11-07) — from a CS Portal that sends it. */
    funding_id?: string;
    /** A share of a split Senior/Junior pool (2026-11-07). */
    from_pool?: boolean;
    meeting?: PortalCsMeeting | null;
  }>;
  approval: {
    overall_status: string;
    broker: { status: string; by: string; at: string | null };
    academic: { status: string; by: string; at: string | null };
    finance: { status: string; by: string; at: string | null };
    released_at: string | null;
    released_by: string;
    by_finance: boolean;
    /** Released by Delta finance before the broker admin and academic head (2026-11-06), and why — from a CS Portal that knows. */
    finance_override?: boolean;
    override_reason?: string;
  };
  /** Counting stopped for them, and the period's additions and deductions (2026-11-13) — from a CS Portal that knows. */
  stopped?: { at: string; by: string; reason: string } | null;
  adjustments?: PortalCsAdjustment[];
}
/** An addition or a deduction on a CS's period, as the CS Portal keeps it (2026-11-13): minor units of `currency`. */
export interface PortalCsAdjustment { id: string; type: "addition" | "deduction"; amount_minor: number; currency: string; reason: string; by: string; at: string }
/** A Senior/Junior pool of the period not split yet, and someone's share of it (CS Portal 2026-11-07). */
export interface PortalCsPoolShare {
  group_id: string; group_name: string; method: string; total_usd: number; share_usd: number;
  /** share_usd: each member's own share, from a CS Portal that pays it so (2026-11-07). */
  members: Array<{ id: string; name: string; share_usd?: number }>;
  credits: Array<{ id: string; date: string; student: string; method: string; level: number; position: string; percentage: number; base_usd: number; amount_usd: number; held_by: string; txn_id: string; initiator: string; funding_id: string; meeting?: PortalCsMeeting | null; base_inr?: number; amount_inr?: number; inr_usd?: number }>;
}
export interface PortalCsPool {
  group_id: string; group_name: string; method: string; total_usd: number; share_usd: number;
  members: Array<{ id: string; name: string; location: "dubai" | "bangalore"; share_usd?: number }>;
}
export interface PortalCsCommissionApproval {
  already: boolean; total_usd: number; credit_ids: string[]; name: string; email: string; location: "dubai" | "bangalore";
  /** Of total_usd, what came from rupee payments: in rupees, and the dollars that stands for (2026-12-04). */
  total_inr?: number;
  total_inr_usd?: number;
  /** Released before the CS Portal's broker admin and academic head (2026-11-06). */
  finance_override?: boolean;
  /** The period's additions and deductions at the release, and whether their counting is stopped (2026-11-13). */
  adjustments?: PortalCsAdjustment[];
  stopped?: { at: string; by: string; reason: string } | null;
}

/** The CS Portal refused (409 and the like) — `code` says why: NOT_READY, REJECTED, PERIOD_OPEN, NOT_FINANCES, … */
export class CsCommissionRefusedError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
  }
}

async function askPortalCsCommission<T>(path: string, body: unknown): Promise<T> {
  if (!commissionConfigured()) throw new Error("The CS Portal is not configured on this server (COMMISSION_API_URL, COMMISSION_S2S_SECRET)");
  const baseUrl = env.COMMISSION_API_URL.replace(/\/+$/, "");
  try {
    const res = await fetch(`${baseUrl}/api/v1/integrations/finance/cs-commission${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-finance-secret": env.COMMISSION_S2S_SECRET },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const answer = (await res.json().catch(() => ({}))) as { data?: T; error?: { code?: string; message?: string } | string };
    if (res.status === 404) throw new Error("The CS Portal needs updating before it can give its CS commission");
    if (!res.ok) {
      const code = typeof answer.error === "object" ? answer.error?.code ?? "" : "";
      const message = (typeof answer.error === "object" ? answer.error?.message : answer.error) ?? `The CS Portal refused with ${res.status}`;
      if ([400, 409].includes(res.status)) throw new CsCommissionRefusedError(message, res.status, code);
      throw new Error(message);
    }
    if (!answer.data) throw new Error("The CS Portal returned no result");
    return answer.data;
  } catch (err) {
    if ((err as Error).name === "TimeoutError" || (err as Error).name === "AbortError") throw new Error("The CS Portal did not answer in time");
    throw err;
  }
}

/** A period's CS commission: each staff member's credits and where their approval has got. */
export const portalCsCommission = (kind: string, period: string) =>
  askPortalCsCommission<{ kind: string; period: string; ended: boolean; people: PortalCsCommissionPerson[]; pools?: PortalCsPool[] }>("", { kind, period });
/** Finance's step: the CS's credits for the period released there. Already released → `already`. */
export const approvePortalCsCommission = (kind: string, period: string, recipientId: string, by: string, early?: { reason: string }) =>
  askPortalCsCommission<PortalCsCommissionApproval>("/approve", { kind, period, recipient_id: recipientId, by, ...(early ? { force: true, reason: early.reason } : {}) });
/** A Senior/Junior pool split, as the CS Portal's Distribute splits it — once the period has ended (2026-11-07). */
export const splitPortalCsPool = (kind: string, period: string, poolGroupId: string, method: string | undefined, by: string) =>
  askPortalCsCommission<{ split: Array<{ group_id: string; method: string; pool_total: number; members: number; share_each: number; shares?: Array<{ id: string; name: string; share_usd: number }> }> }>(
    "/split-pool", { kind, period, pool_group_id: poolGroupId, ...(method ? { method } : {}), by });
/** Finance's step taken back — only one finance released. */
export const unapprovePortalCsCommission = (kind: string, period: string, recipientId: string, by: string) =>
  askPortalCsCommission<{ undone: boolean }>("/unapprove", { kind, period, recipient_id: recipientId, by });

/* Stop counting a CS's commission, and a period's additions and deductions (2026-11-13) — kept in the CS Portal. */
export const stopPortalCsCommission = (recipientId: string, by: string, reason: string) =>
  askPortalCsCommission<{ stopped: { at: string; by: string; reason: string }; already?: boolean }>("/stop", { recipient_id: recipientId, by, reason });
export const resumePortalCsCommission = (recipientId: string, by: string) =>
  askPortalCsCommission<{ resumed: boolean }>("/resume", { recipient_id: recipientId, by });
export const addPortalCsAdjustment = (a: { kind: string; period: string; recipientId: string; type: string; amountMinor: number; currency: string; reason: string; by: string }) =>
  askPortalCsCommission<{ adjustment: PortalCsAdjustment }>("/adjustments/add", {
    kind: a.kind, period: a.period, recipient_id: a.recipientId, type: a.type, amount_minor: a.amountMinor, currency: a.currency, reason: a.reason, by: a.by,
  });
export const removePortalCsAdjustment = (id: string, by: string) =>
  askPortalCsCommission<{ removed: boolean }>("/adjustments/remove", { id, by });

/** Said once at boot, so a silent link is visible without digging. */
export function logCommissionConfig(): void {
  if (commissionConfigured()) logger.info("CS Portal is configured — new LMS students are sent there");
  else logger.info("CS Portal is not configured — new LMS students are not sent there");
}
