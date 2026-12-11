/**
 * A CS Portal course payment whose money was already recorded by hand on the client's invoice (the user, 2026-12-11:
 * a bonus approved after the same Tamara payment had been typed on the client's invoice made a second invoice for the
 * whole fee; its payment was then deleted off that invoice, which could not be deleted — "change this bonus request
 * invoice to" the first one). Nothing is moved and no money is added:
 *
 *   1. the payment already on --to (picked by --reference, or its only payment) becomes the request's: it gets the
 *      request (so CS Portal's fee updates and receipts follow it) and the request's receipt number — its bank line is
 *      left as it is (it may be settled or reconciled);
 *   2. the CS Portal request says --to, that payment and receipt, and CS Portal is told;
 *   3. --from deleted (it must have no payments left — refused otherwise, with move-course-payment.ts for that case).
 *
 * Refused when the clients, organizations or currencies differ, when the payment is not the request's amount or is
 * already another request's, or when the receipt number is on another payment. No email to the client. Reads and
 * prints only, unless --write; --write saves both invoices and the request as they were first
 * (link-course-payment-<from>-<time>.json, read back before anything changes). Each step is skipped when done, so a run
 * cut short is finished by running it again. Run it from apps/api:
 *
 *   bun src/scripts/link-course-payment.ts --from IN-00002 --to IN-00001 [--reference <the payment's reference>] [--org <name|id>] [--write]
 */
import mongoose, { Types } from "mongoose";
import { readFileSync, writeFileSync } from "node:fs";
import { formatMoney } from "@delta/shared";

export interface LinkOpts {
  from: string; to: string;
  /** Which payment on --to, by its reference — needed when it has more than one. */
  reference?: string;
  org?: string;
  write: boolean;
  /** CS Portal told; the checks pass their own. */
  tell?: (depositId: string) => Promise<string>;
  dir?: string;
}

