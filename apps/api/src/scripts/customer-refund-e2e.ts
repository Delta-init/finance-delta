/**
 * An invoice cancelled after it was paid, and the customer's money going back (the user, 2026-12-17):
 * customer-refund.service against a scratch database, with the invoice, credit note, banking and report services it
 * leans on.
 *
 * What it proves:
 *   - cancelling: only an invoice with money paid on it, not void, not before its last payment, not in the future;
 *     the payments stand; a credit note dated the cancellation day takes the invoice out of income and VAT; what was
 *     unpaid is settled by it; what was paid is owed back; "refund due";
 *   - a cancelled invoice takes no payment, edit or void, and its notes are not applied or voided on their own;
 *   - a customer refund voucher: CRV- numbered, waiting for approval, never more than is owed counting those waiting,
 *     not before the cancellation, from an account in the invoice's currency;
 *   - approving: never by who raised it; the reference before money goes; one line out of the account matched to the
 *     invoice, owned by the voucher; "partly refunded", "refunded";
 *   - rejecting one waiting: nothing moves and its amount is free again; voiding one paid: its line goes, the customer
 *     is owed it again; not once its line is reconciled;
 *   - closing with a fee kept: not while a voucher waits; a negative note puts the fee back into income as its own
 *     line, with its share of VAT; nothing raised or voided while closed; reopened, the fee goes;
 *   - undoing a cancellation: refused while a voucher stands; otherwise the note goes and the invoice reads as before;
 *   - the list, its filters and the cards.
 *   - the CRMs' signed GET /integrations/enrolments/cancellations (2026-12-25): a CRM close listed once cancelled,
 *     not before, not for another organization or system, not when typed here, gone once undone; 401 unsigned.
 *
 * Run through scripts/customer-refund-e2e.sh (throwaway mongod, no .env anywhere).
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}

const { Invoice } = await import("../modules/invoice/invoice.model");
const { CreditNote } = await import("../modules/credit-note/credit-note.model");
const ivs = await import("../modules/invoice/invoice.service");
const cns = await import("../modules/credit-note/credit-note.service");
const cr = await import("../modules/customer-refund/customer-refund.service");
const reports = await import("../modules/reports/reports.service");
const { lineOwner } = await import("../modules/banking/line-owner");
const {
  cancelEnrolmentSchema, closeWithFeeSchema, createCustomerRefundSchema, customerRefundQuerySchema, describeActivity,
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
await Invoice.init();
await CreditNote.init();
const db = mongoose.connection.db!;
const ORG = new Types.ObjectId(), org = String(ORG);
const me = new Types.ObjectId(), boss = new Types.ObjectId();
await db.collection("organizations").insertOne({ _id: ORG, name: "Delta HQ", baseCurrency: "AED" });
await db.collection("users").insertMany([
  { _id: me, name: "Accountant Ammu", email: "ammu@e2e.local", status: "active", memberships: [{ organizationId: ORG, status: "active" }] },
  { _id: boss, name: "Manager Mira", email: "mira@e2e.local", status: "active", memberships: [{ organizationId: ORG, status: "active" }] },
]);
const account = async (accountName: string, currency: string) => (await db.collection("bankaccounts").insertOne({
  organizationId: ORG, accountName, accountType: "current", currency, currentBalanceMinor: 0, openingBalanceMinor: 10_000_000, openingDate: new Date("2026-01-01"), isActive: true,
})).insertedId;
const bank = await account("ADCB Current", "AED");
const usd = await account("USD Account", "USD");
const customerId = new Types.ObjectId();

const day = (back: number) => new Date(Date.now() + 4 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
const today = day(0), D2 = day(2), D5 = day(5), D9 = day(9), D20 = day(20);
let n = 0;
/** An enrolment as the books hold it: 10,000.00 + 5% VAT, sent, with what was paid on it. */
async function invoice(paid: number[], more: Record<string, unknown> = {}): Promise<string> {
  n++;
  const net = 1_000_000, tax = 50_000, total = net + tax;
  const sum = paid.reduce((a, b) => a + b, 0);
  const doc = await Invoice.create({
    organizationId: ORG, invoiceNumber: `INV-${String(n).padStart(5, "0")}`, customerId, customerName: "Aisha Khan",
    salespersonId: me, salespersonName: "Accountant Ammu", status: sum >= total ? "paid" : sum > 0 ? "partial" : "sent",
    issueDate: new Date(D20), dueDate: new Date(D9), currency: "AED",
    lineItems: [{ description: "Digital marketing course", quantity: 1, unitPriceMinor: net, discountPct: 0, taxes: [{ code: "VAT", rate: 5, amountMinor: tax }],
      lineSubtotalMinor: net, discountMinor: 0, taxableMinor: net, taxTotalMinor: tax, lineTotalMinor: total }],
    subtotalMinor: net, taxTotalMinor: tax, totalMinor: total, amountPaidMinor: sum, balanceMinor: total - sum,
    payments: paid.map((amountMinor, i) => ({ method: "bank_transfer", amountMinor, paidOn: new Date(i === 0 ? D20 : D9), reference: `FT-${n}-${i}` })),
    ...more,
  } as never);
  return String((doc as unknown as { _id: Types.ObjectId })._id);
}
const cancel = (id: string, cancelledOn = D5, reason = "Moved abroad, can't attend") =>
  cr.cancelEnrolment(org, id, cancelEnrolmentSchema.parse({ cancelledOn, reason }), String(boss));
