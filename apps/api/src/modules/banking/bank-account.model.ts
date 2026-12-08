import { Schema, model, Types, type InferSchemaType } from "mongoose";

const bankAccountSchema = new Schema(
  {
    organizationId: { type: Types.ObjectId, required: true, index: true },
    accountName: { type: String, required: true, trim: true },
    accountNumber: { type: String, default: "" },
    bankName: { type: String, default: "" },
    // Printed on an invoice so a client can actually pay it. Which of these is
    // needed depends on where the account is held, so none is required.
    branch: { type: String, default: "" },
    ifsc:   { type: String, default: "" },
    swift:  { type: String, default: "" },
    iban:   { type: String, default: "" },
    accountType: {
      type: String,
      enum: ["current", "savings", "petty_cash", "internal", "psp"],
      required: true,
    },
    currency: { type: String, required: true },
    currentBalanceMinor: { type: Number, required: true, default: 0 },
    openingBalanceMinor: { type: Number, required: true, default: 0 },
    openingDate: { type: Date, required: true },
    isActive: { type: Boolean, default: true },
    lastReconciledAt: { type: Date },
    lastReconciledStatementBalanceMinor: { type: Number },
    notes: { type: String, default: "" },
    /**
     * Set balances (2026-12-08): on `countsFrom` (the start of that day) the account holds `balanceMinor`; lines dated
     * that day or later count on top, the ones before keep their own. `date` + `when` are what was typed ("end" of a
     * day is the start of the next). `bookMinor` — what the lines before add up to — is kept current by the recount.
     */
    balancePoints: {
      type: [
        new Schema({
          date: { type: String, required: true },
          when: { type: String, enum: ["start", "end"], default: "start" },
          countsFrom: { type: Date, required: true },
          balanceMinor: { type: Number, required: true },
          bookMinor: { type: Number, default: 0 },
          reason: { type: String, default: "" },
          byId: { type: Types.ObjectId },
          byName: { type: String, default: "" },
          at: { type: Date, default: Date.now },
        }),
      ],
      default: [],
    },
    /** A PSP account's (2026-11-06): what it charges, where it settles to, from when (shared pspSettingsSchema). */
    psp: {
      type: new Schema(
        {
          provider: { type: String, default: "" },
          // No fee rate here since 2026-11-14 — each settlement says its own charges. An account set up before
          // may still hold feePct / fixedFeeMinor in the database; nothing reads them.
          feeVatPct: { type: Number, default: 0 },
          settlementAccountId: { type: Types.ObjectId, required: true },
          settlementAccountName: { type: String, default: "" },
          settlementDays: { type: Number, default: 7 },
          startDate: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
  },
  { timestamps: true },
);

bankAccountSchema.index({ organizationId: 1, accountName: 1 });
bankAccountSchema.index({ organizationId: 1, accountType: 1 });
bankAccountSchema.index({ organizationId: 1, isActive: 1 });

export type BankAccountDoc = InferSchemaType<typeof bankAccountSchema> & { _id: Types.ObjectId };
export const BankAccount = model<BankAccountDoc>("BankAccount", bankAccountSchema);
