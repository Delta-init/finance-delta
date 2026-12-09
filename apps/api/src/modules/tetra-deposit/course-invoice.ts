import { Types } from "mongoose";
import { DGO_LOGO_PATH, DGO_NAME, formatMoney, isDgoPayment, PAYMENT_METHODS, type PaymentMethod } from "@delta/shared";
import { AppError } from "../../lib/http";
import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import { sendNotice } from "../../lib/email";
import { TetraDepositModel } from "./tetra-deposit.model";
import { courseSalesperson } from "./course-invoice-salesperson";

/*
 * Course payments from CS Portal become invoices (the user, 2026-10-12).
 *
 * Two kinds of request carry money paid for a course: a course upgrade's
 * payment (COURSE_UPGRADE, in AED) and a bonus's course payment (BONUS with a
 * `coursePayment`, the amount in USD — the AED paid at 3.67). Approved, each
 * is recorded here as a payment on an invoice, through recordPayment like
 * accounts' own, with a receipt numbered RCT-00001 that the client is emailed:
 *
 *   - an upgrade's payments all go on one invoice, made with the first one for
 *     the upgrade's price — a new upgrade (a course change) is a new invoice;
 *   - a bonus's course payment goes on the student's open invoice for that
 *     course — one made here by an earlier payment, or a sales CRM's enrolment
 *     for the same course with a balance — and on a new one when there is none,
 *     for what was paid now plus the balance CS Portal says is left.
 *
 * A Bangalore team's bonus (the user, 2026-10-15) arrives in the Bangalore
 * organization in rupees — `currency` INR, with `coursePayment.inrPerAed`, the
 * rate CS Portal's AED figures were worked out at: its invoice is in
 * rupees, the rupees paid recorded as they are and the balance turned into
 * rupees at that rate.
 *
 * Made invoices are external.source "tetra-course", need no approval (an
 * accountant approved the payment that made them) and carry no enrolment, so
 * the LMS and CS Portal's student flows leave them alone. Idempotent:
 * the payment's externalRef is the request's, and the request remembers what
 * it became (`courseInvoice`).
 */

export const COURSE_INVOICE_SOURCE = "tetra-course";
/** What CS Portal converts at — a bonus's course payment arrives in USD, its course priced in AED. */
export const AED_PER_USD = 3.67;
/** Its fixed rupee rate, 1 INR = 0.010 USD — so AED 1 = ₹27.25 — when a Bangalore request does not say its own. */
const FIXED_INR_PER_AED = 1 / (AED_PER_USD * 0.01);

/** The currency the course's invoice is in: rupees for a Bangalore team's bonus, else AED. */
export const courseCurrencyOf = (row: Row): "AED" | "INR" => (String(row?.currency ?? "").toUpperCase() === "INR" ? "INR" : "AED");
const inrPerAedOf = (row: Row) => (Number(row?.coursePayment?.inrPerAed) > 0 ? Number(row.coursePayment.inrPerAed) : FIXED_INR_PER_AED);
/** One of CS Portal's AED figures (the balance, paid before), in minor units of the course's currency. */
export const courseFigureMinor = (row: Row, aed: unknown): number =>
  Math.round((Number(aed) || 0) * (courseCurrencyOf(row) === "INR" ? inrPerAedOf(row) : 1) * 100);

type Row = any;

/**
 * The rupees a request was typed in (CS Portal's amount_original, INR), with what one of them came to in the
 * invoice's currency — only when what is recorded is what was asked: an accountant who approved another amount
 * changed the figure the rupees stood for. Nothing for a Bangalore request, whose invoice is in rupees already.
 */
export function rupeesTyped(row: Row, recordedMinor: number): { currency: string; amountMinor: number; rate: number } | undefined {
  if (courseCurrencyOf(row) === "INR" || String(row?.amountCurrency ?? "").toUpperCase() !== "INR") return undefined;
  const rupeesMinor = Math.round((Number(row?.amountOriginal) || 0) * 100);
  const asked = Number(row?.amountMinor) || 0;
  const approved = Number(row?.decision?.approvedAmountMinor ?? asked) || 0;
  if (!(rupeesMinor > 0) || !(recordedMinor > 0) || approved !== asked) return undefined;
  return { currency: "INR", amountMinor: rupeesMinor, rate: recordedMinor / rupeesMinor };
}

/** One part of a course payment made in several currencies, as finance records it. */
export interface MixedPart {
  method: PaymentMethod;
  /** In the invoice's currency's minor units. */
  amountMinor: number;
  /** As it was paid, when not in the invoice's currency. */
  original?: { currency: string; amountMinor: number; rate: number };
  receiptUrl: string;
  /** Its own reference, where it was approved payment by payment (2026-12-08). */
  reference?: string;
}

/** A method the approver picked for one payment, when it is one finance records. */
const pickedMethod = (raw: unknown): PaymentMethod | null => {
  const picked = String(raw ?? "");
  return picked && (PAYMENT_METHODS as readonly string[]).includes(picked) && picked !== "easebuzz_emi" ? (picked as PaymentMethod) : null;
};

/**
 * The method each of a request's payments is recorded with (2026-12-08): the approver's pick for that payment
 * (`decided[i].method`), else what CS Portal called it. Empty for a request that states no payments.
 */