const raise = (invoiceId: string, amountMinor: number, more: Record<string, unknown> = {}) =>
  cr.createCustomerRefund(org, String(me), createCustomerRefundSchema.parse({
    invoiceId, payeeName: "Aisha Khan", amountMinor, paidOn: D2, paymentMethod: "bank_transfer", bankAccountId: String(bank), ...more,
  }));
const approve = (id: string, by = boss, reference: string | undefined = `FT-OUT-${Math.random().toString(36).slice(2, 8)}`) =>
  cr.approveCustomerRefund(org, id, { reference }, String(by));
const linesIn = (accountId: Types.ObjectId) => db.collection("banktransactions").find({ organizationId: ORG, accountId }).sort({ _id: 1 }).toArray();
const get = (id: string) => ivs.getInvoice(org, id, { all: true } as never);
const pl = () => reports.profitLossPeriod(org, day(40), today, "invoiced");
const close = (id: string, closedOn = today) => cr.closeWithFee(org, id, closeWithFeeSchema.parse({
  closedOn, reason: "Admin fee — two classes attended", attachments: [{ name: "email.pdf", key: `expenses/${org}/uploads/email.pdf` }],
}), String(boss));

// ─────────────────────────────────────────────────────────────────────────────
step("1. What can be cancelled");
const nothingPaid = await invoice([]);
const voided = await invoice([100_000], { status: "void" });
const enrol = await invoice([400_000, 200_000]); // 6,000.00 paid of 10,500.00
check("not one with nothing paid — void it instead", (await refused(cancel(nothingPaid), /Nothing was paid .* void it instead/)) === "");
check("not a void one", (await refused(cancel(voided), /is void/)) === "");
check("not before its last payment", (await refused(cancel(enrol, D20), /last paid on/)) === "");
check("not in the future", (await refused(cancel(enrol, "2099-01-01"), /future/)) === "");
check("a reason is needed", !cancelEnrolmentSchema.safeParse({ cancelledOn: D5, reason: "" }).success);
const income0 = (await pl()).income.total;
check("before: the two live invoices count as income, 10,000.00 each before VAT (not the void one)", income0 === 2_000_000, String(income0));

