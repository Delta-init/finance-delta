import { Schema, model, Types, type InferSchemaType } from "mongoose";

/*
 * An unidentified receipt (the user, 2026-12-12): money in a bank account whose sender or purpose is not known yet,
 * held as a current liability (never revenue) so its bank line is reconciled at once. Invoice payments recorded later
 * are allocated from it: each takes the receipt's line instead of one of its own, so the money is counted once.
 *
 * Its line: one it took on (a statement line imported, or typed — `lineMadeHere` false) or one it made itself.
 */

const allocationSchema = new Schema(
  {
    invoiceId: { type: Schema.Types.ObjectId, ref: "Invoice", required: true },
    invoiceNumber: { type: String, default: "" },
    paymentId: { type: Schema.Types.ObjectId, required: true },
    customerName: { type: String, default: "" },
    /** What landed, in the receipt's currency. */
    amountMinor: { type: Number, required: true },
    /** The payment's account before it was allocated — given back when it is taken back. */
    previousAccountId: { type: Schema.Types.ObjectId, default: null },
    allocatedAt: { type: Date, default: Date.now },
    allocatedById: { type: Schema.Types.ObjectId, default: null },
    allocatedByName: { type: String, default: "" },
    reversedAt: { type: Date, default: null },
    reversedByName: { type: String, default: "" },
    reversedReason: { type: String, default: "" },
  },
  { _id: true },
);

const attachmentSchema = new Schema(
  { name: { type: String, required: true }, url: { type: String, required: true }, key: String, size: Number, mimeType: String, uploadedAt: { type: Date, default: Date.now } },
  { _id: false },
);

const unidentifiedReceiptSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    receiptNumber: { type: String, required: true },
    status: { type: String, enum: ["open", "part_allocated", "allocated", "returned", "voided"], default: "open" },
    receivedOn: { type: Date, required: true },
    bankAccountId: { type: Schema.Types.ObjectId, ref: "BankAccount", required: true },
    accountName: { type: String, default: "" },
    currency: { type: String, required: true },
    amountMinor: { type: Number, required: true },
    bankTransactionId: { type: Schema.Types.ObjectId, default: null },
    lineMadeHere: { type: Boolean, default: false },
    reference: { type: String, default: "" },
    pspReference: { type: String, default: "" },
    description: { type: String, default: "" },
    notes: { type: String, default: "" },
    departmentId: { type: Schema.Types.ObjectId, ref: "Department", default: null },
    departmentName: { type: String, default: "" },
    assignedToId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    assignedToName: { type: String, default: "" },
    customerId: { type: Schema.Types.ObjectId, ref: "Customer", default: null },
    customerName: { type: String, default: "" },
    allocations: { type: [allocationSchema], default: [] },
    attachments: { type: [attachmentSchema], default: [] },
    /** Sent back: the money-out line that took what was open. */
    returned: {
      type: new Schema({
        on: Date, amountMinor: Number, reference: String, reason: String, byName: String,
        bankTransactionId: { type: Schema.Types.ObjectId, default: null },
      }, { _id: false }),
      default: undefined,
    },
    voidedAt: { type: Date, default: null },
    voidedByName: { type: String, default: "" },
    voidReason: { type: String, default: "" },
    createdById: { type: Schema.Types.ObjectId, ref: "User", required: true },
    createdByName: { type: String, default: "" },
  },
  { timestamps: true },
);

unidentifiedReceiptSchema.index({ organizationId: 1, receiptNumber: 1 }, { unique: true });
unidentifiedReceiptSchema.index({ organizationId: 1, status: 1, receivedOn: -1 });
unidentifiedReceiptSchema.index({ bankTransactionId: 1 }, { sparse: true });
unidentifiedReceiptSchema.index({ organizationId: 1, "allocations.paymentId": 1 });

export type UnidentifiedReceiptDoc = InferSchemaType<typeof unidentifiedReceiptSchema> & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date };

export const UnidentifiedReceiptModel = model("UnidentifiedReceipt", unidentifiedReceiptSchema);
