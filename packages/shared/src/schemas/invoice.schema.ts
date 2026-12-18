import { z } from "zod";
import { tagRefSchema } from "./tag.schema";
import { emiDetailInputSchema, emiDetailSchema } from "./emi.schema";
import { lateReasonSchema, recordLateEntrySchema } from "./late-entry.schema";

export const TAX_CODES = ["VAT", "GST", "CGST", "SGST", "IGST", "TDS", "WHT", "NONE"] as const;
export type TaxCode = (typeof TAX_CODES)[number];

export const PAYMENT_METHODS = [
  "cash",
  "bank_transfer",
  "cheque",
  "card",
  // The card machine at the desk (the user, 2026-11-13: "a new payment method in every software: POS") — its own
  // method beside Card, so each can land in its own account.
  "pos",
  "easebuzz_emi",
  "tabby",
  // Tabby's DGO account (the user, 2026-11-18: "a new payment method in all CRMs — Tabby DGO") — its own method beside
  // Tabby so it lands in its own account; an AED payment like Tabby.
  "tabby_dgo",
  // Buy-now-pay-later and the instalment portal, beside Tabby: from the
  // counsellor's side these are the same act — the client pays a third party
  // and the enrolment is settled — so they belong in the same list rather than
  // being typed as "other" and losing which one it was.
  "tamara",
  // Tamara's Saudi account (the user, 2026-11-17: "a new payment method in all CRMs and finance — Tamara KSA") — its own
  // method beside Tamara so it lands in its own account; an AED payment like Tamara.
  "tamara_ksa",
  // English Academy's own collections (the user, 2026-11-23: a new payment method "ENGLISH ACADEMY", in finance only,
  // a plain AED payment) — its own method so it lands in its own account; VAT as on any AED payment.
  "english_academy",
  // Crypto (the user, 2026-12-08: "a new payment method here in finance — CRYPTO"), in finance only — its own method
  // so it lands in its own account; taken as a plain AED payment, VAT as on any other.
  "crypto",
  // Miles Wallet (the user, 2026-12-08: "a new payment method — MILES WALLET, in every CRM and the commission portal")
  // — its own method so it lands in its own account; a plain AED payment, VAT as on any other.
  "miles_wallet",
  "billexpro",
  // A rupee account an AED business also collects into. Its own method rather
  // than a note on a bank transfer, because "which account did it land in" is
  // the question somebody asks when the two are reconciled separately.
  "inr_bank_account",
  // Razorpay (the user, 2026-11-13): it pays out in rupees, so a payment by it is taken as rupees like the INR
  // account's — see RUPEE_METHODS in money.
  "razorpay",
  // No longer offered for a new payment (PAYMENT_METHOD_CHOICES): kept for the payments already recorded with it,
  // and for a method another portal names that finance does not know.
  "other",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/**
 * What can be picked for a new payment (the user, 2026-11-13: "remove the Other"): every method but "other". A
 * payment already recorded as "other" keeps it — pass its method as `current` and it stays in its own list.
 */
export function paymentMethodChoices(current?: string | null): PaymentMethod[] {
  return PAYMENT_METHODS.filter((m) => m !== "other" || current === "other");
}

/**
 * `external.source` of an invoice brought in from the old books (Zoho, 2024-01 → 2026-10; scripts/invoice-import.ts,
 * 2026-10-21). Such an invoice is history: it never reminds a client, never lands in a bank book, never reaches the LMS.
 */
export const OLD_BOOKS_SOURCE = "old_books";

/**
 * What each payment method is called on screen.
 *
 * Here rather than in each screen that shows one: four copies had drifted, and
 * a method missing from a copy renders as a raw slug like "easebuzz_emi" in
 * front of a client.
 */
export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: "Cash",
  bank_transfer: "Bank transfer",
  cheque: "Cheque",
  card: "Card",
  pos: "POS",
  easebuzz_emi: "Easebuzz EMI",
  tabby: "Tabby",
  tabby_dgo: "Tabby DGO",
  tamara: "Tamara",
  tamara_ksa: "Tamara KSA",
  english_academy: "English Academy",
  crypto: "Crypto",
  miles_wallet: "Miles Wallet",
  billexpro: "Smart Invoice / BillExPro",
  inr_bank_account: "INR Bank Account",
  razorpay: "Razorpay",
  other: "Other",
};

