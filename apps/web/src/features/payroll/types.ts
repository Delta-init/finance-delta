export type RunStatus =
  | "imported" | "additions" | "approved" | "partially_paid" | "paid" | "returned" | "voided";

export type LineStatus = "pending" | "on_hold" | "partially_paid" | "paid";

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  imported: "Imported",
  additions: "Adding",
  approved: "Approved",
  partially_paid: "Partly paid",
  paid: "Paid",
  returned: "Sent back",
  voided: "Voided",
};

/** One currency's share of a month: its people and what they are paid, never mixed with another's. */
export interface CurrencyNet {
  currency: string;
  employeeCount: number;
  netMinor: number;
}

export interface AvailableBatch {
  hrmsOrgId: string;
  hrmsOrgName: string;
  period: string;
  status: string;
  currency: string;
  /** Everybody on the month, whatever they are paid in. */
  employeeCount: number;
  /** Adds every currency together on an HRMS from before 2026-10-30. Show `byCurrency`. */
  netTotal: number;
  /** The month's net per currency. Absent from an older API; empty when it could not be worked out. */
  byCurrency?: CurrencyNet[];
  imported: boolean;
  /** The state of the run that owns this month, when there is one. */
  runStatus?: string | null;
  runNumber: string | null;
}

export interface ImportPreview {
  period: string;
  hrmsOrgId: string;
  hrmsOrgName: string;
  currency: string;
  canImport: boolean;
  blockers: string[];
  warnings: string[];
  /** Every payslip added together: an amount of money only when everybody shares a currency. */
  totals: { employeeCount: number; grossMinor: number; deductionsMinor: number; netMinor: number };
  /** The month per currency, the batch's own first. Absent from an older API. */
  byCurrency?: Array<CurrencyNet & { grossMinor: number; deductionsMinor: number }>;
  /** On the payroll but not yet mapped in finance — a sync fixes these. */
  unmapped: Array<{ hrmsEmployeeId: string; employeeCode: string; name: string }>;
  /** Payslips whose employee was deleted in HRMS — a sync cannot fix these. */
  orphaned: Array<{ hrmsEmployeeId: string; employeeCode: string; name: string }>;
  unpayable: Array<{ employeeCode: string; name: string }>;
  alreadyImported: { runNumber: string; status: string } | null;
}

export interface ImportResult {
  id: string;
  runNumber: string;
  period: string;
  currency: string;
  employeeCount: number;
  netMinor: number;
  /** One amount per currency: "AED 344,824.88 + INR 627,633.33". */
  netFormatted: string;
  byCurrency?: CurrencyNet[];
  warnings: string[];
}

export interface RunSummary {
  id: string;
  runNumber: string;
  period: string;
  /** "manual": a month entered in finance (2026-11-11). Absent from an older API: from HRMS. */
  source?: RunSource;
  hrmsOrgName: string;
  currency: string;
  status: RunStatus;
  payableMinor: number;
  amountPaidMinor: number;
  balanceMinor: number;
  /** The figures above per currency. More than one row means those add unlike things. Absent from an older API. */
  byCurrency?: RunCurrencyTotals[];
  importedAt: string | null;
  importedByName: string;
}

export interface RunLine {
  id: string;
  hrmsEmployeeId: string;
  employeeId: string | null;
  employeeCode: string;
  name: string;
  designation: string;
  departmentName: string;
  /** What this person is paid in. Need not match the run's own currency. */
  currency: string;
  earnings: Array<{ label: string; amountMinor: number }>;
  deductions: Array<{ label: string; amountMinor: number }>;
  grossMinor: number;
  deductionsMinor: number;
  netFromHrmsMinor: number;
  adjustmentsMinor: number;
  payableMinor: number;
  amountPaidMinor: number;
  status: LineStatus;
  holdReason: string;
  payable: boolean;
  /** Inactive in finance now — has left (resigned or terminated). Older APIs don't send it. */
  left?: boolean;
  /** `ifsc`: on a manual month's line (2026-11-11). */
  bank: { iban: string; accountNumber: string; bankName: string; nameInBank: string; ifsc?: string | null };
}

export interface RunDetail {
  id: string;
  runNumber: string;
  period: string;
  /**
   * "manual": entered in finance (2026-11-11) — its people are added, changed and removed on the run before approval,
   * and nothing about it goes to HRMS. Absent from an older API: from HRMS.
   */
  source?: RunSource;
  hrmsOrgId: string;
  hrmsOrgName: string;
  currency: string;
  status: RunStatus;
  totals: {
    employeeCount: number;
    hrmsGrossMinor: number;
    hrmsDeductionsMinor: number;
    hrmsNetMinor: number;
    adjustmentsMinor: number;
    payableMinor: number;
    amountPaidMinor: number;
    balanceMinor: number;
    heldCount: number;
  };
  /**
   * The totals split by what each person is paid in.
   *
   * One entry means the run is single-currency and `totals` above is a real
   * figure. More than one means `totals` adds unlike things together, and the
   * page shows this instead.
   */
  byCurrency: RunCurrencyTotals[];
  lines: RunLine[];
  adjustments: RunAdjustment[];
  /**
   * Salary slab items no longer matching the payslip as HR has it now (2026-12-04), as last worked out on a refresh.
   * Absent from an older API.
   */
  slabChecks?: SlabCheck[];
  payments: RunPayment[];
  importedAt: string | null;
  importedByName: string;
  notes: string;
  /** The API pays a person in parts, an amount in each payment (2026-11-03). Absent from an older one. */
  payInParts?: boolean;
}

