/**
 * Payments recorded into the wrong Banking account, moved to the right one (the user, 2026-12-08: a day's Tabby
 * payments sat in the bank account instead of the Tabby account — "bank also changed to Tabby for those payments").
 *
 * Each payment is moved the way Edit payment on the invoice moves it (invoice.service updatePayment), with only its
 * account changed: its line leaves the one account and is made in the other, both balances follow. Its method,
 * amount, date, reference, notes and receipt number stay; nothing is emailed.
 *
 * A payment is the invoice's one payment by --method dated --on (YYYY-MM-DD) that sits in the --from account. An
 * invoice with none or several such is skipped and said; one whose line a bank statement was reconciled against, or
 * that is part of a settlement, is refused by the edit itself and said.
 *
 * Reads and prints only, unless --write (what each was is saved in backups/ first). From apps/api:
 *
 *   bun src/scripts/move-payment-account.ts --method tabby --on 2026-10-31 --from "Bank" --to "Tabby" --invoices IN-00001,IN-00002
 *   bun src/scripts/move-payment-account.ts --method tabby --on 2026-10-31 --from "Bank" --to "Tabby" --invoices IN-00001,IN-00002 --write
 *   bun src/scripts/move-payment-account.ts --undo backups/<file> --write
 *
 * Or by tag (the user, 2026-12-09: a tag's payments by one method, whatever their day, into another account) — every
 * payment by --method in the --from account on every invoice carrying --tag, several on one invoice included:
 *
 *   bun src/scripts/move-payment-account.ts --method card --tag "Some tag" --from "Bank A" --to "Bank B" [--write]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import mongoose from "mongoose";
import { formatMoney } from "@delta/shared";
import { Invoice } from "../modules/invoice/invoice.model";
import { BankAccount } from "../modules/banking/bank-account.model";
import { updatePayment } from "../modules/invoice/invoice.service";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? "" : ""; };
const write = args.includes("--write");

await mongoose.connect(process.env.MONGODB_URI!);
console.log(`Database: ${mongoose.connection.host} / ${mongoose.connection.name}${write ? "" : "   (showing only — add --write to change it)"}\n`);

type Saved = { orgId: string; invoiceId: string; invoiceNumber: string; paymentId: string; fromId: string; fromName: string; toId: string; toName: string };

/** The payment as updatePayment takes it, everything as it is but the account. */
const inputOf = (p: any, account: { id: string; name: string }) => ({
  method: p.method, amountMinor: p.amountMinor, paidOn: new Date(p.paidOn).toISOString(),
  reference: p.reference ?? "", notes: p.notes ?? "", accountName: account.name, chargesMinor: p.chargesMinor ?? 0,
  bankAccountId: account.id,
  ...(p.emi?.tenureMonths ? { emi: p.emi } : {}),
});

/** Moved; when the edit fails after saving (the payment is in the account), says so and carries on. */
async function move(orgId: string, invoiceId: string, p: any, account: { id: string; name: string }): Promise<boolean> {
  try {
    await updatePayment(orgId, invoiceId, String(p._id), inputOf(p, account) as never);
    return true;
  } catch (err) {
    const now = (await Invoice.findById(invoiceId).lean<any>())?.payments?.find((x: any) => String(x._id) === String(p._id));
    if (String(now?.bankAccountId ?? "") !== account.id) { console.log(`   not moved — ${err instanceof Error ? err.message : String(err)}`); return false; }
    console.warn(`   (moved; afterwards: ${err instanceof Error ? err.message : String(err)})`);
    return true;
  }
}

