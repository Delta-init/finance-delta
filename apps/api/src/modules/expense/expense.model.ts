import { Schema, model, Types, type InferSchemaType } from "mongoose";
import { recordLateSchema } from "../late-entry/late-entry.model";

const expenseMileageSchema = new Schema(
  {
    distanceKm: { type: Number, required: true },
    ratePerKmMinor: { type: Number, required: true },
    totalMinor: { type: Number, required: true },
  },
  { _id: false },
);

const expenseRecurrenceSchema = new Schema(
  {
    frequency: {
      type: String,
      enum: ["weekly", "monthly", "quarterly", "yearly"],
      required: true,
    },
    nextDate: { type: Date, required: true },
    endDate: { type: Date },
    isActive: { type: Boolean, default: true },
  },
  { _id: false },
);

const expenseAttachmentSchema = new Schema(
  {
    name: { type: String, required: true },
    url: { type: String, required: true },
    /**
     * Where it lives in object storage.
     *
     * Needed to delete the object when the attachment is removed — without it
     * the row goes and the file stays, and nothing afterwards knows it is
     * there. Absent on rows that predate this.
     */
    key: { type: String },
    size: { type: Number },
    mimeType: { type: String },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

/**
 * Where an expense came from, when it was not typed in here.
 *
 * Set on a purchase request from HRMS approved on the Procurement page. `key`
 * names the request and the round it is on — one finance rejects can be
 * revised and sent back, and that is a new decision — and is unique, so a
 * retry or a second approver finds the expense a first attempt made rather
 * than making another. `deliveredAt` is when HRMS took the answer: without
 * it, the expense exists and HR has not been told yet.
 */
const expenseSourceSchema = new Schema(
  {
    // "import": a row of the old books, brought in by scripts/expense-import.ts (2026-10-21) — key "import:<batch>:<row>".
    // "bill": a bill's own expense (bill-expense.ts, 2026-10-23) — key "bill:<bill id>"; it follows the bill.
    // "payroll": a payroll payment's (payroll/posting.service.ts, 2026-11-05) — key "payroll:<run id>:<payment id>"; paid
    // when that payment is, in its account through the payment's own bank line, and changed only through the payment.
    // "payment_charge": the bank's charges on a payment (2026-12-11) — key "expense:<expense id>" or
    // "payroll:<run id>:<payment id>"; paid with that payment from its account, changed only through it.
    // "psp_settlement": a PSP settlement's fee (psp-settlement, 2026-11-06) — key "psp:<settlement id>"; it goes with it.
    kind: { type: String, enum: ["hrms_procurement", "hrms_advance", "hrms_one_time", "hrms_reimbursement", "import", "bill", "payroll", "psp_settlement", "cancellation", "cancellation_charge", "payment_charge"], required: true },
    key: { type: String, required: true },
    hrmsOrgId: { type: String, required: function (this: { kind?: string }) { return String(this.kind ?? "").startsWith("hrms_"); } },
    requestId: { type: String, required: function (this: { kind?: string }) { return String(this.kind ?? "").startsWith("hrms_"); } },
    billId: { type: Schema.Types.ObjectId, ref: "Bill" },
    billNumber: { type: String },
    round: { type: Number, default: 0 },
    deliveredAt: { type: Date },
  },
  { _id: false },
);

/** One payment voucher's payment on it (2026-12-10) — how, when and from where, as the voucher has them. */
const expenseVoucherPaymentSchema = new Schema(
  {
    voucherId: { type: Schema.Types.ObjectId, ref: "PaymentVoucher", required: true },
    voucherNumber: { type: String, required: true },
    amountMinor: { type: Number, required: true },
    paidOn: { type: Date, required: true },
    paymentMethod: { type: String, default: "" },
    bankAccountId: { type: Schema.Types.ObjectId, default: null },
    accountName: { type: String, default: "" },
    bankTransactionId: { type: Schema.Types.ObjectId, default: null },
    reference: { type: String, default: "" },
  },
  { _id: false },
);

/** A paid purchase's cancellation (2026-12-10): when, why, by whom, its reversal, and what the vendor owes back. */
const expenseCancellationSchema = new Schema(
  {
    cancelledOn: { type: Date, required: true },
    reason: { type: String, required: true },
    byId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    byName: { type: String, default: "" },
    at: { type: Date, default: Date.now },
    reversalId: { type: Schema.Types.ObjectId, ref: "Expense", default: null },
    reversalNumber: { type: String, default: "" },
    refundableMinor: { type: Number, required: true },
    /** Cancelled while only part paid: what was never paid, no longer owed to the vendor. Its `paidOn` was set by the cancellation. */
    unpaidMinor: { type: Number, default: 0 },
    /**
     * Closed with what the vendor kept (2026-12-10): a charge expense (source "cancellation_charge", "<number>-D") books
     * what was still owed back on that day, and nothing more is owed. Null while the money is still expected.
     */
    closed: {
      type: new Schema(
        {
          on: { type: Date, required: true },
          reason: { type: String, required: true },
          byId: { type: Schema.Types.ObjectId, ref: "User", default: null },
          byName: { type: String, default: "" },
          at: { type: Date, default: Date.now },
          chargeId: { type: Schema.Types.ObjectId, ref: "Expense", default: null },
          chargeNumber: { type: String, default: "" },
          amountMinor: { type: Number, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
  },
  { _id: false },
);

/** One refund voucher's money back on it (2026-12-10). */
const expenseRefundSchema = new Schema(
  {
    voucherId: { type: Schema.Types.ObjectId, ref: "RefundVoucher", required: true },
    voucherNumber: { type: String, required: true },
    amountMinor: { type: Number, required: true },
    receivedOn: { type: Date, required: true },
    paymentMethod: { type: String, default: "" },
    accountName: { type: String, default: "" },
    reference: { type: String, default: "" },
  },
  { _id: false },
);

const expenseSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: "Organization",
      required: true,
      index: true,
    },
    expenseNumber: { type: String, required: true },
    // Slug of a managed expense category (see expense-category module).
    category: { type: String, required: true },
    // Denormalized display name, kept in sync on category rename.
    categoryName: { type: String, default: "" },
    // One of the category's subcategories (2026-10-21), by slug, with its name kept in sync on rename.
    subcategory: { type: String, default: null },
    subcategoryName: { type: String, default: "" },
    // The category it had before the taxonomy (expense-taxonomy-migrate.ts), kept to file pending ones by.
    legacyCategory: { type: new Schema({ slug: String, name: String }, { _id: false }), default: undefined },
    description: { type: String, required: true },
    expenseDate: { type: Date, required: true },
    amountMinor: { type: Number, required: true, default: 0 },
    taxPct: { type: Number, default: 0 },
    taxMinor: { type: Number, default: 0 },
    totalMinor: { type: Number, default: 0 },
    currency: { type: String, default: "AED" },
    // How the claimed figure was read, kept so editing shows it back the way it
    // was typed rather than silently switching to the other reading.
    taxInclusive: { type: Boolean, default: false },
    paymentAccount: { type: String, default: "" },
    /** The Banking account it is paid from (2026-10-16), its money-out line there once paid, or why it stays out. */
    bankAccountId: { type: Schema.Types.ObjectId, default: null },
    bankTransactionId: { type: Schema.Types.ObjectId, default: null },
    bankNote: { type: String, default: "" },
    /**
     * The day the bank's statement shows it (the user, 2026-10-23) — written when its bank line is reconciled
     * (banking.service.ts writeStatementDates), or typed in by hand on the expense (2026-10-26,
     * setExpenseStatementDate); never from the expense form. Cleared when its line is replaced.
     */
    statementDate: { type: Date, default: null },
    /** Typed in late: waiting for a manager, or what one decided (late-entry.service.ts). */
    lateEntry: { type: recordLateSchema, default: null },
    paymentMethod: {
      type: String,
      enum: ["bank_transfer", "cash", "cheque", "card", "online"],
    },
    reference: { type: String, default: "" },
    /** The bank's charges on its payment (2026-12-11) — carried by a Bank Charges expense (source "payment_charge"). */
    chargesMinor: { type: Number, default: 0 },
    paymentChargeId: { type: Schema.Types.ObjectId, ref: "Expense", default: null },
    // A bill's expense from before bills kept who typed them in has nobody (2026-10-23).
    submittedById: { type: Schema.Types.ObjectId, ref: "User", required: function (this: { source?: { kind?: string } }) { return this.source?.kind !== "bill"; } },
    submittedByName: { type: String, required: true },
    status: {
      type: String,
      enum: ["draft", "submitted", "approved", "rejected", "voided"],
      default: "draft",
    },
    /**
     * When the claim should be settled by, and when it was.
     *
     * Two facts, not three: "overdue" is a fact about today rather than about
     * the expense, so storing it would be wrong by the next morning. It is
     * derived from these on read.
     */
    dueDate: { type: Date },
    paidOn: { type: Date },
    /**
     * Paid on payment vouchers (2026-12-10, payment-voucher.service.ts): each voucher's payment on it, and their sum.
     * Paid less than its total it is "part paid" — `paidOn` stays empty until a voucher pays the rest, and is then
     * that voucher's day. Such an expense never has a line of its own in Banking: a voucher has one line for all it
     * pays, and `bankTransactionId` names the line of the voucher that paid the last of it.
     */
    paidMinor: { type: Number, default: 0 },
    voucherPayments: { type: [expenseVoucherPaymentSchema], default: [] },
    /**
     * Cancelled after it was paid (2026-12-10, refund-voucher.service.ts). The expense itself stands — its payment
     * and its line in Banking did happen; a reversal expense (source "cancellation", the same amounts minus, on the
     * day it was cancelled) takes it out of spending, and `refunds` is the money that came back on refund vouchers.
     */
    cancellation: { type: expenseCancellationSchema, default: null },
    refundedMinor: { type: Number, default: 0 },
    refunds: { type: [expenseRefundSchema], default: [] },
    approvedById: { type: Schema.Types.ObjectId, ref: "User" },
    approvedByName: { type: String },
    approvedAt: { type: Date },
    rejectedReason: { type: String },
    isRecurring: { type: Boolean, default: false },
    recurrence: { type: expenseRecurrenceSchema },
    parentExpenseId: { type: Schema.Types.ObjectId, ref: "Expense" },
    mileage: { type: expenseMileageSchema },
    attachments: { type: [expenseAttachmentSchema], default: [] },
    projectName: { type: String, default: "" },
    departmentId: { type: Schema.Types.ObjectId, ref: "Department" },
    /** The salesperson it is for (2026-10-21), and their name as it was then. */
    salespersonId: { type: Schema.Types.ObjectId, ref: "User" },
    salespersonName: { type: String },
    /**
     * The free-text cost centre this replaced.
     *
     * Kept for the claims that already carry one. It was a different spelling
     * of the same department on every claim, which is why nothing could ever be
     * grouped on it — but that is not a reason to throw away what was typed.
     */
    costCentre: { type: String, default: "" },
    notes: { type: String, default: "" },
    source: { type: expenseSourceSchema },
    /**
     * The spreadsheet import it came in by (2026-11-11, bulk-import/expense-import.service.ts), so a batch can be found
     * again; absent when typed. Not a `source` — it is typed in all the same, just many at once ("import" there is the
     * old books).
     */
    importBatchId: { type: String, default: undefined },
  },
  { timestamps: true },
);

expenseSchema.index({ organizationId: 1, expenseNumber: 1 }, { unique: true });
expenseSchema.index({ organizationId: 1, expenseDate: 1, status: 1 });
expenseSchema.index({ organizationId: 1, submittedById: 1 });
expenseSchema.index({ organizationId: 1, category: 1, subcategory: 1 });
expenseSchema.index({ organizationId: 1, salespersonId: 1, expenseDate: 1 });
// Listing the unpaid and the overdue, which is what the payment filter asks for.
expenseSchema.index({ organizationId: 1, paidOn: 1, dueDate: 1 });
// One expense per purchase request and round, however many times it is approved.
expenseSchema.index({ "source.key": 1 }, { unique: true, partialFilterExpression: { "source.key": { $exists: true } } });

export type ExpenseDoc = InferSchemaType<typeof expenseSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
};
export const Expense = model("Expense", expenseSchema);
