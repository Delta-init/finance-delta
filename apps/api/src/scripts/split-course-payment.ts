/**
 * A CS Portal course payment paid in two currencies that was recorded as ONE payment, put right (the user,
 * 2026-12-08: rupees by transfer and dirhams by link, shown on the invoice as one rupee payment). It happened to a
 * request that reached finance without each part's AED value (aedMinor), before finance worked those out itself
 * (course-invoice.ts partValues, 2026-12-08): the whole amount was recorded with the request's main method.
 *
 * What this does, for the request behind one invoice:
 *   1. works out each part's AED value: a part in the invoice's currency is its own amount; the parts in the other
 *      currency share what is left of the recorded amount, by how much each was;
 *   2. writes those onto the request's payments (aedMinor);
 *   3. takes the one payment off the invoice (takeOffRecordedPayments — its bank line goes with it; refused, before
 *      anything changes, if a bank statement is reconciled against it);
 *   4. records it again through recordCoursePayment, exactly as an approval today would: a payment per part, each
 *      with its own method, receipt and — when not in the invoice's currency — what was paid in it. New receipt
 *      numbers are issued; no email is sent.
 *
 * Since 2026-12-08 it also splits one paid in several payments in ONE currency (card and crypto, both in dirhams —
 * recorded as one payment before finance split those too): each part is its own amount. --refs gives each payment
 * its own reference, in the request's order, comma-separated ("-" for one with none, as cash): they are kept on the
 * request (decision.payments) and each recorded payment carries its own. Without --refs every part carries the
 * request's one transaction ID, as before.
 *
 * Reads and prints only, unless --write (a copy of the request and the invoice is saved in backups/ first). Safe to
 * run again: once the invoice carries the parts it says so and stops; if step 4 failed, running again records them.
 * From apps/api:
 *
 *   bun src/scripts/split-course-payment.ts --invoice <invoice number>
 *   bun src/scripts/split-course-payment.ts --invoice <invoice number> --write
 *   bun src/scripts/split-course-payment.ts --invoice <invoice number> --refs <first payment's>,<second payment's> --write
 */
import { mkdirSync, writeFileSync } from "node:fs";
import mongoose from "mongoose";
import { formatMoney } from "@delta/shared";
import { TetraDepositModel } from "../modules/tetra-deposit/tetra-deposit.model";
import { Invoice } from "../modules/invoice/invoice.model";
import { coursePaymentAedMinor, courseCurrencyOf, mixedParts, partValues, recordCoursePayment } from "../modules/tetra-deposit/course-invoice";
import { takeOffRecordedPayments } from "../modules/tetra-deposit/tetra-deposit.service";
import { assertLineMovable } from "../modules/invoice/payment-bank";
import { assertReferenceFree, repeatedReference } from "../modules/invoice/payment-reference";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? "" : ""; };
const write = args.includes("--write");
const stop = (message: string): never => { console.error(`${message} — nothing done.`); process.exit(1); };

await mongoose.connect(process.env.MONGODB_URI!);
console.log(`Database: ${mongoose.connection.host} / ${mongoose.connection.name}${write ? "" : "   (showing only — add --write to change it)"}\n`);

