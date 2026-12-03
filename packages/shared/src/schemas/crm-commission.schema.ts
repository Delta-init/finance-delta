import { z } from "zod";
import { expensePaymentMethodSchema } from "./expense.schema";

/*
 * The sales CRMs' commission in finance (the user, 2026-10-21: "commission of each CRM needs to show here, a manager
 * approves, then accounts mark it paid with the receipt"). Each CRM counts commission per sale (salesperson, team
 * leader, sales manager); finance reads a month of it through the Root portal, per CRM and person, and pays it:
 *
 *   earned    counted in the CRM — nothing to pay yet. What is paid is the CRM's My Pay "commission payable" (the
 *             commission earned × the person's salary-slab level percent — the user, 2026-10-21), not salary
 *   approved  a manager (tagged Manager in finance, or a super admin) approved the person's month — its amount frozen
 *   paid      accounts recorded the payment with its receipt — a paid expense in the books
 *
 * One payout per CRM, month and person across all of finance: it can never be paid twice.
 */

/**
 * The mentors' meeting fees (the user, 2026-12-03: "add the mentor commission showing on this page also"): listed like a
 * CRM of their own, under this code — a person is a mentor, by email, with every CRM's sales together. A fee is what the
 * CRM took off the salesperson's, team leader's and sales manager's lines: always AED, paid whole (no slab level), here
 * and never through payroll.
 */
export const MENTORS_CRM = "mentors";

export const CRM_COMMISSION_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

const who = {
  crm: z.string().trim().min(1).max(40),
  month: z.string().regex(CRM_COMMISSION_MONTH, "month is YYYY-MM"),
  /** The CRM's user — a mentor's email, under MENTORS_CRM. */
  userId: z.string().trim().min(1).max(200),
};

export const approveCrmCommissionSchema = z.object({ ...who, note: z.string().trim().max(500).optional().default("") });
export type ApproveCrmCommissionInput = z.infer<typeof approveCrmCommissionSchema>;

/**
 * Which part of a person's month (2026-11-13): "inr" the part earned in rupees, "main" the rest in the CRM's
 * currency. Left out: both for taking an approval back, the main one for paying.
 */
const part = z.enum(["main", "inr"]).optional();

export const revokeCrmCommissionSchema = z.object({ ...who, part });
export type RevokeCrmCommissionInput = z.infer<typeof revokeCrmCommissionSchema>;

export const payCrmCommissionSchema = z.object({
  ...who,
  part,
  /** The account it went out of. Needed for the rupee part — an account in INR; else the method's own account. */
  bankAccountId: z.union([z.literal(""), z.string().regex(/^[a-f\d]{24}$/i, "Invalid account")]).optional().default(""),
  /** The day the money went. */
  paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Enter the date it was paid"),
  paymentMethod: expensePaymentMethodSchema,
  reference: z.string().trim().max(120).optional().default(""),
  /** A managed expense-category slug for the expense it records. */
  category: z.string().trim().min(1, "Choose an expense category"),
  /** One of the category's subcategories (2026-10-21) — needed when it has any; the page's default fills it. */
  subcategory: z.string().trim().max(60).optional(),
  departmentId: z.union([z.literal(""), z.string().regex(/^[a-f\d]{24}$/i, "Invalid department")]).optional().default(""),
  /** The receipt, uploaded first (POST /commissions/crm/uploads) — required. */
  receipt: z.object({
    name: z.string().trim().min(1).max(200),
    key: z.string().min(1).max(400),
    size: z.number().int().min(0).optional(),
    mimeType: z.string().max(100).optional(),
  }, { message: "Attach the receipt" }),
});
export type PayCrmCommissionInput = z.infer<typeof payCrmCommissionSchema>;

export type CrmCommissionState = "earned" | "approved" | "paid";

export interface CrmCommissionLine {
  saleId: string; saleDate: string; student: string; course: string; invoiceNumber: string; role: string; amount: number;
  /**
   * Paid in full first (2026-10-31): `amount` is what the line earns this month — all of it in the month the client
   * finished paying; `waiting` all of it while they still owe. Absent from an older Root (all earned then).
   */
  waiting?: number;
  paidInFullAt?: string | null;
  /** The CRM's student — the sale's invoice here by its external id (2026-10-31); absent from an older Root. */
  studentId?: string;
  /**
   * What the sale's invoice here has collected, and its total — minor units of the CRM's currency, null when no
   * invoice here matches (2026-10-26) or it is in a currency there is no rate for (2026-10-31).
   */
  collectedMinor?: number | null;
  feeMinor?: number | null;
  /** An invoice in another currency than the CRM's (a Bangalore sale's rupees): its currency and own figures. */
  invoiceCurrency?: string;
  invoiceCollectedMinor?: number;
  invoiceFeeMinor?: number;
  invoiceMonthCollectedMinor?: number;
  /** Collected on the invoice in the month asked for (its payments dated in it), CRM currency (2026-10-31). */
  monthCollectedMinor?: number | null;
  /** The invoice, for the page's pop-up, and the finance organization it is in. */
  invoiceId?: string;
  invoiceOrgId?: string;
  /** Who raised the invoice here — its salesperson in finance (2026-10-31). */
  raisedByName?: string;
  /** The sale's salesperson and team leader, from Root (2026-10-31); "" when none. */
  salesName?: string;
  tlName?: string;
  /**
   * Paid in rupees, earned in rupees (the user, 2026-11-13: "INR payment only gets commission in INR… separate INR
   * commission for each course"). `amountInr` is what the line earned in INR this month: the share of the fee the
   * client paid in rupees (`rupeeShare`, 0–1) at the course's own rupee amount in Root's plan (`planInr`); `amount`
   * is then only the rest of the line's whole AED amount (`plan`). Major units, as `amount`. Absent from an older Root.
   */
  amountInr?: number;
  rupeeShare?: number;
  plan?: number;
  planInr?: number;
  /** A sale made with a mentor's meeting (2026-12-03): who held it, and what its fee took off this line (AED, major). */
  mentorName?: string;
  mentorCut?: number;
  /** A mentor's own line: the CRM its sale is in, and what came off whom for the fee. */
  crm?: string;
  crmName?: string;
  cuts?: { role: string; name: string; amount: number }[];
}

