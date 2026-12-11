import { z } from "zod";
import { departmentRefSchema } from "./department.schema";
import { lateReasonSchema, recordLateEntrySchema } from "./late-entry.schema";

export const expenseCategorySchema = z.enum([
  "salaries_wages",
  "commissions",
  "rent",
  "utilities",
  "travel",
  "marketing",
  "other",
]);
export type ExpenseCategory = z.infer<typeof expenseCategorySchema>;

export const EXPENSE_CATEGORY_LABELS: Record<ExpenseCategory, string> = {
  salaries_wages: "Salaries & Wages",
  commissions: "Commissions",
  rent: "Rent",
  utilities: "Utilities",
  travel: "Travel",
  marketing: "Marketing",
  other: "Other",
};

export const expenseStatusSchema = z.enum([
  "draft",
  "submitted",
  "approved",
  "rejected",
  "voided",
]);
export type ExpenseStatus = z.infer<typeof expenseStatusSchema>;

/**
 * Whether the money has actually gone out, which the approval status does not
 * say.
 *
 * `status` is an approval workflow — drafted, submitted, approved, rejected —
 * and an approved claim is a promise to pay, not a payment. These two ran
 * together for a long time, so an approved claim from March and one settled
 * yesterday looked identical.
 *
 * Never stored. "Overdue" is a fact about today rather than about the expense,
 * so a stored copy is wrong by the next morning; it is derived on read from the
 * due date, exactly as an invoice's is.
 */
export const expensePaymentStatusSchema = z.enum(["unpaid", "overdue", "paid"]);
export type ExpensePaymentStatus = z.infer<typeof expensePaymentStatusSchema>;

export const EXPENSE_PAYMENT_STATUS_LABELS: Record<ExpensePaymentStatus, string> = {
  unpaid: "Unpaid",
  overdue: "Overdue",
  paid: "Paid",
};

export const expensePaymentMethodSchema = z.enum([
  "bank_transfer",
  "cash",
  "cheque",
  "card",
  "online",
]);
export type ExpensePaymentMethod = z.infer<typeof expensePaymentMethodSchema>;

export const expenseRecurrenceFrequencySchema = z.enum([
  "weekly",
  "monthly",
  "quarterly",
  "yearly",
]);
export type ExpenseRecurrenceFrequency = z.infer<typeof expenseRecurrenceFrequencySchema>;

/** One supporting document as the expense form sends it. */
export const expenseAttachmentInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    /** Where the uploaded file is stored — from POST /expenses/uploads. */
    key: z.string().min(1).max(400).optional(),
    /** Only an old link already on the expense; a new one is refused. */
    url: z.string().min(1).optional(),
    size: z.number().int().min(0).optional(),
    mimeType: z.string().max(100).optional(),
  })
  .refine((a) => !!a.key || !!a.url, "Upload the document");
export type ExpenseAttachmentInput = z.infer<typeof expenseAttachmentInputSchema>;

/** What POST /expenses/uploads answers: the stored file, to send back with the expense. */
export interface UploadedExpenseFile {
  name: string;
  key: string;
  url: string;
  size: number;
  mimeType: string;
}

