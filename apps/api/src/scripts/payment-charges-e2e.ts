/**
 * The bank's charges on a payment, inside the one expense (the user, 2026-12-11/12: "need to be one expense instead of
 * two"), against a scratch database through finance's services.
 *
 * What it proves:
 *   - Mark paid with charges: the same expense carries them — amount and total up by the charges, VAT on the rest only,
 *     one line in the account for the whole; no second expense;
 *   - editing changes the charges (its line follows), keeps them when the amount is changed, and clearing takes them off;
 *   - a VAT expense: VAT stays on what was bought; editing it shows the amount without the charges;
 *   - an approved purchase paid with charges: what it cost plus the charges;
 *   - a typed-in paid-now expense carries its charges at once;
 *   - payroll Record payment with charges: one line for the pay and the charges, one expense with both, nobody's pay
 *     changed; reversing puts the whole back;
 *   - charges added later to a recorded payroll payment — on the run, or from its expense's Edit — merge into its one
 *     line and expense; 0 takes them off; refused once reconciled or reversed;
 *   - reports read the charges as bank charges (payroll's as "Bank Charges – WPS"), totals unchanged;
 *   - at reconciliation a difference goes into the payment's own charges, one line, no second expense;
 *   - lines matched by hand: one statement line to several records, several to one; refused when they don't add up or
 *     when charges would count twice; taken apart again.
 *
 * Run through scripts/payment-charges-e2e.sh (throwaway mongod, no .env anywhere).
 */
import { PayrollRun } from "../modules/payroll/payroll-run.model";
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}

const { Organization } = await import("../modules/organization/organization.model");
const { Role } = await import("../modules/role/role.model");
const { User } = await import("../modules/user/user.model");
const { BankAccount } = await import("../modules/banking/bank-account.model");
const { BankTransaction } = await import("../modules/banking/bank-transaction.model");
const { Expense } = await import("../modules/expense/expense.model");
const ex = await import("../modules/expense/expense.service");
const payroll = await import("../modules/payroll/payroll.service");
const payments = await import("../modules/payroll/payment.service");
const manual = await import("../modules/payroll/manual.service");
const { hrmsClient } = await import("../lib/hrms-client");
const { createExpenseSchema, updateExpenseSchema, markExpensePaidSchema } = await import("@delta/shared");

// HRMS is never to be called: a manual month has nothing there.
const client = hrmsClient as unknown as Record<string, unknown>;
for (const name of Object.keys(client)) {
  if (typeof client[name] === "function" && name !== "isConfigured") client[name] = async () => { throw new Error(`HRMS must not be called (e2e): ${name}`); };
}

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const j = (v: unknown) => String(JSON.stringify(v)).slice(0, 500);
async function refused(p: Promise<unknown>, like: RegExp): Promise<string> {
  try { await p; return "not refused"; } catch (e) { const m = (e as Error).message; return like.test(m) ? "" : m; }
}

await mongoose.connect(uri);
if (mongoose.connection.host !== "127.0.0.1") { console.error("Refusing: not 127.0.0.1"); process.exit(1); }
await mongoose.connection.db!.dropDatabase();

