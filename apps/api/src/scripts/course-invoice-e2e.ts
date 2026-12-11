/**
 * Course payments from CS Portal become invoices with receipts (the
 * user, 2026-10-12) — finance's services in this process, a real CS
 * Portal taking the decisions:
 *
 *   1. An upgrade's first approved payment makes its invoice — the upgrade's
 *      price, AED, issued on the day paid — and records the payment with a
 *      receipt number; the next goes on the same invoice; more than is left is
 *      refused and stays pending. A new upgrade (a course change) is a new invoice.
 *   2. A bonus's course payment (USD; the AED paid at 3.67) makes an invoice for
 *      what was paid plus the balance, and the next for the course goes on it;
 *      an amount the accountant changed is converted at 3.67.
 *   3. The student's sales-CRM enrolment for the same course, with a balance,
 *      takes it; a bundle ("MBT + DWT") never does.
 *   4. A bonus with no course money makes no invoice; a student with no email
 *      is refused and stays pending.
 *   5. CS Portal keeps the invoice and receipt on the payment or bonus.
 *   6. Recorded once, however often it is retried.
 *   7. The backfill: an old approved one is listed, recorded, sent again —
 *      CS Portal keeps the invoice from the repeat — and one with an
 *      invoice typed by hand since is left alone.
 *
 * Run through scripts/course-invoice-e2e.sh. Scratch databases only.
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
const commissionUri = process.env.COMMISSION_MONGO_URI ?? "";
const commissionDb = process.env.COMMISSION_MONGO_DB ?? "";
for (const [name, value] of [["MONGODB_URI", uri], ["COMMISSION_MONGO_URI", `${commissionUri}/${commissionDb}`]]) {
  if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(value!) || !/e2e/i.test(value!)) {
    console.error(`Refusing to run: ${name} must be a scratch e2e database on 127.0.0.1, got "${value}"`);
    process.exit(1);
  }
}

const { inboundTetraDepositSchema } = await import("@delta/shared");
const { Organization } = await import("../modules/organization/organization.model");
const { User } = await import("../modules/user/user.model");
const { Invoice } = await import("../modules/invoice/invoice.model");
const { Customer } = await import("../modules/customer/customer.model");
const { TetraDepositModel } = await import("../modules/tetra-deposit/tetra-deposit.model");
const svc = await import("../modules/tetra-deposit/tetra-deposit.service");
const { createInvoice, recordPayment } = await import("../modules/invoice/invoice.service");
const { findOrCreateCustomer } = await import("../modules/customer/customer.service");
const { backfillCourseInvoices } = await import("./course-invoice-backfill");

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const j = (v: unknown) => JSON.stringify(v).slice(0, 400);

await mongoose.connect(uri);
const tc = await mongoose.createConnection(commissionUri, { dbName: commissionDb }).asPromise();
if (mongoose.connection.host !== "127.0.0.1" || tc.host !== "127.0.0.1") { console.error("Refusing: not 127.0.0.1"); process.exit(1); }
await mongoose.connection.db!.dropDatabase();
for (const c of await tc.db!.listCollections().toArray()) await tc.db!.collection(c.name).deleteMany({});
const tcPayments = tc.db!.collection("course_payments");
const tcTxs = tc.db!.collection("funding_transactions");

const org = await Organization.create({ name: "Delta HQ E2E", baseCurrency: "AED" });
const ORG = String(org._id);
const asha = await User.create({ name: "Asha Accountant", email: "asha@e2e-course.test", passwordHash: "x", status: "active", memberships: [{ organizationId: org._id, roleId: new Types.ObjectId(), status: "active" }] });
const auth = { userId: String(asha._id), organizationId: ORG, role: "accountant", permissions: ["tetra_deposit:approve"], isSuperAdmin: false };

let n = 0;
const student = (code: string, email = `${code.toLowerCase()}@e2e-course.test`) => ({ id: new Types.ObjectId().toString(), code, name: `Student ${code}`, email, level: "1", phone: "+971500000000" });
/** A request as CS Portal sends it, received here; its twin in CS Portal so the decision lands. */
async function arrive(over: Record<string, unknown>) {
  const externalId = new Types.ObjectId();
  const input = inboundTetraDepositSchema.parse({ externalId: String(externalId), requestedBy: "Cara CS", paymentMethod: "Card", screenshotUrl: "https://files.e2e.test/r.png", ...over });
  if (input.type === "COURSE_UPGRADE") {
    await tcPayments.insertOne({ _id: externalId, upgrade_id: String(input.coursePayment?.upgradeId ?? ""), student_id: input.student.id, amount_aed: input.amountMinor / 100, status: "pending", finance_approval: { state: "sent" }, recorded_at: new Date().toISOString() });
  } else {
    await tcTxs.insertOne({ _id: externalId, type: "BONUS", status: "PENDING", student_id: input.student.id, student_name: input.student.name, amount_usd: input.amountMinor / 100, finance_approval: { state: "sent" }, course_payment: { product: input.coursePayment?.product } });
  }
  return svc.intakeTetraDeposit(ORG, input);
}
const approve = (id: string, amountMinor: number, tx = `TX-${++n}`) => svc.decideTetraDeposit(auth as never, id, { decision: "approved", amountMinor, transactionId: tx, paymentMethod: "", mt5Login: "", note: "" } as never);
const tryApprove = async (id: string, amountMinor: number) => { try { return { ok: true, r: await approve(id, amountMinor) } as const; } catch (e) { return { ok: false, message: (e as Error).message } as const; } };
const row = (id: string) => TetraDepositModel.findById(id).lean<any>();
const invoiceOf = async (id: string) => { const r = await row(id); return r?.courseInvoice?.invoiceId ? Invoice.findById(r.courseInvoice.invoiceId).lean<any>() : null; };
const upgradeCp = (upgradeId: string, price: number, extra: Record<string, unknown> = {}) => ({ product: "DSLP Offer", kind: "partial", withBonus: true, bonusUsd: 500, price, priceCurrency: "AED", upgradeId, paidOn: "2026-10-10", ...extra });

/* ── 1. An upgrade ─────────────────────────────────────────────────────── */
step("1. A course upgrade's payments: one invoice, a receipt each");
const s1 = student("STU-1");
const up1 = new Types.ObjectId().toString();
const p1 = await arrive({ type: "COURSE_UPGRADE", amountMinor: 500_000, currency: "AED", student: s1, coursePayment: upgradeCp(up1, 20_000, { paidTodayAed: 5000, balanceAed: 15000 }) });
const a1 = await approve(p1.id, 500_000);
const i1 = await invoiceOf(p1.id);
check("the first payment makes the invoice: the upgrade's AED 20,000, issued the day it was paid",
  i1?.totalMinor === 2_000_000 && i1?.currency === "AED" && i1?.issueDate?.toISOString().slice(0, 10) === "2026-10-10" && i1?.external?.source === "tetra-course", j(i1 && { t: i1.totalMinor, c: i1.currency, d: i1.issueDate, e: i1.external }));
check("…for the student as the client, found by email (made, with the phone CS Portal sent)",
  String(i1?.customerId) === String((await Customer.findOne({ email: s1.email }).lean<any>())?._id) && (await Customer.findOne({ email: s1.email }).lean<any>())?.phone === "+971500000000");
check("…needs no approval of its own, and the payment is on it: AED 5,000 paid, 15,000 left, part paid",
  i1?.approval?.state === "not_required" && i1?.amountPaidMinor === 500_000 && i1?.balanceMinor === 1_500_000 && i1?.status === "partial", j(i1 && { a: i1.approval, p: i1.amountPaidMinor, b: i1.balanceMinor, s: i1.status }));
const pay1 = i1?.payments?.[0];
check("…with a receipt number, the day paid, the method and the transaction ID", pay1?.receiptNumber === "RCT-00001" && pay1?.paidOn?.toISOString().slice(0, 10) === "2026-10-10" && pay1?.method === "card" && pay1?.reference === "TX-1", j(pay1));
check("the accountant is told: invoice made, receipt emailed", /invoice made IN-\d+, receipt RCT-00001/.test(a1.message ?? ""), a1.message);
const tp1 = await tcPayments.findOne({ _id: new Types.ObjectId(p1.externalId) });
check("CS Portal keeps the invoice and receipt on the payment", tp1?.status === "approved" && tp1?.course_invoice?.invoice_number === i1?.invoiceNumber
  && tp1?.course_invoice?.receipt_number === "RCT-00001" && tp1?.course_invoice?.balance_minor === 1_500_000, j(tp1?.course_invoice));

const { EmailLog } = await import("../modules/email-log/email-log.model");
let mail: any = null;
for (let k = 0; k < 40 && !mail; k++) { mail = await EmailLog.findOne({ kind: "course_payment_receipt", to: s1.email }).lean(); if (!mail) await Bun.sleep(100); }
check("the client is emailed the receipt (logged, once)", /^Payment receipt RCT-00001/.test(String(mail?.subject ?? "")) && Boolean((await row(p1.id))?.courseInvoice?.emailedAt), j(mail));
{
  // Sent again (scripts/resend-course-receipts.ts — 2026-10-16, RCT-00001/2 cut off by the move script).
  const { resendCourseReceipt } = await import("../modules/tetra-deposit/course-invoice");
  const tries = () => EmailLog.countDocuments({ kind: "course_payment_receipt", to: s1.email, subject: /RCT-00001/ });
  const before = await tries();
  const again = await resendCourseReceipt(p1.id);
  check("a receipt whose email did not go is tried again, and says how it went", /^not sent: not_configured/.test(again) && (await tries()) === before + 1, `${again} · ${before} → ${await tries()}`);
  await EmailLog.updateMany({ kind: "course_payment_receipt", to: s1.email }, { $set: { state: "sent" } });
  const skipped = await resendCourseReceipt(p1.id);
  check("…one the log shows went is not sent twice", /^already sent \(RCT-00001\)/.test(skipped) && (await tries()) === before + 1, skipped);
  const forced = await resendCourseReceipt(p1.id, { force: true });
  check("…unless forced", /^not sent/.test(forced) && (await tries()) === before + 2, forced);
}