// ─────────────────────────────────────────────────────────────────────────────
step("2. Cancelling a paid enrolment");
let inv = await cancel(enrol);
let c = inv.cancellation!;
check("refund due: 6,000.00 owed back, nothing gone back", c.status === "refund_due" && c.refundableMinor === 600_000 && c.refundedMinor === 0 && c.leftMinor === 600_000, j(c));
check("the 4,500.00 not paid is no longer owed: settled, balance nil", c.unpaidMinor === 450_000 && inv.balanceMinor === 0 && inv.status === "paid", j([inv.balanceMinor, inv.status]));
check("its payments stand, as received", inv.payments.length === 2 && inv.payments[0]!.amountMinor === 400_000);
check("when, why and who", c.cancelledOn === D5 && c.reason === "Moved abroad, can't attend" && c.byName === "Manager Mira");
const note = await CreditNote.findById(c.creditNote!.id).lean<any>();
check("a credit note, issued on the cancellation day, for the invoice and its VAT", note?.status === "issued" && note.issuedAt.toISOString().slice(0, 10) === D5
  && note.subtotalMinor === 1_000_000 && note.taxTotalMinor === 50_000 && note.totalMinor === 1_050_000 && note.source?.kind === "cancellation", j(note));
check("the note settled the unpaid part, and only that", note?.amountAppliedMinor === 450_000 && note.applications?.length === 1 && note.applications[0].amountMinor === 450_000);
const income1 = await pl();
check("income is down by exactly this invoice (the note is in the period)", income1.income.total === income0 - 1_000_000, j(income1.income));
check("cancelled twice: refused", (await refused(cancel(enrol), /cancelled already/)) === "");

// ─────────────────────────────────────────────────────────────────────────────
step("3. Nothing else changes a cancelled invoice's money");
check("no payment recorded on it", (await refused(ivs.recordPayment(org, enrol, { method: "cash", amountMinor: 1_000, paidOn: today } as never), /cancelled on .* before recording a payment/)) === "");
check("not voided", (await refused(ivs.voidInvoice(org, enrol), /before voiding it/)) === "");
check("not deleted", (await refused(ivs.deleteInvoice(org, enrol), /cancelled|payment/)) === "");
check("its credit note is not voided on its own", (await refused(cns.voidCreditNote(org, c.creditNote!.id), /made by cancelling INV-00003 .* undo the cancellation there/)) === "");
check("nor applied on its own", (await refused(cns.applyCreditNote(org, c.creditNote!.id, {}), /made by cancelling/)) === "");

// ─────────────────────────────────────────────────────────────────────────────
step("4. Raising a refund");
check("not more than is owed", (await refused(raise(enrol, 700_000), /6,000\.00 is still owed back/)) === "");
check("not before the cancellation", (await refused(raise(enrol, 100_000, { paidOn: D9 }), /cancelled on/)) === "");
check("not from an account in another currency", (await refused(raise(enrol, 100_000, { bankAccountId: String(usd) }), /in AED, USD Account in USD/)) === "");
check("not on an invoice that is not cancelled", (await refused(raise(nothingPaid, 100_000), /not cancelled — cancel the enrolment first/)) === "");
const bankBefore = (await linesIn(bank)).length;
const v1 = await raise(enrol, 400_000);
check("CRV-00001, waiting for approval, raised by who raised it", v1.voucherNumber === "CRV-00001" && v1.status === "pending" && v1.requestedByName === "Accountant Ammu", j(v1));
check("nothing moved in the bank yet", (await linesIn(bank)).length === bankBefore);
c = (await get(enrol)).cancellation!;
check("held: 4,000.00 waiting, 2,000.00 left for another voucher", c.pendingMinor === 400_000 && c.leftMinor === 200_000 && c.refundedMinor === 0, j(c));
check("one waiting counts: 2,500.00 more is refused", (await refused(raise(enrol, 250_000), /2,000\.00 is still owed back/)) === "");

