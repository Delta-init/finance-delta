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
 *     line and expense; 0 takes them off; refused once reconciled or reversed.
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
} catch (err) {
  failures++;
  console.error(err);
} finally {
  console.log(`\n${checks - failures}/${checks} checks passed${failures ? `, ${failures} failed` : ""}`);
  await mongoose.disconnect();
  process.exit(failures ? 1 : 0);
}
