/**
 * Unidentified receipts end to end (2026-12-12), against a throwaway mongod (scripts/unidentified-receipt-e2e.sh):
 *   - made from an unmatched money-in line, or with its own line from a reconciliation's statement line;
 *   - a liability in the financial position, never collections, until it is allocated;
 *   - allocated to invoice payments: each payment drops its own line, the receipt's one line carries it, the account's
 *     balance counts the money once; several payments, part left open; more than is left refused;
 *   - an allocated payment can't be edited or deleted on the invoice; taken back with a reason, it gets its line again;
 *   - sent back: the money out recorded, it closes; voided: a line it made goes, a line it took on is let go.
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}

const ur = await import("../modules/unidentified-receipt/unidentified-receipt.service");
const { recordPayment, deletePayment } = await import("../modules/invoice/invoice.service");
const banking = await import("../modules/banking/banking.service");
const st = await import("../modules/banking/statement-reconcile.service");
const fp = await import("../modules/reports/financial-position.service");
const { lineOwner } = await import("../modules/banking/line-owner");
const { unidentifiedReceiptQuerySchema } = await import("@delta/shared");

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const j = (v: unknown) => String(JSON.stringify(v)).slice(0, 600);
async function refused(p: Promise<unknown>, like: RegExp): Promise<string> {
  try { await p; return "not refused"; } catch (e) { const m = (e as Error).message; return like.test(m) ? "" : m; }
}

await mongoose.connect(uri);
if (mongoose.connection.host !== "127.0.0.1") { console.error("Refusing: not 127.0.0.1"); process.exit(1); }
await mongoose.connection.db!.dropDatabase();
const db = mongoose.connection.db!;
const ORG = new Types.ObjectId(), org = String(ORG), ME = new Types.ObjectId(), me = String(ME), CUST = new Types.ObjectId();
const { Organization } = await import("../modules/organization/organization.model");
const bankId = new Types.ObjectId(), bank = String(bankId);
await Organization.create({ _id: ORG, name: "Delta HQ", baseCurrency: "AED", paymentAccounts: { bank_transfer: bank } } as never);
await db.collection("users").insertOne({ _id: ME, name: "Accountant Ammu", email: "ammu@e2e.local", status: "active", memberships: [{ organizationId: ORG, status: "active" }] });
await db.collection("customers").insertOne({ _id: CUST, organizationId: ORG, customerCode: "CUST-1", name: "Student One", email: "s1@e2e.local" });
await db.collection("bankaccounts").insertOne({ _id: bankId, organizationId: ORG, accountName: "ADCB Current", accountType: "current", currency: "AED", currentBalanceMinor: 0, openingBalanceMinor: 0, openingDate: new Date("2026-01-01"), isActive: true });

const day = (back: number) => new Date(Date.now() + 4 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
const D10 = day(10), D9 = day(9), D3 = day(3), D2 = day(2), D1 = day(1), TODAY = day(0);
const linesIn = () => db.collection("banktransactions").find({ accountId: bankId }).toArray();
const balance = async () => (await linesIn()).reduce((t, l: any) => t + l.amountMinor, 0);
let n = 0;
async function invoice(total: number) {
  const _id = new Types.ObjectId();
  await db.collection("invoices").insertOne({
    _id, organizationId: ORG, invoiceNumber: `INV-${String(++n).padStart(5, "0")}`, customerId: CUST, customerName: "Student One", salespersonId: ME, salespersonName: "Accountant Ammu", currency: "AED", exchangeRate: 1,
    issueDate: new Date(D10), dueDate: new Date(D10), status: "sent", taxInclusive: true, lineItems: [], subtotalMinor: total, discountTotalMinor: 0, taxTotalMinor: 0,
    roundOffMinor: 0, totalMinor: total, baseTotalMinor: total, amountPaidMinor: 0, balanceMinor: total, payments: [], createdAt: new Date(D10), updatedAt: new Date(D10),
  });
  return String(_id);
}
const pay = async (invId: string, amountMinor: number, paidOn: string, reference: string) => {
  const inv = await recordPayment(org, invId, { method: "bank_transfer", amountMinor, paidOn, reference, notes: "", accountName: "", chargesMinor: 0, bankAccountId: bank } as never);
  return { inv, p: inv.payments.at(-1)! };
};
const paymentOf = async (invId: string, pid: string) => ((await db.collection("invoices").findOne({ _id: new Types.ObjectId(invId) })) as any).payments.find((x: any) => String(x._id) === pid);

step("1. Made from a money-in line matched to nothing");
const typed = await banking.addTransaction(org, bank, { date: D9, description: "TRF FROM UNKNOWN", reference: "FT-111", amountMinor: 500_000 } as never);
const unmatched = await ur.unmatchedLines(org, { bankAccountId: bank });
check("the line is listed as unmatched money in", unmatched.some((l) => l.id === typed.id && l.amountMinor === 500_000), j(unmatched));
const balStart = await balance();
let r1 = await ur.createReceipt(org, me, { bankTransactionId: typed.id, description: "Unknown transfer" });
check("UR-00001, open, 5,000.00, that line its own", r1.receiptNumber === "UR-00001" && r1.status === "open" && r1.leftMinor === 500_000 && r1.bankLine?.id === typed.id, j(r1));
check("…the line matched to the receipt; the balance unchanged", (await db.collection("banktransactions").findOne({ _id: new Types.ObjectId(typed.id) }) as any)?.matches?.[0]?.type === "unidentified_receipt" && (await balance()) === balStart);
check("…no longer unmatched; the same line can't be made a receipt twice", !(await ur.unmatchedLines(org, { bankAccountId: bank })).some((l) => l.id === typed.id)
  && !(await refused(ur.createReceipt(org, me, { bankTransactionId: typed.id }), /matched to a record already/)));
check("Banking: the line is the receipt's", /unidentified receipt UR-00001/.test(String(await lineOwner(org, typed.id))));
const out = await banking.addTransaction(org, bank, { date: D9, description: "Card fee", reference: "", amountMinor: -1_000 } as never);
check("money out can't be one", !(await refused(ur.createReceipt(org, me, { bankTransactionId: out.id }), /Only money in/)));
const balAfterFee = await balance();

step("2. A liability, not collections");
const oblRows = async (asOf: string) => ((await fp.financialReport(org, "obligations", day(40), asOf)) as any).rows as any[];
let obl = await oblRows(TODAY);
check("obligations: 5,000 under unidentified receipts", obl.some((x) => x.section === "obl" && x.line === "unidentified" && x.amountMinor === 500_000), j(obl.filter((x) => x.section === "obl")));
check("…and not there the day before it came in", !(await oblRows(day(11))).some((x) => x.line === "unidentified"));

step("3. Allocated to payments — one line, the money counted once");
const i1 = await invoice(300_000), i2 = await invoice(200_000), i3 = await invoice(900_000);
const a = await pay(i1, 300_000, D3, "FT-A");
const b = await pay(i2, 200_000, D2, "FT-B");
const c = await pay(i3, 900_000, D1, "FT-C");
const balWithPayments = await balance();
check("the payments, recorded as Sales sent them, made lines of their own (5,000 counted twice over)", balWithPayments === balAfterFee + 1_400_000, j([balAfterFee, balWithPayments]));
const cands = await ur.receiptCandidates(org, r1.id);
check("candidates: the payments around its day, none strong (none is 5,000)", cands.some((x) => x.paymentId === String(a.p.id)) && !cands.some((x) => x.strong), j(cands.map((x) => [x.invoiceNumber, x.amountMinor, x.strong, x.blocked])));
check("…the 9,000 one blocked: more than is open", !!cands.find((x) => x.paymentId === String(c.p.id))?.blocked);
r1 = await ur.allocateReceipt(org, me, r1.id, { invoiceId: i1, paymentId: String(a.p.id) });
check("3,000 allocated: part allocated, 2,000 left", r1.status === "part_allocated" && r1.allocatedMinor === 300_000 && r1.leftMinor === 200_000, j(r1));
const pa = await paymentOf(i1, String(a.p.id));
check("…the payment's own line gone; it names the receipt", !pa.bankTransactionId && String(pa.unidentifiedReceiptId) === r1.id && !(await db.collection("banktransactions").findOne({ "matches.referenceNumber": "INV-00001", "matches.type": "invoice", amountMinor: 300_000 })), j(pa));
check("…the balance down by 3,000 — now counted once", (await balance()) === balWithPayments - 300_000);
check("…a second allocation of the same payment refused", !(await refused(ur.allocateReceipt(org, me, r1.id, { invoiceId: i1, paymentId: String(a.p.id) }), /allocated from an unidentified receipt already/)));
check("…more than is left refused", !(await refused(ur.allocateReceipt(org, me, r1.id, { invoiceId: i3, paymentId: String(c.p.id) }), /has AED 2,000\.00 left/)));
r1 = await ur.allocateReceipt(org, me, r1.id, { invoiceId: i2, paymentId: String(b.p.id) });
check("2,000 more: allocated in full", r1.status === "allocated" && r1.leftMinor === 0 && r1.allocations.length === 2, j(r1));
check("…the account: the receipt's 5,000 + the 9,000 payment, nothing twice", (await balance()) === balAfterFee + 900_000, j([await balance(), balAfterFee]));
const line1 = await db.collection("banktransactions").findOne({ _id: new Types.ObjectId(typed.id) }) as any;
check("…the receipt's line matched to the receipt and both invoices", line1.matches.length === 3 && line1.matches.filter((m: any) => m.type === "invoice").length === 2, j(line1.matches));
obl = await oblRows(TODAY);
check("…no longer a liability", !obl.some((x) => x.line === "unidentified"));
check("…but a liability as it stood before the allocations", (await oblRows(D9)).some((x) => x.line === "unidentified" && x.amountMinor === 500_000));
check("the invoice can't edit or delete an allocated payment", !(await refused(deletePayment(org, i1, String(a.p.id)) as Promise<unknown>, /allocated from unidentified receipt UR-00001/)));
check("nothing left to allocate once allocated in full", !(await refused(ur.allocateReceipt(org, me, r1.id, { invoiceId: i3, paymentId: String(c.p.id) }), /nothing left to allocate/)));

step("4. Taken back");
const alloc = r1.allocations.find((x) => x.invoiceNumber === "INV-00002")!;
r1 = await ur.unallocateReceipt(org, me, r1.id, alloc.id, { reason: "wrong student" });
const pb = await paymentOf(i2, String(b.p.id));
check("part allocated again, 2,000 open", r1.status === "part_allocated" && r1.leftMinor === 200_000 && !!r1.allocations.find((x) => x.id === alloc.id)?.reversed, j(r1));
check("…the payment has its own line again, and no receipt", !!pb.bankTransactionId && !pb.unidentifiedReceiptId, j(pb));
check("…the balance counts the 2,000 twice again until it is allocated right", (await balance()) === balAfterFee + 900_000 + 200_000);
check("…taking it back twice refused", !(await refused(ur.unallocateReceipt(org, me, r1.id, alloc.id, { reason: "again" }), /taken back already/)));

step("5. From a reconciliation's statement line; sent back; voided");
const sess = await banking.startReconciliation(org, bank, { statementDate: TODAY, statementBalanceMinor: 0, periodFrom: day(15), periodTo: TODAY, openingBalanceMinor: 0, notes: "" } as never);
let chk = await st.checkStatement(org, bank, sess.id, { lines: [{ date: D2, description: "INWARD REMIT 7788", reference: "IR-7788", amountMinor: 75_000, balanceMinor: null }], fileName: "s.csv" } as never);
const idx = chk.check.lines.find((l) => l.amountMinor === 75_000)!.index;
check("the statement line isn't in the books", chk.check.lines.find((l) => l.index === idx)?.status === "not_in_books");
chk = await st.statementLineAsUnidentified(org, bank, sess.id, idx, me);
check("held as an unidentified receipt: the line matches now", chk.check.lines.find((l) => l.index === idx)?.status === "matched", j(chk.check.lines.find((l) => l.index === idx)));
let r2 = (await ur.listReceipts(org, unidentifiedReceiptQuerySchema.parse({ q: "IR-7788" }))).data[0]!;
check("…UR-00002, 750.00, its own line", r2?.receiptNumber === "UR-00002" && r2.amountMinor === 75_000 && !!r2.bankLine, j(r2));
const balBeforeReturn = await balance();
check("sending back needs a day not before it came", !(await refused(ur.returnReceipt(org, me, r2.id, { returnedOn: day(5), reason: "not ours" }), /before it came in/)));
r2 = await ur.returnReceipt(org, me, r2.id, { returnedOn: TODAY, reference: "RT-1", reason: "not ours, bank reversed" });
check("sent back: returned, the 750 out of the account", r2.status === "returned" && r2.leftMinor === 0 && (await balance()) === balBeforeReturn - 75_000, j(r2));
check("…can't be voided or allocated now", !(await refused(ur.voidReceipt(org, me, r2.id, { reason: "oops" }), /sent back/))
  && !(await refused(ur.allocateReceipt(org, me, r2.id, { invoiceId: i3, paymentId: String(c.p.id) }), /returned/)));
const typed3 = await banking.addTransaction(org, bank, { date: D1, description: "CASH DEP", reference: "", amountMinor: 12_000 } as never);
const r3 = await ur.createReceipt(org, me, { bankTransactionId: typed3.id });
const v3 = await ur.voidReceipt(org, me, r3.id, { reason: "it was the owner's" });
const l3 = await db.collection("banktransactions").findOne({ _id: new Types.ObjectId(typed3.id) }) as any;
check("voided one that took a line on: the line stays, matched to nothing", v3.status === "voided" && !!l3 && l3.matches.length === 0 && l3.status === "unmatched", j(l3));
const r4 = await ur.createReceipt(org, me, { bankAccountId: bank, receivedOn: D1, amountMinor: 33_300, reference: "X-1" });
const balR4 = await balance();
await ur.voidReceipt(org, me, r4.id, { reason: "typed by mistake" });
check("voided one that made its line: the line goes", (await balance()) === balR4 - 33_300 && !(await db.collection("banktransactions").findOne({ _id: new Types.ObjectId(r4.bankLine!.id) })));
check("one with money allocated can't be voided", !(await refused(ur.voidReceipt(org, me, r1.id, { reason: "no" }), /take those back first/)));

step("6. The list and its cards");
const t1 = await banking.addTransaction(org, bank, { date: day(20), description: "OLD", reference: "", amountMinor: 10_000 } as never);
await ur.createReceipt(org, me, { bankTransactionId: t1.id });
const sum = await ur.receiptSummary(org, unidentifiedReceiptQuerySchema.parse({}));
const aed = sum.byCurrency.find((x) => x.currency === "AED");
check("cards: 2 pending — 2,000 (9 days) + 100 (20 days)", aed?.count === 2 && aed.leftMinor === 210_000, j(sum));
check("…by age: 8–15 days 2,000; above 15 days 100", aed?.bands.find((x) => x.key === "d8_15")?.leftMinor === 200_000 && aed?.bands.find((x) => x.key === "d16")?.leftMinor === 10_000, j(aed?.bands));
check("filter: pending", (await ur.listReceipts(org, unidentifiedReceiptQuerySchema.parse({ status: "pending" }))).meta.total === 2);
check("filter: above 15 days", (await ur.listReceipts(org, unidentifiedReceiptQuerySchema.parse({ age: "d16" }))).data.map((x) => x.amountMinor).join() === "10000");
check("search by an invoice it was allocated to", (await ur.listReceipts(org, unidentifiedReceiptQuerySchema.parse({ q: "INV-00001" }))).data.map((x) => x.receiptNumber).join() === "UR-00001");
const forPay = await ur.openReceiptsFor(org, { amountMinor: 200_000, currency: "AED", bankAccountId: bank, paidOn: D9 });
check("a 2,000 payment: UR-00001 suggested, strong", forPay[0]?.receiptNumber === "UR-00001" && forPay[0]?.strong === true, j(forPay.map((x) => [x.receiptNumber, x.strong])));
const updated = await ur.updateReceipt(org, (await ur.listReceipts(org, unidentifiedReceiptQuerySchema.parse({ age: "d16" }))).data[0]!.id, { customerId: String(CUST), assignedToId: me, notes: "Asked Sales" });
check("held for a customer, assigned", updated.customer?.name === "Student One" && updated.assignedTo?.name === "Accountant Ammu");
obl = await oblRows(TODAY);
check("…in the position as a customer advance", obl.some((x) => x.line === "customer_advances" && x.amountMinor === 10_000) && obl.some((x) => x.line === "unidentified" && x.amountMinor === 200_000), j(obl.filter((x) => x.section === "obl")));

console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
await mongoose.disconnect();
process.exit(failures ? 1 : 0);