// ─────────────────────────────────────────────────────────────────────────────
step("5. Approving: somebody else, with the reference, then the money goes");
check("not by who raised it", (await refused(approve(v1.id, me), /You raised CRV-00001 — somebody else approves/)) === "");
check("not without the bank reference", (await refused(approve(v1.id, boss, ""), /reference/i)) === "");
const p1 = await approve(v1.id);
check("paid, approved by Manager Mira", p1.status === "paid" && p1.approved?.byName === "Manager Mira", j(p1));
const lines = await linesIn(bank);
const out = lines.find((l) => String(l._id) === p1.bankLine?.id);
check("one line out of ADCB Current: -4,000.00 on the day raised for, matched to the invoice", lines.length === bankBefore + 1 && out?.amountMinor === -400_000 && out.type === "debit"
  && out.date.toISOString().slice(0, 10) === D2 && out.matches?.[0]?.type === "invoice" && out.matches[0].referenceId === enrol, j(out));
check("the line belongs to the voucher", /customer refund voucher CRV-00001/.test(String(await lineOwner(org, out!._id))));
check("approved twice: refused", (await refused(approve(v1.id), /is paid — only one waiting/)) === "");
c = (await get(enrol)).cancellation!;
check("partly refunded: 4,000.00 back, 2,000.00 owed", c.status === "partially_refunded" && c.refundedMinor === 400_000 && c.pendingMinor === 0 && c.leftMinor === 200_000, j(c));
check("the cancellation is not undone while money went back", (await refused(cr.undoCancellation(org, enrol), /CRV-00001 — reject or void it first/)) === "");

// ─────────────────────────────────────────────────────────────────────────────
step("6. Rejecting one waiting; voiding one paid");
const v2 = await raise(enrol, 200_000);
const r2 = await cr.rejectCustomerRefund(org, v2.id, { reason: "Wrong account details" }, String(boss));
check("rejected: who and why, nothing in the bank", r2.status === "rejected" && r2.rejected?.reason === "Wrong account details" && (await linesIn(bank)).length === bankBefore + 1);
check("its 2,000.00 is free again", (await get(enrol)).cancellation!.leftMinor === 200_000);
check("a rejected one is not approved", (await refused(approve(v2.id), /is rejected/)) === "");
const v3 = await raise(enrol, 200_000);
check("a waiting one is rejected, not voided", (await refused(cr.voidCustomerRefund(org, v3.id, { reason: "oops" }, String(boss)), /reject it instead/)) === "");
const p3 = await approve(v3.id);
c = (await get(enrol)).cancellation!;
check("refunded: all 6,000.00 back, nothing left", c.status === "fully_refunded" && c.refundedMinor === 600_000 && c.leftMinor === 0, j(c));
check("nothing to keep as a fee", (await refused(close(enrol), /there is no fee to keep/)) === "");
await db.collection("banktransactions").updateOne({ _id: new Types.ObjectId(p3.bankLine!.id) }, { $set: { isReconciled: true } });
check("not voided once its line is reconciled", (await refused(cr.voidCustomerRefund(org, p3.id, { reason: "Bounced" }, String(boss)), /reconciled/)) === "");
await db.collection("banktransactions").updateOne({ _id: new Types.ObjectId(p3.bankLine!.id) }, { $set: { isReconciled: false } });
const x3 = await cr.voidCustomerRefund(org, p3.id, { reason: "Transfer bounced" }, String(boss));
check("voided: who and why; its line gone", x3.status === "voided" && x3.voided?.reason === "Transfer bounced" && !(await linesIn(bank)).some((l) => String(l._id) === p3.bankLine!.id));
c = (await get(enrol)).cancellation!;
check("owed again: 2,000.00", c.status === "partially_refunded" && c.refundedMinor === 400_000 && c.leftMinor === 200_000, j(c));
check("voided twice: refused", (await refused(cr.voidCustomerRefund(org, p3.id, { reason: "again" }, String(boss)), /voided already/)) === "");