try {
  const number = flag("--invoice").trim().toUpperCase();
  if (!number) stop("Usage: bun src/scripts/split-course-payment.ts --invoice <invoice number> [--write]");

  const found = await TetraDepositModel.find({ "courseInvoice.invoiceNumber": number, type: "BONUS", status: "approved" }).lean<any[]>();
  if (found.length !== 1) stop(found.length ? `${found.length} approved course payments are on ${number} — not handled here` : `No approved CS Portal course payment made ${number}`);
  const row = found[0];
  const invoiceCurrency = courseCurrencyOf(row);
  const list: any[] = Array.isArray(row.payments) ? row.payments : [];
  const currencyOf = (p: any) => String(p?.currency ?? "").toUpperCase();
  const currencies = new Set(list.map(currencyOf)).size;
  if (list.length < 2) stop("It wasn't paid in several payments");
  if (currencies > 2) stop("It was paid in more than two currencies — not handled here");
  if (currencies === 2 && !list.some((p) => currencyOf(p) === invoiceCurrency)) stop(`None of its payments is in ${invoiceCurrency}, the invoice's currency`);
  // Each payment's own reference, in the request's order (--refs a,b; "-" for none).
  const refs = flag("--refs") ? flag("--refs").split(",").map((x) => (x.trim() === "-" ? "" : x.trim())) : null;
  if (refs && refs.length !== list.length) stop(`--refs gives ${refs.length} references for ${list.length} payments`);
  if (refs && repeatedReference(refs)) stop(`Reference ${repeatedReference(refs)} is given to two of the payments`);
  if (!list.every((p) => Number(p.amountMinor) > 0)) stop("One of its payments has no amount");
  const asked = Number(row.amountMinor) || 0;
  if ((Number(row.decision?.approvedAmountMinor ?? asked) || 0) !== asked) stop("It was approved for another amount than was asked, so the parts no longer stand for it");

  const inv = await Invoice.findById(row.courseInvoice.invoiceId).lean<any>();
  if (!inv || inv.status === "void") stop(`${number} is not there, or void`);
  if ((inv.currency ?? "AED") !== invoiceCurrency) stop(`${number} is in ${inv.currency}, the request in ${invoiceCurrency}`);
  const ref = `tetra:${row.externalId}`;
  const ours = (inv.payments ?? []).filter((p: any) => p.externalRef === ref || String(p.externalRef ?? "").startsWith(`${ref}#`));

  // 1. Each part's AED value, as an approval today works it out (course-invoice.ts partValues).
  const recorded = coursePaymentAedMinor(row);
  const others = list.filter((p) => currencyOf(p) !== invoiceCurrency);
  const othersTotal = others.reduce((t, p) => t + Number(p.amountMinor), 0);
  // One currency: each part is its own amount — nothing to work out or write.
  const aedMinor = list.every((p) => Number(p.aedMinor) > 0) ? list.map((p) => Number(p.aedMinor)) : currencies === 1 ? null : partValues(row, recorded);
  if (!aedMinor && currencies === 2) stop(`Its ${invoiceCurrency} payments alone are not less than what was recorded (${formatMoney(recorded, invoiceCurrency)})`);
  const rest = aedMinor ? others.reduce((t, p) => t + aedMinor[list.indexOf(p)]!, 0) : 0;
  const decided = refs ? { ...(row.decision ?? {}), payments: refs.map((reference) => ({ reference, method: "" })) } : row.decision;
  const parts = mixedParts({ ...row, decision: decided, payments: aedMinor ? list.map((p, i) => ({ ...p, aedMinor: aedMinor[i] })) : list }, recorded);
  if (!parts || parts.reduce((s, p) => s + p.amountMinor, 0) !== recorded) stop("The parts could not be worked out to the recorded amount");

  console.log(`${number} · ${inv.status} · total ${formatMoney(inv.totalMinor ?? 0, invoiceCurrency)} · request ${row.externalId} (${row.coursePayment?.product ?? ""})`);
  console.log(`On the invoice now: ${ours.length} payment(s) — ${ours.map((p: any) => `${formatMoney(p.amountMinor, invoiceCurrency)} ${p.method}${p.receiptNumber ? ` (${p.receiptNumber})` : ""}`).join(", ") || "none"}`);
  console.log(others.length && rest > 0 ? `As paid, a payment each (rate ${(othersTotal / rest).toFixed(4)} ${currencyOf(others[0])} per ${invoiceCurrency}):` : "As paid, a payment each:");
  for (const [i, p] of parts!.entries()) {
    console.log(`  ${i + 1}. ${formatMoney(p.amountMinor, invoiceCurrency).padStart(14)} · ${p.method}${p.original ? ` · ${formatMoney(p.original.amountMinor, p.original.currency)} as paid` : ""} · ref ${p.reference ?? row.decision?.transactionId ?? "none"}${p.receiptUrl ? "" : " · no receipt"}`);
  }

  if (ours.length === parts!.length) { console.log("\nThe invoice already carries a payment per part — nothing to do."); process.exit(0); }
  if (ours.length > 1) stop(`\nThe invoice carries ${ours.length} of its payments, not 1 or ${parts!.length} — look at it by hand`);
  // Refused here as taking it off would be: a bank statement reconciled against it.
  for (const p of ours) await assertLineMovable(String(row.organizationId), p);
  // A reference given here must be no other payment's (the one being taken off may hold one of them).
  for (const r of refs ?? []) await assertReferenceFree(String(row.organizationId), r, ours[0] ? String(ours[0]._id) : undefined).catch((e: Error) => stop(`\n${e.message}`));
  if (!mongoose.Types.ObjectId.isValid(String(row.decision?.decidedById ?? ""))) stop("\nWho approved it is not known, so it could not be recorded again");

  if (!write) { console.log("\nNothing changed. Add --write to do it."); process.exit(0); }

  mkdirSync("backups", { recursive: true });
  const file = `backups/split-course-payment-${row._id}-${Date.now()}.json`;
  writeFileSync(file, JSON.stringify({ deposit: row, invoice: inv }, null, 2));
  console.log(`\nCopy before: ${file}`);

  // 2. The parts' AED values onto the request.
  if (aedMinor) await TetraDepositModel.updateOne({ _id: row._id }, { $set: Object.fromEntries(aedMinor.map((v, i) => [`payments.${i}.aedMinor`, v])) });
  if (refs) await TetraDepositModel.updateOne({ _id: row._id }, { $set: { "decision.payments": refs.map((reference) => ({ reference, method: "" })) } });
  // 3. The one payment off the invoice; the request no longer points at it.
  const removed = await takeOffRecordedPayments(row);
  await TetraDepositModel.updateOne({ _id: row._id }, {
    $unset: { "courseInvoice.paymentId": 1, "courseInvoice.receiptNumber": 1 },
    $push: { events: { at: new Date(), kind: "recorded", byName: "", text: `Taken off ${number} to be recorded a payment per part (script): ${removed.map((r) => `${formatMoney(r.amountMinor, r.currency)}${r.receiptNumber ? ` (${r.receiptNumber})` : ""}`).join(", ") || "nothing was on it"}` } },
  });
  // 4. Recorded again, as an approval today records it.
  const fresh = await TetraDepositModel.findById(row._id).lean<any>();
  const result = await recordCoursePayment(fresh, { email: false });
  if (!result.ok) {
    console.error(`\nTaken off, but not recorded again: ${result.message}\nPut right what it says, then run this again with --write — it records the parts.`);
    process.exit(1);
  }
  const after = await Invoice.findById(inv._id).lean<any>();
  console.log(`\nDone. ${number} · ${after.status} · paid ${formatMoney(after.amountPaidMinor ?? 0, invoiceCurrency)} · balance ${formatMoney(after.balanceMinor ?? 0, invoiceCurrency)}`);
  for (const p of after.payments ?? []) console.log(`  ${formatMoney(p.amountMinor, invoiceCurrency).padStart(14)} · ${p.method} · ${p.receiptNumber ?? ""}${p.original ? ` · ${formatMoney(p.original.amountMinor, p.original.currency)} as paid` : ""}`);
} finally {
  await mongoose.disconnect();
}