const p2 = await arrive({ type: "COURSE_UPGRADE", amountMinor: 1_500_000, currency: "AED", student: s1, coursePayment: upgradeCp(up1, 20_000, { paidTodayAed: 15000, balanceAed: 0, paidOn: "2026-10-11" }) });
await approve(p2.id, 1_500_000);
const i2 = await invoiceOf(p2.id);
check("the next payment goes on the same invoice — paid in full, receipt RCT-00002", String(i2?._id) === String(i1?._id) && i2?.status === "paid" && i2?.balanceMinor === 0 && i2?.payments?.[1]?.receiptNumber === "RCT-00002", j(i2 && { s: i2.status, b: i2.balanceMinor }));
check("…and still one invoice for the upgrade", (await Invoice.countDocuments({ "external.externalId": `upgrade:${up1}` })) === 1);

const p3 = await arrive({ type: "COURSE_UPGRADE", amountMinor: 10_000, currency: "AED", student: s1, coursePayment: upgradeCp(up1, 20_000, { paidTodayAed: 100 }) });
const r3 = await tryApprove(p3.id, 10_000);
check("more than is left is refused, in front of the accountant, and stays pending", !r3.ok && /already fully paid/i.test(r3.ok ? "" : r3.message) && (await row(p3.id))?.status === "pending", j(r3));
check("…and CS Portal was not told it was approved", (await tcPayments.findOne({ _id: new Types.ObjectId(p3.externalId) }))?.status === "pending");

const up2 = new Types.ObjectId().toString();
const p4 = await arrive({ type: "COURSE_UPGRADE", amountMinor: 1_000_000, currency: "AED", student: s1, coursePayment: upgradeCp(up2, 48_000, { product: "DQMP" }) });
await approve(p4.id, 1_000_000);
const i4 = await invoiceOf(p4.id);
check("a new upgrade (a course change) is a new invoice, for its own price", i4 && String(i4._id) !== String(i1?._id) && i4.totalMinor === 4_800_000 && i4.balanceMinor === 3_800_000, j(i4 && { t: i4.totalMinor, b: i4.balanceMinor }));

/* ── 2. A bonus's course payment ───────────────────────────────────────── */
step("2. A bonus's course payment (USD; AED paid at 3.67)");
const s2 = student("STU-2");
const bonusCp = (extra: Record<string, unknown>) => ({ product: "DSLP", kind: "partial", withBonus: true, bonusUsd: 500, price: 18370, priceCurrency: "AED", paidBeforeAed: 0, ...extra });
const b1 = await arrive({ type: "BONUS", amountMinor: 54_496, currency: "USD", student: s2, coursePayment: bonusCp({ paidTodayAed: 2000, balanceAed: 18000, paidOn: "2026-10-07" }) });
const ab1 = await approve(b1.id, 54_496);
const ib1 = await invoiceOf(b1.id);
check("it makes an invoice for what was paid plus the balance: AED 20,000, 2,000 paid", ib1?.totalMinor === 2_000_000 && ib1?.amountPaidMinor === 200_000 && ib1?.payments?.[0]?.receiptNumber === "RCT-00004", j(ib1 && { t: ib1.totalMinor, p: ib1.amountPaidMinor, r: ib1.payments?.[0]?.receiptNumber }));
check("…the payment notes the dollars asked", /\$544\.96|USD 544\.96/.test(ib1?.payments?.[0]?.notes ?? ""), ib1?.payments?.[0]?.notes);
const tb1 = await tcTxs.findOne({ _id: new Types.ObjectId(b1.externalId) });
check("CS Portal keeps the invoice on the bonus — which waits for a broker admin as before", tb1?.status === "PENDING" && tb1?.finance_approval?.decision === "approved" && tb1?.course_invoice?.invoice_number === ib1?.invoiceNumber, j({ s: tb1?.status, ci: tb1?.course_invoice }));
check("the accountant is told about the invoice", /invoice made IN-/.test(ab1.message ?? ""), ab1.message);

const b2 = await arrive({ type: "BONUS", amountMinor: 100_000, currency: "USD", student: s2, coursePayment: bonusCp({ paidTodayAed: 3670, balanceAed: 14330, paidBeforeAed: 2000 }) });
await approve(b2.id, 100_000);
const ib2 = await invoiceOf(b2.id);
check("the next payment for the course goes on the same invoice: 5,670 paid, 14,330 left", String(ib2?._id) === String(ib1?._id) && ib2?.amountPaidMinor === 567_000 && ib2?.balanceMinor === 1_433_000, j(ib2 && { p: ib2.amountPaidMinor, b: ib2.balanceMinor }));
const b3 = await arrive({ type: "BONUS", amountMinor: 54_496, currency: "USD", student: s2, coursePayment: bonusCp({ paidTodayAed: 2000, balanceAed: 12330 }) });
await approve(b3.id, 50_000);
const ib3 = await invoiceOf(b3.id);
check("an amount the accountant changed ($500, not $544.96) is recorded at 3.67: AED 1,835", ib3?.payments?.at(-1)?.amountMinor === 183_500, j(ib3?.payments?.at(-1)));

/* ── 3. The sales CRM's invoice for the course ─────────────────────────── */
step("3. The student's sales-CRM enrolment for the same course");
const s3 = student("STU-3");
const { customer: c3 } = await findOrCreateCustomer(ORG, { name: s3.name, email: s3.email, phone: "+97150" } as never);
const crmInvoice = async (course: string, total: number) => {
  const inv = await createInvoice(ORG, { customerId: c3.id, salespersonId: String(asha._id), issueDate: "2026-10-01", dueDate: "2026-10-01", currency: "AED", taxInclusive: true, lineItems: [{ description: course, quantity: 1, unitPriceMinor: total, taxes: [] }] } as never, { all: true });
  await Invoice.updateOne({ _id: inv.id }, { $set: { external: { source: "crm", externalId: `crm-${course}` }, "approval.state": "approved", enrolment: { course, modeOfStudy: "online", language: "English", meetingBy: "Sam Sales" }, status: "sent" } });
  return inv;
};
const bundle = await crmInvoice("COURSE 2 - MBT + DWT (WITH CREDIT)", 550_000);
const dwt = await crmInvoice("Delta Wave Theory", 325_000);
const b4 = await arrive({ type: "BONUS", amountMinor: 27_248, currency: "USD", student: s3, coursePayment: { product: "DWT", kind: "partial", withBonus: true, bonusUsd: 500, paidTodayAed: 1000, balanceAed: 2250 } });
const ab4 = await approve(b4.id, 27_248);
const after4 = await row(b4.id);
check("it goes on the CRM's Delta Wave Theory invoice — no new one", String(after4?.courseInvoice?.invoiceId) === dwt.id && after4?.courseInvoice?.created === false, j(after4?.courseInvoice));
// The invoice's page lists the requests behind it (2026-12-11): this one, on the CRM's invoice; none on another.
const onDwt = await svc.listTetraDepositsOnInvoice(ORG, dwt.id);
check("the requests on an invoice: this course payment, with its receipt and history", onDwt.length === 1 && onDwt[0]!.id === b4.id && !!onDwt[0]!.courseInvoice?.receiptNumber && (onDwt[0]!.events?.length ?? 0) > 0, j(onDwt.map((d) => d.id)));
check("…none on an invoice no request touched, nor for another organization's or a bad id", (await svc.listTetraDepositsOnInvoice(ORG, bundle.id)).length === 0
  && (await svc.listTetraDepositsOnInvoice(String(new (await import("mongoose")).Types.ObjectId()), dwt.id)).length === 0 && (await svc.listTetraDepositsOnInvoice(ORG, "nope")).length === 0);
check("…the bundle (MBT + DWT) is left alone", (await Invoice.findById(bundle.id).lean<any>())?.amountPaidMinor === 0);
check("…the accountant is told it was recorded on that invoice", ab4.message?.includes(`recorded on invoice ${dwt.invoiceNumber}`) ?? false, ab4.message);
const b5 = await arrive({ type: "BONUS", amountMinor: 54_496, currency: "USD", student: s3, coursePayment: { product: "MBT", kind: "partial", withBonus: true, paidTodayAed: 2000, balanceAed: 250 } });
await approve(b5.id, 54_496);
check("MBT for the same student: the bundle is not taken — a new invoice", (await row(b5.id))?.courseInvoice?.created === true && (await Invoice.findById(bundle.id).lean<any>())?.amountPaidMinor === 0);

/* ── 4. No course money, no email ──────────────────────────────────────── */
step("4. A bonus with no course money, and a student with no email");
const b6 = await arrive({ type: "BONUS", amountMinor: 10_000, currency: "USD", student: student("STU-6") });
await approve(b6.id, 10_000);
check("a bonus with no course payment makes no invoice, approved as before", (await row(b6.id))?.status === "approved" && !(await row(b6.id))?.courseInvoice);
const b7 = await arrive({ type: "BONUS", amountMinor: 54_496, currency: "USD", student: student("STU-7", ""), coursePayment: bonusCp({ paidTodayAed: 2000, balanceAed: 18000 }) });
const r7 = await tryApprove(b7.id, 54_496);
check("no email: refused with why, still pending", !r7.ok && /no email/i.test(r7.ok ? "" : r7.message) && (await row(b7.id))?.status === "pending", j(r7));