// ─────────────────────────────────────────────────────────────────────────────
step("7. Closing with a fee kept");
const v4 = await raise(enrol, 50_000);
check("not while a voucher waits", (await refused(close(enrol), /CRV-00004 is waiting for approval/)) === "");
await cr.rejectCustomerRefund(org, v4.id, { reason: "Keeping it as a fee instead" }, String(boss));
check("not before the last refund went", (await refused(close(enrol, D5), /Money went back .* on .* close it on that day or after/)) === "");
check("only with what the customer was told", !closeWithFeeSchema.safeParse({ closedOn: today, reason: "Admin fee", attachments: [] }).success);
inv = await close(enrol);
c = inv.cancellation!;
check("closed, fee kept: 2,000.00, nothing more owed", c.status === "closed_with_fee" && c.closed?.feeMinor === 200_000 && c.leftMinor === 0, j(c));
const fee = await CreditNote.findById(c.closed!.feeNote!.id).lean<any>();
// 2,000.00 with the note's VAT share (50,000 of 1,050,000): 95.24 of VAT, 1,904.76 of income.
check("its note: CN-00001-F, negative, dated today, with its share of VAT", fee?.creditNoteNumber === `${c.creditNote!.number}-F` && fee.totalMinor === -200_000
  && fee.taxTotalMinor === -9_524 && fee.subtotalMinor === -190_476 && fee.issuedAt.toISOString().slice(0, 10) === today && fee.source?.kind === "cancellation_fee", j(fee));
const income2 = await pl();
const feeLine = income2.income.breakdown.find((b) => b.key === "cancellation-fees");
check("the P&L: income up by the fee, on its own line", income2.income.total === income1.income.total + 190_476 && feeLine?.amountMinor === 190_476, j(income2.income));
const credits = income2.income.breakdown.find((b) => b.key === "credit-notes");
check("…and the fee is not inside \"Less credit notes\"", credits?.amountMinor === -1_000_000, j(credits));
const feeRows = await reports.profitLossLines(org, day(40), today, "invoiced", "cancellation-fees");
check("its drill-down holds the fee alone", feeRows.rows.length === 1 && feeRows.rows[0]!.number === fee.creditNoteNumber, j(feeRows.rows));
check("nothing raised while closed", (await refused(raise(enrol, 10_000), /closed with a fee kept — reopen it/)) === "");
check("nothing voided while closed", (await refused(cr.voidCustomerRefund(org, v1.id, { reason: "x" }, String(boss)), /closed with a fee kept — reopen it before voiding/)) === "");
check("the fee note is not voided on its own", (await refused(cns.voidCreditNote(org, c.closed!.feeNote!.id), /reopen its refund there/)) === "");
check("not undone while closed", (await refused(cr.undoCancellation(org, enrol), /reopen it first/)) === "");

// ─────────────────────────────────────────────────────────────────────────────
step("8. The list and the cards");
const other = await invoice([1_050_000]); // paid in full
inv = await cancel(other, D2, "Course not suitable");
check("a fully paid one: everything owed back, nothing unpaid, still paid", inv.cancellation!.refundableMinor === 1_050_000 && inv.cancellation!.unpaidMinor === 0 && inv.status === "paid");
await raise(other, 300_000, { payeeName: "Aisha's father" });
const all = await cr.listCustomerRefunds(org, customerRefundQuerySchema.parse({}));
check("five vouchers, newest first", all.meta.total === 5 && all.data.length === 5, String(all.meta.total));
const onEnrol = await cr.listCustomerRefunds(org, customerRefundQuerySchema.parse({ invoiceId: enrol }));
check("filtered by invoice: its four", onEnrol.meta.total === 4);
const waiting = await cr.listCustomerRefunds(org, customerRefundQuerySchema.parse({ status: "pending" }));
check("filtered by status: the one waiting", waiting.meta.total === 1 && waiting.data[0]!.payeeName === "Aisha's father");
const found = await cr.listCustomerRefunds(org, customerRefundQuerySchema.parse({ q: "father" }));
check("searched by who it goes to", found.meta.total === 1);
const s = await cr.customerRefundSummary(org, customerRefundQuerySchema.parse({}));
check("paid back: 4,000.00 on one voucher; one voided", s.count === 1 && s.byCurrency[0]?.totalMinor === 400_000 && s.voided === 1, j(s));
check("waiting approval: 3,000.00", s.pending.length === 1 && s.pending[0]!.totalMinor === 300_000, j(s.pending));
check("still owed to customers: the other invoice's 10,500.00 (the closed one owes nothing)", s.due.length === 1 && s.due[0]!.leftMinor === 1_050_000 && s.due[0]!.count === 1, j(s.due));
check("fees kept: 2,000.00 on one invoice", s.feesKept[0]?.feeMinor === 200_000 && s.feesKept[0].count === 1, j(s.feesKept));