export function coursePartMethods(row: Row, decided?: unknown): PaymentMethod[] {
  const list: any[] = Array.isArray(row?.payments) ? row.payments : [];
  const picks: any[] = Array.isArray(decided) ? decided : Array.isArray(row?.decision?.payments) ? row.decision.payments : [];
  return list.map((p, i) => pickedMethod(picks[i]?.method) ?? methodFor(p?.method));
}

/**
 * A course payment made in several payments — in several currencies (CS Portal, the user, 2026-11-30: "1 payment in
 * INR, 2 payment in AED") or, since 2026-12-08, several methods in one ("two payments, recorded as a single one"):
 * a part per payment — its own method, its share of what is recorded (by what each came to in AED at the request's
 * rates), and, when it isn't in the invoice's currency, what was paid in it — so rupees stay rupees (no VAT, into the
 * rupee account) and dirhams are dirhams. Null when it isn't that — one currency, parts whose values can't be had
 * (partValues), or an accountant who approved another amount than was asked (then the figure the parts stood for has
 * changed): it is then recorded as one payment, as before — and the request's history says so (unsplitNote).
 */
export function mixedParts(row: Row, recordedMinor: number): MixedPart[] | null {
  const list: any[] = Array.isArray(row?.payments) ? row.payments : [];
  if (row?.type !== "BONUS" || list.length < 2 || !(recordedMinor > 0)) return null;
  if (!list.every((p) => Number(p?.amountMinor) > 0)) return null;
  const oneCurrency = new Set(list.map((p) => String(p?.currency ?? "").toUpperCase())).size === 1;
  const asked = Number(row?.amountMinor) || 0;
  if ((Number(row?.decision?.approvedAmountMinor ?? asked) || 0) !== asked) return null;
  // CS Portal's own values; worked out here when they didn't arrive (2026-12-08).
  // All in one currency (2026-12-08): each part's share is its own amount.
  const values = list.every((p) => Number(p?.aedMinor) > 0) ? list.map((p) => Number(p.aedMinor))
    : oneCurrency ? list.map((p) => Number(p.amountMinor)) : partValues(row, recordedMinor);
  if (!values) return null;
  const methods = coursePartMethods(row);
  const picks: any[] = Array.isArray(row?.decision?.payments) ? row.decision.payments : [];
  const totalAed = values.reduce((s, v) => s + v, 0);
  const invoiceCurrency = courseCurrencyOf(row);
  let given = 0;
  return list.map((p, i) => {
    const amountMinor = i === list.length - 1 ? recordedMinor - given : Math.round((recordedMinor * values[i]!) / totalAed);
    given += amountMinor;
    const currency = String(p.currency).toUpperCase();
    const reference = String(picks[i]?.reference ?? "").trim();
    return {
      method: methods[i]!,
      amountMinor,
      // Decided payment by payment: its own reference, even none (cash) — never the request's one, which is another part's.
      ...(reference || picks.length ? { reference } : {}),
      ...(currency !== invoiceCurrency ? { original: { currency, amountMinor: Number(p.amountMinor), rate: amountMinor / Number(p.amountMinor) } } : {}),
      receiptUrl: String(p.receiptUrl ?? ""),
    };
  });
}

/**
 * What each part came to in the invoice's currency, worked out here (the user, 2026-12-08: a request that reached
 * finance without its parts' AED values — an older CS Portal — was recorded as one rupee payment, dirhams and all).
 * Possible when it was paid in exactly two currencies and one is the invoice's: a part in the invoice's currency is
 * its own amount, and the others share what is left of the recorded amount by their size. Null otherwise.
 */
export function partValues(row: Row, recordedMinor: number): number[] | null {
  const list: any[] = Array.isArray(row?.payments) ? row.payments : [];
  const invoiceCurrency = courseCurrencyOf(row);
  const currencyOf = (p: any) => String(p?.currency ?? "").toUpperCase();
  if (list.length < 2 || new Set(list.map(currencyOf)).size !== 2 || !list.every((p) => Number(p?.amountMinor) > 0)) return null;
  const others = list.filter((p) => currencyOf(p) !== invoiceCurrency);
  if (others.length === list.length) return null;
  const own = list.reduce((s, p) => s + (currencyOf(p) === invoiceCurrency ? Number(p.amountMinor) : 0), 0);
  const othersTotal = others.reduce((s, p) => s + Number(p.amountMinor), 0);
  const rest = recordedMinor - own;
  if (!(rest > 0)) return null;
  let given = 0, seen = 0;
  return list.map((p) => {
    if (currencyOf(p) === invoiceCurrency) return Number(p.amountMinor);
    seen += 1;
    const share = seen === others.length ? rest - given : Math.round((rest * Number(p.amountMinor)) / othersTotal);
    given += share;
    return share;
  });
}

/** For the request's history: paid in several currencies, yet recorded as one payment — so it is never silent. */
export function unsplitNote(row: Row, parts: MixedPart[] | null): string {
  const list: any[] = Array.isArray(row?.payments) ? row.payments : [];
  if (parts || row?.type !== "BONUS" || list.length < 2) return "";
  return ` — paid in several payments (${list.map((p) => `${String(p?.currency ?? "").toUpperCase()} ${(Number(p?.amountMinor) || 0) / 100}`).join(" + ")}) but recorded as ONE payment: its parts could not be worked out; split it on the invoice by hand`;
}