/* ── 6. Once ───────────────────────────────────────────────────────────── */
step("6. Recorded once, however often it is retried");
const { recordCoursePayment } = await import("../modules/tetra-deposit/course-invoice");
await recordCoursePayment(await row(p1.id));
await recordCoursePayment({ ...(await row(b1.id)), courseInvoice: undefined });
const again1 = await Invoice.findById(i1?._id).lean<any>();
const againB = await Invoice.findById(ib1?._id).lean<any>();
check("the upgrade's invoice still has its two payments", again1?.payments?.length === 2 && again1?.amountPaidMinor === 2_000_000);
check("a retry that lost its memory finds the payment by its reference, not twice", againB?.payments?.length === 3 && againB?.amountPaidMinor === 567_000 + 183_500, j(againB && { n: againB.payments.length, p: againB.amountPaidMinor }));

/* ── 7. The backfill ───────────────────────────────────────────────────── */
step("7. The backfill: the ones approved before");
const old = async (code: string, extra: Record<string, unknown> = {}) => {
  const s = student(code);
  const d = await arrive({ type: "BONUS", amountMinor: 54_496, currency: "USD", student: s, coursePayment: bonusCp({ paidTodayAed: 2000, balanceAed: 18000 }), ...extra });
  // Approved before this existed: decided and delivered, no invoice.
  await TetraDepositModel.updateOne({ _id: d.id }, { $set: { status: "approved", decision: { decidedById: asha._id, decidedByName: "Asha", decidedAt: new Date(), approvedAmountMinor: 54_496, transactionId: `OLD-${code}` }, delivery: { state: "delivered", attempts: 1 } } });
  await tcTxs.updateOne({ _id: new Types.ObjectId(d.externalId) }, { $set: { finance_approval: { state: "decided", decision: "approved" }, transaction_id: `OLD-${code}` } });
  return { d, s };
};
const o1 = await old("STU-8");
const o2 = await old("STU-9");
// STU-9 had an invoice typed by hand since — maybe this payment, invoiced already.
const { customer: c9 } = await findOrCreateCustomer(ORG, { name: o2.s.name, email: o2.s.email, phone: "+97150" } as never);
await createInvoice(ORG, { customerId: c9.id, salespersonId: String(asha._id), issueDate: "2026-10-08", dueDate: "2026-10-08", currency: "AED", lineItems: [{ description: "DSLP", quantity: 1, unitPriceMinor: 200_000, taxes: [] }] } as never, { all: true });
const invoicesBefore = await Invoice.countDocuments({});
const o3 = await old("STU-TEST");
const skipped = await backfillCourseInvoices({ write: true, skip: ["stu-test", "nobody"] });
check("--skip leaves a named student's out (by code, any case)", skipped.find((r) => r.id === o3.d.id)?.outcome === "skipped (--skip)" && !(await row(o3.d.id))?.courseInvoice
  && skipped.filter((r) => r.outcome.startsWith("recorded")).length === 1, j(skipped));
// Put back to how it was before that run, for the checks below.
await TetraDepositModel.updateOne({ _id: o1.d.id }, { $unset: { courseInvoice: "" }, $set: { "delivery.state": "delivered" } });
await Invoice.deleteMany({ "external.externalId": { $regex: `^course:${o1.s.id}:` } });
await TetraDepositModel.deleteOne({ _id: o3.d.id });
const dry = await backfillCourseInvoices({ write: false });
check("the dry run lists both, changes nothing", dry.length === 2 && (await Invoice.countDocuments({})) === invoicesBefore && !(await row(o1.d.id))?.courseInvoice, j(dry));
check("…the one typed by hand is shown and left alone", /left alone — typed by hand/.test(dry.find((r) => r.id === o2.d.id)?.outcome ?? ""), j(dry.find((r) => r.id === o2.d.id)));
const wrote = await backfillCourseInvoices({ write: true });
const ro1 = await row(o1.d.id);
check("--write records the other: invoice made, receipt, queued to send again", ro1?.courseInvoice?.receiptNumber?.startsWith("RCT-") && ro1?.delivery?.state === "queued" && !ro1?.courseInvoice?.emailedAt, j({ ci: ro1?.courseInvoice, del: ro1?.delivery }));
check("…the hand-typed one still left alone", !(await row(o2.d.id))?.courseInvoice && /left alone/.test(wrote.find((r) => r.id === o2.d.id)?.outcome ?? ""));
await svc.drainTetraDepositDecisions();
const to1 = await tcTxs.findOne({ _id: new Types.ObjectId(o1.d.externalId) });
check("sent again, CS Portal keeps the invoice from the repeat (and changes nothing else)", to1?.course_invoice?.invoice_number === ro1?.courseInvoice?.invoiceNumber && to1?.status === "PENDING" && (await row(o1.d.id))?.delivery?.state === "delivered", j({ ci: to1?.course_invoice, s: to1?.status, del: (await row(o1.d.id))?.delivery }));
const again = await backfillCourseInvoices({ write: true });
check("run again: nothing more to do (the hand-typed one is still listed)", again.length === 1 && again[0]!.id === o2.d.id);
await backfillCourseInvoices({ write: true, include: [o2.d.id] });
check("--include does the hand-typed one when asked", Boolean((await row(o2.d.id))?.courseInvoice?.receiptNumber));

/* ── 8. Send back (the user, 2026-10-13) ───────────────────────────────── */
step("8. Send back: a bonus back to its CS to correct, and sent again");
{
  const sb = await arrive({ type: "BONUS", amountMinor: 30_000, currency: "USD", student: student("STU-SB") });
  const why = "The receipt is for another amount — attach the right one";
  const sent = await svc.decideTetraDeposit(auth as never, sb.id, { decision: "rejected", reason: why, sentBack: true } as never);
  const row1 = await row(sb.id);
  check("sent back: rejected here, marked sent back, with what to correct", row1?.status === "rejected" && row1?.decision?.sentBack === true && row1?.decision?.reason === why, j(row1?.decision));
  check("…the accountant is told it went back to the CS", /Sent back — the CS sees why/.test(sent.message ?? ""), sent.message);
  check("…its history says so", (row1?.events ?? []).some((e: any) => e.text === `Sent back to correct: ${why}`), j(row1?.events));
  const tsb = await tcTxs.findOne({ _id: new Types.ObjectId(sb.externalId) });
  check("CS Portal has it rejected, marked sent back, with the reason", tsb?.status === "REJECTED" && tsb?.finance_approval?.sent_back === true && tsb?.rejection_reason === why, j({ s: tsb?.status, fa: tsb?.finance_approval }));
  const { approvalList } = await import("../modules/approvals/approvals.service");
  const page = await approvalList({ ...auth } as never, { status: "all", type: "tetra_deposit", page: 1, pageSize: 100 } as never);
  const ar = page.rows.find((x) => x.id === sb.id);
  check("on Approvals it reads Sent back (like an invoice), and bonuses say they are bonuses", ar?.status === "returned" && ar?.bonus === true, j(ar));
  const up = await arrive({ type: "COURSE_UPGRADE", amountMinor: 10_000, currency: "AED", student: student("STU-SB2"), coursePayment: upgradeCp(new Types.ObjectId().toString(), 20_000) });
  const refused = await svc.decideTetraDeposit(auth as never, up.id, { decision: "rejected", reason: "Not a bonus at all", sentBack: true } as never).then(() => "decided", (e: Error) => e.message);
  check("only a bonus can be sent back — anything else is refused, and stays pending", /Only a bonus can be sent back/.test(refused) && (await row(up.id))?.status === "pending", refused);
  // The CS corrects it in CS Portal and sends it again: a new request, naming the one sent back.
  const again = await arrive({ type: "BONUS", amountMinor: 30_000, currency: "USD", student: student("STU-SB"), resubmitOf: sb.externalId, resubmitReason: why });
  const dto = (await svc.listTetraDeposits(ORG, "waiting")).find((d: any) => d.id === again.id) as any;
  check("sent again: waiting for a decision, saying it was corrected after being sent back, and which request it replaces",
    dto?.status === "pending" && dto?.resubmit?.reason === why && dto?.resubmit?.previousId === sb.id, j(dto?.resubmit));
}