export interface RunCurrencyTotals {
  currency: string;
  employeeCount: number;
  grossMinor: number;
  deductionsMinor: number;
  payableMinor: number;
  amountPaidMinor: number;
  /** Payable less paid. Absent from an older API. */
  balanceMinor?: number;
}

/** One person whose salary slab was worked out on a payslip HR has since changed (2026-12-04). */
export interface SlabCheck {
  lineId: string;
  name: string;
  employeeCode: string;
  currency: string;
  label: string;
  slabMinor: number;
  monthlyMinor: number;
  /** What the payslip paid of the contract when the slab was worked out; null if it can't be read. */
  paidThenMinor: number | null;
  paidNowMinor: number;
  /** Their slab items together now (a deduction counts against). */
  onRunMinor: number;
  shouldBeMinor: number;
  /** What Correct slab adds (or, below nought, takes off). */
  gapMinor: number;
  /** Set when correcting would take them below what they have been paid: take it off next month's payroll. */
  heldMinor: number;
  checkedAt: string | null;
}

export interface RunAdjustment {
  externalId: string;
  hrmsEmployeeId: string;
  lineId: string;
  /** The person's currency: it lands on their payslip. Absent from an older API. */
  currency?: string;
  kind: "addition" | "deduction";
  /**
   * "crm_commission": a sales CRM's approved commission, paid through payroll; "crm_slab": the difference that puts a
   * salesperson on their CRM salary slab (both 2026-11-01).
   */
  source: "commission" | "crm_commission" | "cs_commission" | "mentor_commission" | "crm_slab" | "manual";
  label: string;
  amountMinor: number;
  notes: string;
  /** What HRMS actually took. Below `amountMinor` when the month could not afford it. */
  recoveredMinor: number;
  outstandingMinor: number;
  syncedAt: string | null;
  createdByName: string;
  /** Added once the run was approved (2026-11-04). Absent from an older API. */
  afterApproval?: boolean;
  createdAt?: string | null;
}

export interface AdjustmentResult {
  runId: string;
  adjustmentsMinor: number;
  payableMinor: number;
  /**
   * Plain-language surprises. Adding money can change deductions, because a
   * bonus can make a loan instalment affordable that the month was carrying —
   * so these say what actually happened rather than what was asked for.
   */
  notes: string[];
}

export interface CommissionPullResult extends Partial<AdjustmentResult> {
  pulled: number;
  message: string;
}

export interface RunPayment {
  paymentId: string;
  method: string;
  paidOn: string;
  reference: string;
  bankAccountName: string;
  /** Its account's, which is everybody it paid. Absent from an older API: the run's. */
  currency?: string;
  amountMinor: number;
  /** The bank's charges on it (2026-12-11), and the Bank Charges expense carrying them. */
  chargesMinor?: number;
  chargeExpenseId?: string | null;
  payslipCount: number;
  /** Of them, how many it paid in full — the others it paid part of. Absent from an older API: all of them. */
  finishedCount?: number;
  /** False means the money moved but HRMS still shows the payslips as issued. */
  syncedToHrms: boolean;
  syncError: string;
  reversedAt: string | null;
  reversalReason: string;
  createdByName: string;
}

export interface PayResult {
  paymentId: string;
  runNumber: string;
  status: RunStatus;
  paidCount: number;
  /** Of them, how many are paid in full now. Absent from an older API. */
  finishedCount?: number;
  amountMinor: number;
  currency?: string;
  amountFormatted: string;
  bankTransactionId: string;
  commissionsSettled: number;
  heldCount: number;
  synced: boolean;
  warning: string | null;
}

export interface Reconciliation {
  unsyncedPayments: Array<{
    runId: string; runNumber: string; period: string; paymentId: string;
    amountMinor: number; currency: string; paidOn: string; error: string; attempts: number;
  }>;
  heldPeople: Array<{
    runId: string; runNumber: string; period: string; currency: string;
    name: string; employeeCode: string; reason: string; payableMinor: number;
  }>;
  unfinished: Array<{
    runId: string; runNumber: string; period: string; currency: string;
    status: string; outstandingMinor: number; peopleLeft: number;
    /** What is still owed per currency; `outstandingMinor` adds them. Absent from an older API. */
    outstandingByCurrency?: Array<{ currency: string; outstandingMinor: number }>;
  }>;
  total: number;
}

// ── People: earned vs cost ───────────────────────────────────────────────────

/**
 * `totalCostMinor` is payroll paid plus expenses. Commission is *inside*
 * payrollPaidMinor, never added to it — it reaches people as an addition on a
 * payroll run, so counting it separately would double every commission payment.
 */
