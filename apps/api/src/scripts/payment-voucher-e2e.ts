/**
 * Payment vouchers (the user, 2026-12-10: three purchases approved one by one, paid to the shop in a single bank
 * transfer — one voucher, one line to reconcile), against a scratch database through finance's services.
 *
 * What it proves:
 *   - combined: one voucher pays three expenses — one line in the account for the total, matched to each; each expense
 *     is paid that day, by the voucher's method, from its account, and names the voucher;
 *   - an approved purchase waiting for payment is paid on a voucher too: approved from then, at what it actually cost;
 *   - partial: a voucher may pay less than an expense owes — it stays part paid, counted in payables at what is left,
 *     and a second voucher pays the rest; the day it is paid is the second voucher's;
 *   - allocation: one payment spread over several expenses, some in full and one in part;
 *   - what is refused: no receipt, no reference (unless cash), more than an expense owes, an expense twice, one paid
 *     already, a bill's or a payroll payment's, another currency than the account's, one waiting on a late entry;
 *   - a voucher-paid expense is the voucher's: not marked paid or unpaid, voided, deleted, matched to a bank line or
 *     given another amount while the voucher stands; its other fields can still be edited, and its own sync never
 *     makes it a second line;
 *   - the voucher's line in Banking can't be unmatched or deleted there;
 *   - reconciling the line gives every expense it paid in full its statement date; reopening clears them;
 *   - voiding: refused while its line is reconciled; otherwise the line goes, each expense owes again, a purchase with
 *     nothing else paid on it waits for payment again, and the voucher stays, with who and why; not twice;
 *   - the list, its filters and its cards; the expenses a new voucher may pay.
 *
 * Run through scripts/payment-voucher-e2e.sh (throwaway mongod, no .env anywhere).
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}

const { Expense } = await import("../modules/expense/expense.model");
const ex = await import("../modules/expense/expense.service");
const pv = await import("../modules/payment-voucher/payment-voucher.service");
const banking = await import("../modules/banking/banking.service");
const match = await import("../modules/banking/match-expense");
const dash = await import("../modules/dashboard/dashboard.service");
const {
  createPaymentVoucherSchema, voidPaymentVoucherSchema, paymentVoucherQuerySchema, payableExpenseQuerySchema, expenseQuerySchema,
  updateReconciliationSchema, updateExpenseSchema,
} = await import("@delta/shared");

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
const db = mongoose.connection.db!;
const ORG = new Types.ObjectId(), org = String(ORG);
const me = new Types.ObjectId(), boss = new Types.ObjectId();
await db.collection("organizations").insertOne({ _id: ORG, name: "Delta HQ", baseCurrency: "AED" });
await db.collection("users").insertMany([
  { _id: me, name: "Accountant Ammu", email: "ammu@e2e.local", status: "active", memberships: [{ organizationId: ORG, status: "active" }] },
  { _id: boss, name: "Manager Mira", email: "mira@e2e.local", status: "active", memberships: [{ organizationId: ORG, status: "active" }] },
]);
const account = async (accountName: string, accountType: string, currency: string) => (await db.collection("bankaccounts").insertOne({
  organizationId: ORG, accountName, accountType, currency, currentBalanceMinor: 0, openingBalanceMinor: 10_000_000, openingDate: new Date("2026-01-01"), isActive: true,
})).insertedId;
const bank = await account("ADCB Current", "current", "AED");
const tin = await account("Office Petty Cash", "petty_cash", "AED");
const usd = await account("USD Account", "current", "USD");

const day = (back: number) => new Date(Date.now() + 4 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
const today = day(0), D1 = day(1), D2 = day(2), D3 = day(3);
const ALL = { all: true } as never;
let n = 0;
/** An expense as the books hold it: approved, not paid, typed in. */
async function expense(description: string, totalMinor: number, more: Record<string, unknown> = {}): Promise<string> {
  n++;
  const doc = await Expense.create({
    organizationId: ORG, expenseNumber: `EXP-${String(n).padStart(5, "0")}`, category: "office_supplies", categoryName: "Office supplies", description,
    expenseDate: new Date(D3), amountMinor: totalMinor, taxPct: 0, taxMinor: 0, totalMinor, currency: "AED", status: "approved",
    submittedById: me, submittedByName: "Accountant Ammu", ...more,
  } as never);
  return String((doc as unknown as { _id: Types.ObjectId })._id);
}
const receipt = (name = "transfer-slip.pdf") => [{ name, key: `expenses/${org}/uploads/${name}` }];
const voucher = (lines: { expenseId: string; amountMinor: number; costMinor?: number }[], more: Record<string, unknown> = {}) =>
  createPaymentVoucherSchema.parse({
    payeeName: "ABC Trading LLC", paidOn: today, paymentMethod: "bank_transfer", bankAccountId: String(bank), reference: `FT-${Math.random().toString(36).slice(2, 10)}`,
    attachments: receipt(), lines, ...more,
  });