try {
  const undo = flag("--undo");
  if (undo) {
    const saved = JSON.parse(readFileSync(undo, "utf8")) as Saved[];
    for (const s of saved) {
      const inv = await Invoice.findById(s.invoiceId).lean<any>();
      const p = inv?.payments?.find((x: any) => String(x._id) === s.paymentId);
      if (!p || String(p.bankAccountId ?? "") !== s.toId) { console.log(`${s.invoiceNumber}: skipped — the payment is gone or was moved since`); continue; }
      console.log(`${s.invoiceNumber}: ${s.toName} → ${s.fromName}`);
      if (write) await move(s.orgId, s.invoiceId, p, { id: s.fromId, name: s.fromName });
    }
    console.log(write ? "\nPut back." : "\nNothing changed — add --write.");
  } else {
    const method = flag("--method"), on = flag("--on"), fromName = flag("--from"), toName = flag("--to");
    const numbers = flag("--invoices").split(",").map((x) => x.trim()).filter(Boolean);
    const tagName = flag("--tag").trim();
    if (!method || !fromName || !toName || (tagName ? !!on || numbers.length > 0 : !/^\d{4}-\d{2}-\d{2}$/.test(on) || !numbers.length)) {
      throw new Error('Usage: --method <method> --from "<account>" --to "<account>" and either --on YYYY-MM-DD --invoices <number>[,<number>…] or --tag "<tag>" [--write]');
    }
    const todo: (Saved & { p: any })[] = [];
    let asked = numbers.length;
    if (tagName) {
      const tags = await mongoose.connection.db!.collection("tags").find({ name: tagName }).project({ _id: 1 }).toArray();
      if (!tags.length) throw new Error(`No tag is called "${tagName}"`);
      const invoices = await Invoice.find({ tagIds: { $in: tags.map((t) => t._id) }, status: { $ne: "void" } }).sort({ invoiceNumber: 1 }).lean<any[]>();
      asked = 0;
      for (const inv of invoices) {
        const accounts = await BankAccount.find({ organizationId: inv.organizationId, accountName: { $in: [fromName, toName] } }).select("accountName currency isActive").lean<any[]>();
        const from = accounts.find((a) => a.accountName === fromName), to = accounts.find((a) => a.accountName === toName);
        if (!from || !to) continue;
        for (const p of inv.payments ?? []) {
          if (p.method !== method || String(p.bankAccountId ?? "") !== String(from._id)) continue;
          asked++;
          const number = String(inv.invoiceNumber ?? "");
          if (to.isActive === false) { console.log(`${number}: skipped — ${toName} is closed`); continue; }
          if (to.currency !== from.currency) { console.log(`${number}: skipped — ${toName} is in ${to.currency}, ${fromName} in ${from.currency}`); continue; }
          console.log(`${number}: ${new Date(p.paidOn).toISOString().slice(0, 10)} ${formatMoney(p.amountMinor, inv.currency ?? "AED")} ${p.receiptNumber ?? ""} ${p.reference ? `ref ${p.reference} ` : ""}— ${fromName} → ${toName}`.replace(/\s+/g, " "));
          todo.push({ orgId: String(inv.organizationId), invoiceId: String(inv._id), invoiceNumber: number, paymentId: String(p._id), fromId: String(from._id), fromName, toId: String(to._id), toName, p });
        }
      }
    }
    for (const number of numbers) {
      const invoices = await Invoice.find({ invoiceNumber: number, status: { $ne: "void" } }).lean<any[]>();
      const hits: { inv: any; p: any; from: any; to: any }[] = [];
      for (const inv of invoices) {
        const accounts = await BankAccount.find({ organizationId: inv.organizationId, accountName: { $in: [fromName, toName] } }).select("accountName currency isActive").lean<any[]>();
        const from = accounts.find((a) => a.accountName === fromName), to = accounts.find((a) => a.accountName === toName);
        if (!from || !to) continue;
        for (const p of inv.payments ?? []) {
          if (p.method === method && new Date(p.paidOn).toISOString().slice(0, 10) === on && String(p.bankAccountId ?? "") === String(from._id)) hits.push({ inv, p, from, to });
        }
      }
      if (hits.length !== 1) { console.log(`${number}: skipped — ${hits.length} payments by ${method} on ${on} in ${fromName} (need exactly one, in an organisation that has both accounts)`); continue; }
      const { inv, p, from, to } = hits[0]!;
      if (to.isActive === false) { console.log(`${number}: skipped — ${toName} is closed`); continue; }
      if (to.currency !== from.currency) { console.log(`${number}: skipped — ${toName} is in ${to.currency}, ${fromName} in ${from.currency}`); continue; }
      console.log(`${number}: ${formatMoney(p.amountMinor, inv.currency ?? "AED")} ${p.receiptNumber ?? ""} ${p.reference ? `ref ${p.reference} ` : ""}— ${fromName} → ${toName}`.replace(/\s+/g, " "));
      todo.push({ orgId: String(inv.organizationId), invoiceId: String(inv._id), invoiceNumber: number, paymentId: String(p._id), fromId: String(from._id), fromName, toId: String(to._id), toName, p });
    }
    const total = todo.reduce((n, s) => n + s.p.amountMinor, 0);
    console.log(`\n${todo.length} of ${asked} to move, ${formatMoney(total)} in all.`);
    if (write && todo.length) {
      mkdirSync("backups", { recursive: true });
      const file = `backups/move-payment-account-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      writeFileSync(file, JSON.stringify(todo.map(({ p: _p, ...s }) => s), null, 2));
      let moved = 0;
      for (const s of todo) {
        console.log(`${s.invoiceNumber}: moving…`);
        if (await move(s.orgId, s.invoiceId, s.p, { id: s.toId, name: s.toName })) moved++;
      }
      console.log(`\n${moved} moved. To put back: bun src/scripts/move-payment-account.ts --undo ${file} --write`);
    } else if (!write) console.log("Nothing changed — add --write.");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  // Edit payment leaves work running behind it (LMS access, the fee update); give it a moment before closing.
  if (write) await new Promise((r) => setTimeout(r, 3000));
  await mongoose.disconnect();
}
