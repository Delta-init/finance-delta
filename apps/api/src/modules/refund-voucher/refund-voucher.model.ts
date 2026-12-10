import { Schema, model, Types, type InferSchemaType } from "mongoose";

/** A refund voucher (2026-12-10, refund-voucher.service.ts): money received back on a cancelled purchase. */
const refundAttachmentSchema = new Schema(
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

const refundVoucherSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    voucherNumber: { type: String, required: true },
    status: { type: String, enum: ["received", "voided"], default: "received" },
    expenseId: { type: Schema.Types.ObjectId, ref: "Expense", required: true },
    expenseNumber: { type: String, required: true },
    payerName: { type: String, required: true, trim: true },
    receivedOn: { type: Date, required: true },
    paymentMethod: { type: String, enum: ["bank_transfer", "cash", "cheque", "card", "online"], required: true },
    bankAccountId: { type: Schema.Types.ObjectId, ref: "BankAccount", required: true },
    bankAccountName: { type: String, default: "" },
    /** Its one line in the account, money in — made with it, gone when it is voided. */
    bankTransactionId: { type: Schema.Types.ObjectId, default: null },
    reference: { type: String, default: "" },
    currency: { type: String, required: true },
    amountMinor: { type: Number, required: true },
    attachments: { type: [refundAttachmentSchema], default: [] },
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

refundVoucherSchema.index({ organizationId: 1, voucherNumber: 1 }, { unique: true });
refundVoucherSchema.index({ organizationId: 1, receivedOn: -1 });
refundVoucherSchema.index({ organizationId: 1, expenseId: 1 });

export type RefundVoucherDoc = InferSchemaType<typeof refundVoucherSchema> & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date };
export const RefundVoucherModel = model("RefundVoucher", refundVoucherSchema);
