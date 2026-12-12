import { Schema, model, Types, type InferSchemaType } from "mongoose";

/*
 * A payment voucher (the user, 2026-12-10): one payment out of a Banking account that settles one or more approved
 * expenses, each in full or in part. Three purchases approved one by one and paid to the shop in a single transfer
 * are one voucher and one line in the account — one thing to reconcile, not three.
 *
 * It is never edited. Voided (with a reason), its expenses owe again and its line leaves the account; the voucher
 * stays, with who voided it and why.
 */

const voucherLineSchema = new Schema(
  {
    expenseId: { type: Schema.Types.ObjectId, ref: "Expense", required: true },
    /** As they were when the voucher was made — what it prints, whatever the expense says later. */
    expenseNumber: { type: String, required: true },
    description: { type: String, default: "" },
    categoryName: { type: String, default: "" },
    expenseTotalMinor: { type: Number, required: true },
    /** What this voucher paid on it. */
    amountMinor: { type: Number, required: true },
    /** What it still owed once this voucher was made. */
    leftMinor: { type: Number, default: 0 },
    /** An approved purchase that was waiting for payment (a draft): voided with nothing else paid on it, it waits again. */
    wasAwaiting: { type: Boolean, default: false },
    /**
     * Paid already on its own line and joined into this transfer (the user, 2026-12-12: "put several paid ones under
     * one bank transfer"): how it had been paid. Its own line left the account; voided, it is paid so again.
     */
    joined: {
      type: new Schema({
        paidOn: { type: Date, required: true },
        paymentMethod: { type: String, default: "" },
        bankAccountId: { type: Schema.Types.ObjectId, default: null },
        accountName: { type: String, default: "" },
        reference: { type: String, default: "" },
        statementDate: { type: Date, default: null },
      }, { _id: false }),
      default: undefined,
    },
  },
  { _id: false },
);

const voucherAttachmentSchema = new Schema(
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

const paymentVoucherSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    voucherNumber: { type: String, required: true },
    status: { type: String, enum: ["paid", "voided"], default: "paid" },
    /** Who was paid: a vendor's name, or the shop's as typed. */
    payeeName: { type: String, required: true, trim: true },
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", default: null },
    paidOn: { type: Date, required: true },
    paymentMethod: { type: String, enum: ["bank_transfer", "cash", "cheque", "card", "online"], required: true },
    /** The Banking account it was paid from, its one money-out line there, or why there is none. */
    bankAccountId: { type: Schema.Types.ObjectId, ref: "BankAccount", required: true },
    bankAccountName: { type: String, default: "" },
    bankTransactionId: { type: Schema.Types.ObjectId, default: null },
    bankNote: { type: String, default: "" },
    reference: { type: String, default: "" },
    currency: { type: String, required: true },
    totalMinor: { type: Number, required: true },
    lines: { type: [voucherLineSchema], default: [] },
    attachments: { type: [voucherAttachmentSchema], default: [] },
    notes: { type: String, default: "" },
    voidedAt: { type: Date, default: null },
    voidedById: { type: Schema.Types.ObjectId, ref: "User", default: null },
    voidedByName: { type: String, default: "" },
    voidReason: { type: String, default: "" },
    createdById: { type: Schema.Types.ObjectId, ref: "User", required: true },
    createdByName: { type: String, default: "" },
  },
  { timestamps: true },
);

paymentVoucherSchema.index({ organizationId: 1, voucherNumber: 1 }, { unique: true });
paymentVoucherSchema.index({ organizationId: 1, paidOn: -1 });
paymentVoucherSchema.index({ organizationId: 1, "lines.expenseId": 1 });
// Finding the voucher behind a line in Banking.
paymentVoucherSchema.index({ bankTransactionId: 1 }, { sparse: true });

export type PaymentVoucherDoc = InferSchemaType<typeof paymentVoucherSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
};
export const PaymentVoucherModel = model("PaymentVoucher", paymentVoucherSchema);
