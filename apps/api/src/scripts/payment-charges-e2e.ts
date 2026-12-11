/**
 * The bank's charges on a payment (the user, 2026-12-11: "option in expense … optional, so we can mark charges — when
 * we edit, and at payroll record payment"), against a scratch database through finance's services.
 *
 * What it proves:
 *   - Mark paid with charges: a Bank Charges expense (Bank fees → Bank charges), approved and paid that day from the
 *     same account, numbered after the expense; the account has two lines going out; each names the other;
 *   - editing a paid expense changes its charges, moves them with its account, and clearing them removes them;
 *   - the charges follow the payment: marked unpaid, voided or deleted, they go with their line;
 *   - a charge expense is its payment's: not edited, voided, marked unpaid or deleted by itself;
 *   - once its line is reconciled against a statement, changing the charges is refused (nothing saved);
 *   - an expense typed in as paid now carries its charges at once; with none, nothing is made;
 *   - payroll Record payment with charges: their own expense and line beside the payment's; the run shows them;
 *     reversing the payment takes them off, and so does deleting it.
 *
 * Run through scripts/payment-charges-e2e.sh (throwaway mongod, no .env anywhere).
 */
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
  const charge = (expenseNumber: string) => Expense.findOne({ organizationId: hq._id, expenseNumber: `${expenseNumber}-BC` }).lean<any>();

  const make = async (description: string, amount: number, more: Record<string, unknown> = {}) =>
    ex.createExpense(org, actor.userId, createExpenseSchema.parse({
      category: "office_supplies", subcategory: "stationery", description, expenseDate: D1, amountMinor: amount, currency: "AED", paymentMethod: "bank_transfer", ...more,
    }));

  /* ── 1 ── */
  step("1. Mark paid with charges");
  const rent = await make("Printer toner", 500_00);
  const paid = await ex.markExpensePaid(org, rent.id, markExpensePaidSchema.parse({ paidOn: D1, bankAccountId: String(bank._id), reference: "FT-1", chargesMinor: 25_00 }));
  let c = await charge(rent.expenseNumber);
  check("a Bank Charges expense, numbered after it", !!c && c.category === "bank_fees" && c.subcategory === "bank_charges" && c.totalMinor === 25_00, j(c));
  check("approved, paid that day, from the same account, its reference", !!c && c.status === "approved" && c.paidOn?.toISOString().slice(0, 10) === D1
    && String(c.bankAccountId) === String(bank._id) && c.reference === "FT-1" && c.source?.kind === "payment_charge", j(c));
  let lines = await linesIn(bank);
  check("the account: two lines going out — the payment and the charges", lines.length === 2 && lines.some((l) => l.amountMinor === -500_00) && lines.some((l) => l.amountMinor === -25_00), j(lines.map((l) => l.amountMinor)));
  check("the expense shows its charges and names their expense", paid.chargesMinor === 25_00 && paid.paymentCharge?.number === `${rent.expenseNumber}-BC`, j(paid));
  const cDto = await ex.getExpense(org, String(c._id), ALL);
  check("the charges name the expense they were charged on", cDto.chargedOn?.kind === "expense" && cDto.chargedOn.id === rent.id && cDto.chargedOn.number === rent.expenseNumber, j(cDto.chargedOn));

  /* ── 2 ── */
  step("2. A charge expense is its payment's");
  check("not edited", !(await refused(ex.updateExpense(org, String(c._id), updateExpenseSchema.parse({ description: "x" }), ALL), /bank's charges on/)));
  check("not voided", !(await refused(ex.voidExpense(org, String(c._id)), /bank's charges on/)));
  check("not marked unpaid", !(await refused(ex.markExpenseUnpaid(org, String(c._id)), /bank's charges on/)));
  check("not deleted", !(await refused(ex.deleteExpense(org, String(c._id)), /bank's charges on/)));
  check("not deleted from underneath either", !(await refused(ex.removeExpense(org, String(c._id)), /bank's charges on/)));

  /* ── 3 ── */
  step("3. Editing a paid expense");
  let after = await ex.updateExpense(org, rent.id, updateExpenseSchema.parse({ chargesMinor: 40_00 }), ALL);
  c = await charge(rent.expenseNumber);
  lines = await linesIn(bank);
  check("charges changed: 40.00, its line too", after.chargesMinor === 40_00 && c?.totalMinor === 40_00 && lines.some((l) => l.amountMinor === -40_00) && !lines.some((l) => l.amountMinor === -25_00), j(lines.map((l) => l.amountMinor)));
  after = await ex.updateExpense(org, rent.id, updateExpenseSchema.parse({ bankAccountId: String(other._id) }), ALL);
  c = await charge(rent.expenseNumber);
  check("paid from another account: the charges move with it", String(c?.bankAccountId) === String(other._id) && (await linesIn(bank)).length === 0 && (await linesIn(other)).length === 2, j((await linesIn(other)).map((l) => l.amountMinor)));
  after = await ex.updateExpense(org, rent.id, updateExpenseSchema.parse({ chargesMinor: 0 }), ALL);
  check("cleared: the charges and their line are gone", !(await charge(rent.expenseNumber)) && (await linesIn(other)).length === 1 && !after.paymentCharge && !after.chargesMinor, j(after));

  /* ── 4 ── */
  step("4. The charges follow the payment");
  await ex.updateExpense(org, rent.id, updateExpenseSchema.parse({ chargesMinor: 30_00 }), ALL);
  check("given again: back", (await charge(rent.expenseNumber))?.totalMinor === 30_00);
  await ex.markExpenseUnpaid(org, rent.id);
  check("marked unpaid: gone, with their line", !(await charge(rent.expenseNumber)) && (await linesIn(other)).length === 0);
  const repaid = await ex.markExpensePaid(org, rent.id, markExpensePaidSchema.parse({ paidOn: D2, bankAccountId: String(bank._id), reference: "FT-2" }));
  c = await charge(rent.expenseNumber);
  check("paid again: its charges (still on it) come back, on the new day", repaid.chargesMinor === 30_00 && c?.paidOn?.toISOString().slice(0, 10) === D2 && String(c?.bankAccountId) === String(bank._id), j(c));
  await ex.voidExpense(org, rent.id);
  check("voided: gone", !(await charge(rent.expenseNumber)) && (await linesIn(bank)).length === 0);

  /* ── 5 ── */
  step("5. Reconciled");
  const fee = await make("Courier", 200_00, { bankAccountId: String(bank._id), paidOn: D1, chargesMinor: 10_00 });
  c = await charge(fee.expenseNumber);
  check("typed in as paid now: its charges at once", !!c && c.totalMinor === 10_00 && fee.chargesMinor === 10_00, j(fee));
  await BankTransaction.updateOne({ _id: c!.bankTransactionId }, { $set: { isReconciled: true } });
  const why = await refused(ex.updateExpense(org, fee.id, updateExpenseSchema.parse({ chargesMinor: 12_00 }), ALL), /charges.*reconciled/i);
  check("changing them is refused once their line is reconciled", !why, why);
  check("…and nothing was saved", (await Expense.findById(fee.id).lean<any>())?.chargesMinor === 10_00 && (await charge(fee.expenseNumber))?.totalMinor === 10_00);
  check("nor is it deleted", !(await refused(ex.deleteExpense(org, fee.id), /reconciled/i)) && !!(await Expense.findById(fee.id)));
  await BankTransaction.updateOne({ _id: c!.bankTransactionId }, { $set: { isReconciled: false } });
  await ex.deleteExpense(org, fee.id);
  check("deleted: its charges go with it", !(await Expense.findById(fee.id)) && !(await charge(fee.expenseNumber)) && (await linesIn(bank)).length === 0);
  const plain = await make("Stamps", 50_00, { bankAccountId: String(bank._id), paidOn: D1 });
  check("no charges: nothing made", !(await charge(plain.expenseNumber)) && !plain.paymentCharge && (await linesIn(bank)).length === 1);

  /* ── 6 ── */
  step("6. Payroll Record payment with charges");
  const before = (await linesIn(bank)).length;
  const run = await manual.createManualRun(org, { period: "2026-11", lines: [{ name: "Employee One", grossMinor: 5_000_00 }, { name: "Employee Two", grossMinor: 4_000_00 }] }, actor);
  await payments.approveRun(org, run.id, actor);
  const p1 = await payments.payRun(org, run.id, { bankAccountId: String(bank._id), method: "bank_transfer", paidOn: D2, reference: "WPS-1", chargesMinor: 15_00 }, actor);
  const pc = await Expense.findOne({ organizationId: hq._id, expenseNumber: `${p1.paymentId}-BC` }).lean<any>();
  check("their own Bank Charges expense, paid that day from the account", !!pc && pc.totalMinor === 15_00 && pc.category === "bank_fees" && String(pc.bankAccountId) === String(bank._id)
    && pc.paidOn?.toISOString().slice(0, 10) === D2 && pc.reference === "WPS-1", j(pc));
  lines = await linesIn(bank);
  check("the account: the salaries and the charges, two lines", lines.length === before + 2 && lines.some((l) => l.amountMinor === -9_000_00) && lines.some((l) => l.amountMinor === -15_00), j(lines.map((l) => l.amountMinor)));
  const view = await payroll.getRun(org, run.id);
  const vp = view.payments.find((p: any) => p.paymentId === p1.paymentId) as any;
  check("the run shows them, and their expense", vp?.chargesMinor === 15_00 && vp?.chargeExpenseId === String(pc?._id), j(vp));
  const pcDto = await ex.getExpense(org, String(pc._id), ALL);
  check("the charges name the payroll payment", pcDto.chargedOn?.kind === "payroll" && pcDto.chargedOn.id === run.id && pcDto.chargedOn.number === p1.paymentId, j(pcDto.chargedOn));
  check("not deleted by themselves", !(await refused(ex.deleteExpense(org, String(pc._id)), /bank's charges on/)));
  await payments.reversePayment(org, run.id, p1.paymentId, "Paid to the wrong account");
  check("reversed: the charges and their line are gone", !(await Expense.findById(pc._id)) && !(await BankTransaction.findById(pc.bankTransactionId)));
  const p2 = await payments.payRun(org, run.id, { bankAccountId: String(bank._id), method: "bank_transfer", paidOn: D2, reference: "WPS-2", chargesMinor: 20_00 }, actor);
  const pc2 = await Expense.findOne({ organizationId: hq._id, expenseNumber: `${p2.paymentId}-BC` }).lean<any>();
  check("paid again with charges", pc2?.totalMinor === 20_00);
  await payments.deletePayrollPayment(org, String(p2.expenseId), { reason: "Entered by mistake" }, { name: "E2E Accountant" });
  check("deleted: the charges go with it", !(await Expense.findById(pc2._id)) && !(await BankTransaction.findById(pc2.bankTransactionId)));
  const p3 = await payments.payRun(org, run.id, { bankAccountId: String(bank._id), method: "cash", paidOn: D2 }, actor);
  check("no charges: none made", !(await Expense.exists({ organizationId: hq._id, expenseNumber: `${p3.paymentId}-BC` })));
} catch (err) {
  failures++;
  console.error(err);
} finally {
  console.log(`\n${checks - failures}/${checks} checks passed${failures ? `, ${failures} failed` : ""}`);
  await mongoose.disconnect();
  process.exit(failures ? 1 : 0);
}