/** A course upgrade's payment, or a bonus's course payment with money paid now. */
export function isCoursePayment(row: Row): boolean {
  if (row?.type === "COURSE_UPGRADE") return true;
  return row?.type === "BONUS" && Number(row?.coursePayment?.paidTodayAed) > 0;
}

const minorAed = (aed: unknown) => Math.round((Number(aed) || 0) * 100);

/**
 * What it records, in minor units of the course's currency (courseCurrencyOf). An upgrade's is the
 * approved amount (AED). A bonus's is the AED CS Portal says was paid — unless the accountant
 * approved a different amount than was asked, which is then converted at 3.67. A request in AED, or
 * a Bangalore one in rupees, is taken as it is.
 */
export function coursePaymentAedMinor(row: Row): number {
  const approved = Number(row?.decision?.approvedAmountMinor ?? row?.amountMinor) || 0;
  const currency = String(row?.currency ?? "AED").toUpperCase();
  if (row?.type === "COURSE_UPGRADE" || currency === "AED" || currency === "INR") return approved;
  const asked = Number(row?.amountMinor) || 0;
  const paidToday = minorAed(row?.coursePayment?.paidTodayAed);
  if (approved === asked && paidToday > 0) return paidToday;
  return currency === "USD" ? Math.round(approved * AED_PER_USD) : approved;
}

/** The course's price for a new invoice, in its currency's minor units — never less than what is paid now. */
export function coursePriceAedMinor(row: Row, paymentMinor: number): number {
  const cp = row?.coursePayment ?? {};
  const price = row?.type === "COURSE_UPGRADE"
    ? minorAed(cp.price)
    : cp.kind === "full"
      ? paymentMinor
      : paymentMinor + courseFigureMinor(row, cp.balanceAed);
  return Math.max(price, paymentMinor);
}