export const createExpenseSchema = z.object({
  // Category is a managed-category slug (see expense-category.schema). Kept as a
  // string so custom, org-defined categories validate alongside the defaults.
  category: z.string().min(1, "Category is required"),
  /** One of the category's subcategories (2026-10-21) — required when the category has any. */
  subcategory: z.string().max(60).optional(),
  description: z.string().min(1, "Description is required"),
  expenseDate: z.string().min(1, "Expense date is required"),
  amountMinor: z.number().min(0, "Amount must be non-negative"),
  currency: z.string().min(3).max(3).optional(),
  /**
   * What "Other" actually was.
   *
   * Only read when the category is `other`, which is the escape hatch for a
   * spend nothing else describes — and an escape hatch nobody can label just
   * produces a column of claims all saying "Other". Reports still group on the
   * slug, so naming one does not fragment them.
   */
  categoryOther: z.string().max(60).optional().default(""),
  taxPct: z.number().min(0).max(100).default(0),
  /**
   * Whether the amount above already contains the tax.
   *
   * A receipt shows one number; whether it includes VAT depends on the receipt.
   * Either way the net is stored in amountMinor and the gross in totalMinor.
   */
  taxInclusive: z.boolean().optional().default(false),
  paymentAccount: z.string().optional().default(""),
  /** The Banking account it is paid from (2026-10-16): "" for none; left out, its method's account. */
  bankAccountId: z.string().max(40).optional(),
  paymentMethod: expensePaymentMethodSchema.optional(),
  reference: z.string().optional().default(""),
  /** The bank's charges on the payment (2026-12-11), on top of it: a Bank Charges expense paid with it. 0 or absent for none. */
  chargesMinor: z.coerce.number().int().min(0).max(100_000_000).optional(),
  /** Why it is typed in late — asked for when its date is more than the organization's late-entry days back. */
  lateReason: lateReasonSchema,
  /**
   * When this should be settled by. Optional, and blank is a real answer: an
   * expense with no date to meet simply never falls overdue, which is better
   * than inventing a deadline nobody agreed to.
   */
  dueDate: z.string().optional(),
  /**
   * Paid already, from its account, on this day (2026-10-22: "when entering the expense on the bank it needs to reduce
   * the amount in the bank"): saved as paid, so it shows in the account as money out at once. Only for one that needs
   * no approval — one that does is paid once approved. Left out, it stays unpaid until marked paid.
   */
  paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Paid on must be a date").optional(),
  requiresApproval: z.boolean().optional().default(false),
  isRecurring: z.boolean().optional().default(false),
  recurrence: z
    .object({
      frequency: expenseRecurrenceFrequencySchema,
      nextDate: z.string().min(1, "Next date is required"),
      endDate: z.string().optional(),
      isActive: z.boolean().optional().default(true),
    })
    .optional(),
  mileage: z
    .object({
      distanceKm: z.number().positive("Distance must be positive"),
      ratePerKmMinor: z.number().min(0, "Rate must be non-negative"),
    })
    .optional(),
  /**
   * Supporting documents (2026-10-20: uploaded, never a pasted link). A new one is a file uploaded through
   * POST /expenses/uploads, sent back by its `key`; an old link already on the expense is kept by its `url`.
   */
  attachments: z
    .array(expenseAttachmentInputSchema)
    .max(10, "An expense can hold at most 10 documents")
    .optional()
    .default([]),
  projectName: z.string().optional().default(""),
  /**
   * Which department the spend belongs to.
   *
   * Replaces the free-text cost centre, which was a different spelling of the
   * same department on every claim and so could never be grouped on. The old
   * field stays on records that already carry one rather than being thrown away.
   */
  departmentId: z.string().optional(),
  /**
   * The salesperson it is for (the user, 2026-10-21) — their fuel, their Nol card, their advance. Optional; "" clears
   * it. It shows on their page (Reports → Salesperson) and counts in their cost there.
   */
  salespersonId: z.union([z.literal(""), z.string().regex(/^[a-f\d]{24}$/i, "Invalid salesperson")]).optional(),
  costCentre: z.string().optional().default(""),
  notes: z.string().optional().default(""),
});
export type CreateExpenseInput = z.infer<typeof createExpenseSchema>;

// Paying is its own step once saved (Mark as paid / unpaid), so an edit does not take a paid date.
export const updateExpenseSchema = createExpenseSchema.partial().omit({ paidOn: true }).extend({
  /** The day the bank statement shows it, typed while editing (2026-11-07); null takes it off. Its bank line gets it too. */
  statementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date").nullable().optional(),
});
export type UpdateExpenseInput = z.infer<typeof updateExpenseSchema>;

export const rejectExpenseSchema = z.object({
  reason: z.string().min(1, "Rejection reason is required"),
});
export type RejectExpenseInput = z.infer<typeof rejectExpenseSchema>;

/** One line in Banking an expense's money went out by (or came back by): what the account's page shows for it. */
export const expenseBankLineSchema = z.object({
  id: z.string(),
  /** "paid": the money going out; "reversal": a reversed payroll payment's money coming back. */
  kind: z.enum(["paid", "reversal"]),
  accountId: z.string(),
  accountName: z.string(),
  date: z.string(),
  description: z.string(),
  reference: z.string(),
  /** Signed, as the account shows it: negative out, positive in. */
  amountMinor: z.number(),
  currency: z.string(),
  reconciled: z.boolean(),
  statementDate: z.string().optional(),
});
export type ExpenseBankLine = z.infer<typeof expenseBankLineSchema>;

/** One payment voucher's payment on an expense (2026-12-10), as the expense shows it. */
export const expenseVoucherPaymentSchema = z.object({
  voucherId: z.string(),
  voucherNumber: z.string(),
  amountMinor: z.number(),
  paidOn: z.string(),
  paymentMethod: z.string().optional(),
  accountName: z.string().optional(),
  reference: z.string().optional(),
});
export type ExpenseVoucherPayment = z.infer<typeof expenseVoucherPaymentSchema>;

