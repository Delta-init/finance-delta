import { Schema, model, Types, type InferSchemaType } from "mongoose";

/**
 * One month's payroll, imported from HRMS and paid from here.
 *
 * Not a Bill. Payroll is not a vendor invoice, and forcing it through the bill
 * module would mean inventing a "Payroll" vendor that then pollutes every
 * vendor report, ageing and statement. It borrows the bill module's *shapes* —
 * embedded payments, amountPaid/balance, a partially_paid status — so that
 * banking and reconciliation behave the same way, without borrowing its
 * meaning.
 *
 * Every amount is in integer minor units, like the rest of this codebase.
 * HRMS speaks in two-decimal floats, so the conversion happens once, at import,
 * and is checked: the sum of the lines must equal the total to the fils, or the
 * import is refused rather than absorbing a rounding drift into somebody's pay.
 */

const lineItemSchema = new Schema(
  { label: { type: String, required: true }, amountMinor: { type: Number, required: true } },
  { _id: false },
);

/**
 * True unless the line is on a manual run (2026-11-11). A manual run's people are typed or imported in finance and need
 * not have an employee code; on a run from HRMS the code stays required, exactly as before.
 */
function onHrmsRun(this: unknown): boolean {
  const owner = (this as { ownerDocument?: () => { source?: string } | null }).ownerDocument?.();
  return owner?.source !== "manual";
}