/* ── 9. A Bangalore team's bonus, in rupees (the user, 2026-10-15) ──────── */
step("9. A Bangalore team's bonus: the Bangalore organization's, in rupees");
{
  const blr = await Organization.create({ name: "Bangalore E2E", baseCurrency: "INR" });
  const BLR = String(blr._id);
  const authBlr = { ...auth, organizationId: BLR };
  // Bangalore's accountant approves it there, a member of that organization.
  await User.updateOne({ _id: asha._id }, { $push: { memberships: { organizationId: blr._id, roleId: new Types.ObjectId(), status: "active" } } });
  const sv = student("STU-5000");
  /** J Vijay's: INR 150,000 by bank transfer, MSNR part payment, $1,000 bonus, at CS Portal's ₹27.248 per AED. */
  const cpOf = (extra: Record<string, unknown> = {}) => ({ product: "MSNR", kind: "partial", withBonus: true, bonusUsd: 1000, paidTodayAed: 5505, holdAed: 1505, balanceAed: 6495, paidBeforeAed: 0, inrPerAed: 27.247956, paidOn: "2026-10-14", ...extra });
  const arriveBlr = async (amountMinor: number, cp: Record<string, unknown>, usd: number) => {
    const externalId = new Types.ObjectId();
    const input = inboundTetraDepositSchema.parse({ externalId: String(externalId), type: "BONUS", amountMinor, currency: "INR", amountOriginal: amountMinor / 100, amountCurrency: "INR", academy: "bangalore", student: sv, team: "Banglore Team", requestedBy: "Glorita", paymentMethod: "Bank Transfer", screenshotUrl: "https://files.e2e.test/r.png", coursePayment: cp });
    await tcTxs.insertOne({ _id: externalId, type: "BONUS", status: "PENDING", student_id: sv.id, student_name: sv.name, amount_usd: usd, amount_currency: "INR", amount_original: amountMinor / 100, fx_rate_usd_per_inr: 0.01, finance_approval: { state: "sent", org: "bangalore", currency: "INR", amount_minor: amountMinor }, course_payment: { product: "MSNR", bonus_usd: 1000 } });
    return svc.intakeTetraDeposit(BLR, input);
  };
  const v1 = await arriveBlr(15_000_000, cpOf(), 1500);
  check("received in the Bangalore organization, INR 150,000, said to be Bangalore's, with its rate",
    v1.currency === "INR" && v1.amountMinor === 15_000_000 && v1.academy === "bangalore" && v1.coursePayment?.inrPerAed === 27.247956, j({ c: v1.currency, a: v1.amountMinor, ac: v1.academy, r: v1.coursePayment?.inrPerAed }));
  check("waiting in Bangalore's queue, not Delta HQ's",
    (await svc.listTetraDeposits(BLR, "waiting")).some((d) => d.id === v1.id) && !(await svc.listTetraDeposits(ORG, "waiting")).some((d) => d.id === v1.id));
  const done = await svc.decideTetraDeposit(authBlr as never, v1.id, { decision: "approved", amountMinor: 15_000_000, transactionId: "Y2M-E2E-1", paymentMethod: "bank_transfer", mt5Login: "", note: "INR transaction" } as never);
  const inv = await invoiceOf(v1.id);
  check("approved: an invoice made in the Bangalore organization, in rupees", !!inv && String(inv.organizationId) === BLR && inv.currency === "INR" && (await row(v1.id))?.courseInvoice?.created === true, j({ org: inv?.organizationId, cur: inv?.currency }));
  check("for the rupees paid plus the AED 6,495 balance at ₹27.248 (₹176,975.47): ₹326,975.47",
    inv?.totalMinor === 32_697_547 && inv?.amountPaidMinor === 15_000_000 && inv?.balanceMinor === 17_697_547, j({ t: inv?.totalMinor, p: inv?.amountPaidMinor, b: inv?.balanceMinor }));
  const pay = (inv?.payments ?? [])[0];
  check("the payment is INR 150,000 with a receipt number, paid on the day collected", pay?.amountMinor === 15_000_000 && /^RCT-\d+/.test(pay?.receiptNumber ?? "") && new Date(pay?.paidOn).toISOString().slice(0, 10) === "2026-10-14", j(pay));
  check("the note says it is Bangalore's, in rupees at CS Portal's rate", /Bangalore — rupees at 27\.2480 per AED/.test(String(inv?.notes ?? "")), String(inv?.notes));
  check("the accountant is told", /invoice made/.test(done.message ?? ""), done.message);
  const t1 = await tcTxs.findOne({ _id: new Types.ObjectId(v1.externalId) });
  check("CS Portal: still $1,500 paid (the rupees came back the same), the invoice in rupees, waiting for its broker admin",
    t1?.amount_usd === 1500 && t1?.requested_amount_usd === undefined && t1?.course_invoice?.currency === "INR" && t1?.course_invoice?.balance_minor === 17_697_547 && t1?.status === "PENDING" && t1?.finance_approval?.decision === "approved",
    j({ usd: t1?.amount_usd, ci: t1?.course_invoice, s: t1?.status }));
  // The next payment for the course goes on the same rupee invoice.
  const v2 = await arriveBlr(5_000_000, cpOf({ paidTodayAed: 1835, paidBeforeAed: 5505, holdAed: 0, balanceAed: 4660, bonusUsd: 500, paidOn: "2026-10-15" }), 500);
  await svc.decideTetraDeposit(authBlr as never, v2.id, { decision: "approved", amountMinor: 5_000_000, transactionId: "Y2M-E2E-2", paymentMethod: "", mt5Login: "", note: "" } as never);
  const inv2 = await invoiceOf(v2.id);
  check("the next payment goes on the same invoice: ₹200,000 paid, ₹126,975.47 left", String(inv2?._id) === String(inv?._id) && inv2?.amountPaidMinor === 20_000_000 && inv2?.balanceMinor === 12_697_547, j({ same: String(inv2?._id) === String(inv?._id), p: inv2?.amountPaidMinor, b: inv2?.balanceMinor }));
  // An accountant who corrects the rupees: CS Portal turns them back into dollars at its rate.
  const v3 = await arriveBlr(1_000_000, cpOf({ paidTodayAed: 367, paidBeforeAed: 7340, holdAed: 0, balanceAed: 4293, bonusUsd: 0, paidOn: "2026-10-15" }), 100);
  await svc.decideTetraDeposit(authBlr as never, v3.id, { decision: "approved", amountMinor: 900_000, transactionId: "Y2M-E2E-3", paymentMethod: "", mt5Login: "", note: "" } as never);
  const t3 = await tcTxs.findOne({ _id: new Types.ObjectId(v3.externalId) });
  const inv3 = await invoiceOf(v3.id);
  check("corrected to ₹9,000: ₹9,000 on the invoice, and CS Portal has $90 (the $100 asked kept)",
    (inv3?.payments ?? []).some((p: any) => p.amountMinor === 900_000) && t3?.amount_usd === 90 && t3?.requested_amount_usd === 100, j({ usd: t3?.amount_usd, req: t3?.requested_amount_usd }));
}

/* ── 10. Moving Bangalore bonuses that came to Delta HQ (the user, 2026-10-15) ── */
step("10. The move: Bangalore bonuses approved in Delta HQ go to Bangalore, in rupees");
{
  const { moveBangaloreBonuses } = await import("./move-bangalore-bonuses");
  const blr = await Organization.findOne({ name: "Bangalore E2E" }).lean<any>();
  const BLR = String(blr._id);
  // As before 2026-10-15: J Vijay's bonus came to Delta HQ in dollars ($1,500 = INR 150,000), approved onto an AED invoice.
  const sj = student("STU-6000");
  const cp = { product: "MSNR", kind: "partial", withBonus: true, bonusUsd: 1000, paidTodayAed: 5505, holdAed: 1505, balanceAed: 6495, paidOn: "2026-10-14" };
  const old = await arrive({ type: "BONUS", amountMinor: 150_000, currency: "USD", amountOriginal: 150000, amountCurrency: "INR", team: "Banglore Team", student: sj, coursePayment: cp });
  await approve(old.id, 150_000);
  const hqInv = await invoiceOf(old.id);
  check("before: an AED invoice in Delta HQ for it", hqInv?.currency === "AED" && String(hqInv?.organizationId) === ORG && (hqInv?.payments ?? []).length === 1, j({ c: hqInv?.currency }));
  // …and one still pending there, and a Dubai team's that must stay.
  const pend = await arrive({ type: "BONUS", amountMinor: 50_000, currency: "USD", amountOriginal: 50000, amountCurrency: "INR", team: "Banglore Team", student: student("STU-6001"), coursePayment: { ...cp, paidTodayAed: 1835 } });
  const dubai = await arrive({ type: "BONUS", amountMinor: 54_496, currency: "USD", team: "Team Dubai", student: student("STU-6002"), coursePayment: { ...cp, paidTodayAed: 2000 } });

  const dry = await moveBangaloreBonuses({ write: false, bangaloreOrgId: BLR, email: false });
  const dryOf = (id: string) => dry.rows.find((r) => r.id === id);
  check("dry run: it would move the approved one (payment off the HQ invoice, voided) and the pending one",
    /would be payment .* off .*\(voided\); new rupee invoice/.test(dryOf(old.id)?.outcome ?? "") && /would be moved/.test(dryOf(pend.id)?.outcome ?? ""), j(dry.rows));
  check("…not the Dubai team's", !dryOf(dubai.id));
  check("…and wrote nothing", String((await row(old.id))?.organizationId) === ORG && (await Invoice.findById(hqInv._id).lean<any>())?.status !== "void");

  const done = await moveBangaloreBonuses({ write: true, bangaloreOrgId: BLR, email: false });
  check("written: both moved", done.rows.filter((r) => r.outcome.startsWith("moved")).length === 2, j(done.rows));
  const hqAfter = await Invoice.findById(hqInv._id).lean<any>();
  check("the Delta HQ invoice is voided, its payment taken off, its number kept", hqAfter?.status === "void" && (hqAfter?.payments ?? []).length === 0 && hqAfter?.invoiceNumber === hqInv.invoiceNumber, j({ s: hqAfter?.status }));
  const moved = await row(old.id);
  check("the approved one is Bangalore's now, in rupees: ₹150,000 asked and approved", String(moved?.organizationId) === BLR && moved?.currency === "INR" && moved?.amountMinor === 15_000_000 && moved?.decision?.approvedAmountMinor === 15_000_000 && moved?.academy === "bangalore", j({ o: moved?.organizationId, c: moved?.currency, a: moved?.amountMinor }));
  const blrInv = await invoiceOf(old.id);
  check("on a new rupee invoice in Bangalore: ₹150,000 paid, ₹176,975.47 left, a new receipt", String(blrInv?.organizationId) === BLR && blrInv?.currency === "INR" && blrInv?.amountPaidMinor === 15_000_000 && blrInv?.balanceMinor === 17_697_547 && /^RCT-/.test(moved?.courseInvoice?.receiptNumber ?? ""), j({ c: blrInv?.currency, p: blrInv?.amountPaidMinor, b: blrInv?.balanceMinor }));
  check("its history says it moved", (moved?.events ?? []).some((e: any) => e.kind === "moved" && /voided/.test(e.text)), j(moved?.events?.slice(-2)));
  const pmoved = await row(pend.id);
  check("the pending one waits in Bangalore, ₹50,000", String(pmoved?.organizationId) === BLR && pmoved?.status === "pending" && pmoved?.amountMinor === 5_000_000 && (await svc.listTetraDeposits(BLR, "waiting")).some((d) => d.id === pend.id));
  check("the Dubai team's is untouched", String((await row(dubai.id))?.organizationId) === ORG);
  // CS Portal hears again, with the new invoice — the worker's pass.
  await svc.drainTetraDepositDecisions();
  const tj = await tcTxs.findOne({ _id: new Types.ObjectId(old.externalId) });
  check("CS Portal shows the new rupee invoice", tj?.course_invoice?.currency === "INR" && tj?.course_invoice?.invoice_number === blrInv?.invoiceNumber, j(tj?.course_invoice));
  const again = await moveBangaloreBonuses({ write: true, bangaloreOrgId: BLR, email: false });
  check("run again: nothing left to move", again.rows.length === 0, j(again.rows));
}