export const expenseSchema = z.object({
  id: z.string(),
  expenseNumber: z.string(),
  category: z.string(),
  subcategory: z.string().optional(),
  subcategoryName: z.string().optional(),
  /** The category it was filed under before the categories were replaced (2026-10-21). */
  legacyCategoryName: z.string().optional(),
  /** Human-readable category name resolved from the managed category list. */
  categoryName: z.string(),
  description: z.string(),
  expenseDate: z.string(),
  amountMinor: z.number(),
  taxPct: z.number(),
  taxInclusive: z.boolean().default(false),
  taxMinor: z.number(),
  totalMinor: z.number(),
  currency: z.string(),
  paymentAccount: z.string(),
  /** The Banking account it is paid from, and whether its line is there (a paid one), or why not. */
  bankAccountId: z.string().optional(),
  inBank: z.boolean().optional(),
  bankNote: z.string().optional(),
  /* The day the bank's statement shows it (the user, 2026-10-23) — entered only when the account is reconciled,
     never on the expense itself. "pending": paid from a bank account, not reconciled yet; "none": cash, petty cash, or
     in no account in finance. */
  statementDate: z.string().optional(),
  statementState: z.enum(["entered", "pending", "none"]).optional(),
  /** A purchase request finance approved, not paid yet (2026-10-26): a draft until "Record payment" with its receipt. */
  awaitingPayment: z.boolean().optional(),
  /** Typed in late: waiting for a manager, or what one decided. */
  lateEntry: recordLateEntrySchema.optional(),
  paymentMethod: expensePaymentMethodSchema.optional(),
  reference: z.string(),
  submittedById: z.string(),
  submittedByName: z.string(),
  status: expenseStatusSchema,
  /** When it should be settled by. Blank means it never falls overdue. */
  dueDate: z.string().optional(),
  /** The day it was paid. Absent means it has not been. */
  paidOn: z.string().optional(),
  /** Derived on read, never stored — see expensePaymentStatusSchema. */
  paymentStatus: expensePaymentStatusSchema,
  /**
   * Paid in part on payment vouchers (2026-12-10): what has gone so far and what is left. Absent once it is paid in
   * full (`paidOn` is set then) and on one no voucher has paid on.
   */
  partPaid: z.object({ paidMinor: z.number(), leftMinor: z.number() }).optional(),
  /** Each payment voucher that paid on it, oldest first. */
  voucherPayments: z.array(expenseVoucherPaymentSchema).optional(),
  /**
   * Cancelled after it was paid (2026-12-10, refund-voucher.schema.ts): when and why, the reversal that takes it out
   * of spending, what the vendor owes back and how much of it has come.
   */
  cancellation: z.object({
    cancelledOn: z.string(),
    reason: z.string(),
    byName: z.string(),
    reversal: z.object({ id: z.string(), number: z.string() }).optional(),
    refundableMinor: z.number(),
    refundedMinor: z.number(),
    /** Still owed back — nothing once it was closed with a deduction. */
    leftMinor: z.number(),
    status: z.enum(["refund_pending", "partially_refunded", "fully_refunded", "closed_with_deduction"]),
    /** Cancelled while only part paid: what was never paid, and is no longer owed to the vendor. */
    unpaidMinor: z.number().optional(),
    /** Closed with what the vendor kept: when, why, and the charge expense that books it (the vendor's confirmation is on that expense). */
    closed: z.object({
      on: z.string(),
      reason: z.string(),
      byName: z.string(),
      deductedMinor: z.number(),
      charge: z.object({ id: z.string(), number: z.string() }).optional(),
    }).optional(),
  }).optional(),
  /** Each refund voucher that brought money back on it, oldest first. */
  refunds: z.array(z.object({
    voucherId: z.string(),
    voucherNumber: z.string(),
    amountMinor: z.number(),
    receivedOn: z.string(),
    paymentMethod: z.string().optional(),
    accountName: z.string().optional(),
    reference: z.string().optional(),
  })).optional(),
  /** On a reversal: the cancelled purchase it takes out of spending. It is changed only from that purchase. */
  cancels: z.object({ id: z.string(), number: z.string() }).optional(),
  /** On a cancellation charge: the cancelled purchase whose vendor kept it. It is changed only from that purchase. */
  chargeOf: z.object({ id: z.string(), number: z.string() }).optional(),
  /** The bank's charges on its payment (2026-12-11), and the Bank Charges expense that carries them. */
  chargesMinor: z.number().optional(),
  paymentCharge: z.object({ id: z.string(), number: z.string() }).optional(),
  /** On such a Bank Charges expense: the payment it was charged on (an expense, or a payroll payment). Changed only there. */
  chargedOn: z.object({ kind: z.enum(["expense", "payroll"]), id: z.string(), number: z.string() }).optional(),
  approvedById: z.string().optional(),
  approvedByName: z.string().optional(),
  approvedAt: z.string().optional(),
  rejectedReason: z.string().optional(),
  isRecurring: z.boolean(),
  recurrence: z
    .object({
      frequency: expenseRecurrenceFrequencySchema,
      nextDate: z.string(),
      endDate: z.string().optional(),
      isActive: z.boolean().default(true),
    })
    .optional(),
  parentExpenseId: z.string().optional(),
  mileage: z
    .object({
      distanceKm: z.number(),
      ratePerKmMinor: z.number(),
      totalMinor: z.number(),
    })
    .optional(),
  attachments: z.array(
    z.object({
      name: z.string(),
      url: z.string(),
      key: z.string().optional(),
      size: z.number().optional(),
      mimeType: z.string().optional(),
      uploadedAt: z.string().optional(),
    }),
  ),
  projectName: z.string(),
  department: departmentRefSchema.nullable().optional(),
  /** The salesperson it is for, when it is for one. */
  salesperson: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
  costCentre: z.string(),
  notes: z.string(),
  /** Made by a bill (2026-10-23): it follows the bill, and is changed there. */
  bill: z.object({ id: z.string(), number: z.string() }).optional(),
  /** Where it came from: typed here, a bill, HRMS, or the old books. */
  source: z.enum(["typed", "bill", "hrms", "import"]).optional(),
  /**
   * Posted by a payroll payment (2026-11-04): which, and how many people it paid — no salaries; who got what is
   * GET /expenses/:id/payroll-breakdown, for payroll:read.
   */
  payroll: z.object({ runId: z.string(), runNumber: z.string(), paymentId: z.string(), people: z.number() }).nullable().optional(),
  /**
   * Where its money left, on the expense's own page only (the user, 2026-11-05: "show the linked bank payment here,
   * with a link"): its line in Banking — the expense's own, or the payroll payment's — and the line that put a
   * reversed payroll payment's money back.
   */
  bankLines: z.array(expenseBankLineSchema).optional(),
  createdAt: z.string(),
});
export type Expense = z.infer<typeof expenseSchema>;

