import { Schema, model, Types, type InferSchemaType } from "mongoose";
import { ACADEMIES, ENROLMENT_CRMS, PAYMENT_METHODS } from "@delta/shared";
import { recordLateSchema } from "../late-entry/late-entry.model";

const taxRateSchema = new Schema(
  { code: { type: String, required: true }, rate: { type: Number, required: true }, amountMinor: { type: Number, required: true } },
  { _id: false },
);

const lineItemSchema = new Schema(
  {
    description: { type: String, required: true },
    quantity: { type: Number, required: true },
    unitPriceMinor: { type: Number, required: true },
    discountPct: { type: Number, default: 0 },
    taxes: { type: [taxRateSchema], default: [] },
    lineSubtotalMinor: { type: Number, required: true },
    discountMinor: { type: Number, required: true },
    taxableMinor: { type: Number, required: true },
    taxTotalMinor: { type: Number, required: true },
    lineTotalMinor: { type: Number, required: true },
    itemId: { type: String },
    warehouseId: { type: String },
    hsnSac: { type: String, default: "" },
  },
  { _id: false },
);

/**
 * A document supporting an enrolment — an ID, a signed form, a payment slip.
 *
 * `key` is where it lives in object storage, needed to delete the object when
 * the attachment is removed: without it the row goes and the file stays, and
 * nothing afterwards knows it is there.
 */