/* ── Whose invoice (2026-10-30) ─────────────────────────────────────────── */
step("Whose invoice: the CS Portal person who raised the payment, not the accountant who approved it");
{
  const staff = (name: string, email: string) => User.create({ name, email, passwordHash: "x", status: "active", memberships: [{ organizationId: org._id, roleId: new Types.ObjectId(), status: "active" }] });
  const dina = await staff("Dina CS", "dina.cs@e2e-course.test");
  const raise = (code: string, over: Record<string, unknown>) => arrive({ type: "COURSE_UPGRADE", amountMinor: 100_000, currency: "AED", student: student(code), coursePayment: upgradeCp(new Types.ObjectId().toString(), 5_000, { paidTodayAed: 1000 }), ...over });

  const pA = await raise("STU-SP1", { requestedBy: "D. CS", requestedByEmail: "DINA.CS@e2e-course.test" });
  await approve(pA.id, 100_000);
  const iA = await invoiceOf(pA.id);
  check("raised by someone with an account here, found by the email CS Portal sent: the invoice is theirs, no flag",
    String(iA?.salespersonId) === String(dina._id) && iA?.salespersonName === "Dina CS" && !(iA?.external?.flags ?? []).length && (await row(pA.id))?.requestedByEmail === "dina.cs@e2e-course.test",
    j(iA && { s: iA.salespersonName, f: iA.external?.flags }));

  const pB = await raise("STU-SP2", { requestedBy: "dina  cs" });
  await approve(pB.id, 100_000);
  const iB = await invoiceOf(pB.id);
  check("…no email sent (an older CS Portal): found by name, any case or spacing", String(iB?.salespersonId) === String(dina._id), j(iB?.salespersonName));

  const pC = await raise("STU-SP3", { requestedBy: "Nobody Here", initiatingMentor: "Dina CS" });
  await approve(pC.id, 100_000);
  check("…not found, but the initiating mentor is: theirs", String((await invoiceOf(pC.id))?.salespersonId) === String(dina._id));

  const pD = await raise("STU-SP4", { requestedBy: "Nobody Here" });
  await approve(pD.id, 100_000);
  const iD = await invoiceOf(pD.id);
  check("nobody here by that name or email: the approver's, as before, flagged to reassign",
    String(iD?.salespersonId) === String(asha._id) && (iD?.external?.flags ?? []).some((f: string) => /Nobody Here \(CS Portal\) has no account here/.test(f)), j(iD && { s: iD.salespersonName, f: iD.external?.flags }));

  await staff("Twin Name", "twin1@e2e-course.test"); await staff("Twin Name", "twin2@e2e-course.test");
  const pE = await raise("STU-SP5", { requestedBy: "Twin Name" });
  await approve(pE.id, 100_000);
  check("two people with that name: neither guessed — the approver's, flagged", String((await invoiceOf(pE.id))?.salespersonId) === String(asha._id));

  // The ones made before: everything raised by "Cara CS" went to the approver. Cara has an account now.
  const { fixCourseInvoiceSalespeople, undoCourseInvoiceSalespeople } = await import("./course-invoice-salespeople");
  const cara = await staff("Cara CS", "cara.cs@e2e-course.test");
  const ours = { organizationId: org._id, "external.source": "tetra-course" };
  const before = await Invoice.find(ours).select("salespersonId").lean<any[]>();
  const carasBefore = before.filter((i) => String(i.salespersonId) === String(asha._id)).length;
  const dry = await fixCourseInvoiceSalespeople({ write: false });
  const would = dry.rows.filter((r) => r.outcome === "would change");
  check("the fix-up, read only: Cara's earlier invoices would be hers, nothing written",
    would.length > 0 && would.every((r) => /^Cara CS \(by name\)/.test(r.to)) && (await Invoice.countDocuments({ ...ours, salespersonId: cara._id })) === 0, j(dry.rows.map((r) => [r.invoice, r.to, r.outcome])));
  check("…one given to someone else since is left alone; Nobody Here's has nobody", dry.rows.some((r) => r.outcome === "reassigned by hand") && dry.rows.some((r) => r.outcome === "no account" && r.raisedBy === "Nobody Here"), j(dry.rows.map((r) => r.outcome)));
  let refused = "";
  try { await fixCourseInvoiceSalespeople({ write: true, expect: would.length + 1 }); } catch (e) { refused = (e as Error).message; }
  check("…--expect with the wrong count: refused, nothing written", /--expect/.test(refused) && (await Invoice.countDocuments({ ...ours, salespersonId: cara._id })) === 0, refused);
  const undoFile = `${process.env.TMPDIR ?? "/tmp"}/course-invoice-salespeople-e2e-${Date.now()}.json`;
  const done = await fixCourseInvoiceSalespeople({ write: true, expect: would.length, undoFile });
  check("written: those invoices are Cara's", (await Invoice.countDocuments({ ...ours, salespersonId: cara._id })) === would.length && done.rows.filter((r) => r.outcome === "changed").length === would.length, j(done.rows.map((r) => r.outcome)));
  check("…the Bangalore organization's left alone (Cara isn't in it), flagged", (await Invoice.countDocuments({ "external.source": "tetra-course", organizationId: { $ne: org._id }, salespersonId: cara._id })) === 0);
  const again = await fixCourseInvoiceSalespeople({ write: false });
  check("run again: nothing more to change", again.rows.filter((r) => r.outcome === "would change").length === 0, j(again.rows.map((r) => r.outcome)));
  await undoCourseInvoiceSalespeople(done.undoFile ?? undoFile);
  check("…and the undo file puts them back", (await Invoice.countDocuments({ ...ours, salespersonId: cara._id })) === 0
    && (await Invoice.countDocuments({ ...ours, salespersonId: asha._id })) === carasBefore - 0, `${await Invoice.countDocuments({ ...ours, salespersonId: asha._id })} vs ${carasBefore}`);
}

