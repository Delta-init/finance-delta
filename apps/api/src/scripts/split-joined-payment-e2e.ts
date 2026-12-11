/**
 * scripts/split-joined-payment.ts against a scratch database: two transfers in one CS Portal request, recorded on a
 * pro-forma as one payment with one tax invoice, split — the payment kept as the first (its receipt and tax invoice,
 * the VAT following its amount, its bank line), the second recorded beside it (its own day, reference, receipt, tax
 * invoice and bank line); the paid amount unchanged; the dry run and the refusals changing nothing; a second run neither.
 *
 * Run through scripts/split-joined-payment-e2e.sh (throwaway mongod, no .env anywhere).
 */
import mongoose, { Types } from "mongoose";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}
const { Organization } = await import("../modules/organization/organization.model");
const { Invoice } = await import("../modules/invoice/invoice.model");
const { BankTransaction } = await import("../modules/banking/bank-transaction.model");
const { TetraDepositModel } = await import("../modules/tetra-deposit/tetra-deposit.model");
const { createBankAccount } = await import("../modules/banking/banking.service");
const { recordPayment } = await import("../modules/invoice/invoice.service");
const { splitJoinedPayment } = await import("./split-joined-payment");

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const j = (v: unknown) => JSON.stringify(v).slice(0, 600);
const refusal = async (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);

await mongoose.connect(uri);
if (mongoose.connection.host !== "127.0.0.1") { console.error("Refusing: not 127.0.0.1"); process.exit(1); }
await mongoose.connection.db!.dropDatabase();
const db = mongoose.connection.db!;
const dir = mkdtempSync(`${tmpdir()}/split-joined-payment-e2e-`);

const org = await Organization.create({ name: "Delta HQ E2E", baseCurrency: "AED" });
const ORG = String(org._id);
const bank = await createBankAccount(ORG, { accountName: "Delta Bank", currency: "AED", accountType: "current", openingBalanceMinor: 0, openingDate: "2026-01-01" } as never);
const CUST = new Types.ObjectId();
await db.collection("customers").insertOne({ _id: CUST, organizationId: org._id, customerCode: "CUST-00001", name: "Client One", email: "one@e2e.local", phone: "+971500000000" });
// A pro-forma: AED 91,850 with 5% VAT inside, AED 33,023.25 paid before.
const TOTAL = 9_185_000, TAX = 437_381;
const invId = new Types.ObjectId();
await db.collection("invoices").insertOne({
  _id: invId, organizationId: org._id, invoiceNumber: "IN-00420", customerId: CUST, customerName: "Client One", salespersonId: new Types.ObjectId(), salespersonName: "CS",
  issueDate: new Date("2026-11-14"), dueDate: new Date("2026-12-14"), currency: "AED", exchangeRate: 1, taxInclusive: true, status: "partial",
  lineItems: [{ description: "DGMP — course", quantity: 1, unitPriceMinor: TOTAL, discountPct: 0, taxes: [{ code: "VAT5", rate: 5, amountMinor: TAX }], lineSubtotalMinor: TOTAL, discountMinor: 0, taxableMinor: TOTAL - TAX, taxTotalMinor: TAX, lineTotalMinor: TOTAL }],
  subtotalMinor: TOTAL - TAX, discountTotalMinor: 0, taxBreakdown: [{ code: "VAT5", rate: 5, amountMinor: TAX }], taxTotalMinor: TAX, roundOffMinor: 0, totalMinor: TOTAL, baseTotalMinor: TOTAL,
  amountPaidMinor: 0, balanceMinor: TOTAL, approval: { state: "not_required" }, payments: [], proforma: { at: new Date("2026-11-14") },
  external: { source: "tetra-course", externalId: "course:x:dgmp", flags: [] }, createdAt: new Date(), updatedAt: new Date(),
});
const pay = (amountMinor: number, paidOn: string, reference: string, ext: string) => recordPayment(ORG, String(invId), {
  method: "bank_transfer", amountMinor, paidOn, reference, notes: "Course payment from CS Portal", accountName: "", chargesMinor: 0, bankAccountId: bank.id,
} as never, undefined, { externalRef: ext, proofUrl: `https://files.e2e.test/${ext}.png` });
await pay(3_302_325, "2026-11-16", "EARLIER-1", "tetra:earlier");
// The two transfers, recorded as one.
await pay(3_842_650, "2026-12-06", "PHUB1,PHUB2", "tetra:req1");
await Invoice.updateOne({ _id: invId, "payments.externalRef": "tetra:req1" }, { $set: { "payments.$.receiptNumber": "RCT-00144" } });
await db.collection("tetradeposits").insertOne({
  organizationId: org._id, externalId: "req1", type: "BONUS", status: "approved", amountMinor: 1_047_044, currency: "USD", events: [],
  payments: [
    { method: "Bank Transfer", amountMinor: 2_196_325, currency: "AED", receiptUrl: "https://files.e2e.test/22k.jpeg", receiptName: "22k.jpeg" },
    { method: "Bank Transfer", amountMinor: 1_646_325, currency: "AED", receiptUrl: "https://files.e2e.test/16k.jpeg", receiptName: "16k.jpeg" },
  ],
  courseInvoice: { invoiceId: invId, invoiceNumber: "IN-00420", receiptNumber: "RCT-00144", amountMinor: 3_842_650, currency: "AED", created: false },
  decision: { approvedAmountMinor: 1_047_044, decidedByName: "accounts", decidedAt: new Date(), transactionId: "PHUB1,PHUB2" },
});
const load = () => Invoice.findById(invId).lean<any>();
const joined = (await load()).payments.find((p: any) => p.externalRef === "tetra:req1");
const ti = joined?.taxInvoice?.number;
const linesOf = async () => (await BankTransaction.find({ accountId: new Types.ObjectId(bank.id) }).sort({ date: 1 }).lean<any[]>()).map((l) => ({ amount: l.amountMinor, date: l.date.toISOString().slice(0, 10), ref: l.reference }));
const base = { invoice: "IN-00420", receipt: "RCT-00144", refs: ["PHUB1", "PHUB2"], dates: ["2026-12-06", "2026-12-07"], dir };