const slug = (v: unknown) => String(v ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "course";

/** What a made invoice is known by: the upgrade, or the student and the course. */
export function courseKey(row: Row): string {
  const cp = row?.coursePayment ?? {};
  if (row?.type === "COURSE_UPGRADE") return cp.upgradeId ? `upgrade:${cp.upgradeId}` : `upgrade-payment:${row.externalId}`;
  return `course:${row?.student?.id || row?.student?.code || row?.student?.email}:${slug(cp.product)}`;
}

/*
 * A sales CRM's enrolment for the same course. The CRMs sell MBT and DWT (and
 * bundles of them, never matched); CS Portal's codes otherwise. Strict
 * on purpose: a wrong match records money on somebody's other course.
 */
const COURSE_WORDS: Record<string, RegExp> = {
  dwt: /\bdwt\b|delta wave theory/,
  mbt: /\bmbt\b|market break ?-?out/,
  msnr: /\bmsnr\b/,
  dqmp: /\bdqmp\b/,
  dslp: /\bdslp\b/,
};
export function sameCourse(product: string, invoiceCourse: string): boolean {
  const p = slug(product).split("-")[0] ?? "";
  const words = COURSE_WORDS[p];
  const course = String(invoiceCourse ?? "").toLowerCase();
  if (!words || !course || course.includes("+")) return false;
  // Every course the invoice names must be this one: "MBT + DWT" is two, and "DSLP Offer" is not "DSLP PRO".
  return words.test(course) && Object.entries(COURSE_WORDS).every(([k, re]) => k === p || !re.test(course));
}

function methodFor(raw: unknown): PaymentMethod {
  const v = String(raw ?? "").trim().toLowerCase();
  const exact = v.replace(/[\s/-]+/g, "_");
  if ((PAYMENT_METHODS as readonly string[]).includes(exact) && exact !== "easebuzz_emi") return exact as PaymentMethod;
  // "Tabby DGO" — the DGO account (2026-11-18) — before plain Tabby, however it is spelt.
  if (/tabby/.test(v) && /\bdgo\b/.test(v)) return "tabby_dgo";
  if (/tabby/.test(v)) return "tabby";
  // "Tamara KSA" — the Saudi account (2026-11-17) — before plain Tamara, however it is spelt.
  if (/tamara/.test(v) && /\bksa\b|saudi/.test(v)) return "tamara_ksa";
  if (/tamara/.test(v)) return "tamara";
  // USDT, as CS Portal calls it — crypto (2026-12-08) — before "transfer" can take it for a bank's.
  if (/usdt|crypto|tether|bitcoin/.test(v)) return "crypto";
  // "Miles Wallet" (2026-12-08), however it is spelt.
  if (/miles/.test(v)) return "miles_wallet";
  if (/link|billex|smart invoice/.test(v)) return "billexpro";
  // Rupees — "INR TRANSFER", UPI — land in the INR account, not as a bank transfer (2026-10-16).
  if (/\binr\b|upi|rupee/.test(v)) return "inr_bank_account";
  if (/cash/.test(v)) return "cash";
  if (/card/.test(v)) return "card";
  if (/bank|transfer|wire/.test(v)) return "bank_transfer";
  return "other";
}

const dayOf = (v: unknown): string => {
  const s = String(v ?? "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = v instanceof Date ? v : new Date(s);
  return Number.isNaN(d.getTime()) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
};

const OPEN = { status: { $nin: ["void", "paid"] }, balanceMinor: { $gt: 0 } };

/** The invoice this payment goes on, if there is one already: made here for it, or the sales CRM's for the course. */
async function openInvoiceFor(orgId: Types.ObjectId, customerId: unknown, row: Row, amountMinor: number) {
  const { Invoice } = await import("../invoice/invoice.model");
  const key = courseKey(row);
  const made = await Invoice.findOne({
    organizationId: orgId, "external.source": COURSE_INVOICE_SOURCE,
    "external.externalId": { $regex: `^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(#\\d+)?$` },
    ...(row.type === "COURSE_UPGRADE" ? {} : OPEN),
  }).sort({ createdAt: -1 }).lean<any>();
  if (made) return { invoice: made, made: true };
  if (row.type === "COURSE_UPGRADE") return null;
  const theirs = await Invoice.find({
    organizationId: orgId, customerId, currency: courseCurrencyOf(row), ...OPEN,
    "external.source": { $in: ["crm", "draw-crm", "banglore-crm"] },
    "approval.state": "approved", balanceMinor: { $gte: amountMinor },
  }).select("invoiceNumber enrolment.course lineItems.description balanceMinor currency").sort({ issueDate: 1 }).lean<any[]>();
  const product = String(row.coursePayment?.product ?? "");
  const match = theirs.find((i) => sameCourse(product, i.enrolment?.course ?? "") || (i.lineItems ?? []).length === 1 && sameCourse(product, i.lineItems[0]?.description ?? ""));
  return match ? { invoice: match, made: false } : null;
}

/** The course's one line on its invoice: its price, with the organization's VAT unless this payment settles it VAT-free. */
async function pricedLine(orgId: Types.ObjectId, row: Row, amountMinor: number, rupees: boolean) {
  const { Organization } = await import("../organization/organization.model");
  const product = String(row.coursePayment?.product || "Course").trim();
  const org = await Organization.findById(orgId).select("taxRates").lean<any>();
  const taxes = ((org?.taxRates ?? []) as any[]).filter((r) => r.isDefault && r.appliesTo !== "purchases").map((r) => ({ code: r.code, rate: r.rate }));
  const total = coursePriceAedMinor(row, amountMinor);
  // Paid in full now, in rupees (or by Tabby DGO, 2026-11-18): those carry no VAT, so the invoice is made without any (2026-11-13).
  const noVat = rupees && amountMinor >= total && taxes.length > 0;
  return { total, noVat, lineItems: [{ description: row.type === "COURSE_UPGRADE" ? `${product} — course upgrade` : `${product} — course`, quantity: 1, unitPriceMinor: total, taxes: noVat ? [] : taxes }] };
}

/**
 * An invoice made here with nothing on it takes this payment's figures (the user, 2026-11-30). A bonus approved at
 * another amount than asked made its invoice at that amount; CS Portal corrected it, the payment came off, and
 * the invoice stayed — empty, at the old price — so the corrected payment was "more than the balance due" by the
 * difference, every time. With no payment left on it, it is what a new invoice would be: the price and the day paid
 * as the request now says. One with any payment on it is left as it is, and so are an upgrade's and a sales CRM's.
 */
async function refitEmptyInvoice(orgId: Types.ObjectId, invoice: any, row: Row, amountMinor: number, rupees: boolean) {
  if (row.type === "COURSE_UPGRADE" || invoice?.external?.source !== COURSE_INVOICE_SOURCE || invoice.status === "void") return invoice;
  if ((invoice.payments ?? []).length || (Number(invoice.amountPaidMinor) || 0) > 0) return invoice;
  const day = dayOf(row.coursePayment?.paidOn || row.requestedAt);
  const { total, noVat, lineItems } = await pricedLine(orgId, row, amountMinor, rupees);
  if (total === Number(invoice.totalMinor) && dayOf(invoice.issueDate) === day) return invoice;
  const { Invoice } = await import("../invoice/invoice.model");
  const { updateInvoice } = await import("../invoice/invoice.service");
  const edited = await updateInvoice(String(orgId), String(invoice._id), { issueDate: day, dueDate: day, taxInclusive: true, lineItems } as never, { all: true });
  const { vatOnPaymentsFor } = await import("../invoice/payment-tax-invoice");
  const proforma = amountMinor < (edited.totalMinor ?? 0) && (edited.taxTotalMinor ?? 0) > 0 && await vatOnPaymentsFor(orgId);
  const set = { ...(proforma && !invoice.proforma?.at ? { proforma: { at: new Date() } } : {}), ...(noVat ? { rupeesNoVat: { at: new Date(), taxMinor: 0 } } : {}) };
  const unset = { ...(proforma ? {} : { proforma: "" }), ...(noVat ? {} : { rupeesNoVat: "" }) };
  await Invoice.updateOne({ _id: invoice._id }, { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) });
  const cur = invoice.currency ?? "AED";
  await TetraDepositModel.updateOne({ _id: row._id }, {
    $push: { events: { at: new Date(), kind: "recorded", byName: "", text: `Invoice ${invoice.invoiceNumber} had no payment on it: now ${formatMoney(total, cur)} (was ${formatMoney(Number(invoice.totalMinor) || 0, cur)}), dated ${day}` } },
  });
  return Invoice.findById(invoice._id).lean<any>();
}

/**
 * A new invoice for the course: its price, in AED (rupees for Bangalore), issued on the day it was paid, approved by the
 * accountant who approved the payment — and the CS Portal person who raised it as its salesperson (2026-10-30).
 */
async function makeInvoice(orgId: Types.ObjectId, customerId: string, salespersonId: string, row: Row, amountMinor: number, flags: string[] = [], rupees = false) {
  const { Invoice } = await import("../invoice/invoice.model");
  const { createInvoice } = await import("../invoice/invoice.service");
  const cp = row.coursePayment ?? {};
  const product = String(cp.product || "Course").trim();
  const upgrade = row.type === "COURSE_UPGRADE";
  const key = courseKey(row);
  // A course paid in full before and bought again: the same student and course, numbered on.
  const before = upgrade ? 0 : await Invoice.countDocuments({ organizationId: orgId, "external.source": COURSE_INVOICE_SOURCE, "external.externalId": { $regex: `^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(#\\d+)?$` } });
  const externalId = before ? `${key}#${before + 1}` : key;
  const day = dayOf(cp.paidOn || row.requestedAt);
  const { noVat, lineItems } = await pricedLine(orgId, row, amountMinor, rupees);
  const created = await createInvoice(String(orgId), {
    customerId,
    salespersonId,
    issueDate: day,
    dueDate: day,
    currency: courseCurrencyOf(row),
    reference: `tetra:${upgrade ? "upgrade" : "course"}:${row.externalId}`,
    notes: [
      upgrade ? `${product} course upgrade, from CS Portal` : `${product} course, paid through CS Portal`,
      row.student?.code ? `Student ${row.student.code}` : "",
      !upgrade && Number(cp.paidBeforeAed) > 0 ? `${formatMoney(courseFigureMinor(row, cp.paidBeforeAed), courseCurrencyOf(row))} paid before, not on this invoice` : "",
      courseCurrencyOf(row) === "INR" ? `Bangalore — rupees at ${inrPerAedOf(row).toFixed(4)} per AED, CS Portal's rate` : "",
    ].filter(Boolean).join(" · "),
    taxInclusive: true,
    lineItems,
  } as never, { all: true });
  // Part paid, with VAT on payments received: a pro-forma — this payment and each after it gets its own tax invoice.
  const { vatOnPaymentsFor } = await import("../invoice/payment-tax-invoice");
  const proforma = amountMinor < (created.totalMinor ?? 0) && (created.taxTotalMinor ?? 0) > 0 && await vatOnPaymentsFor(orgId);
  await Invoice.updateOne({ _id: new Types.ObjectId(created.id) }, {
    $set: {
      external: { source: COURSE_INVOICE_SOURCE, externalId, flags }, status: "sent", ...(proforma ? { proforma: { at: new Date() } } : {}),
      ...(noVat ? { rupeesNoVat: { at: new Date(), taxMinor: 0 } } : {}),
    },
  });
  return Invoice.findById(created.id).lean<any>();
}

/** The next receipt number, on the payment that has none yet. */
async function issueReceipt(orgId: Types.ObjectId, invoiceId: unknown, externalRef: string): Promise<{ paymentId: string; receiptNumber: string }> {
  const { Invoice } = await import("../invoice/invoice.model");
  const { nextNumber } = await import("../sequence/sequence.service");
  const doc = await Invoice.findById(invoiceId).select("payments._id payments.externalRef payments.receiptNumber").lean<any>();
  const p = (doc?.payments ?? []).find((x: any) => x.externalRef === externalRef);
  if (!p) throw new AppError("CONFLICT", "The payment was not recorded on the invoice");
  if (p.receiptNumber) return { paymentId: String(p._id), receiptNumber: p.receiptNumber };
  const receiptNumber = await nextNumber(String(orgId), "receipt", "RCT-");
  await Invoice.updateOne(
    { _id: doc._id, payments: { $elemMatch: { _id: p._id, receiptNumber: { $exists: false } } } },
    { $set: { "payments.$.receiptNumber": receiptNumber } },
  );
  const after = await Invoice.findById(doc._id).select("payments._id payments.receiptNumber").lean<any>();
  const kept = (after?.payments ?? []).find((x: any) => String(x._id) === String(p._id));
  return { paymentId: String(p._id), receiptNumber: kept?.receiptNumber ?? receiptNumber };
}

/*
 * Receipts on their way out. A script that records course payments (move-bangalore-bonuses) waits for them before it
 * closes the database, or the email is cut off half-way (2026-10-16: RCT-00001/2 were).
 */
const sending = new Set<Promise<void>>();
export async function settleCourseReceiptEmails(): Promise<void> {
  while (sending.size) await Promise.allSettled([...sending]);
}
function track(p: Promise<void>): void {
  sending.add(p);
  void p.finally(() => sending.delete(p));
}

/**
 * A receipt sent again (scripts/resend-course-receipts.ts): the request's invoice, payment and receipt as recorded,
 * to the student. Skipped when the email log shows it went, unless `force`.
 */
export async function resendCourseReceipt(depositId: string, opts: { force?: boolean } = {}): Promise<string> {
  const row = await TetraDepositModel.findById(depositId).lean<any>();
  if (!row?.courseInvoice?.invoiceId) return "no receipt recorded for it";
  const { Invoice } = await import("../invoice/invoice.model");
  const invoice = await Invoice.findById(row.courseInvoice.invoiceId).lean<any>();
  const payment = (invoice?.payments ?? []).find((p: any) => String(p._id) === String(row.courseInvoice.paymentId));
  if (!invoice || !payment?.receiptNumber) return "its invoice or payment is not there";
  const { EmailLog } = await import("../email-log/email-log.model");
  if (!opts.force) {
    const sent = await EmailLog.exists({ kind: "course_payment_receipt", "ref.id": invoice._id, state: "sent", subject: { $regex: payment.receiptNumber } });
    if (sent) return `already sent (${payment.receiptNumber}) — pass --force to send again`;
  }
  if (!String(row.student?.email ?? "").trim()) return "the student has no email";
  await TetraDepositModel.updateOne({ _id: row._id }, { $unset: { "courseInvoice.emailedAt": "" } });
  const from = new Date();
  await emailReceipt(row, invoice, {
    receiptNumber: payment.receiptNumber, amountMinor: payment.amountMinor,
    paidOn: new Date(payment.paidOn).toISOString().slice(0, 10), method: String(payment.method ?? ""),
  });
  // What the mail log says of this try.
  const log = await EmailLog.findOne({ kind: "course_payment_receipt", "ref.id": invoice._id, subject: { $regex: payment.receiptNumber }, createdAt: { $gte: from } })
    .sort({ createdAt: -1 }).select("state error").lean<any>();
  if (log?.state === "sent") return `sent ${payment.receiptNumber} to ${row.student.email}`;
  return `not sent: ${log ? `${log.state}${log.error ? ` (${log.error})` : ""}` : "nothing was logged"} — see the server log`;
}

/** The client's receipt, by email — once per request. Never throws. */
async function emailReceipt(row: Row, invoice: any, payment: { receiptNumber: string; amountMinor: number; paidOn: string; method: string }): Promise<void> {
  try {
    const to = String(row.student?.email ?? "").trim();
    if (!to) return;
    const claimed = await TetraDepositModel.updateOne(
      { _id: row._id, "courseInvoice.emailedAt": { $exists: false } },
      { $set: { "courseInvoice.emailedAt": new Date() } },
    );
    if (!claimed.modifiedCount) return;
    const { Organization } = await import("../organization/organization.model");
    const org = await Organization.findById(invoice.organizationId).select("name").lean<any>();
    const cur = invoice.currency ?? "AED";
    const course = String(row.coursePayment?.product || invoice.enrolment?.course || "your course");
    // Paid into DGO's account (Tabby DGO, 2026-11-18): DGO Academy's logo heads the receipt.
    const dgo = isDgoPayment(payment.method);
    await sendNotice({
      ...(dgo ? { logoUrl: `${env.WEB_ORIGIN.replace(/\/+$/, "")}${DGO_LOGO_PATH}`, logoName: DGO_NAME } : {}),
      log: { organizationId: String(invoice.organizationId), kind: "course_payment_receipt", ref: { type: "invoice", id: String(invoice._id), label: String(invoice.invoiceNumber ?? "") } },
      to: [to],
      subject: `Payment receipt ${payment.receiptNumber} — ${formatMoney(payment.amountMinor, cur)}`,
      title: `Thank you — we have received your payment`,
      lines: [
        `Dear ${row.student?.name || "student"}, this is your receipt for a payment towards ${course}.`,
        `Receipt ${payment.receiptNumber} · ${formatMoney(payment.amountMinor, cur)} · paid on ${payment.paidOn} · ${payment.method.replace(/_/g, " ")}`,
        `Invoice ${invoice.invoiceNumber}: ${formatMoney(invoice.totalMinor ?? 0, cur)} in all, ${formatMoney(invoice.amountPaidMinor ?? 0, cur)} paid, ${formatMoney(invoice.balanceMinor ?? 0, cur)} left to pay.`,
        org?.name ? `${org.name}` : "",
      ].filter(Boolean),
    });
  } catch (err) {
    logger.error({ err, depositId: String(row?._id) }, "Could not email the course payment receipt");
    // Not sent after all: free it to be sent again.
    await TetraDepositModel.updateOne({ _id: row?._id }, { $unset: { "courseInvoice.emailedAt": "" } }).catch(() => undefined);
  }
}

/**
 * Records an approved course payment on its invoice — found or made — with
 * its receipt, and remembers it on the request. Idempotent: a retry after
 * this got part-way records nothing twice. Answers why not, when it could not.
 */
/** The method a course payment is recorded with: the approver's pick, else what CS Portal called it. */
export function coursePaymentMethod(row: Row, decided: unknown): PaymentMethod {
  const picked = String(decided ?? "");
  return picked && (PAYMENT_METHODS as readonly string[]).includes(picked) && picked !== "easebuzz_emi"
    ? (picked as PaymentMethod)
    : methodFor(picked || row?.paymentMethod);
}

export async function recordCoursePayment(row: Row, opts: { email?: boolean } = {}): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!isCoursePayment(row)) return { ok: true };
  if (row.courseInvoice?.paymentId && row.courseInvoice?.receiptNumber) return { ok: true };
  const d = row.decision ?? {};
  const orgId = new Types.ObjectId(String(row.organizationId));
  const externalRef = `tetra:${row.externalId}`;
  const amountMinor = coursePaymentAedMinor(row);
  if (!(amountMinor > 0)) return { ok: false, message: "No amount to record" };
  const method = coursePaymentMethod(row, d.paymentMethod);
  // Typed in rupees in CS Portal: what the client handed over, kept on the payment (2026-11-13).
  const original = rupeesTyped(row, amountMinor);
  // Rupees are the only other currency a request states (its dollars are CS Portal's own unit, not what the client
  // handed over — 2026-11-13: left as they are). No VAT on them, nor on Tabby DGO (2026-11-18).
  const { isVatFreePayment } = await import("../invoice/payment-tax-invoice");
  // Paid in several currencies: a payment per part, each as it was paid (mixedParts).
  const parts = mixedParts(row, amountMinor);
  const rupees = parts
    ? parts.every((p) => isVatFreePayment({ method: p.method, original: p.original }, courseCurrencyOf(row)))
    : isVatFreePayment({ method, original }, courseCurrencyOf(row));
  const email = String(row.student?.email ?? "").trim().toLowerCase();
  if (!email) return { ok: false, message: `${row.student?.name || "The student"} has no email in CS Portal, so there is no client to invoice` };
  const salespersonId = String(d.decidedById ?? "");
  if (!Types.ObjectId.isValid(salespersonId)) return { ok: false, message: "Who approved it is not known" };
  try {
    const { Invoice } = await import("../invoice/invoice.model");
    const { findOrCreateCustomer } = await import("../customer/customer.service");
    const { recordPayment } = await import("../invoice/invoice.service");

    // Recorded already by a request that died before remembering it: that invoice.
    let invoice: any = row.courseInvoice?.invoiceId
      ? await Invoice.findById(row.courseInvoice.invoiceId).lean<any>()
      : await Invoice.findOne({ organizationId: orgId, "payments.externalRef": externalRef }).lean<any>();
    let created = row.courseInvoice?.created === true;
    if (!invoice) {
      const { customer } = await findOrCreateCustomer(String(orgId), { name: String(row.student?.name || email), email, phone: String(row.student?.phone || "").trim() || "Not given" } as never);
      const open = await openInvoiceFor(orgId, new Types.ObjectId(customer.id), row, amountMinor);
      if (open) invoice = open.invoice;
      else {
        // Whose it is: the CS Portal person who raised the payment, not the approver (2026-10-30).
        const seller = await courseSalesperson(orgId, row, { id: salespersonId, name: String(d.decidedByName ?? "") }, { create: true });
        invoice = await makeInvoice(orgId, customer.id, seller.id, row, amountMinor, seller.flag ? [seller.flag] : [], rupees);
        created = true;
      }
      // Remembered before the payment, so a retry finds this invoice rather than making another.
      await TetraDepositModel.updateOne({ _id: row._id }, {
        $set: { courseInvoice: { invoiceId: invoice._id, invoiceNumber: invoice.invoiceNumber, created, currency: invoice.currency ?? "AED", amountMinor } },
      });
    }

    invoice = await refitEmptyInvoice(orgId, invoice, row, amountMinor, rupees);
    const paidOn = dayOf(row.coursePayment?.paidOn || row.requestedAt);
    const notes = (extra = "") => [
      row.type === "COURSE_UPGRADE" ? "Course upgrade payment from CS Portal" : "Course payment from CS Portal",
      extra,
      row.requestedBy ? `recorded by ${row.requestedBy}` : "",
      `approved by ${d.decidedByName || "accounts"}`,
      row.currency === "USD" ? `${formatMoney(Number(d.approvedAmountMinor ?? row.amountMinor) || 0, "USD")} as asked` : "",
      d.note,
    ].filter(Boolean).join(" · ").slice(0, 1000);
    // The first part keeps the request's own reference (`tetra:<id>`) — what CS Portal, the withdrawals and a retry
    // find it by; the others are `tetra:<id>#2`, `#3`… (takeOffRecordedPayments takes them all off).
    const refOf = (i: number) => (i === 0 ? externalRef : `${externalRef}#${i + 1}`);
    const toRecord = parts ?? [{ method, amountMinor, original, receiptUrl: row.screenshotUrl || "" }];
    for (const [i, part] of toRecord.entries()) {
      await recordPayment(String(orgId), String(invoice._id), {
        method: part.method,
        amountMinor: part.amountMinor,
        paidOn,
        reference: String((part as MixedPart).reference ?? d.transactionId ?? ""),
        notes: notes(parts ? `part ${i + 1} of ${parts.length}${part.original ? ` — ${formatMoney(part.original.amountMinor, part.original.currency)} as paid` : ""}` : ""),
        accountName: "",
        chargesMinor: 0,
      }, undefined, { externalRef: refOf(i), proofUrl: part.receiptUrl || row.screenshotUrl || "", ...(part.original ? { original: part.original } : {}) });
    }

    const receipts = [];
    for (const i of toRecord.keys()) receipts.push(await issueReceipt(orgId, invoice._id, refOf(i)));
    // The request remembers the first part's payment and receipt; the email names them all.
    const receipt = receipts[0]!;
    const allReceipts = receipts.map((r) => r.receiptNumber).join(", ");
    const after = await Invoice.findById(invoice._id).lean<any>();
    await TetraDepositModel.updateOne({ _id: row._id }, {
      $set: {
        "courseInvoice.invoiceId": after._id, "courseInvoice.invoiceNumber": after.invoiceNumber,
        "courseInvoice.paymentId": receipt.paymentId, "courseInvoice.receiptNumber": receipt.receiptNumber,
        "courseInvoice.amountMinor": amountMinor, "courseInvoice.currency": after.currency ?? "AED",
        "courseInvoice.created": created, "courseInvoice.at": new Date(),
      },
      $push: {
        events: {
          at: new Date(), kind: "recorded", byName: "",
          text: `${created ? "Invoice made" : "Recorded on invoice"} ${after.invoiceNumber} — ${formatMoney(amountMinor, after.currency ?? "AED")}, receipt${receipts.length > 1 ? "s" : ""} ${allReceipts}; ${formatMoney(after.balanceMinor ?? 0, after.currency ?? "AED")} left${unsplitNote(row, parts)}`,
        },
      },
    });
    // On a pro-forma the payment's tax invoice went to the student already — it is their receipt.
    if (opts.email !== false && !after.proforma?.at) track(emailReceipt(row, after, { receiptNumber: allReceipts, amountMinor, paidOn, method: toRecord[0]!.method }));
    return { ok: true };
  } catch (err) {
    if (err instanceof AppError) return { ok: false, message: err.message };
    throw err;
  }
}