/** One currency's figures in the Expenses list's cards (2026-10-21) — currencies are never added together. */
export interface ExpenseSummaryCurrency {
  currency: string;
  /** Expenses whose money is counted here. */
  count: number;
  totalMinor: number;
  paidMinor: number;
  paidCount: number;
  /** Not paid, and not yet due (or with no due date). */
  unpaidMinor: number;
  unpaidCount: number;
  /** Not paid, and past their due date. */
  overdueMinor: number;
  overdueCount: number;
}

/** The Expenses list's cards: what its filters match, per currency. */
export interface ExpenseSummary {
  /** Every expense the filters match — what the table lists. */
  count: number;
  /** Matched but not money spent — voided or rejected — so not in the amounts, unless filtered for. */
  leftOut: number;
  byCurrency: ExpenseSummaryCurrency[];
}

/**
 * What to store as a claim's category name.
 *
 * The typed name wins for "Other" and nowhere else. Letting it override a real
 * category would allow a claim filed under Rent to call itself Coffee, and the
 * name is what every screen shows — so the slug and the label would disagree
 * about the same claim.
 */
export function resolveCategoryName(category: string, label: string, typed?: string): string {
  if (category !== "other") return label;
  const named = typed?.trim();
  return named ? named.slice(0, 60) : label;
}

/**
 * Recording that an expense was settled.
 *
 * Deliberately not a payments ledger. A vendor bill is settled in instalments
 * often enough to need one; a claim is reimbursed in one go, and a list holding
 * exactly one row forever would be a worse way to say so.
 */
export const markExpensePaidSchema = z.object({
  paidOn: z.string().min(1, "Payment date is required"),
  paymentMethod: expensePaymentMethodSchema.optional(),
  paymentAccount: z.string().max(120).optional(),
  /** The Banking account it was paid from: "" for none; left out, the one it has, else its method's. */
  bankAccountId: z.string().max(40).optional(),
  reference: z.string().max(120).optional(),
  /** The bank's charges on the payment (2026-12-11), on top of it: a Bank Charges expense paid with it. 0 or absent for none. */
  chargesMinor: z.coerce.number().int().min(0).max(100_000_000).optional(),
});
export type MarkExpensePaidInput = z.infer<typeof markExpensePaidSchema>;

/**
 * Paying an approved purchase request (the user, 2026-10-26: approving makes a draft; once paid, with its receipt, it
 * is paid). How it was paid, as Mark paid asks — and what it actually cost, when that is not the approved amount.
 */
export const recordProcurementPaymentSchema = markExpensePaidSchema.extend({
  amountMinor: z.number().int().positive("Enter what it cost").optional(),
});
export type RecordProcurementPaymentInput = z.infer<typeof recordProcurementPaymentSchema>;

/**
 * Its bank statement date typed in by hand on the expense (the user, 2026-10-26), or null to take it off again. A
 * reconciliation that ticks its bank line still writes over it.
 */
export const setExpenseStatementDateSchema = z.object({
  statementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date").nullable(),
});
export type SetExpenseStatementDateInput = z.infer<typeof setExpenseStatementDateSchema>;
