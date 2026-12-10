/**
 * A purchase cancelled after it was paid, and its refund (the user, 2026-12-10): refund-voucher.service against a
 * scratch database, with the expense, payment voucher, banking and dashboard services it leans on.
 *
 * What it proves:
 *   - cancelling: only an approved expense with money paid on it; the expense, its payment and its line in Banking stand;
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
 *   - the lists, the filters and the cards;
 *   - closing with what the vendor kept: only with the vendor's confirmation, only what is still owed; a charge
 *     expense books it; no refund in or out while closed; reopened, the charge goes;
 *   - cancelling a part-paid purchase: the vendor owes back what was paid, the rest is no longer owed to them;
 *   - the Financial position's "owed back by vendors" line, and what HRMS is told about a purchase request.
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
  createPaymentVoucherSchema, createRefundVoucherSchema, cancelPurchaseSchema, closeWithDeductionSchema, voidRefundVoucherSchema, refundVoucherQuerySchema, expenseQuerySchema,
  updateExpenseSchema, describeActivity, EXPENSE_TAXONOMY,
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
check("one part paid is not cancelled before its last payment (it is cancelled in step 11)", (await refused(cancel(partPaid, D9), /last paid on/)) === "");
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
const monitorsRefund = await refund(monitors, 300_000);
const b2 = await books();
check("3,000.00 back: the bank is up by it, as an operating receipt — never as money collected from customers",
  b2.available - b1.available === 300_000 && b2.otherReceipts - b1.otherReceipts === 300_000 && b2.collections === b1.collections && b2.inflows - b1.inflows === 300_000, j([b1, b2]));
check("…and spending is not touched by the refund: the reversal already took it out; income is untouched",
  b2.pl === b1.pl && b2.byCategory === b1.byCategory && b2.analysis === b1.analysis && b2.income === b1.income);

// ───────────────────────────────────────────────────────────────────────────────
step("10. Closing with what the vendor kept");
const position = async () => (await fp.financialReport(org, "position", FROM, today)) as any;
const owedBack = (r: any) => fpLine(r, "have", "have:vendor_refunds");
const closeIt = (id: string, more: Record<string, unknown> = {}) => rv.closeWithDeduction(org, id, closeWithDeductionSchema.parse({
  closedOn: today, reason: "Cancellation charge, as the order was already packed", attachments: receipt("vendor-letter.pdf"), ...more,
}), String(boss));
check("the vendor's confirmation is needed", !closeWithDeductionSchema.safeParse({ closedOn: today, reason: "Cancellation charge", attachments: [] }).success);
check("a reason is needed", !closeWithDeductionSchema.safeParse({ closedOn: today, reason: "", attachments: receipt() }).success);
check("only a cancelled purchase", (await refused(closeIt(unpaid), /not a cancelled purchase/)) === "");
check("not one whose money all came back", (await refused(closeIt(equipment), /the vendor kept nothing/)) === "");
check("not before it was cancelled", (await refused(closeIt(monitors, { closedOn: D5 }), /can't have been confirmed before/)) === "");
check("not before its last refund", (await refused(closeIt(monitors, { closedOn: D1 }), /close it on that day or after/)) === "");
check("not in the future", (await refused(closeIt(monitors, { closedOn: "2099-01-01" }), /future/)) === "");
check("not under a category that does not exist", (await refused(closeIt(monitors, { category: "no_such_category" }), /Unknown expense category/)) === "");
const p0 = await position();
check("Financial position: 1,200.00 owed back by vendors — the one purchase still waiting", owedBack(p0) === 120_000 && p0.rows.filter((x: any) => x.line === "vendor_refunds").length === 1, j([owedBack(p0)]));
e = await closeIt(monitors);
check("closed with deduction: nothing more owed; the vendor kept 1,200.00", e.cancellation?.status === "closed_with_deduction" && e.cancellation.leftMinor === 0 && e.cancellation.refundedMinor === 300_000
  && e.cancellation.closed?.deductedMinor === 120_000 && e.cancellation.closed.on === today && e.cancellation.closed.byName === "Manager Mira", j(e.cancellation));
const chargeId = e.cancellation!.closed!.charge!.id;
const charge = await get(chargeId);
check("its charge: EXP-00007-D, 1,200.00, on the day it was closed, approved and settled, never in Banking", charge.expenseNumber === "EXP-00007-D" && charge.totalMinor === 120_000 && charge.amountMinor === 120_000
  && charge.taxMinor === 0 && charge.expenseDate === today && charge.status === "approved" && charge.paidOn === today && !charge.inBank, j([charge.expenseNumber, charge.totalMinor, charge.taxMinor, charge.expenseDate]));
check("the charge: the purchase's category, the vendor's confirmation on it, names its purchase", charge.category === "office_supplies" && charge.attachments.length === 1 && charge.attachments[0]!.name === "vendor-letter.pdf"
  && charge.chargeOf?.id === monitors && charge.chargeOf.number === "EXP-00007", j([charge.category, charge.attachments, charge.chargeOf]));
const b3 = await books();
check("spending is up by the 1,200.00 the vendor kept — and nothing moved in the bank or in payments",
  b3.pl - b2.pl === 120_000 && b3.byCategory - b2.byCategory === 120_000 && b3.analysis - b2.analysis === 120_000 && b3.available === b2.available && b3.inflows === b2.inflows && b3.made === b2.made && b3.payables === b2.payables, j([b2, b3]));
check("Financial position: nothing owed back any more", owedBack(await position()) === 0);
const cards3 = await rv.refundSummary(org, refundVoucherQuerySchema.parse({}));
check("cards: nothing still owed back; 1,200.00 kept by vendors on one purchase", cards3.due.length === 0 && cards3.deducted.length === 1 && cards3.deducted[0]!.deductedMinor === 120_000 && cards3.deducted[0]!.count === 1, j(cards3));
check("Expenses, refund due: not this one; every cancelled one: still there", (await ex.listExpenses(org, expenseQuerySchema.parse({ refund: "due" }), ALL)).meta.total === 0
  && (await ex.listExpenses(org, expenseQuerySchema.parse({ refund: "any" }), ALL)).data.some((x) => x.id === monitors));
check("no more money back is recorded while it is closed", (await refused(refund(monitors, 1_000), /closed with the vendor's deduction — reopen/)) === "");
check("its refund voucher is not voided while it is closed", (await refused(rv.voidRefundVoucher(org, monitorsRefund.id, { reason: "wrong one" }, String(boss)), /reopen it before voiding RV-/)) === "");
check("the cancellation is not undone while it is closed", (await refused(rv.undoCancellation(org, monitors), /reopen it first/)) === "");
check("not closed twice", (await refused(closeIt(monitors), /closed with a deduction already/)) === "");
check("the purchase is not voided", (await refused(ex.voidExpense(org, monitors), /closed with the vendor's deduction/)) === "");
check("the charge is not voided, deleted, edited or cancelled", (await refused(ex.voidExpense(org, chargeId), /reopen its refund there/)) === ""
  && (await refused(ex.removeExpense(org, chargeId), /reopen its refund there/)) === ""
  && (await refused(ex.updateExpense(org, chargeId, updateExpenseSchema.parse({ description: "x" }), ALL), /reopen its refund there/)) === ""
  && (await refused(cancel(chargeId), /kept on a cancelled purchase/)) === "");
check("the Logs page files the closing as a change, the reopening as a restore",
  describeActivity("POST", `/expenses/${monitors}/close-with-deduction`)?.action === "changed" && describeActivity("POST", `/expenses/${monitors}/reopen-refund`)?.action === "restored");
e = await rv.reopenRefund(org, monitors);
check("reopened: partly refunded again, 1,200.00 owed back; the charge is gone", e.cancellation?.status === "partially_refunded" && e.cancellation.leftMinor === 120_000 && !e.cancellation.closed
  && !(await Expense.exists({ organizationId: ORG, expenseNumber: "EXP-00007-D" })), j(e.cancellation));
const b4 = await books();
check("…and the books are where they were before it was closed", b4.pl === b2.pl && b4.byCategory === b2.byCategory && b4.analysis === b2.analysis && owedBack(await position()) === 120_000);
check("not reopened twice", (await refused(rv.reopenRefund(org, monitors), /not closed with a deduction/)) === "");
const tax = EXPENSE_TAXONOMY.find((c) => c.subcategories.length > 0)!;
e = await closeIt(monitors, { taxPct: 5, category: tax.slug, subcategory: tax.subcategories[0]!.slug });
const charge2 = await get(e.cancellation!.closed!.charge!.id);
check("closed again, billed with 5% VAT under another category: 1,142.86 + 57.14 inside the same 1,200.00", charge2.totalMinor === 120_000 && charge2.amountMinor === 114_286 && charge2.taxMinor === 5_714
  && charge2.category === tax.slug && charge2.subcategory === tax.subcategories[0]!.slug, j([charge2.totalMinor, charge2.amountMinor, charge2.taxMinor, charge2.category, charge2.subcategory]));

// ───────────────────────────────────────────────────────────────────────────────
step("11. Cancelling a part-paid purchase");
const owedBefore = fpLine(await position(), "owe", "owe:expenses");
const backBefore = owedBack(await position());
const spentBefore = await spent();
let d = await get(partPaid);
check("Desks: 2,100.00, 1,000.00 paid on a voucher, 1,100.00 left, payable", !d.paidOn && d.partPaid?.paidMinor === 100_000 && d.partPaid.leftMinor === 110_000
  && (await pv.payableExpenses(org, { currency: "AED" } as never)).some((x) => x.id === partPaid), j(d.partPaid));
d = await cancel(partPaid, D2, "Vendor stopped making them");
check("cancelled: the vendor owes back the 1,000.00 that was paid — not the whole 2,100.00", d.cancellation?.status === "refund_pending" && d.cancellation.refundableMinor === 100_000 && d.cancellation.leftMinor === 100_000
  && d.cancellation.unpaidMinor === 110_000, j(d.cancellation));
check("the unpaid rest is settled by the cancellation: no longer part paid, no longer payable", d.paidOn === D2 && !d.partPaid && d.status === "approved"
  && !(await pv.payableExpenses(org, { currency: "AED" } as never)).some((x) => x.id === partPaid), j([d.paidOn, d.partPaid]));
const deskReversal = await get(d.cancellation!.reversal!.id);
check("its reversal takes the whole 2,100.00 out of spending", deskReversal.totalMinor === -210_000 && spentBefore.total - (await spent()).total === 210_000, j([deskReversal.totalMinor]));
const p1 = await position();
check("Financial position: 1,100.00 less owed to vendors, 1,000.00 more owed back by them", owedBefore - fpLine(p1, "owe", "owe:expenses") === 110_000 && owedBack(p1) - backBefore === 100_000, j([owedBefore, fpLine(p1, "owe", "owe:expenses"), backBefore, owedBack(p1)]));
check("its payment voucher is not voided while it is cancelled", (await refused(pv.voidVoucher(org, d.voucherPayments![0]!.voucherId, { reason: "by mistake" }, String(boss)), /cancelled purchase/)) === "");
check("no refund before the day it was cancelled", (await refused(refund(partPaid, 1_000, { receivedOn: D5 }), /was cancelled on/)) === "");
check("never more back than was paid", (await refused(refund(partPaid, 100_001), /is more than that/)) === "");
const deskRefund = await refund(partPaid, 100_000);
d = await get(partPaid);
check("1,000.00 back: refunded in full", d.cancellation?.status === "fully_refunded" && d.cancellation.leftMinor === 0, j(d.cancellation));
await rv.voidRefundVoucher(org, deskRefund.id, { reason: "Recorded on the wrong purchase" }, String(boss));
d = await rv.undoCancellation(org, partPaid);
check("undone: part paid again — 1,000.00 paid, 1,100.00 left, payable, its reversal gone", !d.cancellation && !d.paidOn && d.partPaid?.paidMinor === 100_000 && d.partPaid.leftMinor === 110_000
  && (await pv.payableExpenses(org, { currency: "AED" } as never)).some((x) => x.id === partPaid) && !(await Expense.exists({ organizationId: ORG, expenseNumber: "EXP-00003-C" })), j([d.paidOn, d.partPaid]));
check("…and spending and what is owed are what they were", j(await spent()) === j(spentBefore) && fpLine(await position(), "owe", "owe:expenses") === owedBefore && owedBack(await position()) === backBefore);
check("one with nothing paid is still voided, not cancelled", (await refused(cancel(unpaid), /not paid — void it/)) === "");

// ───────────────────────────────────────────────────────────────────────────────
step("12. What HRMS is told about a purchase request");
const hrms = await import("../modules/procurement/hrms-purchase-state");
const asRequest = async (id: string, more: Record<string, unknown> = {}) =>
  hrms.purchaseStateOf({ ...(await Expense.findById(id).lean<any>()), source: { kind: "hrms_procurement", hrmsOrgId: "H1", requestId: "R1", round: 2 }, ...more });
check("an expense typed in finance says nothing to HRMS", hrms.purchaseStateOf(await Expense.findById(equipment).lean<any>()) === null && (await hrms.syncPurchaseStateToHrms(org, equipment)) === "skipped");
let told = await asRequest(unpaid);
check("an approved request, untouched: not cancelled", told?.hrmsOrgId === "H1" && told.requestId === "R1" && told.state.cancelled === false && told.state.refundStatus === "none" && told.state.round === 2, j(told));
told = await asRequest(unpaid, { status: "voided" });
check("voided before it was paid: cancelled, nothing to come back", told?.state.cancelled === true && told.state.refundStatus === "none" && /Voided in finance/.test(told.state.reason), j(told));
told = await asRequest(equipment);
check("cancelled after payment, all of it back: cancelled, refunded, with finance's reason and day", told?.state.cancelled === true && told.state.refundStatus === "fully_refunded"
  && told.state.reason === "Vendor could not deliver" && told.state.cancelledOn === D2 && told.state.expenseNumber === "EXP-00001", j(told));
told = await asRequest(monitors);
check("closed with what the vendor kept: closed with deduction", told?.state.cancelled === true && told.state.refundStatus === "closed_with_deduction", j(told));
if (!process.env.HRMS_API_URL) {
  const req = await expense("Projector", 100_000, { source: { kind: "hrms_procurement", key: "hrms:H1:R9:0", hrmsOrgId: "H1", requestId: "R9", round: 0 } });
  check("with HRMS out of reach, finance's own work goes on: the notice fails quietly", (await hrms.syncPurchaseStateToHrms(org, req)) === "failed" && (await ex.voidExpense(org, req)).status === "voided");
}

await mongoose.disconnect();
console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
process.exit(failures ? 1 : 0);