/* ── Usernames and missing salespeople (2026-10-30) ─────────────────────── */
step("CS Portal usernames, and salespeople finance has no account for");
{
  const staff = (name: string, email: string, orgId = org._id) => User.create({ name, email, passwordHash: "x", status: "active", memberships: [{ organizationId: orgId, roleId: new Types.ObjectId(), status: "active" }] });
  const raise = (code: string, over: Record<string, unknown>) => arrive({ type: "COURSE_UPGRADE", amountMinor: 100_000, currency: "AED", student: student(code), coursePayment: upgradeCp(new Types.ObjectId().toString(), 5_000, { paidTodayAed: 1000 }), ...over });
  const { Role } = await import("../modules/role/role.model");
  const isPayrollOnly = async (u: any) => {
    const m = (u?.memberships ?? []).find((x: any) => String(x.organizationId) === ORG);
    return !!m && (await Role.findById(m.roleId).select("key").lean<any>())?.key === "payroll-employee";
  };

  const athira = await staff("Athira Velayudhan", "athiravelayudan@e2e-course.test");
  const pU = await raise("STU-SP6", { requestedBy: "athiravelayudan" });
  await approve(pU.id, 100_000);
  const iU = await invoiceOf(pU.id);
  check("CS Portal name \"athiravelayudan\", no email sent: Athira Velayudhan's (athiravelayudan@…), no flag",
    String(iU?.salespersonId) === String(athira._id) && !(iU?.external?.flags ?? []).length, j(iU && { s: iU.salespersonName, f: iU.external?.flags }));
  await staff("Arya One", "arya@e2e-course.test"); await staff("Arya Two", "arya@e2e-course.other");
  const pU2 = await raise("STU-SP7", { requestedBy: "arya" });
  await approve(pU2.id, 100_000);
  check("…two accounts with that username: neither guessed — the approver's, flagged", String((await invoiceOf(pU2.id))?.salespersonId) === String(asha._id));

  const pN = await raise("STU-SP8", { requestedBy: "Gina", requestedByEmail: "gina.s@e2e-course.test" });
  await approve(pN.id, 100_000);
  const iN = await invoiceOf(pN.id);
  const gina = await User.findOne({ email: "gina.s@e2e-course.test" }).lean<any>();
  check("nobody here, but CS Portal sent the email: a salesperson-only account is made and the invoice is theirs, no flag",
    !!gina && gina.name === "Gina" && await isPayrollOnly(gina) && String(iN?.salespersonId) === String(gina._id) && !(iN?.external?.flags ?? []).length,
    j(iN && { s: iN.salespersonName, f: iN.external?.flags }));
  const pN2 = await raise("STU-SP9", { requestedBy: "Gina", requestedByEmail: "gina.s@e2e-course.test" });
  await approve(pN2.id, 100_000);
  check("…her next payment finds that account, not another", String((await invoiceOf(pN2.id))?.salespersonId) === String(gina?._id) && (await User.countDocuments({ email: "gina.s@e2e-course.test" })) === 1);

  const elsewhere = await Organization.create({ name: "Elsewhere E2E", baseCurrency: "AED" });
  await staff("Out Side", "outside@e2e-course.test", elsewhere._id as Types.ObjectId);
  const pO = await raise("STU-SP10", { requestedBy: "Out Side", requestedByEmail: "outside@e2e-course.test" });
  await approve(pO.id, 100_000);
  const iO = await invoiceOf(pO.id);
  check("…the email is another organization's account: not taken over — the approver's, flagged",
    String(iO?.salespersonId) === String(asha._id) && (iO?.external?.flags ?? []).some((f: string) => /Out Side \(CS Portal\)/.test(f)), j(iO?.external?.flags));

  // The fix-up: earlier invoices by "zara.k" (account since) and "Nobody Here" (none; flagged by the first run).
  const { fixCourseInvoiceSalespeople, undoCourseInvoiceSalespeople, parseCreate } = await import("./course-invoice-salespeople");
  const pZ = await raise("STU-SP11", { requestedBy: "zara.k" });
  await approve(pZ.id, 100_000);
  const zara = await staff("Zara Khan", "zara.k@e2e-course.test");
  const ours = { organizationId: org._id, "external.source": "tetra-course" };
  const nobodyBefore = await Invoice.find({ ...ours, "external.flags": /Nobody Here \(CS Portal\)/ }).select("_id invoiceNumber").lean<any[]>();
  const create = parseCreate(["Nobody Here=Nobody.Here@e2e-course.test"]);
  const dry = await fixCourseInvoiceSalespeople({ write: false, create });
  const rowOf = (inv: any) => dry.rows.find((r) => r.invoice === String(inv?.invoiceNumber));
  const iZ = await invoiceOf(pZ.id);
  check("fix-up, read only: zara.k's invoice would be Zara Khan's (by username)", /^Zara Khan \(by username\)/.test(rowOf(iZ)?.to ?? "") && rowOf(iZ)?.outcome === "would change", j(rowOf(iZ)));
  const nobodyRows = dry.rows.filter((r) => nobodyBefore.some((i) => String(i.invoiceNumber) === r.invoice));
  check("…--create \"Nobody Here=…\": theirs on a new account, nothing made yet",
    nobodyRows.length > 0 && nobodyRows.length === nobodyBefore.length && nobodyRows.every((r) => r.outcome === "would change" && /new account nobody\.here@/.test(r.to)) && !(await User.exists({ email: "nobody.here@e2e-course.test" })),
    j(nobodyRows));
  let bad = "";
  try { parseCreate(["Nobody Here"]); } catch (e) { bad = (e as Error).message; }
  check("…--create without an email: refused", /<CS Portal name>=<email>/.test(bad), bad);

  const would = dry.rows.filter((r) => r.outcome === "would change").length;
  const undoFile = `${process.env.TMPDIR ?? "/tmp"}/course-invoice-salespeople-e2e-create-${Date.now()}.json`;
  const done = await fixCourseInvoiceSalespeople({ write: true, expect: would, undoFile, create });
  const nobody = await User.findOne({ email: "nobody.here@e2e-course.test" }).lean<any>();
  const theirs = await Invoice.find({ _id: { $in: nobodyBefore.map((i) => i._id) } }).lean<any[]>();
  check("written: one salesperson-only account made for Nobody Here, all their invoices on it, the old flag gone",
    !!nobody && nobody.name === "Nobody Here" && await isPayrollOnly(nobody) && theirs.length > 0
      && theirs.every((i) => String(i.salespersonId) === String(nobody._id) && !(i.external?.flags ?? []).some((f: string) => /has no account here/.test(f))),
    j(theirs.map((i) => ({ s: i.salespersonName, f: i.external?.flags }))));
  check("…and zara.k's is Zara's", String((await Invoice.findById(iZ?._id).lean<any>())?.salespersonId) === String(zara._id));
  const after = await fixCourseInvoiceSalespeople({ write: false, create });
  check("run again: nothing more to change", after.rows.filter((r) => r.outcome === "would change").length === 0, j(after.rows.filter((r) => r.outcome === "would change")));

  const undone = await undoCourseInvoiceSalespeople(done.undoFile ?? undoFile);
  const back = await Invoice.find({ _id: { $in: nobodyBefore.map((i) => i._id) } }).lean<any[]>();
  check("undo: the invoices back on the approver with their flag, and the account it made removed",
    undone.removed === 1 && !(await User.exists({ email: "nobody.here@e2e-course.test" }))
      && back.every((i) => String(i.salespersonId) === String(asha._id) && (i.external?.flags ?? []).some((f: string) => /Nobody Here \(CS Portal\)/.test(f))),
    j(undone));
  const { writeFileSync } = await import("node:fs");
  const oldStyle = `${process.env.TMPDIR ?? "/tmp"}/course-invoice-salespeople-e2e-old-${Date.now()}.json`;
  writeFileSync(oldStyle, JSON.stringify([{ _id: String(iZ?._id), salespersonId: String(zara._id), salespersonName: "Zara Khan", flags: [] }]));
  const r = await undoCourseInvoiceSalespeople(oldStyle);
  check("…an undo file from the first runs (just the invoices) still works", r.invoices === 1 && r.removed === 0 && String((await Invoice.findById(iZ?._id).lean<any>())?.salespersonId) === String(zara._id), j(r));
}

/* ── The payment's reference (2026-11-18) ─────────────────────────────── */
step("The transaction ID is the payment's reference: required unless cash, and its own");
{
  const decideWith = (id: string, transactionId: string, paymentMethod = "") =>
    svc.decideTetraDeposit(auth as never, id, { decision: "approved", amountMinor: 10_000, transactionId, paymentMethod, mt5Login: "", note: "" } as never)
      .then(() => "approved", (e: Error) => e.message);
  const raise = (code: string, over: Record<string, unknown> = {}) => arrive({ type: "COURSE_UPGRADE", amountMinor: 10_000, currency: "AED", student: student(code), coursePayment: upgradeCp(new Types.ObjectId().toString(), 5_000, { paidTodayAed: 100 }), ...over });
  const r1 = await raise("STU-REF1");
  const none = await decideWith(r1.id, "");
  check("a card payment with no transaction ID is refused", /Enter the transaction ID/.test(none), none);
  check("…and stays pending, with no invoice made", (await row(r1.id))?.status === "pending" && !(await row(r1.id))?.courseInvoice?.invoiceId, j(await row(r1.id)));
  const used = await decideWith(r1.id, "  tx-1 ");
  check("one already on another payment (TX-1, typed \"  tx-1 \") is refused, saying where", new RegExp(`already on ${i1?.invoiceNumber} — a payment of AED 5,000.00 on 2026-10-10`).test(used), used);
  check("…still pending", (await row(r1.id))?.status === "pending");
  const fine = await decideWith(r1.id, "TX-REF-1");
  const fineInvoice = await invoiceOf(r1.id);
  check("its own reference: approved, and the payment carries it", fine === "approved" && fineInvoice?.payments?.some((p: any) => p.reference === "TX-REF-1"), fine);
  const r2 = await raise("STU-REF2", { paymentMethod: "Cash" });
  const cash = await decideWith(r2.id, "");
  check("cash needs none", cash === "approved" && (await invoiceOf(r2.id))?.payments?.[0]?.method === "cash", cash);
  const r3 = await raise("STU-REF3");
  const pickedCash = await decideWith(r3.id, "", "cash");
  check("…nor one the approver records as cash", pickedCash === "approved", pickedCash);
}

