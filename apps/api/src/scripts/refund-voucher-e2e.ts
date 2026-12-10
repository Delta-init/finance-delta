/**
 * A purchase cancelled after it was paid, and its refund (the user, 2026-12-10): refund-voucher.service against a
 * scratch database, with the expense, payment voucher, banking and dashboard services it leans on.
 *
 * What it proves:
 *   - cancelling: only an approved expense paid in full; the expense, its payment and its line in Banking stand;
 *     a reversal (the same amounts, minus) on the day of the cancellation takes it out of spending and of VAT;
 *     the vendor owes what was paid; "refund pending";
 *   - a cancelled purchase and its reversal are not voided, deleted, marked unpaid or given another amount, and the
 *     payment voucher that paid it is not voided;
 *   - a refund voucher: RV- numbered, one line into the account matched to the expense, owned by the voucher; part
 *     of what is owed, then the rest ("partly refunded", "refunded"); never more than is owed; its reference unless
 *     cash; its account in the expense's currency; not before the payment, not in the future;
 *   - voiding one: its line goes, the vendor owes it again, the voucher stays with who and why; not twice; not once
 *     its line is reconciled;
 *   - undoing a cancellation: refused while a refund stands; otherwise the reversal goes and the expense is an
 *     ordinary paid one again — cancelled again later, it works;
 *   - the lists, the filters and the cards.
 *
 * Run through scripts/refund-voucher-e2e.sh (throwaway mongod, no .env anywhere).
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
const rv = await import("../modules/refund-voucher/refund-voucher.service");
const { lineOwner } = await import("../modules/banking/line-owner");
const {
  createPaymentVoucherSchema, createRefundVoucherSchema, cancelPurchaseSchema, voidRefundVoucherSchema, refundVoucherQuerySchema, expenseQuerySchema,
  updateExpenseSchema, describeActivity,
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
await Expense.init();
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
const usd = await account("USD Account", "current", "USD");

const day = (back: number) => new Date(Date.now() + 4 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
const today = day(0), D1 = day(1), D2 = day(2), D5 = day(5), D9 = day(9);
const ALL = { all: true } as never;
let n = 0;
/** An expense as the books hold it: approved, not paid, typed in, with 5% VAT on top. */
async function expense(description: string, netMinor: number, more: Record<string, unknown> = {}): Promise<string> {
  n++;
  const tax = Math.round(netMinor * 0.05);
  const doc = await Expense.create({
    organizationId: ORG, expenseNumber: `EXP-${String(n).padStart(5, "0")}`, category: "office_supplies", categoryName: "Office supplies", description,
    expenseDate: new Date(D9), amountMinor: netMinor, taxPct: 5, taxMinor: tax, totalMinor: netMinor + tax, currency: "AED", status: "approved",
    submittedById: me, submittedByName: "Accountant Ammu", ...more,
  } as never);
  return String((doc as unknown as { _id: Types.ObjectId })._id);
}
const receipt = (name = "slip.pdf") => [{ name, key: `expenses/${org}/uploads/${name}` }];
const pay = (expenseId: string, amountMinor: number, paidOn = D5) => pv.createVoucher(org, String(me), createPaymentVoucherSchema.parse({
  payeeName: "ABC Trading LLC", paidOn, paymentMethod: "bank_transfer", bankAccountId: String(bank), reference: `FT-${Math.random().toString(36).slice(2, 10)}`,
  attachments: receipt(), lines: [{ expenseId, amountMinor }],
}));
const refund = (expenseId: string, amountMinor: number, more: Record<string, unknown> = {}) =>
  rv.createRefundVoucher(org, String(me), createRefundVoucherSchema.parse({
    expenseId, payerName: "ABC Trading LLC", amountMinor, receivedOn: today, paymentMethod: "bank_transfer", bankAccountId: String(bank),
    reference: `RF-${Math.random().toString(36).slice(2, 10)}`, ...more,
  }));
const cancel = (id: string, cancelledOn = D2, reason = "Vendor could not deliver") => rv.cancelPurchase(org, id, cancelPurchaseSchema.parse({ cancelledOn, reason }), String(boss));
const linesIn = (accountId: Types.ObjectId) => db.collection("banktransactions").find({ organizationId: ORG, accountId }).sort({ _id: 1 }).toArray();
const get = (id: string) => ex.getExpense(org, id, ALL);
/** What the books count as spent: every approved expense's total, and its VAT. */
async function spent() {
  const rows = await Expense.find({ organizationId: ORG, status: "approved" }).select("totalMinor taxMinor").lean<{ totalMinor: number; taxMinor: number }[]>();
  return { total: rows.reduce((a, r) => a + r.totalMinor, 0), tax: rows.reduce((a, r) => a + r.taxMinor, 0) };
}