try {
  const hq = await Organization.create({ name: "Delta HQ E2E", baseCurrency: "AED", lateEntryDays: 0, payrollMode: "manual" });
  const org = String(hq._id);
  const role = await Role.create({ organizationId: hq._id, key: "e2e-admin", name: "E2E Admin", permissions: ["*"] });
  const admin = await User.create({
    name: "E2E Accountant", email: `acct.${Date.now()}@e2e-charges.test`, passwordHash: "x",
    memberships: [{ organizationId: hq._id, roleId: role._id, status: "active" }],
  });
  const actor = { userId: String(admin._id) };
  const ALL = { all: true } as never;
  const account = (name: string) => BankAccount.create({
    organizationId: hq._id, accountName: name, accountType: "current", currency: "AED",
    currentBalanceMinor: 1_000_000_00, openingBalanceMinor: 1_000_000_00, openingDate: new Date("2026-01-01"),
  });
  const bank = await account("ADCB Current");
  const other = await account("ENBD Current");
  const D1 = "2026-12-05", D2 = "2026-12-07";
  const linesIn = (acc: { _id: unknown }) => BankTransaction.find({ organizationId: hq._id, accountId: acc._id }).sort({ _id: 1 }).lean<any[]>();
  const BC = async () => Expense.countDocuments({ organizationId: hq._id, expenseNumber: /-BC$/ });

  const make = async (description: string, amount: number, more: Record<string, unknown> = {}) =>
    ex.createExpense(org, actor.userId, createExpenseSchema.parse({
      category: "office_supplies", subcategory: "stationery", description, expenseDate: D1, amountMinor: amount, currency: "AED", paymentMethod: "bank_transfer", ...more,
    }));

  /* ── 1 ── */
  step("1. Mark paid with charges: one expense");
  const toner = await make("Printer toner", 1_000_00);
  const paid = await ex.markExpensePaid(org, toner.id, markExpensePaidSchema.parse({ paidOn: D1, bankAccountId: String(bank._id), reference: "FT-1", chargesMinor: 25_00 }));
  check("the same expense: 1,025 with 25 of charges", paid.totalMinor === 1_025_00 && paid.amountMinor === 1_025_00 && paid.chargesMinor === 25_00 && paid.category === "office_supplies", j(paid));
  let lines = await linesIn(bank);
  check("one line in the account for the whole: −1,025", lines.length === 1 && lines[0]!.amountMinor === -1_025_00, j(lines.map((l) => l.amountMinor)));
  check("no second expense", (await BC()) === 0 && (await Expense.countDocuments({ organizationId: hq._id })) === 1);

  /* ── 2 ── */
  step("2. Editing");
  let after = await ex.updateExpense(org, toner.id, updateExpenseSchema.parse({ chargesMinor: 40_00 }), ALL);
  lines = await linesIn(bank);
  check("charges changed to 40: 1,040, its line too", after.totalMinor === 1_040_00 && after.chargesMinor === 40_00 && lines.length === 1 && lines[0]!.amountMinor === -1_040_00, j(lines.map((l) => l.amountMinor)));
  after = await ex.updateExpense(org, toner.id, updateExpenseSchema.parse({ amountMinor: 1_200_00 }), ALL);
  check("the amount changed to 1,200: the charges stay on top — 1,240", after.totalMinor === 1_240_00 && after.chargesMinor === 40_00, j(after));
  after = await ex.updateExpense(org, toner.id, updateExpenseSchema.parse({ amountMinor: 1_200_00, chargesMinor: 40_00 }), ALL);
  check("saved again as the edit page sends it (amount without charges, charges apart): unchanged", after.totalMinor === 1_240_00 && after.chargesMinor === 40_00, j(after));
  after = await ex.updateExpense(org, toner.id, updateExpenseSchema.parse({ bankAccountId: String(other._id) }), ALL);
  check("paid from another account: the one line moves", (await linesIn(bank)).length === 0 && (await linesIn(other))[0]?.amountMinor === -1_240_00);
  after = await ex.updateExpense(org, toner.id, updateExpenseSchema.parse({ chargesMinor: 0 }), ALL);
  check("cleared: back to 1,200, no charges", after.totalMinor === 1_200_00 && !after.chargesMinor && (await linesIn(other))[0]?.amountMinor === -1_200_00, j(after));

  /* ── 3 ── */
  step("3. VAT stays on what was bought");
  const vat = await make("Laptop bag", 105_00, { taxPct: 5, taxInclusive: true });
  const vatPaid = await ex.markExpensePaid(org, vat.id, markExpensePaidSchema.parse({ paidOn: D1, bankAccountId: String(bank._id), reference: "FT-3", chargesMinor: 10_00 }));
  check("100 + 5 VAT + 10 charges = 115; VAT still 5", vatPaid.taxMinor === 5_00 && vatPaid.totalMinor === 115_00 && vatPaid.amountMinor === 110_00, j(vatPaid));
  const rate = await ex.updateExpense(org, vat.id, updateExpenseSchema.parse({ taxPct: 5 }), ALL);
  check("an edit of only the rate doesn't fold the charges into the VAT", rate.taxMinor === 5_00 && rate.totalMinor === 115_00, j(rate));

  /* ── 4 ── */
  step("4. Typed in as paid now, and an approved purchase");
  const courier = await make("Courier", 200_00, { bankAccountId: String(bank._id), paidOn: D1, chargesMinor: 10_00 });
  check("paid now with charges: 210 in one", courier.totalMinor === 210_00 && courier.chargesMinor === 10_00 && (await linesIn(bank)).some((l) => l.amountMinor === -210_00), j(courier));
  const po = await make("Chairs", 800_00, { requiresApproval: false });
  await Expense.updateOne({ _id: po.id }, { $set: { status: "draft", source: { kind: "hrms_procurement", key: "po-e2e", hrmsOrgId: "x", requestId: "po-e2e" }, attachments: [{ name: "r.pdf", url: "https://e2e.local/r.pdf" }] } });
  let poPaid;
  try {
    poPaid = await ex.recordProcurementPayment(org, po.id, { paidOn: D2, bankAccountId: String(bank._id), reference: "FT-4", amountMinor: 820_00, chargesMinor: 15_00 } as never, actor.userId);
  } catch (e) { poPaid = { error: (e as Error).message }; }
  check("an approved purchase: what it cost (820) plus charges (15) = 835", (poPaid as any).totalMinor === 835_00 && (poPaid as any).chargesMinor === 15_00, j(poPaid));
  check("still no second expense anywhere", (await BC()) === 0);

  /* ── 5 ── */
  step("5. Payroll Record payment with charges");
  const run = await manual.createManualRun(org, { period: "2026-11", lines: [{ name: "Employee One", grossMinor: 5_000_00 }, { name: "Employee Two", grossMinor: 4_000_00 }] }, actor);
  await payments.approveRun(org, run.id, actor);
  const before = (await linesIn(bank)).length;
  const p1 = await payments.payRun(org, run.id, { bankAccountId: String(bank._id), method: "bank_transfer", paidOn: D2, reference: "WPS-1", chargesMinor: 15_00 }, actor);
  lines = await linesIn(bank);
  const payLine = lines.find((l) => l.externalId === `payroll:${run.id}:${p1.paymentId}`);
  check("one line for the pay and the charges: −9,015", lines.length === before + 1 && payLine?.amountMinor === -9_015_00, j(payLine));
  const pe = await Expense.findById(p1.expenseId).lean<any>();
  check("one expense with both: 9,015, 15 of charges", pe?.totalMinor === 9_015_00 && pe?.chargesMinor === 15_00, j(pe));
  const view = await payroll.getRun(org, run.id);
  const vp = view.payments.find((p: any) => p.paymentId === p1.paymentId) as any;
  check("the run: the payment is the pay (9,000), its charges shown apart", vp?.amountMinor === 9_000_00 && vp?.chargesMinor === 15_00, j(vp));
  check("nobody's pay changed: each paid exactly theirs", view.lines.every((l: any) => l.amountPaidMinor === l.payableMinor), j(view.lines.map((l: any) => [l.amountPaidMinor, l.payableMinor])));
  check("no second expense", (await BC()) === 0);
  await payments.reversePayment(org, run.id, p1.paymentId, "Paid to the wrong account");
  const back = (await linesIn(bank)).find((l) => l.externalId === `payroll-reversal:${run.id}:${p1.paymentId}`);
  check("reversed: the whole 9,015 comes back", back?.amountMinor === 9_015_00, j(back));
  const p2 = await payments.payRun(org, run.id, { bankAccountId: String(bank._id), method: "cash", paidOn: D2 }, actor);
  const pe2 = await Expense.findById(p2.expenseId).lean<any>();
  check("no charges: as before", pe2?.totalMinor === 9_000_00 && !(pe2?.chargesMinor));

  /* ── 6 ── */
  step("6. Charges added to a payroll payment already recorded");
  const run2 = await manual.createManualRun(org, { period: "2026-10", lines: [{ name: "Employee Three", grossMinor: 3_000_00 }] }, actor);
  await payments.approveRun(org, run2.id, actor);
  const q = await payments.payRun(org, run2.id, { bankAccountId: String(bank._id), method: "bank_transfer", paidOn: D2, reference: "WPS-9" }, actor);
  const qLine = () => BankTransaction.findOne({ externalId: `payroll:${run2.id}:${q.paymentId}` }).lean<any>();
  const qExp = () => Expense.findById(q.expenseId).lean<any>();
  await payments.setPaymentCharges(org, { runId: run2.id, paymentId: q.paymentId }, 12_00);
  check("added on the run: its one line −3,012", (await qLine())?.amountMinor === -3_012_00, j(await qLine()));
  check("…its one expense 3,012 with 12 of charges", (await qExp())?.totalMinor === 3_012_00 && (await qExp())?.chargesMinor === 12_00);
  let v2 = await payroll.getRun(org, run2.id);
  check("…nobody's pay moved; the run shows the charges", v2.lines[0]!.amountPaidMinor === 3_000_00 && (v2.payments[0] as any).chargesMinor === 12_00 && v2.payments[0]!.amountMinor === 3_000_00);
  const balance = async () => (await BankAccount.findById(bank._id).lean<any>())?.currentBalanceMinor;
  const b1 = await balance();
  const edited = await ex.updateExpense(org, String(q.expenseId), updateExpenseSchema.parse({ amountMinor: 3_000_00, chargesMinor: 20_00, description: "November payroll" }), ALL);
  check("changed from the expense's Edit: 3,020, merged into the payment", edited.totalMinor === 3_020_00 && edited.chargesMinor === 20_00 && edited.description === "November payroll"
    && (await qLine())?.amountMinor === -3_020_00, j(edited));
  check("…and the account's balance follows (8 more out)", (await balance()) === b1 - 8_00, `${b1} → ${await balance()}`);
  v2 = await payroll.getRun(org, run2.id);
  check("…the run says 20", (v2.payments[0] as any).chargesMinor === 20_00);
  await payments.setPaymentCharges(org, { runId: run2.id, paymentId: q.paymentId }, 0);
  check("0 takes them off: back to 3,000", (await qLine())?.amountMinor === -3_000_00 && (await qExp())?.totalMinor === 3_000_00 && !(await qExp())?.chargesMinor);
  check("nothing else in Expense", (await BC()) === 0);
  await BankTransaction.updateOne({ externalId: `payroll:${run2.id}:${q.paymentId}` }, { $set: { isReconciled: true } });
  check("refused once its line is reconciled", !(await refused(payments.setPaymentCharges(org, { runId: run2.id, paymentId: q.paymentId }, 5_00), /reconciled/i)));
  await BankTransaction.updateOne({ externalId: `payroll:${run2.id}:${q.paymentId}` }, { $set: { isReconciled: false } });
  await payments.reversePayment(org, run2.id, q.paymentId, "Wrong account");
  check("refused on a reversed payment", !(await refused(payments.setPaymentCharges(org, { runId: run2.id, paymentId: q.paymentId }, 5_00), /reversed/i)));

  /* ── 7 ── */
  step("7. A reversal made by mistake, undone (undo-payroll-reversal.ts)");
  const { undoPayrollReversal } = await import("./undo-payroll-reversal");
  const { mkdtempSync } = await import("node:fs");
  const backupDir = mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/undo-rev-`);
  const run3 = await manual.createManualRun(org, { period: "2026-09", lines: [{ name: "Employee Four", grossMinor: 4_500_00 }, { name: "Employee Five", grossMinor: 1_000_00 }] }, actor);
  await payments.approveRun(org, run3.id, actor);
  const balBefore = await balance();
  const u = await payments.payRun(org, run3.id, { bankAccountId: String(bank._id), method: "bank_transfer", paidOn: D2, reference: "WPS-U", chargesMinor: 5_00 }, actor);
  const balPaid = await balance();
  await payments.reversePayment(org, run3.id, u.paymentId, "some mistake");
  check("reversed: balance back where it was", (await balance()) === balBefore);
  const runNo = (await PayrollRun.findById(run3.id).lean<any>())!.runNumber;
  const dry = await undoPayrollReversal({ run: runNo, payment: u.paymentId, write: false });
  const r3 = await PayrollRun.findById(run3.id).lean<any>();
  check("a dry run says what it would do and writes nothing", dry.ok && dry.lines.some((l) => /delete the reversal line/.test(l)) && !!r3.payments[0].reversedAt && (await balance()) === balBefore, j(dry.lines));
  await BankTransaction.updateOne({ externalId: `payroll-reversal:${run3.id}:${u.paymentId}` }, { $set: { isReconciled: true } });
  check("refused while its reversal line is reconciled", !(await undoPayrollReversal({ run: runNo, payment: u.paymentId, write: true, backupDir })).ok);
  await BankTransaction.updateOne({ externalId: `payroll-reversal:${run3.id}:${u.paymentId}` }, { $set: { isReconciled: false } });
  const done = await undoPayrollReversal({ run: runNo, payment: u.paymentId, write: true, backupDir });
  check("undone, with a backup", done.ok && !!done.backupFile, j(done));
  check("the reversal line is gone; its Out line stays", !(await BankTransaction.exists({ externalId: `payroll-reversal:${run3.id}:${u.paymentId}` }))
    && (await BankTransaction.findOne({ externalId: `payroll:${run3.id}:${u.paymentId}` }).lean<any>())?.amountMinor === -5_505_00);
  check("the balance is as when it was paid", (await balance()) === balPaid, `${balPaid} vs ${await balance()}`);
  const v3 = await payroll.getRun(org, run3.id);
  check("the payment stands; everybody paid again; run paid", !(v3.payments[0] as any).reversedAt && v3.lines.every((l: any) => l.amountPaidMinor === l.payableMinor) && v3.status === "paid", j({ s: v3.status, l: v3.lines.map((l: any) => [l.amountPaidMinor, l.status]) }));
  const ue = await Expense.findById(u.expenseId).lean<any>();
  check("its expense approved again, 5,505", ue?.status === "approved" && ue?.totalMinor === 5_505_00 && !ue?.rejectedReason, j(ue));
  check("a second undo is refused (not reversed)", !(await undoPayrollReversal({ run: runNo, payment: u.paymentId, write: true, backupDir })).ok);
  await payments.reversePayment(org, run3.id, u.paymentId, "real bounce");
  check("it can be reversed again afterwards", (await balance()) === balBefore && !!(await PayrollRun.findById(run3.id).lean<any>())!.payments[0].reversedAt);

  /* ── 8 ── A second organization, so its reports hold only what is made here. */
  step("8. Reports: the charges counted as bank charges (A)");
  const reports = await import("../modules/reports/reports.service");
  const hq2 = await Organization.create({ name: "Charges Reports E2E", baseCurrency: "AED", lateEntryDays: 0, payrollMode: "manual" });
  const org2 = String(hq2._id);
  await User.updateOne({ _id: admin._id }, { $push: { memberships: { organizationId: hq2._id, roleId: role._id, status: "active" } } });
  const bank2 = await BankAccount.create({
    organizationId: hq2._id, accountName: "Reports Bank", accountType: "current", currency: "AED",
    currentBalanceMinor: 500_000_00, openingBalanceMinor: 500_000_00, openingDate: new Date("2026-01-01"),
  });
  const B = String(bank2._id);
  const make2 = (description: string, amount: number, more: Record<string, unknown> = {}) =>
    ex.createExpense(org2, actor.userId, createExpenseSchema.parse({
      category: "office_supplies", subcategory: "stationery", description, expenseDate: "2026-12-02", amountMinor: amount, currency: "AED", paymentMethod: "bank_transfer", ...more,
    }));
  const paper = await make2("Paper", 1_000_00, { bankAccountId: B, paidOn: "2026-12-02", chargesMinor: 25_00 });
  const runR = await manual.createManualRun(org2, { period: "2026-12", lines: [{ name: "Employee R", grossMinor: 10_000_00 }] }, actor);
  await payments.approveRun(org2, runR.id, actor);
  const pr = await payments.payRun(org2, runR.id, { bankAccountId: B, method: "bank_transfer", paidOn: "2026-12-03", reference: "WPS-R", chargesMinor: 50_00 }, actor);
  const pl = await reports.profitLossPeriod(org2, "2026-12-01", "2026-12-31");
  const plLine = (key: string) => (pl as any).expenses.breakdown.find((l: any) => l.key === key)?.amountMinor ?? 0;
  check("P&L: office supplies 1,000, not 1,025", plLine("cat:office_supplies") === 1_000_00, j((pl as any).expenses.breakdown));
  check("P&L: Bank Fees & Charges 75 (25 + 50)", plLine("cat:bank_fees") === 75_00, j((pl as any).expenses.breakdown));
  check("P&L: expenses in all 11,075 — what left the account", (pl as any).expenses.total === 11_075_00, j((pl as any).expenses.total));
  const byCat = await reports.getExpenseByCategory(org2, "2026-12-01", "2026-12-31");
  const catRow = (like: RegExp) => (byCat as any).categories.filter((c: any) => like.test(c.category)).reduce((t: number, c: any) => t + c.totalMinor, 0);
  check("Expense by category: Bank Charges – WPS 50", catRow(/WPS/) === 50_00, j((byCat as any).categories));
  check("…Bank Charges 25", catRow(/Bank Charges$/) === 25_00, j((byCat as any).categories));
  check("…the grand total unchanged, 11,075", (byCat as any).grandTotalMinor === 11_075_00);
  const drill = await reports.profitLossLines(org2, "2026-12-01", "2026-12-31", "invoiced", "cat:bank_fees");
  check("P&L drill into Bank Fees: both charges, 75", drill.totalMinor === 75_00 && drill.rows.length === 2, j(drill.rows));
  check("still one expense each, one bank line each", (await Expense.countDocuments({ organizationId: hq2._id })) === 2
    && (await BankTransaction.countDocuments({ accountId: bank2._id })) === 2);

  /* ── 9 ── */
  step("9. Reconciliation: the difference into the payment (B)");
  const banking = await import("../modules/banking/banking.service");
  const st = await import("../modules/banking/statement-reconcile.service");
  const books = async () => BankTransaction.find({ accountId: bank2._id }).lean<any[]>();
  const lineOf = async (amount: number) => (await books()).find((l) => l.amountMinor === amount);
  const ink = await make2("Ink", 500_00, { bankAccountId: B, paidOn: "2026-12-04" });
  const runS = await manual.createManualRun(org2, { period: "2026-11", lines: [{ name: "Employee S", grossMinor: 3_000_00 }] }, actor);
  await payments.approveRun(org2, runS.id, actor);
  const ps = await payments.payRun(org2, runS.id, { bankAccountId: B, method: "bank_transfer", paidOn: "2026-12-05", reference: "WPS-S" }, actor);
  // C and D's lines.
  const chair = await make2("Chair", 700_00, { bankAccountId: B, paidOn: "2026-12-06" });
  const sepCharge = await ex.createExpense(org2, actor.userId, createExpenseSchema.parse({
    category: "bank_fees", subcategory: "bank_charges", description: "Transfer fee", expenseDate: "2026-12-06", amountMinor: 30_00, currency: "AED", paymentMethod: "bank_transfer", bankAccountId: B, paidOn: "2026-12-06",
  }));
  const desk = await make2("Desk", 1_000_00, { bankAccountId: B, paidOn: "2026-12-08" });
  const lamp = await make2("Lamp", 200_00, { bankAccountId: B, paidOn: "2026-12-09", chargesMinor: 5_00 });
  const lampFee = await ex.createExpense(org2, actor.userId, createExpenseSchema.parse({
    category: "bank_fees", subcategory: "bank_charges", description: "Lamp fee", expenseDate: "2026-12-09", amountMinor: 5_00, currency: "AED", paymentMethod: "bank_transfer", bankAccountId: B, paidOn: "2026-12-09",
  }));
  const bookTotal = (await books()).reduce((t, l) => t + l.amountMinor, 0);
  const sess = await banking.startReconciliation(org2, B, { statementDate: "2026-12-10", statementBalanceMinor: 500_000_00 + bookTotal - 10_00 - 20_00 + 5_00, periodFrom: "2026-12-01", periodTo: "2026-12-10", openingBalanceMinor: 500_000_00, notes: "" } as never);
  const stmt = [
    { date: "2026-12-02", description: "ADCB OUT 1", reference: "", amountMinor: -1_025_00, balanceMinor: null },
    { date: "2026-12-03", description: "ADCB OUT 2", reference: "WPS-R", amountMinor: -10_050_00, balanceMinor: null },
    { date: "2026-12-04", description: "Ink", reference: "", amountMinor: -510_00, balanceMinor: null },
    { date: "2026-12-05", description: "WPS salary", reference: "WPS-S", amountMinor: -3_020_00, balanceMinor: null },
    { date: "2026-12-06", description: "Furniture combined debit", reference: "", amountMinor: -730_00, balanceMinor: null },
    { date: "2026-12-08", description: "split part one", reference: "", amountMinor: -400_00, balanceMinor: null },
    { date: "2026-12-08", description: "split part two", reference: "", amountMinor: -600_00, balanceMinor: null },
    { date: "2026-12-09", description: "Lamp shop", reference: "", amountMinor: -205_00, balanceMinor: null },
  ];
  let r = await st.checkStatement(org2, B, sess.id, { lines: stmt, fileName: "statement.csv" } as never);
  const at = (i: number) => r.check.lines.find((l) => l.index === i)!;
  check("the payments recorded with charges match one-to-one at once", at(0).status === "matched" && at(1).status === "matched", j([at(0), at(1)]));
  check("ink and payroll S differ by 10 and 20", at(2).status === "amount_differs" && at(2).differenceMinor === -10_00 && at(3).status === "amount_differs" && at(3).differenceMinor === -20_00, j([at(2), at(3)]));
  const expensesBefore = await Expense.countDocuments({ organizationId: hq2._id });
  r = await st.recordStatementDifference(org2, B, sess.id, 2, actor.userId);
  const inkNow = await Expense.findById(ink.id).lean<any>();
  check("ink: the 10 put on its own charges — 510, one line", inkNow?.totalMinor === 510_00 && inkNow?.chargesMinor === 10_00 && !!(await lineOf(-510_00)) && at(2).status === "matched", j(inkNow));
  r = await st.recordStatementDifference(org2, B, sess.id, 3, actor.userId);
  const sRun = await PayrollRun.findById(runS.id).lean<any>();
  check("payroll S: the 20 on its payment — its line 3,020, its expense 3,020", sRun.payments[0].chargesMinor === 20_00 && !!(await lineOf(-3_020_00))
    && (await Expense.findById(ps.expenseId).lean<any>())?.totalMinor === 3_020_00 && at(3).status === "matched", j(sRun.payments[0]));
  check("…and no second expense made", (await Expense.countDocuments({ organizationId: hq2._id })) === expensesBefore);

  step("10. Matching by hand (C, D)");
  const chairLine = String((await Expense.findById(chair.id).lean<any>()).bankTransactionId);
  const feeLine = String((await Expense.findById(sepCharge.id).lean<any>()).bankTransactionId);
  const deskLine = String((await Expense.findById(desk.id).lean<any>()).bankTransactionId);
  const lampLine = String((await Expense.findById(lamp.id).lean<any>()).bankTransactionId);
  const lampFeeLine = String((await Expense.findById(lampFee.id).lean<any>()).bankTransactionId);
  check("refused when they don't add up", !(await refused(st.matchStatementGroup(org2, B, sess.id, { indexes: [4], bookLineIds: [chairLine] }), /don't add up.*off by/)));
  r = await st.matchStatementGroup(org2, B, sess.id, { indexes: [4], bookLineIds: [chairLine, feeLine] });
  check("one statement line against two records (chair + its fee 730)", at(4).status === "matched" && at(4).bookLines.length === 2 && !!at(4).groupIndexes, j(at(4)));
  r = await st.matchStatementGroup(org2, B, sess.id, { indexes: [5, 6], bookLineIds: [deskLine] });
  check("two statement lines against one record (desk 1,000 split 400 + 600)", at(5).status === "matched" && at(6).status === "matched" && j(at(5).groupIndexes) === "[5,6]", j([at(5), at(6)]));
  check("refused: a fee expense beside a payment already carrying its charges",
    !(await refused(st.matchStatementGroup(org2, B, sess.id, { indexes: [7], bookLineIds: [lampLine, lampFeeLine] }), /already carries its bank charges/)));
  await ex.updateExpense(org2, lamp.id, updateExpenseSchema.parse({ chargesMinor: 0 }), ALL);
  const lampLineNow = String((await Expense.findById(lamp.id).lean<any>()).bankTransactionId);
  r = await st.matchStatementGroup(org2, B, sess.id, { indexes: [7], bookLineIds: [lampLineNow, lampFeeLine] });
  check("…once the lamp's own charges are cleared it matches (200 + 5 fee)", at(7).status === "matched", j(at(7)));
  check("every line matched, nothing left over", r.check.summary.matched === stmt.length && r.check.notOnStatement.length === 0, j(r.check.summary));
  check("the reconciliation's difference is nil", r.session.differenceMinor === 0, j(r.session.differenceMinor));
  r = await st.unmatchStatementGroup(org2, B, sess.id, 6);
  check("taken apart: the split lines are open again", at(5).status !== "matched" && at(6).status !== "matched", j([at(5).status, at(6).status]));
  r = await st.checkStatement(org2, B, sess.id, {} as never);
  check("checked again: the other hand matches stay", at(4).status === "matched" && at(7).status === "matched");
} catch (err) {
  failures++;
  console.error(err);
} finally {
  console.log(`\n${checks - failures}/${checks} checks passed${failures ? `, ${failures} failed` : ""}`);
  await mongoose.disconnect();
  process.exit(failures ? 1 : 0);
}