/* ── An empty invoice takes the corrected figures (2026-11-30) ─────────── */
step("An invoice made here with no payment left on it takes the corrected payment's price and day");
{
  const s = student("STU-REFIT");
  const full = (over: Record<string, unknown> = {}) => arrive({ type: "BONUS", amountMinor: 300_272, currency: "USD", student: s, coursePayment: { product: "MSNR", kind: "full", withBonus: true, bonusUsd: 3000, price: 3000, priceCurrency: "USD", paidBeforeAed: 0, balanceAed: 0, paidTodayAed: 11_020, paidOn: "2026-11-30", ...over } });
  const decideAt = (id: string, amountMinor: number, transactionId: string) =>
    svc.decideTetraDeposit(auth as never, id, { decision: "approved", amountMinor, transactionId, paymentMethod: "", mt5Login: "", note: "" } as never).then(() => "approved", (e: Error) => e.message);
  // Approved at $3,000, not the $3,002.72 asked: converted, AED 11,010 — and the invoice made at that.
  const first = await full();
  const a = await decideAt(first.id, 300_000, "TX-REFIT-1");
  const made = await invoiceOf(first.id);
  check("approved at another amount: the invoice is made at AED 11,010 and paid", a === "approved" && made?.totalMinor === 1_101_000 && made?.balanceMinor === 0, `${a} ${j([made?.totalMinor, made?.balanceMinor])}`);
  // Corrected in CS Portal: its payment comes off, the invoice stays — empty, at the old price.
  await Invoice.updateOne({ _id: made._id }, { $set: { payments: [], amountPaidMinor: 0, balanceMinor: made.totalMinor, status: "sent" } });
  const again = await full({ paidOn: "2026-11-29" });
  const b = await decideAt(again.id, 300_272, "TX-REFIT-2");
  const after = await Invoice.findById(made._id).lean<any>();
  check("the corrected AED 11,020 is approved, not \"more than the balance due\"", b === "approved", b);
  check("…on the same invoice, now AED 11,020 and paid in full", String((await row(again.id))?.courseInvoice?.invoiceId) === String(made._id) && after?.totalMinor === 1_102_000 && after?.balanceMinor === 0 && after?.status === "paid" && after?.payments?.length === 1 && after.payments[0].amountMinor === 1_102_000, j([after?.totalMinor, after?.balanceMinor, after?.status, after?.payments?.length]));
  check("…dated the day it was paid", new Date(after?.issueDate).toISOString().slice(0, 10) === "2026-11-29", String(after?.issueDate));
  check("…and no second invoice for the course", (await Invoice.countDocuments({ "external.externalId": made.external.externalId })) === 1);
  check("…the request's history says the invoice was re-priced", ((await row(again.id))?.events ?? []).some((e: any) => /had no payment on it: now AED 11,020\.00 \(was AED 11,010\.00\)/.test(e.text)), j((await row(again.id))?.events?.map((e: any) => e.text)));

  // One with a payment on it is left alone: more than is left is still refused.
  const s2x = student("STU-REFIT2");
  const p1 = await arrive({ type: "BONUS", amountMinor: 54_496, currency: "USD", student: s2x, coursePayment: bonusCp({ paidTodayAed: 2000, balanceAed: 3000, paidOn: "2026-11-20" }) });
  await decideAt(p1.id, 54_496, "TX-REFIT-3");
  const part = await invoiceOf(p1.id);
  const p2 = await arrive({ type: "BONUS", amountMinor: 100_000, currency: "USD", student: s2x, coursePayment: bonusCp({ kind: "full", paidTodayAed: 3670, balanceAed: 0, paidBeforeAed: 2000, paidOn: "2026-11-21" }) });
  const c = await decideAt(p2.id, 100_000, "TX-REFIT-4");
  const partAfter = await Invoice.findById(part._id).lean<any>();
  check("an invoice with a payment on it keeps its price: more than is left is refused, and it stays pending", /more than the balance due of AED 3,000\.00/.test(c) && partAfter?.totalMinor === 500_000 && (await row(p2.id))?.status === "pending", `${c} ${j(partAfter?.totalMinor)}`);
}

/* ── USDT is Crypto (2026-12-08) ────────────────────────────────────────── */
step("A CS Portal payment by USDT is recorded as Crypto");
{
  const usdt = await arrive({
    type: "BONUS", amountMinor: 100_000, currency: "USD", amountOriginal: 3670, amountCurrency: "AED", student: student("STU-USDT"), paymentMethod: "USDT",
    coursePayment: { product: "MSNR", kind: "full", withBonus: true, bonusUsd: 1000, price: 1000, priceCurrency: "USD", paidBeforeAed: 0, balanceAed: 0, paidTodayAed: 3670, paidOn: "2026-12-08" },
  });
  await approve(usdt.id, 100_000, "TX-USDT-1");
  const inv = await invoiceOf(usdt.id);
  check("its payment on the invoice is Crypto, not Other", inv?.payments?.length === 1 && inv.payments[0].method === "crypto" && inv.payments[0].amountMinor === 367_000, j(inv?.payments?.map((p: any) => [p.method, p.amountMinor])));
  check("…a balance payment's too, however it is written; a bank transfer stays one", svc.financeMethodFor("USDT") === "crypto" && svc.financeMethodFor("usdt transfer") === "crypto"
    && svc.financeMethodFor("Crypto") === "crypto" && svc.financeMethodFor("AED TRANSFER") === "bank_transfer", j([svc.financeMethodFor("USDT"), svc.financeMethodFor("AED TRANSFER")]));
}

/* ── Two currencies recorded as one payment, split afterwards (2026-12-08) ─ */
step("A two-currency course payment recorded as one payment is split by split-course-payment.ts");
{
  // As it reached finance before each part carried its AED value: rupees three times and dirhams once.
  const mixed = await arrive({
    type: "BONUS", amountMinor: 297_882, currency: "USD", amountOriginal: 10_932.25, amountCurrency: "AED", student: student("STU-SPLIT"), paymentMethod: "INR TRANSFER",
    coursePayment: { product: "MSNR", kind: "full", withBonus: true, bonusUsd: 3000, price: 3000, priceCurrency: "USD", paidBeforeAed: 0, balanceAed: 0, paidTodayAed: 10_932.25, paidOn: "2026-11-30" },
    payments: [
      { method: "INR TRANSFER", currency: "INR", amountMinor: 10_000_000, receiptUrl: "https://files.e2e.test/a.png" },
      { method: "INR TRANSFER", currency: "INR", amountMinor: 5_000_000, receiptUrl: "https://files.e2e.test/b.png" },
      { method: "INR TRANSFER", currency: "INR", amountMinor: 9_000_000, receiptUrl: "https://files.e2e.test/c.png" },
      { method: "Pay by link", currency: "AED", amountMinor: 147_700, receiptUrl: "https://files.e2e.test/d.png" },
    ],
  });
  await approve(mixed.id, 297_882, "TX-SPLIT-1");
  // Since 2026-12-08 finance works the parts out itself when their AED values didn't arrive.
  const direct = await invoiceOf(mixed.id);
  const dp: any[] = direct?.payments ?? [];
  check("approved without the parts' AED values: finance works them out — four payments, adding up, paid", dp.length === 4
    && dp.reduce((t, p) => t + p.amountMinor, 0) === 1_093_225 && direct?.balanceMinor === 0, j(dp.map((p) => [p.method, p.amountMinor])));
  check("…rupees 3,939.69 + 1,969.84 + 3,545.72 as paid, the dirhams 1,477 by their own method", j(dp.map((p) => p.amountMinor)) === j([393_969, 196_984, 354_572, 147_700])
    && dp.slice(0, 3).every((p) => p.method === "inr_bank_account" && p.original?.currency === "INR") && dp[3].method !== "inr_bank_account" && !dp[3].original, j(dp.map((p) => [p.method, p.amountMinor, p.original?.amountMinor])));
  check("…nothing in its history about one payment", !((await row(mixed.id))?.events ?? []).some((e: any) => /ONE payment/.test(e.text)));
  // Neither currency is the invoice's: it can't be worked out — one payment, and the history says so.
  const odd = await arrive({
    type: "BONUS", amountMinor: 100_000, currency: "USD", amountOriginal: 3670, amountCurrency: "AED", student: student("STU-ODD"), paymentMethod: "INR TRANSFER",
    coursePayment: { product: "MSNR", kind: "full", withBonus: true, bonusUsd: 1000, price: 1000, priceCurrency: "USD", paidBeforeAed: 0, balanceAed: 0, paidTodayAed: 3670, paidOn: "2026-11-30" },
    payments: [
      { method: "INR TRANSFER", currency: "INR", amountMinor: 5_000_000, receiptUrl: "https://files.e2e.test/e.png" },
      { method: "Bank transfer", currency: "USD", amountMinor: 50_000, receiptUrl: "https://files.e2e.test/f.png" },
    ],
  });
  await approve(odd.id, 100_000, "TX-SPLIT-ODD");
  check("rupees and dollars on a dirham invoice: one payment as before, and the request's history says it was not split",
    (await invoiceOf(odd.id))?.payments?.length === 1 && ((await row(odd.id))?.events ?? []).some((e: any) => /INR 50000 \+ USD 500\) but recorded as ONE payment/.test(e.text)), j(((await row(odd.id))?.events ?? []).map((e: any) => e.text)));
  // The script's case — recorded as ONE payment before that: put back so here, as the older finance left it.
  await svc.takeOffRecordedPayments(await row(mixed.id));
  await recordPayment(ORG, String(direct._id), { method: "inr_bank_account", amountMinor: 1_093_225, paidOn: "2026-11-30", reference: "TX-SPLIT-1", notes: "", accountName: "", chargesMinor: 0 } as never,
    undefined, { externalRef: `tetra:${(await row(mixed.id)).externalId}`, proofUrl: "https://files.e2e.test/a.png" });
  const one = await invoiceOf(mixed.id);
  check("as the older finance recorded it: one rupee payment", one?.payments?.length === 1 && one.payments[0].method === "inr_bank_account" && one.payments[0].amountMinor === 1_093_225, j(one?.payments?.map((p: any) => [p.method, p.amountMinor])));
  const run = (...extra: string[]) => Bun.spawnSync(["bun", "--no-env-file", "src/scripts/split-course-payment.ts", "--invoice", String(one.invoiceNumber), ...extra], { env: process.env as Record<string, string> });
  const shown = run();
  const same = await Invoice.findById(one._id).lean<any>();
  check("shown only: the four parts printed, nothing changed", shown.exitCode === 0 && /4\.\s+AED 1,477\.00/.test(shown.stdout.toString()) && same?.payments?.length === 1, shown.stdout.toString().slice(-300) + shown.stderr.toString().slice(-300));
  const done = run("--write");
  const four = await Invoice.findById(one._id).lean<any>();
  const ps: any[] = four?.payments ?? [];
  check("--write: four payments in its place, adding up to the same, the invoice still paid", done.exitCode === 0 && ps.length === 4
    && ps.reduce((t, p) => t + p.amountMinor, 0) === 1_093_225 && four?.balanceMinor === 0 && four?.status === "paid", done.stdout.toString().slice(-400) + done.stderr.toString().slice(-400));
  check("…three in rupees as paid, into the rupee account; the dirhams by their own method, not as rupees", ps.filter((p) => p.method === "inr_bank_account" && p.original?.currency === "INR").length === 3
    && ps.filter((p) => p.method !== "inr_bank_account" && !p.original && p.amountMinor === 147_700).length === 1
    && ps.filter((p) => p.original).reduce((t, p) => t + p.original.amountMinor, 0) === 24_000_000, j(ps.map((p) => [p.method, p.amountMinor, p.original?.amountMinor])));
  check("…each with its own receipt number and its own proof", new Set(ps.map((p) => p.receiptNumber)).size === 4 && ps.every((p) => p.receiptNumber) && new Set(ps.map((p) => p.proofUrl)).size === 4, j(ps.map((p) => [p.receiptNumber, p.proofUrl])));
  const kept = await row(mixed.id);
  check("…the request points at the first part and carries the parts' AED values", ps.some((p) => String(p._id) === String(kept?.courseInvoice?.paymentId))
    && (kept?.payments ?? []).reduce((t: number, p: any) => t + (p.aedMinor ?? 0), 0) === 1_093_225, j(kept?.courseInvoice));
  const twice = run("--write");
  check("…run again: nothing to do, still four", twice.exitCode === 0 && /nothing to do/.test(twice.stdout.toString()) && ((await Invoice.findById(one._id).lean<any>())?.payments?.length === 4));
}