// ─────────────────────────────────────────────────────────────────────────────
step("9. Reopening, then undoing the cancellation");
inv = await cr.reopenRefund(org, enrol);
check("reopened: the fee goes, 2,000.00 owed again", inv.cancellation!.status === "partially_refunded" && inv.cancellation!.leftMinor === 200_000 && !(await CreditNote.exists({ _id: fee._id })));
check("the P&L has no fee any more", !(await pl()).income.breakdown.some((b) => b.key === "cancellation-fees"));
await cr.voidCustomerRefund(org, v1.id, { reason: "Recorded on the wrong invoice" }, String(boss));
inv = await cr.undoCancellation(org, enrol);
// Partly paid and past its due date: shown as overdue, as any such invoice is.
check("undone: the invoice reads as before — partly paid, 4,500.00 owed", !inv.cancellation && ["partial", "overdue"].includes(inv.status) && inv.balanceMinor === 450_000 && inv.amountPaidMinor === 600_000, j([inv.status, inv.balanceMinor, inv.amountPaidMinor]));
check("its credit note is gone", !(await CreditNote.exists({ _id: note._id })));
// Three live invoices now (10,000.00 each), less the other one's cancellation note.
check("and its income is back", (await pl()).income.total === 3_000_000 - 1_000_000, String((await pl()).income.total));
check("cancelled again later, it works", (await cancel(enrol, today)).cancellation?.status === "refund_due");

// ─────────────────────────────────────────────────────────────────────────────
step("10. The activity log names it");
check("raising one is filed under invoices", describeActivity("POST", "/customer-refunds")?.type === "invoices", j(describeActivity("POST", "/customer-refunds")));
check("closing with a fee reads as a change", describeActivity("POST", `/customer-refunds/invoices/${enrol}/close-with-fee`)?.action === "changed");

// ─────────────────────────────────────────────────────────────────────────────
step("11. On the Approvals page (2026-12-25)");
const ap = await import("../modules/approvals/approvals.service");
const { approvalListQuerySchema } = await import("@delta/shared");
const authOf = (userId: Types.ObjectId, permissions: string[]) => ({ userId: String(userId), organizationId: org, permissions, isSuperAdmin: false }) as never;
const bossAuth = authOf(boss, ["invoice:approve"]);
const meAuth = authOf(me, ["invoice:approve"]);
const refundGroup = async (a: never) => (await ap.approvalSummary(a)).groups.find((g) => g.type === "customer_refund");
const before = (await refundGroup(bossAuth))?.count ?? 0;
const enrol11 = await invoice([1_050_000]);
await cancel(enrol11);
const v11 = await raise(enrol11, 400_000, { reference: "FT-REF-11" });
const g11 = await refundGroup(bossAuth);
check("counted for whoever approves invoices, with the voucher on the line", g11?.count === before + 1 && g11.label === "Customer refunds"
  && !!g11.items.find((i) => i.id === v11.id && /CRV-\d+ · INV-\d+ · Bank transfer · ADCB Current · FT-REF-11/.test(i.subtitle) && i.amountMinor === 400_000), j(g11));