const invoiceAttachmentSchema = new Schema(
  {
    name: { type: String, required: true },
    url: { type: String, required: true },
    key: { type: String },
    size: { type: Number },
    mimeType: { type: String },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const progressSchema = new Schema(
  {
    contractDescription: { type: String, default: "" },
    contractValueMinor: { type: Number, default: 0 },
    stageName: { type: String, default: "" },
    stageNumber: { type: Number, default: 1 },
    pctOfContract: { type: Number, default: 0 },
  },
  { _id: false },
);

const recurringSchema = new Schema(
  {
    frequency: { type: String, enum: ["weekly", "monthly", "annually"], required: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date },
    nextRunAt: { type: Date, required: true },
    isActive: { type: Boolean, default: true },
  },
  { _id: false },
);

const emiSubSchema = new Schema(
  {
    bank: { type: String, default: "" },
    tenureMonths: { type: Number, default: 0 },
    monthlyAmountMinor: { type: Number, default: 0 },
    interestPct: { type: Number, default: 0 },
    processingFeeMinor: { type: Number, default: 0 },
    transactionId: { type: String, default: "" },
  },
  { _id: false },
);

const paymentSubSchema = new Schema(
  {
    method: {
      type: String,
      // Kept in step with PAYMENT_METHODS in the shared schema; a method the
      // form offers but the model rejects fails only at save time.
      // Taken from the shared list rather than written out again. Spelling it
      // twice is how "tabby" came to be accepted by the form and refused by the
      // database, and tamara and billexpro had quietly gone the same way.
      enum: [...PAYMENT_METHODS],
      required: true,
    },
    amountMinor: { type: Number, required: true, min: 0 },
    paidOn: { type: Date, required: true },
    reference: { type: String, default: "" },
    notes: { type: String, default: "" },
    accountName: { type: String, default: "" },
    chargesMinor: { type: Number, default: 0 },
    emi: { type: emiSubSchema, default: undefined },
    proofUrl: { type: String, default: "" },
    proofKey: { type: String, default: "" },
    /** Where the payment was recorded from, when not here: "tetra:<request id>" for one a CS
        recorded in CS Portal and accounts approved — what stops it being recorded twice. */
    externalRef: { type: String },
    /** The receipt issued for it (RCT-00001) — a course payment from CS Portal (the user, 2026-10-12). */
    receiptNumber: { type: String },
    /** Its own tax invoice on a pro-forma enrolment (2026-11-01): TI- number, net and tax (payment-tax-invoice.ts). */
    taxInvoice: {
      type: new Schema({ number: String, netMinor: Number, taxMinor: Number, issuedAt: Date, emailedAt: Date }, { _id: false }),
      default: undefined,
    },
    /** As the client paid it, when not in the invoice's currency — rupees (2026-11-13). rate: the invoice's
        currency for one unit of `currency`. Shown as it was paid — and, into an account of that currency, it is
        what lands unless an amount received is given (2026-11-26; before, only an enrolment's own payments did,
        and the others stayed out of the account asking for it). */
    original: {
      type: new Schema({ currency: String, amountMinor: Number, rate: Number }, { _id: false }),
      default: undefined,
    },
    /** No VAT in this payment: made in a currency other than the invoice's (@delta/shared isVatFreePayment,
        2026-11-13 — rupees first, then any). Set when it is recorded; an older payment has it only once
        scripts/inr-payments-no-vat.ts gave it. */
    vatFree: { type: Boolean, default: undefined },
    /** The Banking account it went into (payment-bank.ts, 2026-10-16), its line there, and what landed in the
        account's currency — or why it is not in (bankNote). */
    bankAccountId: { type: Schema.Types.ObjectId, default: null },
    bankTransactionId: { type: Schema.Types.ObjectId, default: null },
    /** Its charges' own line in that account — a debit under the payment's full credit (2026-10-16). */
    bankChargesTransactionId: { type: Schema.Types.ObjectId, default: null },
    bankAmountMinor: { type: Number, default: null },
    bankCurrency: { type: String, default: "" },
    bankNote: { type: String, default: "" },
    /** The day the bank statement shows it: typed in, or from reconciling its line (2026-11-07). */
    statementDate: { type: Date, default: null },
    /** Allocated from an unidentified receipt (2026-12-12): the money came in before the payment was recorded, so the
        receipt's line is its line and it has none of its own. Taken back on the receipt's page. */
    unidentifiedReceiptId: { type: Schema.Types.ObjectId, default: null },
    /** Typed in late: waiting for a manager, or what one decided (late-entry.service.ts). */
    lateEntry: { type: recordLateSchema, default: null },
  },
  { timestamps: true },
);

const brandingSnapshotSchema = new Schema(
  {
    logoUrl: { type: String, default: "" },
    primaryColor: { type: String, default: "" },
    footerText: { type: String, default: "" },
  },
  { _id: false },
);

const invoiceSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    invoiceNumber: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, ref: "Customer", required: true },
    customerName: { type: String, required: true },
    salespersonId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    salespersonName: { type: String, required: true },
    /**
     * What was enrolled in, when this invoice bills an enrolment.
     *
     * Absent on invoices accounts raise themselves, and its absence is what
     * exempts those from the approval gate — so adding this feature does not
     * put a backlog of existing drafts in front of an approver.
     */
    enrolment: {
      type: new Schema(
        {
          course: { type: String, required: true, trim: true },
          modeOfStudy: { type: String, enum: ["online", "offline", "hybrid"], required: true },
          language: { type: String, required: true, trim: true },
          /** The student's MT5 login as the sales CRM gave it at the close, optional (2026-12-18) — for CS Portal. */
          mt5Login: { type: String, trim: true },
          meetingById: { type: Schema.Types.ObjectId, ref: "User" },
          // The name as it was when the enrolment was taken, so the record still
          // reads properly once somebody has left and their account has gone.
          meetingBy: { type: String, default: "" },
          /** The sales CRM's rep who closed it, by their email there — as the CRM
              said, whether or not they have an account here. Who closed the
              student, for CS Portal. Absent before the CRMs' was kept. */
          meetingByEmail: { type: String, trim: true, lowercase: true },
          /** Which LMS course, as the system that raised the enrolment named
              it. What provisioning falls back to when no catalogue item on the
              invoice carries a mapping of its own. */
          lmsCourseSlug: { type: String, default: "", trim: true },
          /** Each course sold, in the order of the lines, with the LMS
              courses the raising system said it opens — what provisioning
              falls back to, line by line, where an item has no mapping. */
          courses: {
            type: [{ _id: false, name: { type: String, default: "" }, lmsCourseSlugs: { type: [String], default: [] } }],
            default: undefined,
          },
          /** What the counsellor says was collected. An approver records it. */
          declaredPaidMinor: { type: Number, default: 0 },
          declaredPaymentMethod: {
            type: String,
            enum: [...PAYMENT_METHODS],
          },
          /** Whether a bonus was given at the close, and how much. Information
              only — never a line, never taxed, never part of the balance. */
          bonus: {
            type: new Schema(
              // currency: the bonus's own (USD from the CRMs since 2026-10-09); absent — the invoice's.
              { given: { type: Boolean, default: false }, amountMinor: { type: Number, default: 0 }, currency: { type: String } },
              { _id: false },
            ),
            default: undefined,
          },
          /** The fee less what was collected, as the counsellor was shown it. */
          declaredBalanceMinor: { type: Number },
          /** The sales person's note from the close — internal, never printed
              for the client — and when it last changed in the CRM. */
          salesNote: { type: String, trim: true, maxlength: 2000 },
          salesNoteUpdatedAt: { type: Date },
          /** Sent back, then corrected for the other academy (2026-10-26): it moved to that academy's organization as
              this invoice, and this one was voided. */
          movedTo: {
            type: new Schema(
              {
                organizationId: { type: Schema.Types.ObjectId, ref: "Organization" },
                invoiceId: { type: Schema.Types.ObjectId },
                invoiceNumber: { type: String },
                academy: { type: String },
                at: { type: Date },
                /** What it was before it was voided, for moving back. */
                fromStatus: { type: String },
              },
              { _id: false },
            ),
            default: undefined,
          },
          /** Each payment taken at the close, with its own method and receipt —
              adding up to declaredPaidMinor. Absent before the CRMs sent them
              one by one. Recorded against the invoice on approval. */
          declaredPayments: {
            type: [
              new Schema(
                {
                  method: { type: String, enum: [...PAYMENT_METHODS], required: true },
                  amountMinor: { type: Number, required: true, min: 1 },
                  paidOn: { type: String, default: "" },
                  receipt: {
                    type: new Schema(
                      { name: String, url: String, key: String, size: Number, mimeType: String },
                      { _id: false },
                    ),
                    default: undefined,
                  },
                  /** The payment as the client made it, when not in the invoice's
                      currency — the CRM converted it; amountMinor is the result.
                      rate: invoice currency per one unit of `currency`. */
                  original: {
                    type: new Schema(
                      {
                        currency: { type: String, required: true },
                        amountMinor: { type: Number, required: true, min: 1 },
                        rate: { type: Number, required: true, min: 0 },
                      },
                      { _id: false },
                    ),
                    default: undefined,
                  },
                },
                { _id: false },
              ),
            ],
            default: undefined,
          },
          /** What the approval did with the declared payments: recorded them,
              or left them for accounts, and why. */
          declaredPaymentsOnApproval: {
            type: new Schema(
              { state: { type: String, enum: ["recorded", "skipped"] }, reason: String, at: Date },
              { _id: false },
            ),
            default: undefined,
          },
          /** The sales CRM that sold it, as that CRM said ("delta", "remote",
              "draw"). Absent before the CRMs said; read through enrolmentCrm,
              which falls back on the source. */
          crm: { type: String, enum: [...ENROLMENT_CRMS] },
          /** The academy it was sold for ("dubai" / "bangalore"), as the close
              said or as intake worked it out from the CRM. Fixed per close.
              Absent on enrolments typed here and on those from before 2026-10-10;
              read through enrolmentAcademy. */
          academy: { type: String, enum: [...ACADEMIES] },
          /** The CRM team the lead was in at the close, by name (2026-11-30). Absent before CRMs said it. */
          team: String,
        },
        { _id: false },
      ),
      required: false,
    },
    // Whether this may go out, and who said so. On the invoice rather than
    // inside the enrolment: the thing being approved is the invoice, and a
    // plain one raised by somebody who only sees their own records needs the
    // same check as an enrolment does.
    approval: {
      state: {
        type: String,
        enum: ["not_required", "pending", "approved", "returned"],
        required: true,
        default: "not_required",
      },
      byId: { type: Schema.Types.ObjectId, ref: "User" },
      byName: { type: String },
      at: { type: Date },
      returnedReason: { type: String },
      submittedAt: { type: Date },
    },
    attachments: { type: [invoiceAttachmentSchema], default: [] },
    /**
     * Where this invoice came from, when it was not raised here.
     *
     * `externalId` is the calling system's own id and is unique per source, so
     * a retry after a timeout finds the invoice that already exists instead of
     * billing the client twice.
     */
    external: {
      source: { type: String },
      externalId: { type: String },
      flags: { type: [String], default: [] },
    },
    reference: { type: String, default: "" },
    status: {
      type: String,
      enum: ["draft", "sent", "viewed", "paid", "partial", "overdue", "void"],
      default: "draft",
    },
    issueDate: { type: Date, required: true },
    dueDate: { type: Date, required: true },
    currency: { type: String, default: "AED" },
    taxInclusive: { type: Boolean, default: false },
    lineItems: { type: [lineItemSchema], default: [] },
    subtotalMinor: { type: Number, default: 0 },
    discountTotalMinor: { type: Number, default: 0 },
    taxBreakdown: {
      type: [{ code: { type: String }, amountMinor: { type: Number } }],
      default: [],
      _id: false,
    },
    taxTotalMinor: { type: Number, default: 0 },
    // Stored, not derived at render: a total that disagrees with what the
    // client was asked to pay is a reconciliation problem, not a display one.
    roundOffMinor: { type: Number, default: 0 },
    totalMinor: { type: Number, default: 0 },
    /**
     * The total in the organization's own currency.
     *
     * Stored rather than worked out on demand: a report across mixed currencies
     * is then one sum, instead of every row having to be paired with the rate
     * that applied the day it was raised.
     */
    baseTotalMinor: { type: Number, default: 0 },
    amountPaidMinor: { type: Number, default: 0 },
    balanceMinor: { type: Number, default: 0 },
    notes: { type: String, default: "" },
    terms: { type: String, default: "" },
    tagIds: [{ type: Schema.Types.ObjectId, ref: "Tag" }],
    payments: { type: [paymentSubSchema], default: [] },
    /** A pro-forma, not a tax invoice: VAT charged payment by payment (payment-tax-invoice.ts, 2026-11-01). */
    proforma: { type: new Schema({ at: Date }, { _id: false }), default: undefined },
    /** Paid in full in another currency (rupees first, hence the name): the VAT was taken off the invoice
        (2026-11-13) — when, and what it had carried. */
    rupeesNoVat: {
      type: new Schema({ at: Date, taxMinor: Number, lineTaxes: { type: [Schema.Types.Mixed], default: undefined } }, { _id: false }),
      default: undefined,
    },
    /**
     * Cancelled after money was paid on it (customer-refund.service.ts, 2026-12-17). Its payments stay — the money did
     * come in; a credit note dated `cancelledOn` takes it out of income. `refundableMinor` is what was paid (owed back),
     * `unpaidMinor` what was still owed and no longer is (settled by the same credit note). `prev` is what the invoice
     * read before, put back if the cancellation is undone. `closed`: the academy kept the rest as a fee.
     */
    cancellation: {
      type: new Schema({
        cancelledOn: Date, reason: String, byId: Schema.Types.ObjectId, byName: String, at: Date,
        creditNoteId: Schema.Types.ObjectId, creditNoteNumber: String,
        refundableMinor: Number, unpaidMinor: Number,
        prev: { type: new Schema({ status: String, balanceMinor: Number, amountPaidMinor: Number }, { _id: false }) },
        closed: {
          type: new Schema({
            on: Date, reason: String, byId: Schema.Types.ObjectId, byName: String, at: Date,
            amountMinor: Number, feeNoteId: Schema.Types.ObjectId, feeNoteNumber: String,
            /** What the customer was told about the fee (uploaded as an expense's files are). */
            attachments: { type: [Schema.Types.Mixed], default: [] },
          }, { _id: false }),
          default: null,
        },
      }, { _id: false }),
      default: null,
    },
    /** On customer refund vouchers not rejected or voided — what a new one is checked against. */
    refundHeldMinor: { type: Number, default: 0 },
    /** Of those, paid (approved): what has gone back. */
    refundedMinor: { type: Number, default: 0 },
    /** Tax invoices of payments since deleted — cancelled, kept for the record. */
    cancelledTaxInvoices: {
      type: [new Schema({ number: String, amountMinor: Number, taxMinor: Number, paidOn: Date, cancelledAt: Date }, { _id: false })],
      default: undefined,
    },
    branding: { type: brandingSnapshotSchema, default: () => ({}) },
    progress: { type: progressSchema, default: null },
    recurring: { type: recurringSchema, default: null },
    sourceQuoteId: { type: Schema.Types.ObjectId, ref: "Quotation" },
    journalEntryId: { type: Schema.Types.ObjectId },
    locale: { type: String, default: "en" },
    exchangeRate: { type: Number, default: 1 },
    lastEmailId: { type: String, default: "" },
    /**
     * What became of the last attempt to email this invoice.
     *
     * `sentAt` records that somebody pressed Send, which is a decision. This
     * records whether the message actually left, which is an outcome — and
     * they are not the same thing. The email was fired off unawaited, so every
     * way it could fail was silent: no mail transport configured, the customer
     * having no address, the provider refusing it. The invoice said "Sent"
     * through all of them.
     */
    emailDelivery: {
      state: {
        type: String,
        enum: ["sent", "failed", "no_address", "not_configured", "opted_out"],
      },
      at: Date,
      /** The transport's own id, where it gave one. */
      messageId: String,
      /** Why it did not go, in the transport's words. */
      error: String,
    },
    sentAt: Date,
    viewedAt: Date,
  },
  { timestamps: true },
);

invoiceSchema.index({ organizationId: 1, invoiceNumber: 1 }, { unique: true });
invoiceSchema.index({ organizationId: 1, status: 1, dueDate: 1 });
invoiceSchema.index({ organizationId: 1, salespersonId: 1 });
invoiceSchema.index({ organizationId: 1, customerId: 1 });
// Partial, so the millions of invoices raised here — which carry no external id
// at all — are not forced to be unique on a field they do not have.
invoiceSchema.index(
  { organizationId: 1, "external.source": 1, "external.externalId": 1 },
  { unique: true, partialFilterExpression: { "external.externalId": { $type: "string" } } },
);

export type InvoiceDoc = InferSchemaType<typeof invoiceSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
};
export const Invoice = model("Invoice", invoiceSchema);
