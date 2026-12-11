/**
 * A CS Portal course payment made in several payments in ONE currency that was recorded as one payment — split so the
 * tax invoice already sent stays (the user, 2026-12-11: two bank transfers on 6 and 7 Dec, AED 21,963.25 + 16,463.25,
 * approved on 8 Dec as one AED 38,426.50 payment with tax invoice TI-00113 emailed — "Keep TI-00113, add one"). It was
 * approved before finance recorded such a request payment by payment (53860b4, 2026-12-09).
 *
 * split-course-payment.ts takes the one payment off and records the parts again — new receipts, new tax invoices, the
 * old one cancelled. This keeps the one payment as the first part instead:
 *
 *   1. the payment (picked by --receipt) becomes the request's first payment: its amount, --dates' first day and
 *      --refs' first reference; its receipt number and tax invoice stay (the tax invoice's VAT follows the new amount);
 *      its line in Banking follows — refused, before anything changes, if a bank statement is reconciled against it;
 *   2. each other payment of the request recorded on the invoice beside it: its amount, day, reference, method and
 *      receipt, into the same account — a new receipt number, and on a pro-forma a new tax invoice, which finance emails
 *      the student as for any payment;
 *   3. the request keeps each payment's reference (decision.payments) and its history says what was done.
 *
 * The invoice's paid amount and balance do not change. Refused for a request in several currencies (split-course-
 * payment.ts does those), an approval for another amount than was asked, a reference already on another payment, or
 * an invoice that already carries the parts. Reads and prints only, unless --write (a copy of the request and the
 * invoice is saved in backups/ first). A run cut short is finished by running it again. From apps/api:
 *
 *   bun src/scripts/split-joined-payment.ts --invoice IN-00001 --receipt RCT-00001 --refs REF-A,REF-B --dates 2026-12-06,2026-12-07 [--write]
 */
import mongoose from "mongoose";
import { mkdirSync, writeFileSync } from "node:fs";
import { formatMoney } from "@delta/shared";

export interface SplitOpts {
  invoice: string; receipt: string;
  /** Each payment's reference, in the request's order ("-" for none). */
  refs: string[];
  /** Each payment's day (YYYY-MM-DD), in the request's order; left out, the recorded payment's day for all. */
  dates?: string[];
  write: boolean;
  dir?: string;
}

const day = (d: unknown) => new Date(d as Date).toISOString().slice(0, 10);