step("Before");
check("one AED 38,426.50 payment with its tax invoice and one bank line", !!ti && joined.amountMinor === 3_842_650 && (await linesOf()).length === 2 && (await load()).amountPaidMinor === 7_144_975, j({ ti, lines: await linesOf() }));

step("Dry run and refusals: nothing changes");
const dry = await splitJoinedPayment({ ...base, write: false });
check("the dry run says what it would do", dry.lines.some((l) => /1\. AED 21,963\.25 · 2026-12-06 · ref PHUB1 · keeps RCT-00144 and TI-/.test(l)) && dry.lines.some((l) => /2\. AED 16,463\.25 · 2026-12-07 · ref PHUB2 · new receipt and tax invoice/.test(l)), dry.lines.join("\n"));
check("…and changes nothing", (await load()).payments.length === 2 && !dry.backupFile);
check("--refs of the wrong count: refused", /gives 1 references for 2/.test(await refusal(splitJoinedPayment({ ...base, refs: ["PHUB1"], write: true }))));
check("the same reference twice: refused", /given to two/.test(await refusal(splitJoinedPayment({ ...base, refs: ["PHUB1", "phub1"], write: true }))));
check("a reference already on another payment: refused", /EARLIER-1/i.test(await refusal(splitJoinedPayment({ ...base, refs: ["PHUB1", "EARLIER-1"], write: true }))));
// The payment's own reference, shared with an old payment elsewhere: kept, not refused (as editing one).
await Invoice.updateOne({ _id: invId, "payments.externalRef": "tetra:earlier" }, { $set: { "payments.$.reference": "PHUB1,PHUB2" } });
check("its own reference, shared with another payment: not refused", (await splitJoinedPayment({ ...base, refs: ["PHUB1,PHUB2", "PHUB2"], write: false })).lines.length > 0);
await Invoice.updateOne({ _id: invId, "payments.externalRef": "tetra:earlier" }, { $set: { "payments.$.reference": "EARLIER-1" } });
check("a day written wrong: refused", /YYYY-MM-DD/.test(await refusal(splitJoinedPayment({ ...base, dates: ["2026-12-06", "7 Dec"], write: true }))));
check("a receipt that isn't a CS Portal payment's, or not there: refused", /not on IN-00420/.test(await refusal(splitJoinedPayment({ ...base, receipt: "RCT-09999", write: true }))));
await BankTransaction.updateMany({ amountMinor: 3_842_650 }, { $set: { isReconciled: true, reconciledSessionId: "s1" } });
const rec = await refusal(splitJoinedPayment({ ...base, write: true }));
check("its bank line reconciled: refused", rec.length > 0, rec);
await BankTransaction.updateMany({ amountMinor: 3_842_650 }, { $set: { isReconciled: false }, $unset: { reconciledSessionId: 1 } });
check("after the refusals: nothing changed", (await load()).payments.length === 2 && (await load()).payments[1].amountMinor === 3_842_650);