const payrollLineSchema = new Schema(
  {
    // Provenance, so a line can always be traced back to the payslip it came
    // from even after HRMS has moved on. A manual run's line has no payslip in
    // HRMS: both hold "manual:<the line's id>" — unique, and never an HRMS id.
    hrmsPayslipId: { type: String, required: true },
    hrmsEmployeeId: { type: String, required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", default: null },

    // Required on a run from HRMS (as before); optional on a manual run's line.
    employeeCode: {
      type: String,
      default: "",
      validate: {
        validator(this: unknown, v: unknown) { return !onHrmsRun.call(this) || (typeof v === "string" && v.length > 0); },
        message: "Path `employeeCode` is required.",
      },
    },
    name: { type: String, required: true },
    designation: { type: String, default: "" },
    /**
     * What this person is paid in.
     *
     * Held per line because a month can mix them — the run's own currency is
     * the batch heading, not a promise that everybody shares it. Absent on
     * lines imported before this existed, where the run's currency is meant.
     */
    currency: { type: String },
    departmentId: { type: Schema.Types.ObjectId, ref: "Department", default: null },
    departmentName: { type: String, default: "" },

    earnings: { type: [lineItemSchema], default: [] },
    deductions: { type: [lineItemSchema], default: [] },
    grossMinor: { type: Number, required: true },
    deductionsMinor: { type: Number, required: true },
    /** Net as HRMS calculated it. Never edited here — it is their number. */
    netFromHrmsMinor: { type: Number, required: true },

    /** Signed total of this run's own additions and deductions. Phase 3 fills it. */
    adjustmentsMinor: { type: Number, default: 0 },
    /** netFromHrms + adjustments. What this person is actually owed. */
    payableMinor: { type: Number, required: true },

    amountPaidMinor: { type: Number, default: 0 },

    bank: {
      iban: { type: String, default: "" },
      accountNumber: { type: String, default: "" },
      bankName: { type: String, default: "" },
      nameInBank: { type: String, default: "" },
      /** An Indian bank's branch code, on a manual run's line (2026-11-11). Absent on lines from HRMS. */
      ifsc: { type: String },
    },
    /** False when there is nowhere to send the money. Set at import from HRMS. */
    payable: { type: Boolean, default: true },

    status: {
      type: String,
      enum: ["pending", "on_hold", "partially_paid", "paid"],
      default: "pending",
    },
    holdReason: { type: String, default: "" },
  },
  { _id: true },
);

/**
 * An accounts-side addition or deduction on one person's pay.
 *
 * `externalId` is generated here and is what makes the write-back to HRMS
 * idempotent: a retry after a timeout updates the row it created last time
 * rather than paying somebody twice.
 *
 * `recoveredMinor` is not decoration. HRMS only recovers what a month can
 * afford, so a deduction of 2,000 against a take-home of 1,400 recovers 1,400
 * and carries 600 to next month. Storing what was asked for without storing
 * what happened would have accounts booking a recovery that did not occur.
 */
const payrollAdjustmentSchema = new Schema(
  {
    externalId: { type: String, required: true },
    hrmsEmployeeId: { type: String, required: true },
    lineId: { type: Schema.Types.ObjectId, required: true },

    kind: { type: String, enum: ["addition", "deduction"], required: true },
    source: { type: String, enum: ["commission", "crm_commission", "cs_commission", "mentor_commission", "crm_slab", "manual"], required: true },
    label: { type: String, required: true },
    amountMinor: { type: Number, required: true },
    notes: { type: String, default: "" },

    /** The commission records this addition pays off, if it came from them. */
    commissionRecordIds: { type: [Schema.Types.ObjectId], default: [] },
    /** The sales CRMs' approved commission this addition pays (2026-11-01: commission through payroll). */
    crmPayoutIds: { type: [Schema.Types.ObjectId], default: [] },
    /** The CS Portal's approved commission this addition pays (2026-11-03), like the CRMs'. */
    csPayoutIds: { type: [Schema.Types.ObjectId], default: [] },
    /** The sales CRM whose salary slab a "crm_slab" item puts this person on (2026-11-01). */
    crm: { type: String, default: "" },

    /** What HRMS actually took. Equal to amountMinor for an addition. */
    recoveredMinor: { type: Number, default: 0 },
    /** Still owed after this month; only ever non-zero for a deduction. */
    outstandingMinor: { type: Number, default: 0 },

    syncedAt: { type: Date, default: null },
    createdById: { type: Schema.Types.ObjectId, ref: "User" },
    createdByName: { type: String, default: "" },
    /** Added once the run was approved (the user, 2026-11-04: "edit this payroll after the approve also"). */
    afterApproval: { type: Boolean, default: false },
    /**
     * A "crm_slab" item's working (2026-12-04): the contract, how much of it the payslip paid when the item was worked
     * out, and the slab — so a payslip HR changes afterwards can be told from the one the item was worked out on.
     * Absent on items from before, whose working is only in their label and notes (slab.ts basisFromWords).
     */
    slabBasis: {
      type: new Schema(
        { monthlyMinor: { type: Number, required: true }, paidMinor: { type: Number, required: true }, slabMinor: { type: Number, required: true } },
        { _id: false },
      ),
      default: undefined,
    },
  },
  { _id: true, timestamps: { createdAt: true, updatedAt: false } },
);

/**
 * Somebody whose salary slab items no longer match their payslip (2026-12-04): HR changed the payslip after the slab
 * was worked out. Worked out again each time finance reads the payslips from HRMS; only the ones out of step are kept.
 */
const slabCheckSchema = new Schema(
  {
    lineId: { type: Schema.Types.ObjectId, required: true },
    /** The slab item's label, for the correction's. */
    label: { type: String, required: true },
    crm: { type: String, default: "" },
    slabMinor: { type: Number, required: true },
    monthlyMinor: { type: Number, required: true },
    /** What the payslip paid of the contract when the slab was worked out; null when an old item doesn't say. */
    paidThenMinor: { type: Number, default: null },
    paidNowMinor: { type: Number, required: true },
    /** What their slab items come to now, signed; what they should; the difference. */
    onRunMinor: { type: Number, required: true },
    shouldBeMinor: { type: Number, required: true },
    gapMinor: { type: Number, required: true },
    checkedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

/**
 * One transfer out, and which people it settled.
 *
 * Allocated per line rather than stored as a lump, because a payroll is
 * normally one bulk debit covering many salaries and occasionally a single
 * transfer for one person. Both are the same shape here: a payment with a list
 * of who it paid and how much of each.
 */
const payrollPaymentSchema = new Schema(
  {
    /** Ours, and what makes telling HRMS about it safe to retry. */
    paymentId: { type: String, required: true },
    method: { type: String, enum: ["bank_transfer", "cash", "cheque", "card", "online"], required: true },
    paidOn: { type: Date, required: true },
    reference: { type: String, default: "" },

    bankAccountId: { type: Schema.Types.ObjectId, ref: "BankAccount", default: null },
    bankAccountName: { type: String, default: "" },
    bankTransactionId: { type: Schema.Types.ObjectId, ref: "BankTransaction", default: null },

    /**
     * Its bank account's currency, which is the currency of every person it
     * paid: an account pays out in one currency, so a month with salaries in two
     * is paid in two payments. Absent on payments recorded before 2026-10-30,
     * which were in the run's currency.
     */
    currency: { type: String },

    amountMinor: { type: Number, required: true },
    /** The bank's charges on the transfer (2026-12-11) — a Bank Charges expense paid with it. */
    chargesMinor: { type: Number, default: 0 },
    allocations: {
      type: [
        new Schema(
          { lineId: { type: Schema.Types.ObjectId, required: true }, amountMinor: { type: Number, required: true } },
          { _id: false },
        ),
      ],
      default: [],
    },
    /**
     * The people this payment finished paying: HRMS marks their payslips paid with it, and their commission is
     * settled by it. A person paid in parts (2026-11-03) is finished by the payment that pays the last of it.
     * Absent on payments from before, each of which paid everybody in it in full: all its allocations.
     */
    finishedLineIds: { type: [Schema.Types.ObjectId], default: undefined },

    /**
     * Whether HRMS has been told. False means the money moved but the payslips
     * still say issued — the one state this system must never hide, because
     * nothing else would ever notice it.
     */
    syncedToHrms: { type: Boolean, default: false },
    syncError: { type: String, default: "" },
    syncAttempts: { type: Number, default: 0 },
    lastSyncAttemptAt: { type: Date, default: null },

    /** The expense this payment posted, so payroll reaches the P&L. */
    expenseId: { type: Schema.Types.ObjectId, ref: "Expense", default: null },
    /** The Bank Charges expense carrying its charges (2026-12-11), when it has any. */
    chargeExpenseId: { type: Schema.Types.ObjectId, ref: "Expense", default: null },

    reversedAt: { type: Date, default: null },
    reversalReason: { type: String, default: "" },
    /** The credit that put the money back, kept rather than deleting the debit. */
    reversalTransactionId: { type: Schema.Types.ObjectId, ref: "BankTransaction", default: null },

    createdById: { type: Schema.Types.ObjectId, ref: "User" },
    createdByName: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const payrollRunSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },

    /**
     * Where the month came from (2026-11-11): "hrms" — imported from HR, as every run before this — or "manual",
     * entered or imported in finance by an organization whose payroll is not run through HRMS (manual.service.ts).
     * Nothing on a manual run ever reaches HRMS: every call to it checks this first (run-source.ts).
     */
    source: { type: String, enum: ["hrms", "manual"], default: "hrms" },

    // Which HRMS organization this month came from. Carried because several
    // may feed one book, and "March" alone would then be ambiguous.
    //
    // A manual run has no HRMS organization: it holds "manual:<currency>"
    // instead (run-source.ts, manualRunKey), never an HRMS id — so the unique
    // index below keeps one manual run per organization, month and currency
    // without a second index.
    hrmsOrgId: { type: String, required: true },
    hrmsOrgName: { type: String, default: "" },

    runNumber: { type: String, required: true },
    period: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
    currency: { type: String, default: "AED" },

    status: {
      type: String,
      enum: ["imported", "additions", "approved", "partially_paid", "paid", "returned", "voided"],
      default: "imported",
    },

    lines: { type: [payrollLineSchema], default: [] },
    adjustments: { type: [payrollAdjustmentSchema], default: [] },
    payments: { type: [payrollPaymentSchema], default: [] },
    /**
     * Payments taken off the books entirely (2026-11-04: deleting the expense a payroll payment posted) — what they
     * were, kept so the run says what happened and a payment number is never handed out twice.
     */
    slabChecks: { type: [slabCheckSchema], default: [] },
    deletedPayments: {
      type: [
        new Schema(
          {
            paymentId: { type: String, required: true },
            amountMinor: { type: Number, required: true },
            currency: { type: String, default: "" },
            paidOn: { type: Date, default: null },
            expenseNumber: { type: String, default: "" },
            reason: { type: String, default: "" },
            deletedAt: { type: Date, default: Date.now },
            deletedByName: { type: String, default: "" },
          },
          { _id: false },
        ),
      ],
      default: [],
    },

    // Totals as HRMS handed them over, kept apart from the running totals so a
    // later phase's additions never overwrite what was originally agreed.
    hrmsGrossMinor: { type: Number, default: 0 },
    hrmsDeductionsMinor: { type: Number, default: 0 },
    hrmsNetMinor: { type: Number, default: 0 },

    adjustmentsMinor: { type: Number, default: 0 },
    payableMinor: { type: Number, default: 0 },
    amountPaidMinor: { type: Number, default: 0 },
    balanceMinor: { type: Number, default: 0 },

    importedById: { type: Schema.Types.ObjectId, ref: "User" },
    importedByName: { type: String, default: "" },
    importedAt: { type: Date, default: Date.now },
    approvedById: { type: Schema.Types.ObjectId, ref: "User" },
    approvedAt: { type: Date },
    paidAt: { type: Date },
    returnedReason: { type: String, default: "" },

    notes: { type: String, default: "" },
  },
  { timestamps: true },
);

// One run per HRMS organization per period. Scoped by hrmsOrgId rather than by
// period alone, because two HRMS entities paying out of one book both have a
// March and neither should block the other.
payrollRunSchema.index({ organizationId: 1, hrmsOrgId: 1, period: 1 }, { unique: true });
payrollRunSchema.index({ organizationId: 1, runNumber: 1 }, { unique: true });
payrollRunSchema.index({ organizationId: 1, status: 1 });

export type PayrollRunDoc = InferSchemaType<typeof payrollRunSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
};
export const PayrollRun = model("PayrollRun", payrollRunSchema);
