/**
 * scripts/link-course-payment.ts against a scratch database: a bonus approved after the same payment had been typed
 * on the client's invoice by hand made a second invoice; its payment was deleted off it. The request is linked to the
 * payment already on the first invoice (its receipt number given to it), CS Portal told, the second invoice deleted —
 * no money added; the dry run and the refusals changing nothing; a second run changing nothing either.
 *
 * Run through scripts/link-course-payment-e2e.sh (throwaway mongod, no .env anywhere).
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
const { TetraDepositModel } = await import("../modules/tetra-deposit/tetra-deposit.model");
const { linkCoursePayment } = await import("./link-course-payment");

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const j = (v: unknown) => JSON.stringify(v).slice(0, 500);
const refusal = async (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);

await mongoose.connect(uri);
if (mongoose.connection.host !== "127.0.0.1") { console.error("Refusing: not 127.0.0.1"); process.exit(1); }
await mongoose.connection.db!.dropDatabase();
const db = mongoose.connection.db!;
const dir = mkdtempSync(`${tmpdir()}/link-course-payment-e2e-`);

const org = await Organization.create({ name: "Delta HQ E2E", baseCurrency: "AED" });
const CUST = new Types.ObjectId(), OTHER = new Types.ObjectId();
await db.collection("customers").insertMany([
  { _id: CUST, organizationId: org._id, customerCode: "CUST-00001", name: "Client One", email: "one@e2e.local", phone: "+971500000000" },
  { _id: OTHER, organizationId: org._id, customerCode: "CUST-00002", name: "Client Two", email: "two@e2e.local", phone: "+971500000001" },
]);
let n = 0;
const line = { description: "DSLP — course", quantity: 1, unitPriceMinor: 2_000_000, discountPct: 0, taxes: [], lineSubtotalMinor: 2_000_000, discountMinor: 0, taxableMinor: 2_000_000, taxTotalMinor: 0, lineTotalMinor: 2_000_000 };
const invoice = (o: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(), organizationId: org._id, invoiceNumber: `IN-${String(++n).padStart(5, "0")}`, customerId: CUST, customerName: "Client One",
  salespersonId: new Types.ObjectId(), salespersonName: "CS", issueDate: new Date("2026-12-04"), dueDate: new Date("2027-01-08"), currency: "AED", exchangeRate: 1,
  taxInclusive: true, status: "sent", lineItems: [line], subtotalMinor: 2_000_000, discountTotalMinor: 0, taxBreakdown: [], taxTotalMinor: 0, roundOffMinor: 0,
  totalMinor: 2_000_000, baseTotalMinor: 2_000_000, amountPaidMinor: 0, balanceMinor: 2_000_000, approval: { state: "not_required" }, payments: [],
  createdAt: new Date(), updatedAt: new Date(), ...o,
});
const typedPay = { _id: new Types.ObjectId(), method: "tamara", amountMinor: 200_000, paidOn: new Date("2026-12-04"), reference: "TAMARA-ORDER-1", proofUrl: "https://files.e2e.test/typed.png", bankAccountId: new Types.ObjectId() };
// Typed by hand: AED 2,000 of the 20,000 fee, part paid.
const A = invoice({ status: "partial", amountPaidMinor: 200_000, balanceMinor: 1_800_000, payments: [typedPay] });
// Made by the bonus's approval; its payment since deleted off it.
const B = invoice({ issueDate: new Date("2026-12-09"), dueDate: new Date("2026-12-09"), external: { source: "tetra-course", externalId: "bonus-1", flags: [] } });
const C = invoice({ customerId: OTHER, customerName: "Client Two" });
// A second payment and its own invoice, for the refusals.
const D = invoice({ status: "partial", amountPaidMinor: 400_000, balanceMinor: 1_600_000, payments: [{ ...typedPay, _id: new Types.ObjectId(), reference: "R-1" }, { ...typedPay, _id: new Types.ObjectId(), reference: "R-2" }] });
await db.collection("invoices").insertMany([A, B, C, D] as any[]);
await db.collection("tetradeposits").insertOne({
  organizationId: org._id, externalId: "bonus-1", type: "BONUS", status: "approved", amountMinor: 54_496, currency: "USD", events: [], proofUrl: "https://files.e2e.test/bonus.png",
  courseInvoice: { invoiceId: B._id, invoiceNumber: B.invoiceNumber, paymentId: new Types.ObjectId(), receiptNumber: "RCT-00148", created: true, amountMinor: 200_000, currency: "AED" },
  decision: { approvedAmountMinor: 54_496, decidedByName: "super admin", decidedAt: new Date() },
});
const told: string[] = [];
const tell = async (id: string) => { told.push(id); return "CS Portal has it (stand-in)"; };
const load = (x: { _id: Types.ObjectId }) => Invoice.findById(x._id).lean<any>();
const base = { from: B.invoiceNumber, to: A.invoiceNumber, tell, dir };

step("Dry run and refusals: nothing changes");
const dry = await linkCoursePayment({ ...base, write: false });
check("the dry run says what it would do", dry.lines.some((l) => /receipt RCT-00148; IN-00001 stays paid AED 2,000\.00, balance AED 18,000\.00/.test(l)) && dry.lines.some((l) => /IN-00002 .* deleted/.test(l)), dry.lines.join("\n"));
check("…and changes nothing", !!(await load(B)) && !(await load(A)).payments[0].externalRef && !dry.backupFile && told.length === 0);
check("another client's invoice: refused", /not the same client's/.test(await refusal(linkCoursePayment({ ...base, to: C.invoiceNumber, write: true }))));
check("two payments on --to and no --reference: refused", /has 2 payments — say which with --reference/.test(await refusal(linkCoursePayment({ ...base, to: D.invoiceNumber, write: true }))));
check("a reference on no payment: refused", /No single payment .* reference NOPE/.test(await refusal(linkCoursePayment({ ...base, reference: "NOPE", write: true }))));
await Invoice.updateOne({ _id: A._id }, { $set: { "payments.0.amountMinor": 150_000 } });
check("a payment that is not the request's amount: refused", /not the same money/.test(await refusal(linkCoursePayment({ ...base, write: true }))));
await Invoice.updateOne({ _id: A._id }, { $set: { "payments.0.amountMinor": 200_000 } });
await Invoice.updateOne({ _id: C._id }, { $set: { payments: [{ _id: new Types.ObjectId(), method: "card", amountMinor: 100, paidOn: new Date(), receiptNumber: "RCT-00148" }] } });
check("the receipt number on another payment: refused, saying where", /RCT-00148 is already a receipt on IN-00003/.test(await refusal(linkCoursePayment({ ...base, write: true }))));
await Invoice.updateOne({ _id: C._id }, { $set: { payments: [] } });
await Invoice.updateOne({ _id: B._id }, { $set: { payments: [{ _id: new Types.ObjectId(), method: "card", amountMinor: 100, paidOn: new Date() }] } });
check("--from still with a payment: refused, pointing at move-course-payment", /use move-course-payment/.test(await refusal(linkCoursePayment({ ...base, write: true }))));
await Invoice.updateOne({ _id: B._id }, { $set: { payments: [] } });
check("after the refusals: nothing changed", !!(await load(B)) && !(await load(A)).payments[0].externalRef && told.length === 0
  && (await TetraDepositModel.findOne({ externalId: "bonus-1" }).lean<any>())?.courseInvoice?.invoiceNumber === B.invoiceNumber);

step("--write");
const done = await linkCoursePayment({ ...base, reference: "TAMARA-ORDER-1", write: true });
const a = await load(A);
const p = a.payments[0];
check("the payment on the first invoice is the request's, with its receipt number — nothing else about it changed",
  a.payments.length === 1 && p.externalRef === "tetra:bonus-1" && p.receiptNumber === "RCT-00148" && p.amountMinor === 200_000 && p.reference === "TAMARA-ORDER-1"
  && p.proofUrl === "https://files.e2e.test/typed.png" && String(p.bankAccountId) === String(typedPay.bankAccountId), j(p));
check("the first invoice: still AED 2,000 paid, AED 18,000 left, part paid", a.amountPaidMinor === 200_000 && a.balanceMinor === 1_800_000 && a.status === "partial", j({ p: a.amountPaidMinor, b: a.balanceMinor, s: a.status }));
check("the second invoice deleted", !(await load(B)));
const dep = await TetraDepositModel.findOne({ externalId: "bonus-1" }).lean<any>();
check("the request points at the first invoice, that payment and RCT-00148, its event says so, and CS Portal was told",
  dep?.courseInvoice?.invoiceNumber === A.invoiceNumber && String(dep?.courseInvoice?.paymentId) === String(typedPay._id) && dep?.courseInvoice?.receiptNumber === "RCT-00148"
  && dep?.courseInvoice?.created === false && dep?.events?.some((e: any) => e.kind === "moved" && /linked from IN-00002/.test(e.text)) && told.length === 1 && told[0] === String(dep?._id), j(dep?.courseInvoice));
check("a backup of both invoices and the request, as they were", !!done.backupFile && JSON.parse(await Bun.file(done.backupFile!).text()).from?.invoiceNumber === B.invoiceNumber);

step("Run again");
const again = await linkCoursePayment({ ...base, write: true });
const a2 = await load(A);
check("nothing changed twice: the same payment, the same money; CS Portal told again", a2.payments.length === 1 && a2.amountPaidMinor === 200_000
  && again.lines.some((l) => /already the request's/.test(l)) && again.lines.some((l) => /IN-00002 already deleted/.test(l)) && told.length === 2, again.lines.join("\n"));
check("the request's event written once", (await TetraDepositModel.findOne({ externalId: "bonus-1" }).lean<any>())?.events?.filter((e: any) => e.kind === "moved").length === 1);

await mongoose.disconnect();
console.log(`\n${failures ? `\x1b[31m${failures} of ${checks} checks failed\x1b[0m` : `\x1b[32m${checks}/${checks} checks passed\x1b[0m`}`);
process.exit(failures ? 1 : 0);