/**
 * The part of a person's month earned in rupees (2026-11-13): approved together with the rest, paid on its own from
 * an account in INR — never added to, or converted into, the CRM's currency. Minor units are paise.
 */
export interface CrmCommissionInrPart {
  /** Payable in INR now: what was earned in rupees × the slab level's percent. */
  amountMinor: number;
  earnedMinor: number;
  state: CrmCommissionState;
  payout: CrmCommissionPayoutView | null;
  /** Approved or paid at a different figure than the CRM counts now. */
  changed: boolean;
}

/** Collected in a currency that couldn't be put in the CRM's — shown apart, never added in (2026-10-31). */
export interface CrmCommissionOtherMoney { currency: string; amountMinor: number }

export interface CrmCommissionPayoutView {
  state: "approved" | "paid";
  /** What was approved, frozen then. */
  amountMinor: number;
  approvedByName: string; approvedAt: string; approvalNote: string;
  paidByName?: string; paidOn?: string; paymentMethod?: string; reference?: string;
  expense?: { id: string; expenseNumber: string; status: string } | null;
  receipt?: { name: string; url: string } | null;
  /** The finance organization it was approved and paid in. */
  orgId: string; orgName: string;
  /** On a payroll run, paid with it (2026-11-01); "" when not. */
  payrollRunNumber?: string;
}

export interface CrmCommissionPerson {
  userId: string; name: string; roles: string[];
  /**
   * What finance pays: the CRM's My Pay "commission payable" now — the commission earned × the person's slab level
   * percent (2026-10-21) — minor units; 0 while unknown (payableKnown false).
   */
  amountMinor: number;
  payableKnown: boolean;
  /** The commission earned it is a share of (every line added up), the level's percent and name. */
  earnedMinor: number;
  percent: number | null;
  level: string | null;
  sales: number;
  /** Commission waiting for their clients to pay in full (2026-10-31), minor units. */
  waitingMinor: number;
  /** What their sales' invoices have collected (each sale once), minor units of the CRM's currency (2026-10-26). */
  collectedMinor: number;
  collectedOther?: CrmCommissionOtherMoney[];
  /** Collected in the month asked for, and the fees of their sales' invoices (each sale once), CRM currency (2026-10-31). */
  monthCollectedMinor: number;
  monthCollectedOther?: CrmCommissionOtherMoney[];
  feesMinor: number;
  lines: CrmCommissionLine[];
  state: CrmCommissionState;
  payout: CrmCommissionPayoutView | null;
  /** Approved or paid at a different figure than the CRM counts now (a sale reversed or added since). */
  changed: boolean;
  /** The part earned in rupees, when there is any (2026-11-13); `amountMinor` above is then the AED part only. */
  inr?: CrmCommissionInrPart;
}

export interface CrmCommissionCrm {
  code: string; name: string; currency: string; error: string | null;
  /** Payable this month (My Pay's figures); the commission earned it comes from. */
  totalMinor: number;
  earnedTotalMinor: number;
  /** Commission waiting for clients to pay in full, everyone (2026-10-31). */
  waitingTotalMinor: number;
  /** Payable and earned in INR this month, everyone (2026-11-13), paise; apart from the totals above. */
  inrTotalMinor?: number;
  inrEarnedTotalMinor?: number;
  /** What the month's counted sales collected (each sale once, their invoices here), minor units (2026-10-26). */
  collectedTotalMinor: number;
  collectedOther?: CrmCommissionOtherMoney[];
  monthCollectedTotalMinor: number;
  monthCollectedOther?: CrmCommissionOtherMoney[];
  feesTotalMinor: number;
  /** Why My Pay's figures are missing for this CRM, when they are — nothing can be approved then. */
  payError: string | null;
  pending: { progress: number; waiting: number };
  people: CrmCommissionPerson[];
}

export interface CrmCommissionMonth {
  month: string;
  crms: CrmCommissionCrm[];
  /** The mentors' meeting fees, as a CRM of their own (MENTORS_CRM, 2026-12-03). */
  mentors: CrmCommissionCrm;
  me: { canApprove: boolean; canPay: boolean };
}
