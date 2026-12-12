import { Schema, model, Types, type InferSchemaType } from "mongoose";
import { recordLateSchema } from "../late-entry/late-entry.model";

const transactionMatchSchema = new Schema(
  {
    // "payroll" belongs here for the same reason the others do: a payroll
    // transfer appears on the bank statement and has to be matchable against
    // the run that caused it, or every payroll month leaves an unexplained
    // debit in reconciliation.
    type: { type: String, enum: ["invoice", "bill", "expense", "payroll", "unidentified_receipt"], required: true },
    referenceId: { type: String, required: true },
    referenceNumber: { type: String, required: true },
    amountMinor: { type: Number, required: true },
  },
  { _id: false },
);

const bankTransactionSchema = new Schema(
  {
    organizationId: { type: Types.ObjectId, required: true, index: true },
    accountId: { type: Types.ObjectId, required: true, ref: "BankAccount" },
    accountName: { type: String, required: true },
    currency: { type: String, required: true },
    date: { type: Date, required: true },
    description: { type: String, required: true },
    reference: { type: String, default: "" },
    amountMinor: { type: Number, required: true },
    type: { type: String, enum: ["credit", "debit"], required: true },
    runningBalanceMinor: { type: Number, required: true },
    source: { type: String, enum: ["manual", "import"], required: true, default: "manual" },
    /**
     * A line that was already here — imported from a statement, or typed — taken on by an expense matched to it (the
     * user, 2026-11-11: "Bank and expenses required matching only"). The expense keeps it in step, but never deletes
     * or rewords it: unpaid, voided or changed so it no longer fits, the expense lets it go (unmatched) instead.
     */
    adopted: { type: Boolean, default: false },
    importBatchId: { type: String },
    /**
     * The bank's own reference for this transaction, where the statement
     * carries one (Federal Bank prints it as "Tran ID").
     *
     * A far better identity than date-plus-amount-plus-description: it is
     * unique per transaction, so two genuinely separate payments of the same
     * amount on the same day stop being indistinguishable.
     */
    externalId: { type: String },
    status: {
      type: String,
      enum: ["unmatched", "matched", "excluded", "duplicate"],
      default: "unmatched",
    },
    matches: { type: [transactionMatchSchema], default: [] },
    isReconciled: { type: Boolean, default: false },
    reconciledSessionId: { type: String },
    /**
     * The day the bank's statement shows it (the user, 2026-10-23) — written when the reconciliation that ticks it
     * is completed, its own date unless the person reconciling gave another. Its expense carries it too.
     */
    statementDate: { type: Date, default: null },
    /**
     * The receipt behind the entry.
     *
     * A tin runs on paper: a voucher, a till slip, a photo of a signed chit.
     * `key` is where the file lives in object storage, needed to delete it when
     * the attachment is removed — without it the row goes and the file stays.
     */
    attachments: {
      type: [
        new Schema(
          {
            name: { type: String, required: true },
            url: { type: String, required: true },
            key: { type: String },
            size: { type: Number },
            mimeType: { type: String },
            uploadedAt: { type: Date, default: Date.now },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    notes: { type: String, default: "" },
    /** Typed in with an old date: waiting for a manager, or what one decided (late-entry.service.ts, 2026-10-21). */
    lateEntry: { type: recordLateSchema, default: null },
    /**
     * What money paid out was for (2026-10-22): an expense category and subcategory, by slug, with their names as
     * they were. A line an expense made carries none — it is that expense's.
     */
    category: { type: String, default: null },
    categoryName: { type: String, default: "" },
    subcategory: { type: String, default: null },
    subcategoryName: { type: String, default: "" },
    /**
     * One side of a transfer between the organization's own accounts (2026-10-22, transfer.service.ts): the pair
     * share `id`; each names the other line and what moved there (another currency's figure, between currencies).
     */
    transfer: {
      type: new Schema(
        {
          id: { type: Types.ObjectId, required: true },
          otherAccountId: { type: Types.ObjectId, required: true },
          otherAccountName: { type: String, required: true },
          otherTransactionId: { type: Types.ObjectId, required: true },
          otherAmountMinor: { type: Number, required: true },
          otherCurrency: { type: String, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    /**
     * Settled by a PSP settlement (2026-11-06, psp-settlement): a payment's money-in line in a PSP account, or one of
     * the lines the settlement made (its transfer, its fee) — none of them changes but by deleting the settlement.
     */
    settlement: {
      type: new Schema({ id: { type: Types.ObjectId, required: true }, number: { type: String, required: true } }, { _id: false }),
      default: null,
    },
  },
  { timestamps: true },
);

bankTransactionSchema.index({ organizationId: 1, accountId: 1, date: -1 });
bankTransactionSchema.index({ organizationId: 1, accountId: 1, status: 1 });
bankTransactionSchema.index({ organizationId: 1, accountId: 1, isReconciled: 1 });
bankTransactionSchema.index({ organizationId: 1, importBatchId: 1 });
bankTransactionSchema.index({ organizationId: 1, "transfer.id": 1 }, { partialFilterExpression: { "transfer.id": { $exists: true } } });
// Enforced rather than merely checked: two imports racing each other would
// both pass a read-then-write test and both insert. Partial, because only
// imported rows carry a bank reference and nulls must not collide.
bankTransactionSchema.index(
  { organizationId: 1, accountId: 1, externalId: 1 },
  { unique: true, partialFilterExpression: { externalId: { $type: "string" } } },
);

export type BankTransactionDoc = InferSchemaType<typeof bankTransactionSchema> & {
  _id: Types.ObjectId;
};
export const BankTransaction = model<BankTransactionDoc>(
  "BankTransaction",
  bankTransactionSchema,
);