const day = (d: unknown) => new Date(d as Date).toISOString().slice(0, 10);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export async function linkCoursePayment(opts: LinkOpts): Promise<{ lines: string[]; backupFile?: string }> {
  const { Invoice } = await import("../modules/invoice/invoice.model");
  const { Organization } = await import("../modules/organization/organization.model");
  const { TetraDepositModel } = await import("../modules/tetra-deposit/tetra-deposit.model");
  const inv = await import("../modules/invoice/invoice.service");
  const lines: string[] = [];
  const say = (s: string) => lines.push(s);

  let orgFilter: Record<string, unknown> = {};
  if (opts.org) {
    const org = Types.ObjectId.isValid(opts.org)
      ? await Organization.findById(opts.org).lean<any>()
      : await Organization.findOne({ name: new RegExp(`^${esc(opts.org)}$`, "i") }).lean<any>();
    if (!org) throw new Error(`No organization ${opts.org}`);
    orgFilter = { organizationId: org._id };
  }
  const find = async (number: string) => {
    const found = await Invoice.find({ invoiceNumber: number, ...orgFilter }).lean<any[]>();
    if (found.length > 1) throw new Error(`${number} is in ${found.length} organizations — say which with --org`);
    return found[0] ?? null;
  };
  let to = await find(opts.to);
  if (!to) throw new Error(`No invoice ${opts.to}`);
  const from = await find(opts.from); // gone once a run has deleted it
  const orgId = String(to.organizationId);
  const cur = to.currency ?? "AED";
  const money = (m: number) => formatMoney(m, cur);
  if (to.status === "void") throw new Error(`${opts.to} is void`);
  if (from) {
    if (String(from.organizationId) !== orgId) throw new Error(`${opts.from} and ${opts.to} are in different organizations`);
    if (String(from.customerId) !== String(to.customerId)) throw new Error(`${opts.from} (${from.customerName}) and ${opts.to} (${to.customerName}) are not the same client's`);
    if ((from.currency ?? "AED") !== cur) throw new Error(`${opts.from} is in ${from.currency}, ${opts.to} in ${cur}`);
    if ((from.payments ?? []).length) {
      throw new Error(`${opts.from} still has ${(from.payments ?? []).length === 1 ? "a payment" : "payments"} — to move a payment over, use move-course-payment.ts`);
    }
  }

  // The request: the one still holding --from, or (a run cut short) already on --to.
  const live = { organizationId: to.organizationId, status: { $ne: "deleted" } };
  let deposits = from ? await TetraDepositModel.find({ ...live, "courseInvoice.invoiceId": from._id }).lean<any[]>() : [];
  if (!deposits.length) deposits = await TetraDepositModel.find({ ...live, "courseInvoice.invoiceId": to._id, "events.text": new RegExp(`linked from ${esc(opts.from)}\\b`) }).lean<any[]>();
  if (deposits.length !== 1) throw new Error(`${deposits.length ? `${deposits.length} CS Portal requests` : "No CS Portal request"} on ${opts.from} — this links exactly one`);
  const deposit = deposits[0]!;
  if (deposit.status !== "approved") throw new Error(`The CS Portal request ${deposit.externalId} is ${deposit.status}, not approved`);
  const externalRef = `tetra:${deposit.externalId}`;
  const ci = deposit.courseInvoice ?? {};

  // The payment on --to.
  const pays: any[] = to.payments ?? [];
  const already = pays.find((p) => p.externalRef === externalRef);
  const picked = already ?? (opts.reference ? pays.filter((p) => p.reference === opts.reference) : pays);
  const target = Array.isArray(picked) ? (picked.length === 1 ? picked[0] : null) : picked;
  if (!target) {
    throw new Error(opts.reference ? `No single payment on ${opts.to} has reference ${opts.reference}` : `${opts.to} has ${pays.length} payments — say which with --reference`);
  }
  if (target.externalRef && target.externalRef !== externalRef) throw new Error(`That payment on ${opts.to} is already CS Portal request ${String(target.externalRef).replace(/^tetra:/, "")}'s`);
  if (ci.amountMinor && Number(ci.amountMinor) !== Number(target.amountMinor)) {
    throw new Error(`The request is ${money(Number(ci.amountMinor))}, the payment on ${opts.to} ${money(target.amountMinor)} — not the same money`);
  }
  const receipt = target.receiptNumber || ci.receiptNumber || "";
  if (receipt && !target.receiptNumber) {
    const taken = await Invoice.findOne({ organizationId: to.organizationId, "payments.receiptNumber": receipt }).select("invoiceNumber").lean<any>();
    if (taken) throw new Error(`${receipt} is already a receipt on ${taken.invoiceNumber}`);
  }
  if (from) {
    // What would stop the deletion, checked before anything changes.
    const [{ CreditNote }, { CommissionRecord }, { BalancePaymentModel }, { CourseChangeModel }] = await Promise.all([
      import("../modules/credit-note/credit-note.model"), import("../modules/commission/commission-record.model"),
      import("../modules/balance-payment/balance-payment.model"), import("../modules/course-change/course-change.model"),
    ]);
    const q = { organizationId: from.organizationId, invoiceId: from._id };
    if (await CreditNote.exists(q)) throw new Error(`A credit note refers to ${opts.from}`);
    if (await CommissionRecord.exists(q)) throw new Error(`A commission was calculated from ${opts.from}`);
    if (await BalancePaymentModel.exists(q)) throw new Error(`A sales CRM balance payment refers to ${opts.from}`);
    if (await CourseChangeModel.exists(q)) throw new Error(`A sales CRM course change refers to ${opts.from}`);
    const enrolment = await TetraDepositModel.exists({ ...live, "enrolmentPayment.invoiceId": from._id });
    if (enrolment) throw new Error(`A CS Portal enrolment payment refers to ${opts.from}`);
  }

  say(`${to.customerName}: CS Portal ${String(deposit.type).toLowerCase()} ${deposit.externalId}, now on ${ci.invoiceNumber ?? "—"}${ci.receiptNumber ? ` / ${ci.receiptNumber}` : ""}`);
  say(`  the payment on ${opts.to}: ${money(target.amountMinor)} by ${String(target.method).replace(/_/g, " ")}, paid ${day(target.paidOn)}, reference ${target.reference || "—"}, receipt ${target.receiptNumber || "—"}`);
  say(`  after: that payment is the request's, receipt ${receipt || "—"}; ${opts.to} stays paid ${money(to.amountPaidMinor)}, balance ${money(to.balanceMinor)}; CS Portal told`);
  say(from ? `  ${opts.from} (fee ${money(from.totalMinor)}, no payments, ${from.status}) deleted` : `  ${opts.from} already deleted`);
  if (!opts.write) return { lines };

  // ── Writes ──
  const backupFile = `${opts.dir ?? process.cwd()}/link-course-payment-${opts.from}-${Date.now()}.json`;
  writeFileSync(backupFile, JSON.stringify({ at: new Date().toISOString(), from, to, deposit }, null, 2));
  const back = JSON.parse(readFileSync(backupFile, "utf8"));
  if (back?.to?.invoiceNumber !== opts.to || back?.deposit?.externalId !== deposit.externalId) throw new Error(`The backup ${backupFile} did not read back whole — nothing changed`);
  say(`Backup: ${backupFile}`);

  // 1. The payment becomes the request's.
  const set: Record<string, unknown> = {};
  if (!target.externalRef) set["payments.$.externalRef"] = externalRef;
  if (receipt && !target.receiptNumber) set["payments.$.receiptNumber"] = receipt;
  if (!target.proofUrl && deposit.proofUrl) set["payments.$.proofUrl"] = deposit.proofUrl;
  if (Object.keys(set).length) {
    await Invoice.updateOne({ _id: to._id, "payments._id": target._id }, { $set: set });
    say(`The payment on ${opts.to} is the request's${set["payments.$.receiptNumber"] ? `, receipt ${receipt}` : ""}`);
  } else say(`The payment on ${opts.to} was already the request's`);

  // 2. The request says --to, and CS Portal hears it.
  if (String(ci.invoiceId) !== String(to._id) || String(ci.paymentId) !== String(target._id)) {
    await TetraDepositModel.updateOne({ _id: deposit._id }, {
      $set: {
        "courseInvoice.invoiceId": to._id, "courseInvoice.invoiceNumber": opts.to, "courseInvoice.paymentId": target._id,
        "courseInvoice.receiptNumber": receipt, "courseInvoice.amountMinor": target.amountMinor, "courseInvoice.currency": cur,
        "courseInvoice.created": false, "courseInvoice.at": new Date(),
      },
      $push: { events: { at: new Date(), kind: "moved", byName: "", text: `Payment linked from ${opts.from} to ${opts.to}'s own payment (${receipt || "no receipt"}); ${opts.from} deleted` } },
    });
    say(`The request is on ${opts.to}`);
  }
  const tell = opts.tell ?? (await import("../modules/tetra-deposit/tetra-deposit.service")).tellCommissionCourseInvoice;
  try { say(await tell(String(deposit._id))); }
  catch (e) { say(`CS Portal not told: ${(e as Error).message} — run this again to tell it`); }

  // 3. --from deleted.
  if (from) {
    await inv.deleteInvoice(orgId, String(from._id));
    say(`${opts.from} deleted`);
  }

  to = await Invoice.findById(to._id).lean<any>();
  say(`Now: ${opts.to} paid ${money(to.amountPaidMinor)}, balance ${money(to.balanceMinor)}, ${to.status}`);
  return { lines, backupFile };
}

if (import.meta.main) {
  const argv = process.argv;
  const arg = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? String(argv[i + 1] ?? "") : ""; };
  const { connectDb } = await import("../config/db");
  await connectDb();
  try {
    const write = argv.includes("--write");
    const r = await linkCoursePayment({
      from: arg("--from").toUpperCase(), to: arg("--to").toUpperCase(), reference: arg("--reference") || undefined,
      org: arg("--org") || undefined, write,
    });
    for (const l of r.lines) console.log(l);
    if (!write) console.log("\nNothing written. Check it, then run the same command with --write.");
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
  await new Promise((r) => setTimeout(r, 3000));
  await mongoose.disconnect();
  process.exit(process.exitCode ?? 0);
}