check("only that group for invoice:approve alone", (await ap.approvalSummary(bossAuth)).groups.map((g) => g.type).join() === "customer_refund");
check("not counted for whoever raised it", !(await refundGroup(meAuth))?.items.some((i) => i.id === v11.id));
check("not there without invoice:approve", !(await refundGroup(authOf(boss, ["invoice:read", "invoice:write"]))));
const listOf = async (a: never, status: string) => (await ap.approvalList(a, approvalListQuerySchema.parse({ status, type: "customer_refund", pageSize: 100 }))).rows;
const row11 = (await listOf(bossAuth, "pending")).find((r) => r.id === v11.id);
check("in the Pending list, decided right there, raised by who raised it, linked to its invoice",
  row11?.decideHere === true && row11.raisedBy === "Accountant Ammu" && row11.href === `/invoices/${enrol11}` && !row11.own, j(row11));
check("the raiser sees it as their own", (await listOf(meAuth, "pending")).find((r) => r.id === v11.id)?.own === true);
check("found by its voucher number", (await ap.approvalList(bossAuth, approvalListQuerySchema.parse({ status: "pending", q: v11.voucherNumber }))).rows.some((r) => r.id === v11.id));
await approve(v11.id, boss, "FT-OUT-11");
const done11 = (await listOf(bossAuth, "approved")).find((r) => r.id === v11.id);
check("approved: under Approved, by whom", !!done11 && done11.decidedBy === "Manager Mira" && !done11.decideHere, j(done11));
check("…and no longer counted", !(await refundGroup(bossAuth))?.items.some((i) => i.id === v11.id));
check("a rejected one under Rejected, with its reason", (await listOf(bossAuth, "rejected")).some((r) => r.type === "customer_refund" && r.reason === "Wrong account details"));
check("its raiser in the Raised by list", (await ap.approvalRaisers(bossAuth)).includes("Accountant Ammu"));

// ─────────────────────────────────────────────────────────────────────────────
step("12. The CRMs learn which closes were cancelled (GET /integrations/enrolments/cancellations, 2026-12-25)");
const INBOUND_ID = process.env.INBOUND_CLIENT_ID ?? "", INBOUND_SECRET = process.env.INBOUND_INTEGRATION_SECRET ?? "";
check("the signed-call client is set (scripts/customer-refund-e2e.sh)", !!INBOUND_ID && !!INBOUND_SECRET);
const express = (await import("express")).default;
const http = await import("node:http");
const crypto = await import("node:crypto");
const integrationRoutes = (await import("../modules/integrations/integrations.routes")).default;
const { errorHandler, notFound } = await import("../middleware/errorHandler");
const app = express();
app.use(express.json({ limit: "1mb", verify: (req, _res, buf) => { (req as typeof req & { rawBody?: Buffer }).rawBody = buf; } }));
app.use("/api/v1/integrations", integrationRoutes);
app.use(notFound);
app.use(errorHandler);
const server = http.createServer(app);
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
type Cancelled = { invoiceId: string; invoiceNumber: string; externalId: string; crm: string | null; cancelledOn: string; reason: string; byName: string; closed: boolean; refundableMinor: number; refundedMinor: number; currency: string };
/** Signed as the CRMs' financeClient signs a GET: METHOD \n PATH_WITH_QUERY \n TIMESTAMP \n NONCE \n sha256(""). */
async function cancellations(o: { orgId?: string; query?: string; unsigned?: boolean; secret?: string } = {}): Promise<{ status: number; items: Cancelled[]; body: unknown }> {
  const path = `/api/v1/integrations/enrolments/cancellations${o.query ?? ""}`;
  const ts = String(Date.now()), nonce = crypto.randomUUID();
  const canonical = ["GET", path, ts, nonce, crypto.createHash("sha256").update("").digest("hex")].join("\n");
  const headers: Record<string, string> = { "x-delta-org": o.orgId ?? org };
  if (!o.unsigned) {
    headers["x-delta-client"] = INBOUND_ID;
    headers["x-delta-timestamp"] = ts;
    headers["x-delta-nonce"] = nonce;
    headers["x-delta-signature"] = crypto.createHmac("sha256", o.secret ?? INBOUND_SECRET).update(canonical).digest("hex");
  }
  const r = await fetch(`${origin}${path}`, { headers });
  const body = (await r.json().catch(() => ({}))) as { data?: { items?: Cancelled[] } };
  return { status: r.status, items: body.data?.items ?? [], body };
}
const ORG2 = new Types.ObjectId();
await db.collection("organizations").insertOne({ _id: ORG2, name: "Delta Bangalore", baseCurrency: "INR" });
const enrolmentOf = (crm: string) => ({ course: "Forex trading", modeOfStudy: "online", language: "English", crm });
const crmClose = await invoice([1_050_000], { external: { source: "crm", externalId: "crm-student-12" }, enrolment: enrolmentOf("remote") });
const drawClose = await invoice([1_050_000], { external: { source: "draw-crm", externalId: "draw-student-12" }, enrolment: enrolmentOf("draw") });
const typedHere = await invoice([1_050_000]);
const first = await cancellations();
check("before the cancel: 200, in { data: { items } }, the close not listed", first.status === 200 && Array.isArray((first.body as { data?: { items?: unknown } }).data?.items)
  && !first.items.some((i) => i.externalId === "crm-student-12"), j(first.body));