export interface PersonRow {
  /** The payroll employee's id — or `login-<userId>` for someone on invoices who is not on the payroll. */
  employeeId: string;
  /** False for someone named on invoices with no payroll record (2026-10-27). Absent from an older API: on it. */
  onPayroll?: boolean;
  employeeCode: string;
  name: string;
  designation: string;
  departmentId: string | null;
  departmentName: string;
  userId: string | null;
  status: "active" | "inactive";
  invoiceCount: number;
  invoicedMinor: number;
  payrollPaidMinor: number;
  expensesMinor: number;
  totalCostMinor: number;
  commissionInPayrollMinor: number;
  commissionOutstandingMinor: number;
}

export interface PeopleReportTotals {
  people: number;
  invoiceCount: number;
  invoicedMinor: number;
  payrollPaidMinor: number;
  expensesMinor: number;
  totalCostMinor: number;
  commissionInPayrollMinor: number;
  commissionOutstandingMinor: number;
}

export interface PeopleReport {
  rows: PersonRow[];
  totals: PeopleReportTotals;
  currency: string;
}

export interface DepartmentSummary {
  departmentId: string | null;
  name: string;
  headcount: number;
  invoicedMinor: number;
  payrollPaidMinor: number;
  expensesMinor: number;
  totalCostMinor: number;
  commissionInPayrollMinor: number;
}

export interface DepartmentReport {
  departments: DepartmentSummary[];
  currency: string;
}

export interface PersonDetail {
  person: {
    employeeId: string; employeeCode: string; name: string; email: string;
    designation: string; departmentId: string | null; departmentName: string;
    status: string; hasLogin: boolean; onPayroll?: boolean;
  };
  summary: PersonRow | null;
  payslips: Array<{
    runId: string; runNumber: string; period: string; status: string; currency: string;
    grossMinor: number; deductionsMinor: number; payableMinor: number;
    amountPaidMinor: number; commissionMinor: number;
  }>;
  invoices: Array<{
    id: string; invoiceNumber: string; customerName: string;
    issueDate: string; totalMinor: number; status: string; currency: string;
  }>;
  expenses: Array<{
    id: string; expenseNumber: string; description: string; categoryName: string;
    expenseDate: string; totalMinor: number; status: string; currency: string;
    /** "for": entered for them (2026-10-21); "own": their own claim. Absent from an older API. */
    how?: "for" | "own"; enteredBy?: string;
  }>;
  commissions: Array<{
    id: string; invoiceNumber: string; commissionMinor: number;
    status: string; calculatedAt: string | null; paidAt: string | null;
  }>;
}

/** A person's ledger (2026-11-05): every invoice they raised, payroll month, expense and payment, one list. */
export type LedgerKind = "invoice" | "payroll" | "expense" | "advance" | "one_time";
export interface LedgerFact { label: string; text?: string; minor?: number; currency?: string }
export interface LedgerRow {
  id: string;
  kind: LedgerKind;
  date: string;
  reference: string;
  title: string;
  subtitle: string;
  currency: string;
  /** Brought in: an invoice's total. */
  inMinor: number;
  /** Paid to them or spent on them. */
  outMinor: number;
  /** In the totals: a payroll month nothing of which is paid yet is shown, not counted. */
  counted: boolean;
  status: string;
  href: string | null;
  facts: LedgerFact[];
  sections: Array<{ title: string; items: LedgerFact[] }>;
}
export interface PersonLedger {
  rows: LedgerRow[];
  meta: { page: number; pageSize: number; total: number; pageCount: number };
  totals: Array<{ currency: string; inMinor: number; outMinor: number }>;
  counts: Record<LedgerKind, number>;
  /** One kind had more than the server reads at once: the oldest of it are left out. */
  capped: boolean;
}

// ── Manual payroll (2026-11-11) ──────────────────────────────────────────────

/** A run's status as shown: a month entered in finance and not yet approved is "Open", not "Imported". */
export function runStatusLabel(status: RunStatus, source?: RunSource): string {
  return source === "manual" && status === "imported" ? "Open" : RUN_STATUS_LABELS[status];
}

/** Where a run came from: HR, or typed / imported in finance. */
export type RunSource = "hrms" | "manual";

/** Where this organization's months come from, and the currency a new one starts in. */
export interface PayrollSetup {
  mode: "hrms" | "manual";
  baseCurrency: string;
}

/** A row the API left out, and why. */
export interface ManualRowProblem {
  rowNo: number;
  name: string;
  problems: string[];
}

export interface ManualRunCreated {
  id: string;
  runNumber: string;
  period: string;
  currency: string;
  created: number;
  problems: ManualRowProblem[];
  byCurrency: RunCurrencyTotals[];
}

export interface ManualLinesResult {
  runId: string;
  runNumber: string;
  employeeCount: number;
  byCurrency: RunCurrencyTotals[];
  created?: number;
  problems?: ManualRowProblem[];
  message: string;
}