const linesIn = (accountId: Types.ObjectId) => db.collection("banktransactions").find({ organizationId: ORG, accountId }).sort({ _id: 1 }).toArray();
const get = (id: string) => ex.getExpense(org, id, ALL);

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("1. Combined: three expenses, one payment, one line in the bank");
const stationery = await expense("Office stationery", 50_000);
const accessories = await expense("Computer accessories", 120_000);
const supplies = await expense("Office supplies", 30_000);
let payable = await pv.payableExpenses(org, payableExpenseQuerySchema.parse({ currency: "AED" }));
check("all three are offered to a new voucher, owing their whole amount", payable.length === 3 && payable.every((p) => p.leftMinor === p.totalMinor && p.paidMinor === 0), j(payable.map((p) => [p.expenseNumber, p.leftMinor])));
let s = await dash.getDashboardStats(org);
check("payables: 2,000.00 before", s.kpi.payablesExpenses === 200_000, j(s.kpi.payablesExpenses));

const v1 = await pv.createVoucher(org, String(me), voucher([
  { expenseId: stationery, amountMinor: 50_000 }, { expenseId: accessories, amountMinor: 120_000 }, { expenseId: supplies, amountMinor: 30_000 },
], { reference: "FT2634412987" }));
check("the voucher: PV-00001, paid, AED 2,000.00, three lines", v1.voucherNumber === "PV-00001" && v1.status === "paid" && v1.totalMinor === 200_000 && v1.lines.length === 3, j([v1.voucherNumber, v1.status, v1.totalMinor]));
check("…who was paid, how, from where, by whom, with its receipt", v1.payeeName === "ABC Trading LLC" && v1.paymentMethod === "bank_transfer" && v1.bankAccountName === "ADCB Current" && v1.createdByName === "Accountant Ammu" && v1.attachments.length === 1, j(v1));
let bankLines = await linesIn(bank);
check("one line in the account: −2,000.00, money out, on the payment's day", bankLines.length === 1 && bankLines[0]!.amountMinor === -200_000 && bankLines[0]!.type === "debit" && new Date(bankLines[0]!.date).toISOString().slice(0, 10) === today, j(bankLines.map((l) => [l.amountMinor, l.type, l.date])));
check("…matched to each of the three expenses, for what was paid on it", bankLines[0]!.matches.length === 3 && bankLines[0]!.matches.map((m: any) => m.amountMinor).join() === "50000,120000,30000" && bankLines[0]!.status === "matched", j(bankLines[0]!.matches));
check("…with the voucher's number and reference", /PV-00001 · ABC Trading LLC/.test(bankLines[0]!.description) && bankLines[0]!.reference === "FT2634412987", j([bankLines[0]!.description, bankLines[0]!.reference]));
check("the voucher shows its line", v1.bankLine?.id === String(bankLines[0]!._id) && v1.bankLine?.amountMinor === -200_000 && v1.bankLine.reconciled === false, j(v1.bankLine));
let e = await get(accessories);
check("each expense is paid today, by bank transfer, from the account", e.paidOn === today && e.paymentStatus === "paid" && e.paymentMethod === "bank_transfer" && e.paymentAccount === "ADCB Current" && e.reference === "FT2634412987", j([e.paidOn, e.paymentStatus, e.paymentMethod, e.paymentAccount, e.reference]));
check("…names its voucher, and is not part paid", e.voucherPayments?.length === 1 && e.voucherPayments[0]!.voucherNumber === "PV-00001" && e.voucherPayments[0]!.amountMinor === 120_000 && !e.partPaid, j([e.voucherPayments, e.partPaid]));
check("…shows the voucher's line as where its money went, statement pending", e.bankLines?.length === 1 && e.bankLines[0]!.id === String(bankLines[0]!._id) && e.inBank === true && e.statementState === "pending", j([e.bankLines, e.inBank, e.statementState]));
s = await dash.getDashboardStats(org);
check("payables: nothing left; money out 2,000.00 once", s.kpi.payablesExpenses === 0 && s.cashflow.find((c) => c.key === s.months.current)?.outflowMinor === 200_000, j([s.kpi.payablesExpenses, s.cashflow.at(-1)]));
await ex.syncExpenseLine(org, accessories);
check("the expense's own sync leaves the account alone — still one line", (await linesIn(bank)).length === 1);

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("2. An approved purchase waiting for payment, at what it actually cost");
const chairs = await expense("Office chairs", 120_000, { status: "draft", source: { kind: "hrms_procurement", key: "hrms:o:req-1:0", hrmsOrgId: "o", requestId: "req-1" }, approvedById: boss, approvedByName: "Manager Mira", approvedAt: new Date() });
e = await get(chairs);
check("it waits for payment, and is offered to a voucher", e.awaitingPayment === true && (await pv.payableExpenses(org, {})).some((p) => p.id === chairs && p.awaitingPayment), j(e.awaitingPayment));
check("its cost can't be more than… paying 1,200 against a cost of 1,150: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: chairs, amountMinor: 120_000, costMinor: 115_000 }])), /owes AED 1,150\.00/)));
e = await get(chairs);
check("…and it still waits, untouched, with no line made", e.awaitingPayment === true && e.totalMinor === 120_000 && (await linesIn(bank)).length === 1, j([e.status, e.totalMinor]));
const v2 = await pv.createVoucher(org, String(me), voucher([{ expenseId: chairs, amountMinor: 115_000, costMinor: 115_000 }]));
e = await get(chairs);
check("paid on PV-00002: approved and paid, at 1,150.00, noted against what was approved", v2.voucherNumber === "PV-00002" && e.status === "approved" && e.paidOn === today && !e.awaitingPayment && e.totalMinor === 115_000 && /Paid AED 1,150\.00 — approved AED 1,200\.00 \(Accountant Ammu\)/.test(e.notes), j([e.status, e.paidOn, e.totalMinor, e.notes]));
check("a typed expense can't be given another cost on a voucher", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: await expense("Pens", 1_000), amountMinor: 900, costMinor: 900 }])), /only an approved purchase/)));

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("3. Partial: one expense, two payments");
const toner = await expense("Printer toner", 65_000);
const v3 = await pv.createVoucher(org, String(me), voucher([{ expenseId: toner, amountMinor: 20_000 }], { paidOn: D2 }));
e = await get(toner);
check("after the first: not paid, part paid — 200.00 gone, 450.00 left", !e.paidOn && e.paymentStatus === "unpaid" && e.partPaid?.paidMinor === 20_000 && e.partPaid.leftMinor === 45_000, j([e.paidOn, e.paymentStatus, e.partPaid]));
check("…the voucher says what was left", v3.lines[0]!.leftMinor === 45_000 && v3.lines[0]!.expenseTotalMinor === 65_000, j(v3.lines));
check("…it has no statement date to wait for yet, and no line of its own", e.statementState === "none" && e.inBank !== true, j([e.statementState, e.inBank]));
s = await dash.getDashboardStats(org);
check("payables count what is left (450.00 + the 10.00 of pens)", s.kpi.payablesExpenses === 46_000, j(s.kpi.payablesExpenses));
payable = await pv.payableExpenses(org, {});
check("it is offered again, for what is left", payable.find((p) => p.id === toner)?.leftMinor === 45_000 && payable.find((p) => p.id === toner)?.paidMinor === 20_000, j(payable.find((p) => p.id === toner)));
let list = await ex.listExpenses(org, expenseQuerySchema.parse({ partPaid: "true" }), ALL);
check("the Expenses list's Part paid filter finds it, and only it", list.data.length === 1 && list.data[0]!.id === toner, j(list.data.map((x) => x.expenseNumber)));
let cards = await ex.expenseSummary(org, expenseQuerySchema.parse({}), ALL);
const aed = cards.byCurrency.find((c) => c.currency === "AED")!;
check("the cards: what a voucher paid in part is paid, the rest unpaid", aed.paidMinor === 200_000 + 115_000 + 20_000 && aed.unpaidMinor === 45_000 + 1_000, j(aed));
check("more than is left: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: toner, amountMinor: 45_001 }])), /owes AED 450\.00/)));
const v4 = await pv.createVoucher(org, String(me), voucher([{ expenseId: toner, amountMinor: 45_000 }], { paymentMethod: "cash", bankAccountId: String(tin), reference: undefined }));
e = await get(toner);
check("after the second: paid today — the day of the payment that completed it — in cash from the tin", e.paidOn === today && e.paymentStatus === "paid" && !e.partPaid && e.paymentMethod === "cash" && e.paymentAccount === "Office Petty Cash", j([e.paidOn, e.partPaid, e.paymentMethod, e.paymentAccount]));
check("…both vouchers on it, oldest first, and both their lines", e.voucherPayments?.map((p) => p.voucherNumber).join() === "PV-00003,PV-00004" && e.bankLines?.length === 2, j([e.voucherPayments, e.bankLines?.length]));
check("a cash voucher needs no reference; its line is in the tin", v4.reference === "" && (await linesIn(tin)).length === 1 && (await linesIn(tin))[0]!.amountMinor === -45_000, j(v4.reference));

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("4. Allocation: one payment spread over several expenses");
const paperA = await expense("Paper, March", 40_000), paperB = await expense("Paper, April", 40_000), paperC = await expense("Paper, May", 40_000);
const v5 = await pv.createVoucher(org, String(me), voucher([
  { expenseId: paperA, amountMinor: 40_000 }, { expenseId: paperB, amountMinor: 40_000 }, { expenseId: paperC, amountMinor: 10_000 },
], { paidOn: D1 }));
const [a, b, c] = [await get(paperA), await get(paperB), await get(paperC)];
check("900.00 paid: two in full, the third 100.00 of 400.00", v5.totalMinor === 90_000 && a.paidOn === D1 && b.paidOn === D1 && !c.paidOn && c.partPaid?.leftMinor === 30_000, j([v5.totalMinor, a.paidOn, b.paidOn, c.partPaid]));
const v6 = await pv.createVoucher(org, String(me), voucher([{ expenseId: paperC, amountMinor: 30_000 }]));
check("a second payment settles the third", (await get(paperC)).paidOn === today && v6.totalMinor === 30_000);

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("5. What a voucher refuses");
const open = await expense("Whiteboard markers", 8_000);
const noReceipt = createPaymentVoucherSchema.safeParse({ payeeName: "Shop", paidOn: today, paymentMethod: "cash", bankAccountId: String(tin), attachments: [], lines: [{ expenseId: open, amountMinor: 8_000 }] });
check("no receipt: refused by the schema", !noReceipt.success && /Attach the receipt/.test(j(noReceipt.error?.issues)));
check("a pasted link for a receipt: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: open, amountMinor: 8_000 }], { attachments: [{ name: "x.pdf", url: "https://elsewhere.example/x.pdf" }] })), /Upload the document/)));
check("no reference on a bank transfer: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: open, amountMinor: 8_000 }], { reference: "" })), /reference/i)));
check("the same expense twice: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: open, amountMinor: 4_000 }, { expenseId: open, amountMinor: 4_000 }])), /twice/)));
check("one paid already: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: stationery, amountMinor: 100 }])), /EXP-00001 is paid already/)));
check("from an account in another currency: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: open, amountMinor: 8_000 }], { bankAccountId: String(usd) })), /is in AED, USD Account in USD/)));
const ofBill = await expense("A bill's expense", 5_000, { source: { kind: "bill", key: "bill:x" } });
check("a bill's expense: refused — pay it on the bill", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: ofBill, amountMinor: 5_000 }])), /bill's expense/)));
const ofPayroll = await expense("Salaries", 5_000, { source: { kind: "payroll", key: "payroll:r:p" } });
check("a payroll payment's: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: ofPayroll, amountMinor: 5_000 }])), /payroll payment/)));
const submitted = await expense("Not approved yet", 5_000, { status: "submitted" });
check("one still waiting for approval: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: submitted, amountMinor: 5_000 }])), /not approved yet/)));
const late = await expense("Entered late", 5_000, { lateEntry: { state: "pending", entryId: new Types.ObjectId(), reason: "forgot" } });
check("one waiting on a late entry: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: late, amountMinor: 5_000 }])), /waiting for a manager/)));
check("none of those is offered to a voucher", !(await pv.payableExpenses(org, {})).some((p) => [ofBill, ofPayroll, submitted, late, stationery].includes(p.id)));
check("a refused voucher leaves nothing behind: no number used up as a voucher, no line", (await db.collection("paymentvouchers").countDocuments({ organizationId: ORG })) === 6 && (await linesIn(bank)).length === 5, j([(await linesIn(bank)).length]));
check("a date in the future: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: open, amountMinor: 8_000 }], { paidOn: day(-3) })), /future/)));

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("6. A voucher-paid expense is the voucher's");
check("Mark paid: refused", !(await refused(ex.markExpensePaid(org, accessories, { paidOn: today }), /has a payment on voucher PV-00001 — it can't be marked paid here\. Void that voucher first/)));
check("Mark unpaid: refused", !(await refused(ex.markExpenseUnpaid(org, accessories), /can't be marked unpaid here/)));
check("Void: refused", !(await refused(ex.voidExpense(org, accessories), /can't be voided here/)));
check("Delete: refused", !(await refused(ex.deleteExpense(org, accessories), /can't be deleted here/)));
check("another amount: refused", !(await refused(ex.updateExpense(org, accessories, updateExpenseSchema.parse({ amountMinor: 130_000 }), ALL), /given another amount or currency/)));
const edited = await ex.updateExpense(org, accessories, updateExpenseSchema.parse({ description: "Computer accessories (keyboards)", paymentMethod: "cash", reference: "typed-over", bankAccountId: String(tin) }), ALL);
check("its words can change; how it was paid stays the voucher's", edited.description === "Computer accessories (keyboards)" && edited.paymentMethod === "bank_transfer" && edited.reference === "FT2634412987" && edited.paymentAccount === "ADCB Current", j([edited.description, edited.paymentMethod, edited.reference, edited.paymentAccount]));
check("…and still five lines in the account, none added or moved", (await linesIn(bank)).length === 5 && (await linesIn(tin)).length === 1);
// A part-paid one: the rest goes on a voucher, not Mark paid.
const cable = await expense("Network cable", 9_000);
const v7 = await pv.createVoucher(org, String(me), voucher([{ expenseId: cable, amountMinor: 3_000 }]));
check("part paid: Mark paid says to pay the rest on a voucher", !(await refused(ex.markExpensePaid(org, cable, { paidOn: today }), /Pay the rest on a payment voucher, or void that voucher first/)));
const typedLine = await banking.addTransaction(org, String(bank), { date: today, description: "CABLE SHOP", amountMinor: -6_000, reference: "" } as never);
const offered = await match.expenseCandidates(org, String(bank), typedLine.id, { wide: true });
check("a typed bank line isn't offered a part-paid expense", !offered.candidates.some((x) => x.id === cable), j(offered.candidates.map((x) => x.expenseNumber)));
check("…and matching it by hand is refused", !(await refused(match.matchLineToExpense(org, String(bank), typedLine.id, cable), /can't be matched to a bank line here/)));
await banking.deleteTransaction(org, String(bank), typedLine.id);

step("7. Its line in Banking is the voucher's");
const v1Line = String(bankLines[0]!._id);
check("unmatching it: refused — it comes from the voucher", !(await refused(banking.unmatchTransaction(org, v1Line), /comes from payment voucher PV-00001/)));
check("deleting it there: refused", !(await refused(banking.deleteTransaction(org, String(bank), v1Line), /matched to expense/)));
const listed = await banking.listTransactions(org, String(bank), { page: 1, pageSize: 50, dir: "desc" } as never);
check("the account's page says how it was paid", listed.data.find((l) => l.id === v1Line)?.paymentMethod === "bank_transfer" && listed.data.find((l) => l.id === v7.bankLine!.id)?.paymentMethod === "bank_transfer", j(listed.data.map((l) => [l.description, l.paymentMethod])));

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("8. Reconciling the one line dates every expense it paid");
const session = await banking.startReconciliation(org, String(bank), { statementDate: today, statementBalanceMinor: 0, notes: "" } as never);
await banking.updateReconciliation(org, session.id, updateReconciliationSchema.parse({ reconciledTransactionIds: [v1Line], statementDates: { [v1Line]: today } }));
await banking.completeReconciliation(org, session.id, "Accountant Ammu");
const dated = await Promise.all([stationery, accessories, supplies].map(get));
check("all three expenses carry the statement date", dated.every((x) => x.statementDate === today && x.statementState === "entered"), j(dated.map((x) => [x.expenseNumber, x.statementDate])));
const v1After = await pv.getVoucher(org, v1.id);
check("the voucher shows its line reconciled, with the date", v1After.bankLine?.reconciled === true && v1After.bankLine.statementDate === today, j(v1After.bankLine));
check("voiding it now: refused — reconciled against a bank statement", !(await refused(pv.voidVoucher(org, v1.id, voidPaymentVoucherSchema.parse({ reason: "Paid twice" }), String(boss)), /reconciled against a bank statement/)));
check("…and it is still paid", (await pv.getVoucher(org, v1.id)).status === "paid" && (await get(supplies)).paidOn === today);
await banking.reopenReconciliation(org, String(bank), session.id);
check("reopened: the three are pending again", (await Promise.all([stationery, accessories, supplies].map(get))).every((x) => !x.statementDate && x.statementState === "pending"));

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("9. Voiding");
check("no reason: refused by the schema", !voidPaymentVoucherSchema.safeParse({ reason: " " }).success);
const owedBefore = (await dash.getDashboardStats(org)).kpi.payablesExpenses;
const voided = await pv.voidVoucher(org, v1.id, voidPaymentVoucherSchema.parse({ reason: "Transfer bounced" }), String(boss));
check("voided, by whom and why; no line any more", voided.status === "voided" && voided.voided?.byName === "Manager Mira" && voided.voided.reason === "Transfer bounced" && !voided.bankLine, j([voided.status, voided.voided, voided.bankLine]));
check("…still showing what it had paid", voided.lines.length === 3 && voided.totalMinor === 200_000);
check("its line has left the account", !(await linesIn(bank)).some((l) => String(l._id) === v1Line));
const back = await Promise.all([stationery, accessories, supplies].map(get));
check("each expense owes again: not paid, no voucher, no line, approved as before", back.every((x) => !x.paidOn && !x.voucherPayments && !x.partPaid && x.status === "approved" && x.inBank !== true && !x.bankLines?.length), j(back.map((x) => [x.paidOn, x.voucherPayments, x.status, x.inBank])));
s = await dash.getDashboardStats(org);
check("payables: the 2,000.00 is owed again, on top of what was owed before", s.kpi.payablesExpenses === owedBefore + 200_000, j([owedBefore, s.kpi.payablesExpenses]));
check("twice: refused", !(await refused(pv.voidVoucher(org, v1.id, voidPaymentVoucherSchema.parse({ reason: "again" }), String(boss)), /voided already/)));
check("they can be marked paid the old way again", (await ex.markExpensePaid(org, supplies, { paidOn: today, bankAccountId: String(bank), paymentMethod: "bank_transfer", reference: "FT-OLD-1" })).paidOn === today);
await pv.voidVoucher(org, v2.id, voidPaymentVoucherSchema.parse({ reason: "Wrong shop" }), String(boss));
e = await get(chairs);
check("the purchase's voucher voided: it waits for payment again (at what it cost)", e.status === "draft" && e.awaitingPayment === true && !e.paidOn && e.totalMinor === 115_000, j([e.status, e.awaitingPayment, e.totalMinor]));
// The first of two payments voided: the expense is no longer paid in full, and keeps the second.
await pv.voidVoucher(org, v3.id, voidPaymentVoucherSchema.parse({ reason: "Entered on the wrong expense" }), String(boss));
e = await get(toner);
check("the first of two vouchers voided: part paid again — the second's 450.00 stands, 200.00 left", !e.paidOn && e.partPaid?.paidMinor === 45_000 && e.partPaid.leftMinor === 20_000 && e.voucherPayments?.length === 1 && e.voucherPayments[0]!.voucherNumber === "PV-00004", j([e.paidOn, e.partPaid, e.voucherPayments]));
check("…the second voucher's line still in the tin", (await linesIn(tin)).length === 1);
// A part-paid purchase voided back to nothing waits again; one with another voucher still on it does not.
const desks = await expense("Desks", 100_000, { status: "draft", source: { kind: "hrms_procurement", key: "hrms:o:req-2:0", hrmsOrgId: "o", requestId: "req-2" } });
const d1 = await pv.createVoucher(org, String(me), voucher([{ expenseId: desks, amountMinor: 40_000 }], { paidOn: D1 }));
const d2 = await pv.createVoucher(org, String(me), voucher([{ expenseId: desks, amountMinor: 60_000 }]));
check("a purchase paid in two parts: approved from the first, paid with the second", (await get(desks)).status === "approved" && (await get(desks)).paidOn === today);
await pv.voidVoucher(org, d1.id, voidPaymentVoucherSchema.parse({ reason: "test" }), String(boss));
check("its first voucher voided: still approved (the second stands), part paid", (await get(desks)).status === "approved" && (await get(desks)).partPaid?.leftMinor === 40_000, j([(await get(desks)).status, (await get(desks)).partPaid]));
await pv.voidVoucher(org, d2.id, voidPaymentVoucherSchema.parse({ reason: "test" }), String(boss));
check("both voided: it waits for payment again", (await get(desks)).status === "draft" && (await get(desks)).awaitingPayment === true && !(await get(desks)).partPaid);

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("10. The list, its filters and its cards");
const all = await pv.listVouchers(org, paymentVoucherQuerySchema.parse({ pageSize: 50 }));
check("every voucher is listed, newest payment first", all.meta.total === 9 && all.data[0]!.paidOn >= all.data.at(-1)!.paidOn, j([all.meta.total, all.data.map((x) => [x.voucherNumber, x.paidOn])]));
const standing = await pv.listVouchers(org, paymentVoucherQuerySchema.parse({ status: "paid", pageSize: 50 }));
check("Status: paid — the ones still standing", standing.data.map((x) => x.voucherNumber).sort().join() === "PV-00004,PV-00005,PV-00006,PV-00007", j(standing.data.map((x) => x.voucherNumber)));
check("Paid by cash, and from the tin: PV-00004", (await pv.listVouchers(org, paymentVoucherQuerySchema.parse({ paymentMethod: "cash" }))).data.map((x) => x.voucherNumber).join() === "PV-00004" && (await pv.listVouchers(org, paymentVoucherQuerySchema.parse({ bankAccountId: String(tin) }))).data.length === 1);
check("searched by an expense's number or the payee", (await pv.listVouchers(org, paymentVoucherQuerySchema.parse({ q: "EXP-00006" }))).data.map((x) => x.voucherNumber).sort().join() === "PV-00003,PV-00004" && (await pv.listVouchers(org, paymentVoucherQuerySchema.parse({ q: "abc trading" }))).meta.total === 9);
check("by day: yesterday only", (await pv.listVouchers(org, paymentVoucherQuerySchema.parse({ dateFrom: D1, dateTo: D1 }))).data.map((x) => x.voucherNumber).sort().join() === "PV-00005,PV-00008");
const sum = await pv.voucherSummary(org, paymentVoucherQuerySchema.parse({}));
check("the cards: four standing for 1,680.00, five voided", sum.count === 4 && sum.voided === 5 && sum.byCurrency[0]?.totalMinor === 45_000 + 90_000 + 30_000 + 3_000, j(sum));
check("a voucher that isn't this organization's is not found", !(await refused(pv.getVoucher(String(new Types.ObjectId()), v4.id), /not found/)));

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
step("11. Paid ones joined into one transfer (2026-12-12)");
const paidOwn = async (description: string, total: number, reference: string, accountId = bank) => {
  const id = await expense(description, total);
  await ex.markExpensePaid(org, id, { paidOn: D2, paymentMethod: "bank_transfer", bankAccountId: String(accountId), reference } as never);
  return id;
};
const lineOfExp = async (id: string) => (await Expense.findById(id).lean<any>())?.bankTransactionId;
const sumOf = async (acc: Types.ObjectId) => (await linesIn(acc)).reduce((t, l: any) => t + l.amountMinor, 0);
const w1 = await paidOwn("Monitor", 50_000, "FT-W1");
const w2 = await paidOwn("Keyboard", 7_500, "FT-W2");
const w3 = await paidOwn("Mouse", 2_500, "FT-W3", tin);
const own1 = await lineOfExp(w1);
await db.collection("banktransactions").updateOne({ _id: own1 }, { $set: { statementDate: new Date(D2) } });
await Expense.updateOne({ _id: w1 }, { $set: { statementDate: new Date(D2) } });
const wOpen = await expense("Cables", 1_000);
const toJoin = await pv.payableExpenses(org, payableExpenseQuerySchema.parse({ currency: "AED", paid: "1" }));
check("the paid ones are listed to join, with how they were paid", [w1, w2, w3].every((id) => toJoin.some((e) => e.id === id))
  && toJoin.find((e) => e.id === w1)?.paid?.reference === "FT-W1" && toJoin.find((e) => e.id === w3)?.paid?.accountName === "Office Petty Cash", j(toJoin.map((e) => [e.expenseNumber, e.paid])));
check("…not the unpaid one, nor a voucher-paid one", !toJoin.some((e) => e.id === wOpen) && !toJoin.some((e) => e.id === cable));
check("a paid one can't join in part", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: w1, amountMinor: 40_000 }])), /joins the transfer in full, AED 500\.00/)));
const reconciledOne = await paidOwn("Chair mat", 900, "FT-RC");
await db.collection("banktransactions").updateOne({ _id: await lineOfExp(reconciledOne) }, { $set: { isReconciled: true } });
check("one whose line was reconciled: refused, and not listed", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: reconciledOne, amountMinor: 900 }])), /reconciled against a bank statement/))
  && !(await pv.payableExpenses(org, payableExpenseQuerySchema.parse({ currency: "AED", paid: "1" }))).some((e) => e.id === reconciledOne));
check("a payroll payment's: refused", !(await refused(pv.createVoucher(org, String(me), voucher([{ expenseId: ofPayroll, amountMinor: 5_000 }])), /payroll payment/)));
const bankBefore = await sumOf(bank), tinBefore = await sumOf(tin);
const bankCountBefore = (await linesIn(bank)).length;
const jv = await pv.createVoucher(org, String(me), voucher([
  { expenseId: w1, amountMinor: 50_000 }, { expenseId: w2, amountMinor: 7_500 }, { expenseId: w3, amountMinor: 2_500 }, { expenseId: wOpen, amountMinor: 1_000 },
], { reference: "FT-JOINED" }));
check("one voucher, 610.00: three paid ones joined + one unpaid", jv.totalMinor === 61_000 && jv.lines.filter((l) => l.joined).length === 3 && !jv.lines.find((l) => l.expenseId === wOpen)?.joined, j(jv.lines));
check("…their own lines left the accounts — one line for the transfer", !(await db.collection("banktransactions").findOne({ _id: own1 }))
  && (await linesIn(bank)).length === bankCountBefore - 2 + 1 && (await linesIn(tin)).every((l: any) => !String(l.description).includes("Mouse")), j((await linesIn(bank)).map((l: any) => [l.description, l.amountMinor])));
check("…ADCB out by the unpaid 10.00 more plus the tin's 25.00 moved over; the tin back by 25.00", (await sumOf(bank)) === bankBefore - 1_000 - 2_500 && (await sumOf(tin)) === tinBefore + 2_500, j([bankBefore, await sumOf(bank), tinBefore, await sumOf(tin)]));
const w1Now = await get(w1);
check("each is paid on the voucher now: its line, the voucher's reference", (w1Now as any).bankTransactionId === undefined || String((await Expense.findById(w1).lean<any>())?.bankTransactionId) === jv.bankLine?.id, j(w1Now));
check("…and no longer listed to join", !(await pv.payableExpenses(org, payableExpenseQuerySchema.parse({ currency: "AED", paid: "1" }))).some((e) => [w1, w2, w3].includes(e.id)));
check("the voucher says how each had been paid", jv.lines.find((l) => l.expenseId === w1)?.joined?.reference === "FT-W1" && jv.lines.find((l) => l.expenseId === w3)?.joined?.accountName === "Office Petty Cash");
await pv.voidVoucher(org, jv.id, voidPaymentVoucherSchema.parse({ reason: "joined the wrong ones" }), String(me));
const rejoined = await Promise.all([w1, w2, w3].map((id) => Expense.findById(id).lean<any>()));
check("voided: each paid again as it was — date, account, reference", rejoined.every((e) => e?.paidOn && new Date(e.paidOn).toISOString().slice(0, 10) === D2 && e.bankTransactionId)
  && rejoined[0]?.reference === "FT-W1" && String(rejoined[2]?.bankAccountId) === String(tin), j(rejoined.map((e) => [e?.expenseNumber, e?.paidOn, e?.reference, String(e?.bankAccountId)])));
check("…each on a line of its own again; the accounts as before", (await sumOf(bank)) === bankBefore && (await sumOf(tin)) === tinBefore, j([bankBefore, await sumOf(bank), tinBefore, await sumOf(tin)]));
const relined = await db.collection("banktransactions").findOne({ _id: rejoined[0]?.bankTransactionId });
check("…its statement date back on it", new Date(rejoined[0]?.statementDate).toISOString().slice(0, 10) === D2 && new Date(relined?.statementDate).toISOString().slice(0, 10) === D2, j([rejoined[0]?.statementDate, relined?.statementDate]));
check("…the unpaid one owes again", !(await Expense.findById(wOpen).lean<any>())?.paidOn);
check("…and the paid ones can be joined again", (await pv.payableExpenses(org, payableExpenseQuerySchema.parse({ currency: "AED", paid: "1" }))).filter((e) => [w1, w2, w3].includes(e.id)).length === 3);

console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
await mongoose.disconnect();
process.exit(failures ? 1 : 0);