await cancel(typedHere, D5, "Typed here, not from a CRM");
await cancel(drawClose, D5, "Draw close refunded");
await cancel(crmClose, D5, "Refund asked, joined another academy");
const snapshot = async () => j(await db.collection("invoices").find({}).sort({ _id: 1 }).toArray()) + (await db.collection("invoices").countDocuments());
const before12 = await snapshot();
let listed = await cancellations();
const row12 = listed.items.find((i) => i.externalId === "crm-student-12");
check("after the cancel: listed, with the fields the CRM reads", !!row12 && row12.invoiceId === crmClose && /^INV-\d{5}$/.test(row12.invoiceNumber) && row12.crm === "remote"
  && row12.cancelledOn === new Date(D5).toISOString() && row12.reason === "Refund asked, joined another academy" && row12.byName === "Manager Mira"
  && row12.closed === false && row12.refundableMinor === 1_050_000 && row12.refundedMinor === 0 && row12.currency === "AED", j(row12));
check("only the CRM's closes: no invoice typed here, no other system's", listed.items.length === 1, j(listed.items));
check("asking changed nothing in the books", (await snapshot()) === before12);
const draw12 = await cancellations({ query: "?source=draw-crm" });
check("?source=draw-crm: Draw's close alone, tagged draw", draw12.status === 200 && draw12.items.length === 1 && draw12.items[0]!.invoiceId === drawClose && draw12.items[0]!.crm === "draw", j(draw12.items));
check("another organization's header: not listed", (await cancellations({ orgId: String(ORG2) })).items.length === 0);
check("an organization that does not exist: 404", (await cancellations({ orgId: String(new Types.ObjectId()) })).status === 404);
check("no organization header: refused", (await cancellations({ orgId: "" })).status === 422);
check("unsigned: 401", (await cancellations({ unsigned: true })).status === 401);
check("signed with another secret: 401", (await cancellations({ secret: "not-the-secret-not-the-secret" })).status === 401);
const v12 = await raise(crmClose, 300_000);
await approve(v12.id);
listed = await cancellations();
check("money gone back shows as refundedMinor", listed.items.find((i) => i.invoiceId === crmClose)?.refundedMinor === 300_000, j(listed.items));
await cr.voidCustomerRefund(org, v12.id, { reason: "Paid twice by mistake" }, String(boss));
await cr.undoCancellation(org, crmClose);
listed = await cancellations();
check("the cancellation undone: the close is gone from the list", listed.status === 200 && !listed.items.some((i) => i.invoiceId === crmClose), j(listed.items));
server.close();

console.log(`\n${checks - failures}/${checks} checks passed`);
await mongoose.disconnect();
process.exit(failures ? 1 : 0);