export async function splitJoinedPayment(opts: SplitOpts): Promise<{ lines: string[]; backupFile?: string }> {
  const { Invoice } = await import("../modules/invoice/invoice.model");
  const { TetraDepositModel } = await import("../modules/tetra-deposit/tetra-deposit.model");
  const inv = await import("../modules/invoice/invoice.service");
  const { assertLineMovable } = await import("../modules/invoice/payment-bank");
  const { assertReferenceFree, repeatedReference } = await import("../modules/invoice/payment-reference");
  const { nextNumber } = await import("../modules/sequence/sequence.service");
  const lines: string[] = [];
  const say = (s: string) => lines.push(s);

  const found = await Invoice.find({ "payments.receiptNumber": opts.receipt, invoiceNumber: opts.invoice }).lean<any[]>();
  if (found.length !== 1) throw new Error(found.length ? `${opts.invoice} with ${opts.receipt} is in ${found.length} organizations` : `${opts.receipt} is not on ${opts.invoice}`);
  let doc = found[0]!;
  const orgId = String(doc.organizationId);
  const cur = doc.currency ?? "AED";
  const money = (m: number) => formatMoney(m, cur);
  if (doc.status === "void") throw new Error(`${opts.invoice} is void`);
  const first = (doc.payments ?? []).find((p: any) => p.receiptNumber === opts.receipt);
  const base = String(first.externalRef ?? "").replace(/#\d+$/, "");
  if (!base.startsWith("tetra:")) throw new Error(`${opts.receipt} is not a CS Portal payment`);
  const row = await TetraDepositModel.findOne({ organizationId: doc.organizationId, externalId: base.slice(6) }).lean<any>();
  if (!row || row.status !== "approved") throw new Error(`The CS Portal request ${base.slice(6)} is not here, or not approved`);
  const list: any[] = Array.isArray(row.payments) ? row.payments : [];
  if (list.length < 2) throw new Error("The request wasn't paid in several payments");
  if (new Set(list.map((p) => String(p.currency ?? "").toUpperCase())).size !== 1 || String(list[0].currency).toUpperCase() !== cur) {
    throw new Error(`The request's payments are not all in ${cur} — use split-course-payment.ts`);
  }
  const asked = Number(row.amountMinor) || 0;
  if ((Number(row.decision?.approvedAmountMinor ?? asked) || 0) !== asked) throw new Error("It was approved for another amount than was asked, so the parts no longer stand for it");
  const amounts = list.map((p) => Number(p.amountMinor));
  if (!amounts.every((a) => a > 0)) throw new Error("One of its payments has no amount");

  // Already split: the parts' own payments on the invoice.
  const ours = (doc.payments ?? []).filter((p: any) => p.externalRef === base || String(p.externalRef ?? "").startsWith(`${base}#`));
  const total = ours.reduce((s: number, p: any) => s + p.amountMinor, 0);
  if (total !== amounts.reduce((s, a) => s + a, 0)) {
    throw new Error(`The request's payments come to ${money(amounts.reduce((s, a) => s + a, 0))}, its payments on ${opts.invoice} to ${money(total)}`);
  }

  const refs = opts.refs.map((r) => (r.trim() === "-" ? "" : r.trim()));
  if (refs.length !== list.length) throw new Error(`--refs gives ${refs.length} references for ${list.length} payments`);
  if (repeatedReference(refs)) throw new Error(`Reference ${repeatedReference(refs)} is given to two of the payments`);
  const dates = opts.dates?.length ? opts.dates.map((d) => d.trim()) : list.map(() => day(first.paidOn));
  if (dates.length !== list.length || !dates.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) throw new Error(`--dates needs ${list.length} days, YYYY-MM-DD`);
  const refOf = (i: number) => (i === 0 ? base : `${base}#${i + 1}`);

  say(`${doc.customerName} · ${opts.invoice} · request ${row.externalId}: ${list.length} payments recorded as ${ours.length}`);
  say(`  now:   ${ours.map((p: any) => `${money(p.amountMinor)} ${p.method} ${day(p.paidOn)} ${p.receiptNumber ?? ""}${p.taxInvoice?.number ? ` / ${p.taxInvoice.number}` : ""} ref ${p.reference || "—"}`).join("  ·  ")}`);
  for (const [i, a] of amounts.entries()) {
    say(`  ${i + 1}. ${money(a)} · ${dates[i]} · ref ${refs[i] || "—"} · ${i === 0 ? `keeps ${opts.receipt}${first.taxInvoice?.number ? ` and ${first.taxInvoice.number}` : ""}` : "new receipt" + (doc.proforma?.at ? " and tax invoice (emailed)" : "")}${list[i].receiptUrl ? "" : " · no receipt file"}`);
  }
  say(`  ${opts.invoice} stays paid ${money(doc.amountPaidMinor)}, balance ${money(doc.balanceMinor)}`);
  if (ours.length === list.length) { say("Already split — nothing to do."); return { lines }; }
  if (ours.length !== 1) throw new Error(`${opts.invoice} carries ${ours.length} of its payments, not 1 or ${list.length} — look at it by hand`);
  await assertLineMovable(orgId, first);
  // Checked only when it is not the payment's own already — an old payment may share one with another (as editing).
  const own = String(first.reference ?? "").trim().toLowerCase();
  for (const r of refs) if (r && r.toLowerCase() !== own) await assertReferenceFree(orgId, r, String(first._id));
  if (!opts.write) return { lines };

  // ── Writes ──
  mkdirSync(`${opts.dir ?? "."}/backups`, { recursive: true });
  const backupFile = `${opts.dir ?? "."}/backups/split-joined-payment-${opts.invoice}-${Date.now()}.json`;
  writeFileSync(backupFile, JSON.stringify({ at: new Date().toISOString(), invoice: doc, deposit: row }, null, 2));
  say(`Backup: ${backupFile}`);
  const n = list.length;
  const notes = (i: number) => `${String(first.notes ?? "").replace(/ · part \d+ of \d+$/, "")} · part ${i + 1} of ${n}`.slice(0, 1000);

  // 1. The payment becomes the first part.
  await inv.updatePayment(orgId, String(doc._id), String(first._id), {
    method: first.method, amountMinor: amounts[0]!, paidOn: dates[0]!, reference: refs[0]!, notes: notes(0),
    accountName: first.accountName ?? "", chargesMinor: first.chargesMinor ?? 0,
    ...(first.bankAccountId ? { bankAccountId: String(first.bankAccountId) } : {}),
  } as never);
  say(`${opts.receipt}: ${money(amounts[0]!)}, ${dates[0]}`);

  // 2. The others beside it.
  for (let i = 1; i < n; i++) {
    doc = await Invoice.findById(doc._id).lean<any>();
    if (!(doc.payments ?? []).some((p: any) => p.externalRef === refOf(i))) {
      await inv.recordPayment(orgId, String(doc._id), {
        method: first.method, amountMinor: amounts[i]!, paidOn: dates[i]!, reference: refs[i]!, notes: notes(i),
        accountName: "", chargesMinor: 0, ...(first.bankAccountId ? { bankAccountId: String(first.bankAccountId) } : {}),
      } as never, undefined, { externalRef: refOf(i), proofUrl: String(list[i].receiptUrl ?? "") });
    }
    const after = await Invoice.findById(doc._id).select("payments").lean<any>();
    const added = (after.payments ?? []).find((p: any) => p.externalRef === refOf(i));
    if (!added) throw new Error(`Payment ${i + 1} is not on ${opts.invoice} — stopped; run this again`);
    if (!added.receiptNumber) {
      const number = await nextNumber(orgId, "receipt", "RCT-");
      await Invoice.updateOne({ _id: doc._id, payments: { $elemMatch: { _id: added._id, receiptNumber: { $exists: false } } } }, { $set: { "payments.$.receiptNumber": number } });
    }
    const now = (await Invoice.findById(doc._id).select("payments").lean<any>()).payments.find((p: any) => p.externalRef === refOf(i));
    say(`Payment ${i + 1}: ${money(amounts[i]!)}, ${dates[i]}, ${now.receiptNumber}${now.taxInvoice?.number ? ` / ${now.taxInvoice.number}` : ""}`);
  }

  // 3. The request remembers each payment's reference, and says what was done.
  await TetraDepositModel.updateOne({ _id: row._id }, {
    $set: { "decision.payments": refs.map((reference) => ({ reference, method: "" })) },
    $push: { events: { at: new Date(), kind: "recorded", byName: "", text: `Split on ${opts.invoice} into its ${n} payments (script): ${amounts.map((a, i) => `${money(a)} on ${dates[i]}`).join(" + ")}; ${opts.receipt} kept as the first` } },
  });
  doc = await Invoice.findById(doc._id).lean<any>();
  say(`Now: ${opts.invoice} paid ${money(doc.amountPaidMinor)}, balance ${money(doc.balanceMinor)}, ${doc.status}`);
  return { lines, backupFile };
}

if (import.meta.main) {
  const argv = process.argv;
  const arg = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? String(argv[i + 1] ?? "") : ""; };
  const { connectDb } = await import("../config/db");
  await connectDb();
  try {
    const write = argv.includes("--write");
    const r = await splitJoinedPayment({
      invoice: arg("--invoice").toUpperCase(), receipt: arg("--receipt").toUpperCase(),
      refs: arg("--refs") ? arg("--refs").split(",") : [], dates: arg("--dates") ? arg("--dates").split(",") : undefined, write,
    });
    for (const l of r.lines) console.log(l);
    if (!write) console.log("\nNothing written. Check it, then run the same command with --write.");
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
  // The tax invoice email goes in the background: a moment for it before the connection closes.
  await new Promise((r) => setTimeout(r, 5000));
  await mongoose.disconnect();
  process.exit(process.exitCode ?? 0);
}