/**
 * What recording it would do, without doing it (the backfill's dry run): the invoice it would go
 * on, or the one it would make, and any invoice typed by hand for the same client since it was
 * raised — which may be this payment invoiced already.
 */
export async function planCoursePayment(row: Row): Promise<{
  amountMinor: number; onto: string; totalMinor: number; handTyped: string[]; refusal?: string;
}> {
  const amountMinor = coursePaymentAedMinor(row);
  const email = String(row.student?.email ?? "").trim().toLowerCase();
  if (!email) return { amountMinor, onto: "", totalMinor: 0, handTyped: [], refusal: "no email in CS Portal" };
  const orgId = new Types.ObjectId(String(row.organizationId));
  const { Customer } = await import("../customer/customer.model");
  const { Invoice } = await import("../invoice/invoice.model");
  const customer = await Customer.findOne({ organizationId: orgId, email }).select("_id").lean<any>();
  const open = await openInvoiceFor(orgId, customer?._id ?? new Types.ObjectId(), row, amountMinor);
  const since = new Date(new Date(row.requestedAt ?? Date.now()).getTime() - 7 * 86_400_000);
  const handTyped = customer
    ? (await Invoice.find({ organizationId: orgId, customerId: customer._id, status: { $ne: "void" }, "external.source": { $in: [null, ""] }, createdAt: { $gte: since } })
      .select("invoiceNumber").lean<any[]>()).map((i) => String(i.invoiceNumber))
    : [];
  if (open) {
    const bal = Number(open.invoice.balanceMinor) || 0;
    return { amountMinor, onto: String(open.invoice.invoiceNumber), totalMinor: Number(open.invoice.totalMinor) || 0, handTyped,
      ...(amountMinor > bal ? { refusal: `more than the ${formatMoney(bal, courseCurrencyOf(row))} left on ${open.invoice.invoiceNumber}` } : {}) };
  }
  return { amountMinor, onto: "", totalMinor: coursePriceAedMinor(row, amountMinor), handTyped };
}

/** What CS Portal is told with the decision: the invoice and the receipt. */
export async function courseInvoiceForDecision(row: Row) {
  const ci = row?.courseInvoice;
  if (!ci?.paymentId || !ci?.invoiceId) return undefined;
  const { Invoice } = await import("../invoice/invoice.model");
  const inv = await Invoice.findById(ci.invoiceId).select("invoiceNumber totalMinor amountPaidMinor balanceMinor currency").lean<any>();
  if (!inv) return undefined;
  return {
    invoiceId: String(inv._id),
    invoiceNumber: String(inv.invoiceNumber ?? ""),
    paymentId: String(ci.paymentId),
    receiptNumber: String(ci.receiptNumber ?? ""),
    amountMinor: Number(ci.amountMinor) || 0,
    currency: String(inv.currency ?? "AED"),
    totalMinor: Number(inv.totalMinor) || 0,
    paidMinor: Number(inv.amountPaidMinor) || 0,
    balanceMinor: Number(inv.balanceMinor) || 0,
    created: ci.created === true,
  };
}