step("Two payments in one currency are two payments, each with its own method and reference (2026-12-08)");
{
  // Card and USDT, both in dirhams — recorded as ONE crypto payment before.
  const two = (code: string) => arrive({
    type: "BONUS", amountMinor: 862_909, currency: "USD", amountOriginal: 31_668.75, amountCurrency: "AED", student: student(code), paymentMethod: "Card",
    coursePayment: { product: "MSNR", kind: "partial", withBonus: true, bonusUsd: 3000, price: 91_850, priceCurrency: "AED", paidBeforeAed: 0, balanceAed: 60_181.25, paidTodayAed: 31_668.75, paidOn: "2026-12-08" },
    payments: [
      { method: "Card", currency: "AED", amountMinor: 825_000, receiptUrl: "https://files.e2e.test/card.png" },
      { method: "USDT", currency: "AED", amountMinor: 2_341_875, receiptUrl: "https://files.e2e.test/usdt.png" },
    ],
  });
  const decide = (id: string, over: Record<string, unknown>) =>
    svc.decideTetraDeposit(auth as never, id, { decision: "approved", amountMinor: 862_909, transactionId: "", paymentMethod: "USDT", mt5Login: "", note: "", ...over } as never).then(() => "approved", (e: Error) => e.message);
  const a = await two("STU-TWO-A");
  check("a reference missing on one of them: refused, saying which", /Payment 1 \(Card\)/.test(await decide(a.id, { payments: [{ reference: "", method: "" }, { reference: "USDT-1", method: "" }] })));
  check("the same reference on both: refused", /on two of these payments/.test(await decide(a.id, { payments: [{ reference: "SAME-1", method: "" }, { reference: "same-1", method: "" }] })));
  check("one already on another payment: refused", /already on/.test(await decide(a.id, { payments: [{ reference: "TX-SPLIT-1", method: "" }, { reference: "USDT-1", method: "" }] })));
  check("too few references: refused", /2 payments/.test(await decide(a.id, { payments: [{ reference: "CARD-1", method: "" }] })));
  check("another amount than was asked: refused, to be sent back", /send it back/.test(await decide(a.id, { amountMinor: 800_000, payments: [{ reference: "CARD-1", method: "" }, { reference: "USDT-1", method: "" }] })));
  check("still waiting after the refusals", (await row(a.id))?.status === "pending");
  check("approved payment by payment", (await decide(a.id, { payments: [{ reference: "CARD-1", method: "" }, { reference: "USDT-1", method: "" }] })) === "approved");
  const ia = await invoiceOf(a.id);
  const pa: any[] = ia?.payments ?? [];
  check("two payments on the invoice: card AED 8,250 and crypto AED 23,418.75", pa.length === 2 && pa[0].method === "card" && pa[0].amountMinor === 825_000 && pa[1].method === "crypto" && pa[1].amountMinor === 2_341_875, j(pa.map((x) => [x.method, x.amountMinor])));
  check("…each its own reference, receipt number and proof", pa[0].reference === "CARD-1" && pa[1].reference === "USDT-1" && pa[0].receiptNumber && pa[1].receiptNumber && pa[0].receiptNumber !== pa[1].receiptNumber
    && pa[0].proofUrl === "https://files.e2e.test/card.png" && pa[1].proofUrl === "https://files.e2e.test/usdt.png", j(pa.map((x) => [x.reference, x.receiptNumber, x.proofUrl])));
  check("…the invoice paid by their sum, and CS Portal told the first reference", ia?.amountPaidMinor === 3_166_875 && (await row(a.id))?.decision?.transactionId === "CARD-1", j([ia?.amountPaidMinor, (await row(a.id))?.decision?.transactionId]));
  // The approver changes one payment's method; cash needs no reference.
  const b = await two("STU-TWO-B");
  check("a method changed on its row, and cash with no reference", (await decide(b.id, { payments: [{ reference: "", method: "cash" }, { reference: "USDT-2", method: "bank_transfer" }] })) === "approved");
  const pb: any[] = (await invoiceOf(b.id))?.payments ?? [];
  check("…recorded as cash and bank transfer", pb.length === 2 && pb[0].method === "cash" && pb[1].method === "bank_transfer" && pb[1].reference === "USDT-2", j(pb.map((x) => [x.method, x.reference])));
  // An older screen sends one transaction ID and no rows: still two payments, by what CS Portal called them.
  const c = await two("STU-TWO-C");
  check("an older screen (one transaction ID): approved", (await decide(c.id, { transactionId: "OLD-SCREEN-1" })) === "approved");
  const pc: any[] = (await invoiceOf(c.id))?.payments ?? [];
  check("…still two payments, card and crypto", pc.length === 2 && pc[0].method === "card" && pc[1].method === "crypto" && pc[0].amountMinor + pc[1].amountMinor === 3_166_875, j(pc.map((x) => [x.method, x.amountMinor, x.reference])));

  // As finance recorded it before: one crypto payment — put right by the script, each part given its reference.
  const d = await two("STU-TWO-D");
  await decide(d.id, { transactionId: "USDT-4" });
  const id4 = await invoiceOf(d.id);
  await svc.takeOffRecordedPayments(await row(d.id));
  await recordPayment(ORG, String(id4._id), { method: "crypto", amountMinor: 3_166_875, paidOn: "2026-12-08", reference: "USDT-4", notes: "", accountName: "", chargesMinor: 0 } as never,
    undefined, { externalRef: `tetra:${(await row(d.id)).externalId}`, proofUrl: "https://files.e2e.test/usdt.png" });
  check("as it was recorded before: one crypto payment", (await Invoice.findById(id4._id).lean<any>())?.payments?.length === 1);
  const run = (...extra: string[]) => Bun.spawnSync(["bun", "--no-env-file", "src/scripts/split-course-payment.ts", "--invoice", String(id4.invoiceNumber), ...extra], { env: process.env as Record<string, string> });
  const bad = run("--refs", "CARD-4", "--write");
  check("the script with too few --refs: refused, nothing changed", bad.exitCode !== 0 && (await Invoice.findById(id4._id).lean<any>())?.payments?.length === 1);
  const shown = run("--refs", "CARD-4,USDT-4");
  check("shown only: both parts with their references, nothing changed", shown.exitCode === 0 && /ref CARD-4/.test(shown.stdout.toString()) && /ref USDT-4/.test(shown.stdout.toString()) && (await Invoice.findById(id4._id).lean<any>())?.payments?.length === 1, shown.stdout.toString().slice(-400) + shown.stderr.toString().slice(-300));
  const done = run("--refs", "CARD-4,USDT-4", "--write");
  const pd: any[] = (await Invoice.findById(id4._id).lean<any>())?.payments ?? [];
  check("--write: card AED 8,250 ref CARD-4 and crypto AED 23,418.75 ref USDT-4", done.exitCode === 0 && pd.length === 2 && pd[0].method === "card" && pd[0].amountMinor === 825_000 && pd[0].reference === "CARD-4"
    && pd[1].method === "crypto" && pd[1].amountMinor === 2_341_875 && pd[1].reference === "USDT-4", done.stdout.toString().slice(-400) + done.stderr.toString().slice(-400) + j(pd.map((x) => [x.method, x.amountMinor, x.reference])));
  check("…the request keeps each payment's reference", j(((await row(d.id))?.decision?.payments ?? []).map((x: any) => x.reference)) === j(["CARD-4", "USDT-4"]));
}

await mongoose.disconnect();
await tc.close();
console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
process.exit(failures ? 1 : 0);