/** The label, or the slug tidied up, for a method stored before this list grew. */
export function paymentMethodLabel(method: string | undefined | null): string {
  if (!method) return "";
  return (
    PAYMENT_METHOD_LABELS[method as PaymentMethod] ??
    method.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

export const INVOICE_STATUSES = [
  "draft",
  "sent",
  "viewed",
  "paid",
  "partial",
  "overdue",
  "void",
] as const;
export const invoiceStatusSchema = z.enum(INVOICE_STATUSES);
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const RECURRING_FREQUENCIES = ["weekly", "monthly", "annually"] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

// ── Input schemas ──

export const taxInputSchema = z.object({
  code: z.string().min(1).max(20),
  rate: z.coerce.number().min(0).max(100),
});
export type TaxInput = z.infer<typeof taxInputSchema>;

export const invoiceLineInputSchema = z.object({
  description: z.string().min(1, "Description required").max(300),
  quantity: z.coerce.number().positive("Qty must be > 0"),
  unitPriceMinor: z.coerce.number().int().min(0),
  discountPct: z.coerce.number().min(0).max(100).optional().default(0),
  taxes: z.array(taxInputSchema).optional().default([]),
  itemId: z.string().optional(),
  warehouseId: z.string().optional(),
  /** HSN (goods) or SAC (services) code. Required on Indian tax invoices. */
  hsnSac: z.string().max(20).optional().default(""),
});
export type InvoiceLineInput = z.infer<typeof invoiceLineInputSchema>;

export const progressInputSchema = z.object({
  contractDescription: z.string().min(1).max(500),
  contractValueMinor: z.coerce.number().int().min(0),
  stageName: z.string().min(1).max(200),
  stageNumber: z.coerce.number().int().min(1),
  pctOfContract: z.coerce.number().min(0).max(100),
});
export type ProgressInput = z.infer<typeof progressInputSchema>;

export const recurringInputSchema = z.object({
  frequency: z.enum(RECURRING_FREQUENCIES),
  startDate: z.string().min(1, "Start date required"),
  endDate: z.string().optional(),
  isActive: z.boolean().default(true),
});
export type RecurringInput = z.infer<typeof recurringInputSchema>;

export const recordPaymentSchema = z.object({
  method: z.enum(PAYMENT_METHODS),
  amountMinor: z.coerce.number().int().positive("Amount must be positive"),
  paidOn: z.string().min(1, "Payment date is required"),
  reference: z.string().max(200).optional().default(""),
  notes: z.string().max(1000).optional().default(""),
  accountName: z.string().max(100).optional().default(""),
  /** Transaction/bank charges deducted, in minor units (informational). */
  chargesMinor: z.coerce.number().int().min(0).optional().default(0),
  /** Easebuzz EMI details — sent only when method is "easebuzz_emi". */
  emi: emiDetailInputSchema.optional(),
  /** Populated by the server after uploading to R2 — not accepted from client directly. */
  proofUrl: z.string().url().optional(),
  proofKey: z.string().optional(),
  /**
   * The Banking account it went into (the user, 2026-10-16): an account's id, "" for none, or left out for its
   * method's account (Settings → Where payments go). The payment gets a line in that account.
   */
  bankAccountId: z.string().max(40).optional(),
  /** What landed, in the account's currency — needed when the account is in another currency than the invoice. */
  bankAmountMinor: z.coerce.number().int().positive().optional(),
  /** Why it is typed in late — asked for when its date is more than the organization's late-entry days back. */
  lateReason: lateReasonSchema,
  /**
   * The day the bank statement shows it (the user, 2026-11-07: "mark the settlement date while editing, not only on
   * reconcile") — put on its line in Banking too; "" or null takes it off. A reconciled line keeps the date its
   * reconciliation gave it.
   */
  statementDate: z.union([z.literal(""), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date")]).nullable().optional(),
});
export type RecordPaymentInput = z.infer<typeof recordPaymentSchema>;

export const PRINT_LOCALES = ["en", "ar", "fr"] as const;
export type PrintLocale = (typeof PRINT_LOCALES)[number];


/**
 * What somebody enrolled in, on the invoice that bills it.
 *
 * These are the details a counsellor takes at the point of sale and the
 * institute later counts by — how many enrolled on a course, in which
 * language, run by whom. The notes field would hold them but nothing could
 * count them, which is why they are fields.
 *
 * One enrolment to one invoice, so this sits on the invoice rather than on a
 * line; a second course later is a second invoice. The academic counsellor is
 * the invoice's salesperson, which is already pinned to whoever raised it.
 *
 * Its presence is also what marks an invoice as needing approval. Invoices
 * accounts raise themselves are untouched by any of this.
 */
export const MODES_OF_STUDY = ["online", "offline", "hybrid"] as const;
export type ModeOfStudy = (typeof MODES_OF_STUDY)[number];

/**
 * The sales CRM an enrolment was sold in, by the codes the Root portal gives
 * them: Delta's Sales CRM, the Remote CRM, Draw, and the Banglore CRM. Shown
 * as a tag on the enrolment here, and passed on with it to the LMS and CS
 * Portal — the Banglore CRM's too, since 2026-10-10 (see NO_COMMISSION_CRMS).
 */
export const ENROLMENT_CRMS = ["delta", "remote", "draw", "banglore"] as const;
export type EnrolmentCrm = (typeof ENROLMENT_CRMS)[number];
export const ENROLMENT_CRM_LABELS: Record<EnrolmentCrm, string> = {
  delta: "Sales CRM",
  remote: "Remote CRM",
  draw: "Draw",
  banglore: "Banglore CRM",
};

/**
 * Sales CRMs whose students are never sent to CS Portal. Empty since
 * 2026-10-10: the Banglore CRM's students, kept out from 2026-10-09, now go
 * there too — to the Bangalore teams, by their academy (see ACADEMIES). Kept
 * as the one place to name a CRM that must not be sent; the Forex-only rule
 * applies to everybody regardless.
 */
export const NO_COMMISSION_CRMS: ReadonlySet<string> = new Set<EnrolmentCrm>([]);

/**
 * Which CRM an enrolment came from: what the CRM said, or — for one from
 * before they said — what its source shows. "draw-crm" is only ever Draw;
 * "crm" is Delta's Sales CRM, but also the Remote CRM's source (it began as a
 * copy), so an older Remote enrolment reads as the Sales CRM until corrected.
 * Null for an enrolment typed in finance: no CRM sold it.
 */
export function enrolmentCrm(crm: string | null | undefined, source: string | null | undefined): EnrolmentCrm | null {
  if (crm && (ENROLMENT_CRMS as readonly string[]).includes(crm)) return crm as EnrolmentCrm;
  if (source === "draw-crm") return "draw";
  if (source === "banglore-crm") return "banglore";
  if (source === "crm") return "delta";
  return null;
}

/** The currency every sales CRM gives the course (MT5) bonus in. */
export const CRM_BONUS_CURRENCY = "USD";

/**
 * The currency of an enrolment's bonus (the user, 2026-10-12): its own where
 * it was recorded with one; otherwise USD for one a sales CRM sold — a close
 * queued before the CRM said so, whose bonus was always meant in US dollars —
 * and the invoice's for one typed in finance, as it always was. Nothing is
 * converted: this is the label the amount is shown and passed on with.
 * `source` is the invoice's `external.source`, for an enrolment from before
 * the CRMs named themselves.
 */
export function bonusCurrency(
  enrolment: { crm?: string | null; bonus?: { currency?: string | null } | null } | null | undefined,
  invoiceCurrency: string | null | undefined,
  source: string | null | undefined,
): string {
  const own = String(enrolment?.bonus?.currency ?? "").trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(own)) return own;
  if (enrolmentCrm(enrolment?.crm, source)) return CRM_BONUS_CURRENCY;
  return String(invoiceCurrency || "AED").trim().toUpperCase();
}

/**
 * The academy an enrolment was sold for, picked at the close (the user,
 * 2026-10-10): Dubai — what every enrolment was before — or Bangalore. The
 * Banglore CRM's are always Bangalore. Fixed per close: a correction keeps it.
 * Shown beside the CRM tag, and passed on to the LMS (the student's academy
 * there) and CS Portal (which academy's teams look after them).
 */
export const ACADEMIES = ["dubai", "bangalore"] as const;
export type Academy = (typeof ACADEMIES)[number];
export const ACADEMY_LABELS: Record<Academy, string> = {
  dubai: "Dubai",
  bangalore: "Bangalore",
};

/**
 * Which academy an enrolment is for: what the close said, or — for one from
 * before the CRMs said — Bangalore for the Banglore CRM's and Dubai for
 * everybody else's. Pass the CRM as `enrolmentCrm` worked it out.
 */
export function enrolmentAcademy(academy: string | null | undefined, crm: string | null | undefined): Academy {
  if (academy && (ACADEMIES as readonly string[]).includes(academy)) return academy as Academy;
  return crm === "banglore" ? "bangalore" : "dubai";
}

/**
 * Whether an invoice may go out.
 *
 * Held on the invoice rather than inside its enrolment, because the question is
 * about the invoice: somebody who only sees their own records should not put a
 * document in front of a client unchecked, and that is as true of a plain
 * invoice a salesperson raised as of an enrolment.
 *
 * `not_required` is the ordinary case — an invoice raised by somebody trusted
 * with the organization's whole ledger has nobody to be approved by.
 */
export const INVOICE_APPROVALS = ["not_required", "pending", "approved", "returned"] as const;
export type InvoiceApproval = (typeof INVOICE_APPROVALS)[number];

/**
 * Whether this state stops the invoice reaching a client.
 *
 * One definition because three places ask it — the server refusing a send, the
 * detail screen deciding what to offer, and the approval panel. Two of them
 * disagreeing would mean offering a button that only ever produces a refusal.
 */
export function approvalBlocksSending(state: InvoiceApproval | undefined | null): boolean {
  return state === "pending" || state === "returned";
}

/**
 * Whether this state stops the person who raised the invoice from changing it.
 *
 * Approval is worth nothing if the figures can move afterwards: what an
 * approver approved has to be what the invoice says. Waiting counts too, since
 * editing then changes what somebody is part-way through reading.
 *
 * Sent back stays open — correcting it is exactly what should happen next — and
 * this says nothing about accounts, who can always make a correction.
 */
export function approvalBlocksEditing(state: InvoiceApproval | undefined | null): boolean {
  return state === "pending" || state === "approved";
}

export const invoiceApprovalSchema = z.object({
  state: z.enum(INVOICE_APPROVALS).default("not_required"),
  byId: z.string().optional(),
  byName: z.string().optional(),
  at: z.string().optional(),
  returnedReason: z.string().optional(),
  submittedAt: z.string().optional(),
});
export type InvoiceApprovalState = z.infer<typeof invoiceApprovalSchema>;

/**
 * A bonus given with an enrolment: yes or no, and how much when yes.
 *
 * "No" is recorded as well as "yes" — a closed lead that answered the question
 * is different from one that was never asked — and a "no" carries no amount.
 *
 * Its currency (the user, 2026-10-09): every sales CRM now gives the course
 * bonus in USD — it is an MT5 bonus — and says so. A close queued before the
 * CRM said so carries no currency; its bonus was meant in US dollars all the
 * same (the user, 2026-10-12), so a sales CRM's bonus with none is USD — see
 * `bonusCurrency`. Only an enrolment typed here falls back to the invoice's.
 */
export const enrolmentBonusSchema = z
  .object({
    given: z.boolean(),
    amountMinor: z.number().int().min(0).default(0),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "A currency is three letters, like USD").optional(),
  })
  .refine((b) => !b.given || b.amountMinor > 0, { message: "A bonus needs an amount", path: ["amountMinor"] })
  .transform((b) => (b.given ? b : { given: false, amountMinor: 0, ...(b.currency ? { currency: b.currency } : {}) }));
export type EnrolmentBonus = z.infer<typeof enrolmentBonusSchema>;

/**
 * A receipt another system already put in storage: a reference rather than the
 * bytes (see `inboundEnrolmentSchema.receipt` for why the URL is trusted).
 */
export const storedReceiptSchema = z.object({
  name: z.string().max(200),
  url: z.string().url(),
  key: z.string().max(500),
  size: z.number().int().min(0).optional(),
  mimeType: z.string().max(100).optional(),
});
export type StoredReceipt = z.infer<typeof storedReceiptSchema>;

/**
 * One payment the counsellor took at the close — a client may pay part in cash
 * and part by card, each with its own receipt (the user, 2026-10-05). Declared,
 * like `declaredPaidMinor`, which is their sum; recorded against the invoice
 * when it is approved.
 */
export const declaredPaymentSchema = z.object({
  method: z.enum(PAYMENT_METHODS),
  amountMinor: z.number().int().min(1),
  /** When it was taken (YYYY-MM-DD); the enrolment date when absent. */
  paidOn: z.string().max(40).optional(),
  receipt: storedReceiptSchema.optional(),
  /**
   * The money as the client handed it over, when that was not the invoice's
   * currency (the owner, 2026-10-05). The sales CRM converts it at the close:
   * `amountMinor` above is the converted figure — the one summed, recorded and
   * owed against — and this is what the receipt shows. `rate` is how much of
   * the invoice's currency one unit of `currency` bought: 1 INR = 0.044 AED is
   * `{ currency: "INR", rate: 0.044 }`. Absent when paid in the invoice's own.
   */
  original: z
    .object({
      currency: z.string().regex(/^[A-Z]{3}$/, "A three-letter currency code"),
      amountMinor: z.number().int().min(1),
      rate: z.number().positive().max(1_000_000),
    })
    .optional(),
});
export type DeclaredPayment = z.infer<typeof declaredPaymentSchema>;

export const enrolmentInputSchema = z.object({
  course: z.string().trim().min(1, "Course is required").max(120),
  modeOfStudy: z.enum(MODES_OF_STUDY),
  language: z.string().trim().min(1, "Language is required").max(60),
  /** Who ran the meeting, where that is not the counsellor raising this. */
  /**
   * Who ran the meeting, chosen from the organization rather than typed.
   *
   * A typed name cannot be counted: "Yamini", "yamini" and "Yamini K" are three
   * people as far as any report is concerned. The id is what is picked and the
   * name is kept beside it, so the record still reads properly after somebody
   * leaves and their account goes.
   */
  meetingById: z.string().optional(),
  /** One unit of the organization's currency buys this many of the invoice's. */
  exchangeRate: z.coerce.number().positive().optional(),
  meetingBy: z.string().trim().max(120).optional().default(""),
  /**
   * What the counsellor says was collected, and how.
   *
   * Declared, not recorded: the counsellor took the money but does not mark
   * the invoice paid — an approver does that after checking. Holding it here
   * means the approver sees what to expect instead of being told separately,
   * and the two figures can be compared.
   */
  declaredPaidMinor: z.number().int().min(0).optional().default(0),
  declaredPaymentMethod: z.enum(PAYMENT_METHODS).optional(),
  /*
   * Whether the client was given a bonus with this enrolment, and how much.
   *
   * Information, not money owed or taken: the bonus is not a line on the
   * invoice, is not taxed, and is never part of the balance. It is recorded so
   * the people approving, teaching and mentoring this client all see what the
   * counsellor promised at the close. Absent on enrolments from before it was
   * asked, and on those typed here.
   */
  bonus: enrolmentBonusSchema.optional(),
  /**
   * The balance the counsellor was shown at the close: the course fee less
   * what was collected, the bonus never in it. Declared, like the payment.
   */
  declaredBalanceMinor: z.number().int().min(0).optional(),
  /**
   * The note the sales person wrote at the close, for the people here (the
   * owner, 2026-10-17). Internal: never printed on the invoice or put in an
   * email to the client — that is what the invoice's own `notes` are for.
   * Kept up to date from the CRM whenever it changes there.
   */
  salesNote: z.string().max(2000).optional(),
  /** When the sales note last changed in the CRM (ISO). */
  salesNoteUpdatedAt: z.string().optional(),
  /*
   * Which LMS course this enrolment is for, as the calling system named it.
   *
   * Kept on the enrolment because it is a fact about the enrolment, and
   * because the alternative was losing it. The sales CRM sends this with every
   * handover and finance used it for one thing — filling in a catalogue item's
   * own slug — and only when a catalogue item had been mapped. So in exactly
   * the case where nothing else can say which course this is, the one system
   * that knew had already been told and the answer thrown away.
   *
   * The item still wins where there is one. This is what provisioning falls
   * back to, not what it prefers.
   */
  lmsCourseSlug: z.string().trim().max(200).optional().default(""),
  /*
   * Each course the calling system sold on this enrolment, in the order of the
   * invoice's lines, with the LMS courses it said each one opens. What an
   * approval falls back to, line by line, for a line whose catalogue item has
   * no mapping of its own — so every course sold is opened, not only the
   * first. Absent on enrolments typed here, and on those from before.
   */
  courses: z
    .array(z.object({
      name: z.string().max(160),
      lmsCourseSlugs: z.array(z.string().trim().max(200)).max(10).default([]),
    }))
    .max(20)
    .optional(),
  /**
   * The sales CRM that sold it, as that CRM said. Absent on enrolments typed
   * here and on those from before the CRMs said — read it through
   * `enrolmentCrm`, which works those out from the source.
   */
  crm: z.enum(ENROLMENT_CRMS).optional(),
  /**
   * The academy it was sold for, as the close said — or, where it said
   * nothing, worked out from the CRM at intake (see `enrolmentAcademy`).
   * Absent on enrolments typed here and on those from before.
   */
  academy: z.enum(ACADEMIES).optional(),
  /**
   * Each payment the counsellor took at the close, when the CRM sent them one
   * by one — they add up to `declaredPaidMinor`. Absent on enrolments typed
   * here and on those from before (one total, one method, one receipt).
   */
  declaredPayments: z.array(declaredPaymentSchema).max(10).optional(),
  /**
   * What the approval did with the declared payments: recorded them against the
   * invoice, or left them for accounts, and why. Set by the approval only.
   */
  declaredPaymentsOnApproval: z
    .object({ state: z.enum(["recorded", "skipped"]), reason: z.string().max(300).optional(), at: z.string().optional() })
    .optional(),
});
export type EnrolmentInput = z.infer<typeof enrolmentInputSchema>;

/**
 * What an enrolment is, with no say in whether it may be sent — that moved to
 * the invoice, which is the thing being approved.
 */
export const enrolmentSchema = enrolmentInputSchema;
export type Enrolment = z.infer<typeof enrolmentSchema>;

export const createInvoiceSchema = z.object({
  customerId: z.string().min(1, "Select a customer"),
  salespersonId: z.string().min(1, "Salesperson is required"),
  /** Present when this invoice bills an enrolment. */
  enrolment: enrolmentInputSchema.optional(),
  reference: z.string().max(200).optional().default(""),
  issueDate: z.string().min(1, "Issue date is required"),
  dueDate: z.string().min(1, "Due date is required"),
  currency: z.string().min(3).max(3).optional(),
  notes: z.string().max(2000).optional().default(""),
  terms: z.string().max(2000).optional().default(""),
  tagIds: z.array(z.string()).optional().default([]),
  lineItems: z.array(invoiceLineInputSchema).min(1, "Add at least one line item"),
  progress: progressInputSchema.nullable().optional(),
  recurring: recurringInputSchema.nullable().optional(),
  locale: z.enum(PRINT_LOCALES).optional().default("en"),
  exchangeRate: z.coerce.number().positive().optional(),
  taxInclusive: z.boolean().optional().default(false),
});
export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;

export const updateInvoiceSchema = createInvoiceSchema.partial();
export type UpdateInvoiceInput = z.infer<typeof updateInvoiceSchema>;

// ── Output DTOs ──

export const taxBreakdownSchema = z.object({
  code: z.string(),
  rate: z.number(),
  amountMinor: z.number(),
});
export type TaxBreakdown = z.infer<typeof taxBreakdownSchema>;

export const paymentTaxInvoiceSchema = z.object({
  number: z.string(),
  netMinor: z.number(),
  taxMinor: z.number(),
  issuedAt: z.string(),
});
export type PaymentTaxInvoice = z.infer<typeof paymentTaxInvoiceSchema>;

export const paymentSchema = z.object({
  id: z.string(),
  method: z.enum(PAYMENT_METHODS),
  amountMinor: z.number(),
  paidOn: z.string(),
  reference: z.string(),
  notes: z.string(),
  accountName: z.string(),
  chargesMinor: z.number().default(0),
  emi: emiDetailSchema.optional(),
  proofUrl: z.string().optional(),
  /** The receipt's number (RCT-00001), on a payment one was issued for — a course payment from CS Portal. */
  receiptNumber: z.string().optional(),
  /** The day the bank statement shows it — typed in, or from reconciling its line (2026-11-07). */
  statementDate: z.string().optional(),
  /** The Banking account it went into, what landed there in its currency, whether its line is in, or why not. */
  bankAccountId: z.string().optional(),
  bankAmountMinor: z.number().optional(),
  bankCurrency: z.string().optional(),
  inBank: z.boolean().optional(),
  bankNote: z.string().optional(),
  /** Typed in late: waiting for a manager, or what one decided. */
  lateEntry: recordLateEntrySchema.optional(),
  /**
   * Its own tax invoice, on a pro-forma enrolment (the user, 2026-11-01: VAT on what is paid, as it is paid): the
   * number (TI-00001) and the amount split into its net and its tax.
   */
  taxInvoice: paymentTaxInvoiceSchema.optional(),
  /**
   * As the client paid it, when not in the invoice's currency — rupees into the INR account (2026-11-13): the amount
   * in that currency, and `rate`, the invoice's currency for one unit of it.
   */
  original: z.object({ currency: z.string(), amountMinor: z.number(), rate: z.number() }).optional(),
  /** No VAT in this payment — it was made in a currency other than the invoice's (the user, 2026-11-13: "only AED payments carry VAT"). */
  vatFree: z.boolean().optional(),
  createdAt: z.string(),
});
export type Payment = z.infer<typeof paymentSchema>;

export const invoiceLineSchema = z.object({
  description: z.string(),
  quantity: z.number(),
  unitPriceMinor: z.number(),
  discountPct: z.number(),
  itemId: z.string().optional(),
  warehouseId: z.string().optional(),
  hsnSac: z.string().default(""),
  taxes: z.array(taxBreakdownSchema),
  lineSubtotalMinor: z.number(),
  discountMinor: z.number(),
  taxableMinor: z.number(),
  taxTotalMinor: z.number(),
  lineTotalMinor: z.number(),
});
export type InvoiceLine = z.infer<typeof invoiceLineSchema>;

export const invoiceAttachmentSchema = z.object({
  name: z.string(),
  url: z.string(),
  key: z.string().optional(),
  size: z.number().optional(),
  mimeType: z.string().optional(),
  uploadedAt: z.string().optional(),
});
export type InvoiceAttachment = z.infer<typeof invoiceAttachmentSchema>;

export const invoiceEmailDeliverySchema = z.object({
  /** opted_out: the client has emails turned off (2026-11-16) — nothing was sent, on purpose. */
  state: z.enum(["sent", "failed", "no_address", "not_configured", "opted_out"]),
  at: z.string(),
  messageId: z.string().default(""),
  error: z.string().default(""),
});
export type InvoiceEmailDelivery = z.infer<typeof invoiceEmailDeliverySchema>;

/** How far a cancelled invoice's money has gone back to the customer (customer-refund.schema.ts). */
export const INVOICE_REFUND_STATUSES = ["refund_due", "partially_refunded", "fully_refunded", "closed_with_fee"] as const;
export type InvoiceRefundStatus = (typeof INVOICE_REFUND_STATUSES)[number];

/**
 * An invoice cancelled after money was paid on it (the user, 2026-12-17): what the customer paid is owed back, less any
 * fee the academy keeps. Shown on the invoice's refund card.
 */
export const invoiceCancellationSchema = z.object({
  status: z.enum(INVOICE_REFUND_STATUSES),
  cancelledOn: z.string(),
  reason: z.string(),
  byName: z.string(),
  /** The credit note that took the invoice out of income, and its VAT, from the day it was cancelled. */
  creditNote: z.object({ id: z.string(), number: z.string() }).nullable(),
  /** What the customer had paid: what is owed back. */
  refundableMinor: z.number(),
  /** What was still unpaid on it — no longer owed by the customer. */
  unpaidMinor: z.number(),
  /** Paid back: approved refund vouchers. */
  refundedMinor: z.number(),
  /** Raised and waiting for approval. */
  pendingMinor: z.number(),
  /** Still owed back and not on any voucher: what a new one can be for. Nothing once closed. */
  leftMinor: z.number(),
  closed: z.object({
    on: z.string(), reason: z.string(), byName: z.string(),
    /** What the academy kept: income again, on the day it was closed. */
    feeMinor: z.number(),
    feeNote: z.object({ id: z.string(), number: z.string() }).nullable(),
  }).nullable(),
});
export type InvoiceCancellation = z.infer<typeof invoiceCancellationSchema>;

export const invoiceSchema = z.object({
  id: z.string(),
  invoiceNumber: z.string(),
  customerId: z.string(),
  customerName: z.string(),
  salespersonId: z.string(),
  enrolment: enrolmentSchema.optional(),
  approval: invoiceApprovalSchema,
  /**
   * What became of the last attempt to email this invoice.
   *
   * Absent on invoices nobody has tried to send. "Sent" as a status means
   * somebody pressed Send; this means the message actually left.
   */
  emailDelivery: invoiceEmailDeliverySchema.optional(),
  attachments: z.array(invoiceAttachmentSchema).default([]),
  /**
   * What finance flagged on an enrolment a sales CRM handed over, for whoever
   * approves it to check first: a course not mapped to the catalogue, a rep with
   * no account here, an email that already belongs to another client. The same
   * flags the CRM was answered with. [] for everything else.
   */
  flags: z.array(z.string()).default([]),
  salespersonName: z.string(),
  reference: z.string(),
  status: invoiceStatusSchema,
  issueDate: z.string(),
  dueDate: z.string(),
  currency: z.string(),
  lineItems: z.array(invoiceLineSchema),
  subtotalMinor: z.number(),
  discountTotalMinor: z.number(),
  taxBreakdown: z.array(z.object({ code: z.string(), amountMinor: z.number() })),
  taxTotalMinor: z.number(),
  /** Adjustment folded into totalMinor to reach a whole unit of currency. */
  roundOffMinor: z.number().default(0),
  totalMinor: z.number(),
  /** The total in the organization's own currency, at the rate on the invoice. */
  baseTotalMinor: z.number().default(0),
  amountPaidMinor: z.number(),
  balanceMinor: z.number(),
  notes: z.string(),
  terms: z.string(),
  tags: z.array(tagRefSchema).default([]),
  branding: z
    .object({
      logoUrl: z.string().optional(),
      primaryColor: z.string().optional(),
      footerText: z.string().optional(),
    })
    .optional(),
  progress: z
    .object({
      contractDescription: z.string(),
      contractValueMinor: z.number(),
      stageName: z.string(),
      stageNumber: z.number(),
      pctOfContract: z.number(),
    })
    .nullable()
    .optional(),
  recurring: z
    .object({
      frequency: z.enum(RECURRING_FREQUENCIES),
      startDate: z.string(),
      endDate: z.string().optional(),
      nextRunAt: z.string(),
      isActive: z.boolean(),
    })
    .nullable()
    .optional(),
  payments: z.array(paymentSchema).default([]),
  /**
   * A pro-forma, not a tax invoice (the user, 2026-11-01): a part-paid enrolment whose VAT is charged payment by
   * payment, each on its own tax invoice (payments[].taxInvoice) — this document carries none of its own.
   */
  proforma: z.object({ at: z.string() }).nullable().optional(),
  /** Tax invoices of payments since deleted: kept, cancelled, for the record. */
  cancelledTaxInvoices: z.array(z.object({
    number: z.string(), amountMinor: z.number(), taxMinor: z.number(), paidOn: z.string(), cancelledAt: z.string(),
  })).optional(),
  sourceQuoteId: z.string().optional(),
  locale: z.string().optional(),
  exchangeRate: z.number().optional(),
  taxInclusive: z.boolean().default(false),
  /** Cancelled after money was paid on it, and what is owed back to the customer (customer-refund.schema.ts). */
  cancellation: invoiceCancellationSchema.nullable().optional(),
  createdAt: z.string(),
});
export type Invoice = z.infer<typeof invoiceSchema>;


/**
 * What somebody is owed and what is waiting on them, for the screen they land
 * on when they sign in.
 *
 * Broken out per currency rather than added up. An organization can bill in
 * more than one, and a single figure summing dirhams to rupees is not a smaller
 * truth — it is a wrong number, which is exactly the mistake that put a payroll
 * run's rupees under an AED heading.
 */
export const moneyByCurrencySchema = z.object({
  currency: z.string(),
  minor: z.number(),
  count: z.number(),
});
export type MoneyByCurrency = z.infer<typeof moneyByCurrencySchema>;

export const invoiceSummarySchema = z.object({
  /** Sent and still owed, whether or not it is late. */
  outstanding: z.array(moneyByCurrencySchema),
  /** The subset of the above that is past its due date. */
  overdue: z.array(moneyByCurrencySchema),
  /**
   * Taken by the counsellor but not yet recorded against the invoice. Somebody
   * else acts on this — it is here so they stop chasing a client who has paid.
   */
  collectedNotRecorded: z.array(moneyByCurrencySchema),
  /** Their own submissions that have not been decided yet. */
  awaitingApproval: z.number(),
  /** Sent back to them, which is the one that needs them today. */
  returned: z.number(),
});
export type InvoiceSummary = z.infer<typeof invoiceSummarySchema>;

/** One currency's line on the Invoices list's cards (2026-10-22). */
export interface InvoiceListSummaryCurrency {
  currency: string;
  /** Invoices whose money is counted here. */
  count: number;
  /** What they were raised for. */
  totalMinor: number;
  /** Received against them, and how many have received anything. */
  paidMinor: number;
  paidCount: number;
  /** Still owed, and how many owe it. */
  balanceMinor: number;
  balanceCount: number;
  /** Of that, past its due date. */
  overdueMinor: number;
  overdueCount: number;
  /**
   * Paid in other currencies (2026-11-13: a card of their own, never converted) — a line for each: the amount in it,
   * what those payments were recorded as in this currency (to take out of `paidMinor`), and how many invoices have
   * any. Then the payments in that currency whose amount was never recorded — those stay in `paidMinor`.
   */
  foreign?: Array<{ currency: string; amountMinor: number; recordedMinor: number; count: number; unknownCount: number; unknownMinor: number }>;
}

/** The Invoices list's cards: what its filters match, per currency. */
export interface InvoiceListSummary {
  /** Every invoice the filters match — what the table lists. */
  count: number;
  /** Matched but not money — drafts and voided — so not in the amounts, unless filtered for. */
  leftOut: number;
  byCurrency: InvoiceListSummaryCurrency[];
}

/** One method's payments on the Payments list's cards (2026-11-20). */
export interface PaymentListSummaryMethod {
  method: string;
  count: number;
  amountMinor: number;
}

/** One currency's line on the Payments list's cards (2026-11-20): the payments on invoices in that currency. */
export interface PaymentListSummaryCurrency {
  /** The invoices' currency. */
  currency: string;
  /** Payments on those invoices, wherever they were paid. */
  count: number;
  /** Received in this currency — not the payments made in another currency whose amount there was recorded. */
  amountMinor: number;
  /** The same by method, largest first. */
  byMethod: PaymentListSummaryMethod[];
  /**
   * Paid in other currencies, a line for each, never converted: how many and how much in it, what they were recorded
   * as in this currency, and by method. Then those whose amount there was never recorded — still in `amountMinor`.
   */
  foreign?: Array<{
    currency: string;
    count: number;
    amountMinor: number;
    recordedMinor: number;
    unknownCount: number;
    unknownMinor: number;
    byMethod: PaymentListSummaryMethod[];
  }>;
}

/** The Payments list's cards: what its filters match, per currency. */
export interface PaymentListSummary {
  /** Every payment the filters match — what the table lists. */
  count: number;
  byCurrency: PaymentListSummaryCurrency[];
}

/** Sending an invoice back needs a reason whoever raised it can act on. */
export const returnInvoiceSchema = z.object({
  reason: z.string().trim().min(1, "Say what needs correcting").max(300),
});
export type ReturnInvoiceInput = z.infer<typeof returnInvoiceSchema>;

/**
 * An enrolment arriving from another system — today, the sales CRM when a lead
 * is closed.
 *
 * Deliberately narrow. The caller says who the client is, what they bought and
 * what they paid; everything else — the tax, the currency, the invoice number,
 * whether it needs approving — is decided here, because those are this system's
 * rules and a caller that could set them could quietly bypass them.
 */
/** One course on one enrolment — one line on the invoice it becomes. */
export const inboundEnrolmentCourseSchema = z.object({
  name: z.string().min(1).max(160),
  /** The finance inventory item, where the caller has mapped one. */
  itemId: z.string().optional(),
  amountMinor: z.number().int().min(0),
  /**
   * The code this course is sold under, where the calling system keeps one.
   *
   * A GST invoice needs it per line, and the CRM is where somebody who knows
   * the course sets it. Falls back to the mapped item's code, then to the
   * organization's default, so a caller that knows nothing about tax codes
   * still produces a valid invoice.
   */
  hsnSac: z.string().max(20).optional(),
  /**
   * Which course this is in the LMS, where the calling system knows.
   *
   * The mapping lives on the finance item, because that is what an approval
   * reads. This is how it gets there without being typed twice: a caller
   * that already knows the slug says so, and an item with no mapping of its
   * own learns it from the first enrolment that carries one.
   */
  lmsCourseSlug: z.string().max(200).optional(),
  /**
   * Every LMS course this one opens, in order, where it is more than one — a
   * bundle ("MBT + DWT") is one course to sell and two to study. The first is
   * `lmsCourseSlug`. Taught to an unmapped item the same way.
   */
  lmsCourseSlugs: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
});

export const inboundEnrolmentSchema = z.object({
  /**
   * The caller's own id for this enrolment.
   *
   * The idempotency key. A retry after a timeout must find the invoice that was
   * already made rather than billing the client a second time.
   */
  externalId: z.string().min(1).max(120),
  /** What the caller calls itself, for the audit trail. */
  source: z.string().min(1).max(40).default("crm"),
  /**
   * Which sales CRM sold it — Delta's Sales CRM, the Remote CRM or Draw.
   * Separate from `source` because two CRMs share "crm" there, and `source` is
   * part of the idempotency key, so it cannot change for what was already sent.
   */
  crm: z.enum(ENROLMENT_CRMS).optional(),
  /**
   * Which academy it was sold for: "dubai" or "bangalore", picked at the close
   * (the Banglore CRM's always "bangalore"). The CRM sends a Bangalore close to
   * the Bangalore organisation, so the invoice is in its currency. Absent from
   * a CRM from before it was asked: the Banglore CRM's are Bangalore, the rest
   * Dubai. Fixed per close — a resubmit cannot change it.
   */
  academy: z.enum(ACADEMIES).optional(),
  /**
   * The sales team the lead was in at the close, by its name in the CRM (the user, 2026-11-30: Remote CRM split by
   * team in the reports). Shown beside the CRM; a resubmit sends it again.
   */
  team: z.string().trim().max(80).optional(),

  customer: z.object({
    name: z.string().min(1).max(120),
    email: z.string().email(),
    phone: z.string().min(1).max(30),
  }),

  /** One course. Most callers send this — a sale is usually one course. */
  course: inboundEnrolmentCourseSchema.optional(),
  /**
   * More than one, on the same invoice.
   *
   * For a caller whose sale genuinely is several courses at once — Draw's
   * enrolments hold an array from the start, unlike Delta's — rather than
   * raising one invoice per course, which would scatter one sale across
   * several documents an approver has to find and reconcile separately.
   * Billed as one line each, on one invoice, to one customer.
   *
   * The approval opens every course in the LMS — each line's catalogue
   * item's courses, or the ones the line itself names — the first exactly as
   * a single-course enrolment always has been, the rest after it.
   */
  courses: z.array(inboundEnrolmentCourseSchema).min(1).max(20).optional(),

  /** Who sold it, by email. Attributed to the fallback when unknown here. */
  salespersonEmail: z.string().email().optional(),
  /** Their name in the calling system, kept whether or not they have an account here. */
  salespersonName: z.string().max(120).optional(),

  enrolledOn: z.string().optional(),
  declaredPaidMinor: z.number().int().min(0).default(0),
  declaredPaymentMethod: z.enum(PAYMENT_METHODS).optional(),
  /**
   * Whether a bonus was given at the close, and how much — information only:
   * never a line on the invoice and never part of the balance. Callers from
   * before it was asked do not send it.
   */
  bonus: enrolmentBonusSchema.optional(),
  /** The fee less what was collected, as the caller worked it out — the bonus never in it. */
  balanceMinor: z.number().int().min(0).optional(),
  modeOfStudy: z.enum(MODES_OF_STUDY).default("online"),
  language: z.string().max(60).default(""),
  /**
   * The student's MT5 login, if the salesperson had it at the close (2026-12-18). Optional, digits only; passed on
   * to CS Portal with the student, where it becomes one of their MT5 accounts.
   */
  mt5Login: z.string().trim().regex(/^\d{4,15}$/, "MT5 login must be 4–15 digits").optional().or(z.literal("")),
  /**
   * Proof the money was taken, as a file already in storage.
   *
   * A reference rather than the bytes. The calling system writes the receipt
   * to the same bucket this one reads, so what crosses is a key — the file is
   * attached to the invoice without being uploaded twice, and there is one
   * object rather than two copies that can drift apart.
   *
   * Which means the URL is trusted, and is only as trustworthy as the caller:
   * this endpoint is already authenticated per integration client, and a
   * client that can raise invoices can be believed about where it put a file.
   */
  receipt: storedReceiptSchema.optional(),
  /**
   * Each payment taken at the close, with its own method and receipt — for a
   * client who paid in more than one way. They must add up to
   * `declaredPaidMinor`, which callers still send (with `declaredPaymentMethod`
   * and `receipt` from the first payment) for whatever reads only the total.
   * Callers from before send none.
   */
  payments: z.array(declaredPaymentSchema).min(1).max(10).optional(),
  /** Printed on the client's invoice. Not where a sales note goes — see salesNote. */
  notes: z.string().max(2000).optional(),
  /** The sales person's note from the close, for finance only — never printed for the client. */
  salesNote: z.string().max(2000).optional(),
}).refine((v) => Boolean(v.course) !== Boolean(v.courses), {
  message: "Send exactly one of course or courses, not both and not neither",
}).refine((v) => !v.payments || v.payments.reduce((sum, p) => sum + p.amountMinor, 0) === v.declaredPaidMinor, {
  message: "The payments must add up to declaredPaidMinor",
  path: ["payments"],
});
export type InboundEnrolmentInput = z.infer<typeof inboundEnrolmentSchema>;

/**
 * A sales note changed in the CRM after the enrolment was sent: the same
 * source and externalId the enrolment came with, and the note as it is now
 * (empty clears it). Changes nothing else — not the approval, not the bill.
 */
/**
 * The team of enrolments already with finance (2026-11-30): a CRM fills in the teams of closes sent before it said
 * them. Only the team changes — nothing else on the invoice.
 */
export const inboundEnrolmentTeamsSchema = z.object({
  source: z.string().min(1).max(40).default("crm"),
  items: z.array(z.object({ externalId: z.string().min(1).max(120), team: z.string().trim().min(1).max(80) })).min(1).max(500),
});
export type InboundEnrolmentTeams = z.infer<typeof inboundEnrolmentTeamsSchema>;

export const inboundSalesNoteSchema = z.object({
  externalId: z.string().min(1).max(120),
  source: z.string().min(1).max(40).default("crm"),
  salesNote: z.string().max(2000),
});
export type InboundSalesNote = z.infer<typeof inboundSalesNoteSchema>;
export type InboundEnrolmentCourse = z.infer<typeof inboundEnrolmentCourseSchema>;

/**
 * The language to record for an enrolment that arrived from another system.
 *
 * The two schemas disagree on purpose. A caller cannot be made to supply a
 * language it does not hold — the CRM has no such field, and refusing the
 * payload would lose the sale — but an enrolment invoice must carry one, both
 * here (`enrolmentInputSchema`) and in the database. This is the bridge, and it
 * lives beside both schemas so the next person changing either can see it.
 */
export function inboundEnrolmentLanguage(language: string | undefined): string {
  return (language ?? "").trim() || "Not specified";
}

/** What the caller gets back, and stores against its own record. */
export const inboundEnrolmentResultSchema = z.object({
  invoiceId: z.string(),
  invoiceNumber: z.string(),
  customerId: z.string(),
  /** True when this call found an invoice a previous one had already made. */
  duplicate: z.boolean(),
  /**
   * Anything accounts should look at: an unmatched course, a salesperson with
   * no account here. The enrolment is created regardless — a sale is never
   * blocked by a mapping somebody has not got round to.
   */
  flags: z.array(z.string()),
});
export type InboundEnrolmentResult = z.infer<typeof inboundEnrolmentResultSchema>;