step("--write");
const done = await splitJoinedPayment({ ...base, write: true });
const a = await load();
const p1 = a.payments.find((p: any) => p.externalRef === "tetra:req1");
const p2 = a.payments.find((p: any) => p.externalRef === "tetra:req1#2");
check("the first part: AED 21,963.25 on 6 Dec, ref PHUB1, RCT-00144 and its tax invoice kept, the VAT on 21,963.25",
  p1?.amountMinor === 2_196_325 && p1?.paidOn.toISOString().slice(0, 10) === "2026-12-06" && p1?.reference === "PHUB1" && p1?.receiptNumber === "RCT-00144"
  && p1?.taxInvoice?.number === ti && p1?.taxInvoice?.taxMinor === Math.round((2_196_325 * TAX) / TOTAL) && /part 1 of 2/.test(p1?.notes ?? ""), j(p1));
check("the second: AED 16,463.25 on 7 Dec, ref PHUB2, its own receipt file, a new receipt number and tax invoice, the same account",
  p2?.amountMinor === 1_646_325 && p2?.paidOn.toISOString().slice(0, 10) === "2026-12-07" && p2?.reference === "PHUB2" && p2?.proofUrl === "https://files.e2e.test/16k.jpeg"
  && /^RCT-\d+$/.test(p2?.receiptNumber ?? "") && p2?.receiptNumber !== "RCT-00144" && /^TI-\d+$/.test(p2?.taxInvoice?.number ?? "") && p2?.taxInvoice?.number !== ti
  && String(p2?.bankAccountId) === bank.id, j(p2));
check("the invoice: still AED 71,449.75 paid, AED 20,400.25 left", a.amountPaidMinor === 7_144_975 && a.balanceMinor === 2_040_025 && a.status === "partial", j({ p: a.amountPaidMinor, b: a.balanceMinor, s: a.status }));
const ls = await linesOf();
check("Delta Bank: a line each, 21,963.25 on 6 Dec and 16,463.25 on 7 Dec, the total as it was",
  ls.length === 3 && ls.some((l) => l.amount === 2_196_325 && l.date === "2026-12-06") && ls.some((l) => l.amount === 1_646_325 && l.date === "2026-12-07") && ls.reduce((s, l) => s + l.amount, 0) === 7_144_975, j(ls));
const dep = await TetraDepositModel.findOne({ externalId: "req1" }).lean<any>();
check("the request keeps each payment's reference and its history says so", j(dep?.decision?.payments) === j([{ reference: "PHUB1", method: "" }, { reference: "PHUB2", method: "" }])
  && dep?.events?.some((e: any) => /Split on IN-00420 into its 2 payments/.test(e.text)), j(dep?.decision));
check("a backup was saved", !!done.backupFile && JSON.parse(await Bun.file(done.backupFile!).text()).invoice?.invoiceNumber === "IN-00420");

step("Run again");
const again = await splitJoinedPayment({ ...base, write: true });
check("already split: nothing done", again.lines.some((l) => /Already split/.test(l)) && (await load()).payments.length === 3 && (await linesOf()).length === 3, again.lines.join("\n"));

await mongoose.disconnect();
console.log(`\n${failures ? `\x1b[31m${failures} of ${checks} checks failed\x1b[0m` : `\x1b[32m${checks}/${checks} checks passed\x1b[0m`}`);
process.exit(failures ? 1 : 0);