// ─────────────────────────────────────────────────────────────────────────────
step("1. What can be cancelled");
const equipment = await expense("Office equipment", 500_000);      // 5,250.00 with VAT
const unpaid = await expense("Chairs", 100_000);
const partPaid = await expense("Desks", 200_000);
const draft = await expense("Printer", 50_000, { status: "draft" });
const billed = await expense("Bill's expense", 50_000, { paidOn: new Date(D5), source: { kind: "bill", key: "bill:1", billId: new Types.ObjectId(), billNumber: "BILL-1" } });
await pay(partPaid, 100_000);
check("not one that is not paid — void it instead", (await refused(cancel(unpaid), /not paid — void it/)) === "");
check("not one only part paid", (await refused(cancel(partPaid), /only part paid/)) === "");
check("not one that is not approved", (await refused(cancel(draft), /not approved/)) === "");
check("not a bill's expense", (await refused(cancel(billed), /bill's expense/)) === "");
const v1 = await pay(equipment, 525_000);
check("paid on PV-00002: 5,250.00 out of the bank", v1.voucherNumber === "PV-00002" && (await get(equipment)).paidOn === D5);
check("not cancelled before it was paid", (await refused(cancel(equipment, D9), /can't have been cancelled before/)) === "");
check("not cancelled in the future", (await refused(rv.cancelPurchase(org, equipment, { cancelledOn: "2099-01-01", reason: "later" }, String(boss)), /future/)) === "");
check("a reason is needed", !cancelPurchaseSchema.safeParse({ cancelledOn: D2, reason: "" }).success);

// ─────────────────────────────────────────────────────────────────────────────
step("2. Cancelling a paid purchase");
const before = await spent();
const bankBefore = await linesIn(bank);
let e = await cancel(equipment);
check("the expense stands: approved, paid on the same day, on its voucher", e.status === "approved" && e.paidOn === D5 && e.voucherPayments?.[0]?.voucherNumber === "PV-00002", j([e.status, e.paidOn]));
check("refund pending: 5,250.00 owed back, nothing received", e.cancellation?.status === "refund_pending" && e.cancellation.refundableMinor === 525_000 && e.cancellation.refundedMinor === 0 && e.cancellation.leftMinor === 525_000, j(e.cancellation));
check("when, why and who", e.cancellation?.cancelledOn === D2 && e.cancellation.reason === "Vendor could not deliver" && e.cancellation.byName === "Manager Mira");
const reversalId = e.cancellation!.reversal!.id;
const r = await get(reversalId);
check("its reversal: EXP-00001-C, the same amounts minus, on the day it was cancelled", r.expenseNumber === "EXP-00001-C" && r.totalMinor === -525_000 && r.amountMinor === -500_000 && r.taxMinor === -25_000 && r.expenseDate === D2, j([r.expenseNumber, r.totalMinor, r.expenseDate]));
check("the reversal: approved, settled, same category, names what it cancels, never in Banking", r.status === "approved" && r.paidOn === D2 && r.category === "office_supplies" && r.cancels?.id === equipment && r.cancels.number === "EXP-00001" && !r.inBank, j([r.status, r.paidOn, r.cancels]));
const after = await spent();
check("spending and VAT are down by exactly this purchase", before.total - after.total === 525_000 && before.tax - after.tax === 25_000, j([before, after]));
check("nothing moved in the bank: the money did leave", (await linesIn(bank)).length === bankBefore.length);
check("not twice", (await refused(cancel(equipment), /cancelled already/)) === "");
check("the reversal is not something to cancel", (await refused(cancel(reversalId), /reversal of a cancelled purchase/)) === "");
check("the Logs page files it as a cancellation of an expense", j(describeActivity("POST", `/expenses/${equipment}/cancel-purchase`)) === j({ type: "expenses", action: "voided", path: "expenses/:id/cancel-purchase", step: "cancel-purchase", recordId: equipment }));

// ─────────────────────────────────────────────────────────────────────────────
step("3. A cancelled purchase and its reversal are left alone");
check("not voided", (await refused(ex.voidExpense(org, equipment), /cancelled purchase waiting for its refund/)) === "");
check("not deleted", (await refused(ex.removeExpense(org, equipment), /cancelled purchase/)) === "");
check("not marked unpaid", (await refused(ex.markExpenseUnpaid(org, equipment), /cancelled purchase/)) === "");
check("not given another amount", (await refused(ex.updateExpense(org, equipment, updateExpenseSchema.parse({ amountMinor: 1 }), ALL), /cancelled purchase|voucher/)) === "");
check("its payment voucher is not voided", (await refused(pv.voidVoucher(org, v1.id, { reason: "by mistake" }, String(boss)), /cancelled purchase waiting for its refund/)) === "");
check("the reversal is not voided", (await refused(ex.voidExpense(org, reversalId), /undo the cancellation there/)) === "");
check("the reversal is not deleted", (await refused(ex.removeExpense(org, reversalId), /undo the cancellation there/)) === "");
check("the reversal is not edited", (await refused(ex.updateExpense(org, reversalId, updateExpenseSchema.parse({ description: "x" }), ALL), /undo the cancellation there/)) === "");
check("the reversal is not marked unpaid", (await refused(ex.markExpenseUnpaid(org, reversalId), /undo the cancellation there/)) === "");
check("a new payment voucher is not offered either of them", !(await pv.payableExpenses(org, { currency: "AED" } as never)).some((p) => p.id === equipment || p.id === reversalId));

// ─────────────────────────────────────────────────────────────────────────────
step("4. A refund voucher: part of the money back");
check("only on a cancelled purchase", (await refused(refund(unpaid, 1_000), /not a cancelled purchase/)) === "");
check("never more than is owed", (await refused(refund(equipment, 525_001), /is more than that/)) === "");
check("its bank reference, unless it was cash", (await refused(refund(equipment, 1_000, { reference: "" }), /reference/i)) === "");
check("an account in the expense's currency", (await refused(refund(equipment, 1_000, { bankAccountId: String(usd) }), /in AED.*in USD/)) === "");
check("not before the payment", (await refused(refund(equipment, 1_000, { receivedOn: D9 }), /can't have come before/)) === "");
check("not in the future", (await refused(refund(equipment, 1_000, { receivedOn: "2099-01-01" }), /future/)) === "");
check("who sent it is needed", !createRefundVoucherSchema.safeParse({ expenseId: equipment, payerName: "", amountMinor: 1, receivedOn: today, paymentMethod: "cash" }).success);
const r1 = await refund(equipment, 450_000, { reference: "RF-ONE", attachments: receipt("refund-advice.pdf") });
check("RV-00001: received, 4,500.00, on the expense, with its advice", r1.voucherNumber === "RV-00001" && r1.status === "received" && r1.amountMinor === 450_000 && r1.expenseNumber === "EXP-00001" && r1.attachments.length === 1, j([r1.voucherNumber, r1.status, r1.amountMinor]));
let lines = await linesIn(bank);
const line1 = lines[lines.length - 1]!;
check("one line into the bank: +4,500.00, a credit, matched to the expense", line1.amountMinor === 450_000 && line1.type === "credit" && line1.matches?.[0]?.type === "expense" && line1.matches[0].referenceId === equipment && line1.reference === "RF-ONE", j([line1.amountMinor, line1.type, line1.matches]));
check("the voucher shows its line", r1.bankLine?.id === String(line1._id) && r1.bankLine.amountMinor === 450_000 && !r1.bankLine.reconciled);
check("the line is the voucher's: taken out only by voiding it", /refund voucher RV-00001/.test((await lineOwner(org, line1._id)) ?? ""), j(await lineOwner(org, line1._id)));
e = await get(equipment);
check("partly refunded: 4,500.00 back, 750.00 still owed", e.cancellation?.status === "partially_refunded" && e.cancellation.refundedMinor === 450_000 && e.cancellation.leftMinor === 75_000, j(e.cancellation));
check("the expense lists the refund", e.refunds?.length === 1 && e.refunds[0]!.voucherNumber === "RV-00001" && e.refunds[0]!.amountMinor === 450_000 && e.refunds[0]!.receivedOn === today);
check("spending is not touched by the refund — the reversal did that", j(await spent()) === j(after));
check("the cancellation is not undone while a refund stands", (await refused(rv.undoCancellation(org, equipment), /void that refund voucher first/)) === "");

// ─────────────────────────────────────────────────────────────────────────────
step("5. The rest comes back; and too much does not");
check("more than the 750.00 left is refused", (await refused(refund(equipment, 75_001), /is more than that/)) === "");
const r2 = await refund(equipment, 75_000, { paymentMethod: "cash", reference: "" });
check("RV-00002, in cash, without a reference", r2.voucherNumber === "RV-00002" && r2.paymentMethod === "cash");
e = await get(equipment);
check("refunded: 5,250.00 back, nothing owed", e.cancellation?.status === "fully_refunded" && e.cancellation.leftMinor === 0 && e.refunds?.length === 2, j(e.cancellation));
check("nothing more is taken", (await refused(refund(equipment, 100), /all its money back already/)) === "");
lines = await linesIn(bank);
const net = lines.filter((l) => l.matches?.some((m: { referenceId: string }) => m.referenceId === equipment)).reduce((a, l) => a + l.amountMinor, 0);
check("in the bank, this purchase nets to nothing: −5,250.00 out, +5,250.00 back", net === 0, String(net));

// ─────────────────────────────────────────────────────────────────────────────
step("6. Voiding a refund voucher");
check("a reason is needed", !voidRefundVoucherSchema.safeParse({ reason: "" }).success);
await db.collection("banktransactions").updateOne({ _id: line1._id }, { $set: { isReconciled: true } });
check("not once its line is reconciled against a statement", (await refused(rv.voidRefundVoucher(org, r1.id, { reason: "wrong one" }, String(boss)), /reconciled against a bank statement/)) === "");
await db.collection("banktransactions").updateOne({ _id: line1._id }, { $set: { isReconciled: false } });
const countBefore = (await linesIn(bank)).length;
const voided = await rv.voidRefundVoucher(org, r2.id, { reason: "Recorded twice" }, String(boss));
check("voided, with who and why; the voucher stays", voided.status === "voided" && voided.voided?.byName === "Manager Mira" && voided.voided.reason === "Recorded twice" && !voided.bankLine, j(voided.voided));
check("its line left the bank", (await linesIn(bank)).length === countBefore - 1);
e = await get(equipment);
check("the vendor owes the 750.00 again", e.cancellation?.status === "partially_refunded" && e.cancellation.leftMinor === 75_000 && e.refunds?.length === 1, j(e.cancellation));
check("not twice", (await refused(rv.voidRefundVoucher(org, r2.id, { reason: "again" }, String(boss)), /voided already/)) === "");

// ─────────────────────────────────────────────────────────────────────────────
step("7. The lists, the filters and the cards");
const list = await rv.listRefundVouchers(org, refundVoucherQuerySchema.parse({}));
check("both vouchers, newest first", list.meta.total === 2 && list.data.length === 2);
check("by status", (await rv.listRefundVouchers(org, refundVoucherQuerySchema.parse({ status: "voided" }))).meta.total === 1);
check("by expense, by search", (await rv.listRefundVouchers(org, refundVoucherQuerySchema.parse({ expenseId: equipment }))).meta.total === 2
  && (await rv.listRefundVouchers(org, refundVoucherQuerySchema.parse({ q: "RF-ONE" }))).meta.total === 1);
const cards = await rv.refundSummary(org, refundVoucherQuerySchema.parse({}));
check("cards: one standing (4,500.00), one voided; one purchase still owed 750.00", cards.count === 1 && cards.voided === 1 && cards.byCurrency[0]?.totalMinor === 450_000 && cards.due.length === 1 && cards.due[0]!.leftMinor === 75_000 && cards.due[0]!.count === 1, j(cards));
const dueList = await ex.listExpenses(org, expenseQuerySchema.parse({ refund: "due" }), ALL);
const anyList = await ex.listExpenses(org, expenseQuerySchema.parse({ refund: "any" }), ALL);
check("Expenses, refund due: this purchase; every cancelled one: the same one", dueList.meta.total === 1 && dueList.data[0]!.id === equipment && anyList.meta.total === 1, j([dueList.meta.total, anyList.meta.total]));
await refund(equipment, 75_000);
check("paid back in full, it leaves the due list and stays among the cancelled", (await ex.listExpenses(org, expenseQuerySchema.parse({ refund: "due" }), ALL)).meta.total === 0
  && (await ex.listExpenses(org, expenseQuerySchema.parse({ refund: "any" }), ALL)).meta.total === 1 && (await rv.refundSummary(org, refundVoucherQuerySchema.parse({}))).due.length === 0);

// ─────────────────────────────────────────────────────────────────────────────
step("8. Undoing a cancellation");
const laptop = await expense("Laptop", 300_000);
const v3 = await pay(laptop, 315_000);
const base = await spent();
await cancel(laptop, D1, "Ordered twice");
check("cancelled: spending down by 3,150.00", base.total - (await spent()).total === 315_000);
const back = await rv.undoCancellation(org, laptop);
check("undone: an ordinary paid expense again, no cancellation", !back.cancellation && !back.refunds && back.status === "approved" && back.paidOn === D5, j([back.cancellation, back.status]));
check("its reversal is gone; spending is what it was", !(await Expense.exists({ organizationId: ORG, expenseNumber: "EXP-00006-C" })) && j(await spent()) === j(base));
check("not twice", (await refused(rv.undoCancellation(org, laptop), /not a cancelled purchase/)) === "");
check("a refund is not recorded on it any more", (await refused(refund(laptop, 1_000), /not a cancelled purchase/)) === "");
const again = await cancel(laptop, today, "Cancelled after all");
check("cancelled again later: it works, with a new reversal", again.cancellation?.status === "refund_pending" && again.cancellation.cancelledOn === today && Boolean(again.cancellation.reversal?.id));
await rv.undoCancellation(org, laptop);
const gone = await pv.voidVoucher(org, v3.id, { reason: "Payment bounced" }, String(boss));
check("once undone, its payment voucher can be voided as before", gone.status === "voided" && !(await get(laptop)).paidOn);

// ───────────────────────────────────────────────────────────────────────────────
step("9. What the reports read");
const rs = await import("../modules/reports/reports.service");
const fp = await import("../modules/reports/financial-position.service");
const an = await import("../modules/reports/analysis.service");
const FROM = day(20);
const fpLine = (r: any, section: string, key: string): number => r.sides[0].sections.find((x: any) => x.key === section)?.lines.find((l: any) => l.key === key)?.amountMinor ?? 0;
const fpTotal = (r: any, key: string): number => r.sides[0].totals.find((t: any) => t.key === key)?.amountMinor ?? 0;
async function books() {
  const pl = (await rs.getProfitLoss(org, FROM, today, undefined, "invoiced" as never)) as any;
  const byCategory = (await rs.getExpenseByCategory(org, FROM, today)) as any;
  const analysis = (await an.getExpenseAnalysis(org, { from: FROM, to: today, basis: "expense", groupBy: "category", filters: {} } as never)) as any;
  const cashflow = (await fp.financialReport(org, "cashflow", FROM, today)) as any;
  const cash = (await fp.financialReport(org, "cash", FROM, today)) as any;
  return {
    pl: Number(pl.expenses.total), income: JSON.stringify(pl.revenue ?? pl.income ?? null), byCategory: Number(byCategory.grandTotalMinor), analysis: Number(analysis.totals.amountMinor),
    made: JSON.stringify(await rs.getMadePayments(org, FROM, today)), payables: JSON.stringify(await rs.getAgedPayables(org)),
    inflows: fpTotal(cashflow, "inflows"), otherReceipts: fpLine(cashflow, "operating", "operating:other_receipts"), collections: fpLine(cashflow, "operating", "operating:collections"),
    available: fpTotal(cash, "available"),
  };
}
const monitors = await expense("Monitors", 400_000);                // 4,200.00 with VAT
await pay(monitors, 420_000);
const b0 = await books();
await cancel(monitors);
const b1 = await books();
check("cancelled: the P&L, the category report and the expense analysis are each down by 4,200.00",
  b0.pl - b1.pl === 420_000 && b0.byCategory - b1.byCategory === 420_000 && b0.analysis - b1.analysis === 420_000, j([b0, b1]));
check("…and nothing else moved: no payment was made or unmade, nothing is payable, the bank is where it was, income is untouched",
  b1.made === b0.made && b1.payables === b0.payables && b1.available === b0.available && b1.inflows === b0.inflows && b1.income === b0.income);
await refund(monitors, 300_000);
const b2 = await books();
check("3,000.00 back: the bank is up by it, as an operating receipt — never as money collected from customers",
  b2.available - b1.available === 300_000 && b2.otherReceipts - b1.otherReceipts === 300_000 && b2.collections === b1.collections && b2.inflows - b1.inflows === 300_000, j([b1, b2]));
check("…and spending is not touched by the refund: the reversal already took it out; income is untouched",
  b2.pl === b1.pl && b2.byCategory === b1.byCategory && b2.analysis === b1.analysis && b2.income === b1.income);

await mongoose.disconnect();
console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
process.exit(failures ? 1 : 0);
