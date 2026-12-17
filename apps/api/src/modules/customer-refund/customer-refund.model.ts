import { Schema, model, Types, type InferSchemaType } from "mongoose";

/** A customer refund voucher (2026-12-17, customer-refund.service.ts): money paid back on a cancelled invoice. */
const attachmentSchema = new Schema(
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

const bySchema = new Schema(
  { byId: { type: Schema.Types.ObjectId, ref: "User", default: null }, byName: { type: String, default: "" }, at: { type: Date }, reason: { type: String, default: "" } },
  { _id: false },
);

const customerRefundSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    voucherNumber: { type: String, required: true },
    status: { type: String, enum: ["pending", "paid", "rejected", "voided"], default: "pending" },
    invoiceId: { type: Schema.Types.ObjectId, ref: "Invoice", required: true },
    invoiceNumber: { type: String, required: true },
    customerName: { type: String, default: "" },
    payeeName: { type: String, required: true, trim: true },
    paidOn: { type: Date, required: true },
    paymentMethod: { type: String, enum: ["bank_transfer", "cash", "cheque", "card", "online"], required: true },
    bankAccountId: { type: Schema.Types.ObjectId, ref: "BankAccount", required: true },
    bankAccountName: { type: String, default: "" },
    /** Its one line in the account, money out — written when it is approved, gone when it is voided. */
    bankTransactionId: { type: Schema.Types.ObjectId, default: null },
    reference: { type: String, default: "" },
    currency: { type: String, required: true },
    amountMinor: { type: Number, required: true },
    attachments: { type: [attachmentSchema], default: [] },
    notes: { type: String, default: "" },
    requestedById: { type: Schema.Types.ObjectId, ref: "User", required: true },
    requestedByName: { type: String, default: "" },
    approved: { type: bySchema, default: null },
    rejected: { type: bySchema, default: null },
    voided: { type: bySchema, default: null },
  },
  { timestamps: true },
);

customerRefundSchema.index({ organizationId: 1, voucherNumber: 1 }, { unique: true });
customerRefundSchema.index({ organizationId: 1, paidOn: -1 });
customerRefundSchema.index({ organizationId: 1, invoiceId: 1 });
customerRefundSchema.index({ organizationId: 1, status: 1 });

export type CustomerRefundDoc = InferSchemaType<typeof customerRefundSchema> & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date };
export const CustomerRefundModel = model("CustomerRefund", customerRefundSchema);
