/**
 * A provider's reference put on payments recorded without one (the user, 2026-12-08: Tabby's statement matched to the
 * day's Tabby payments — "update these with the reference id"). Only the payment's `reference` changes: its method,
 * amount, date, receipt number and bank line stay, and nothing is emailed.
 *
 * Each pair is an invoice number and the reference to give its payment. The payment is the invoice's one payment by
 * --method dated --on (YYYY-MM-DD) that has no reference yet; an invoice with none or several such, a payment that
 * already has a reference, or a reference already on another payment in the organisation, is skipped and said.
 *
 * Reads and prints only, unless --write (the old values are saved in backups/ first). From apps/api:
 *
 *   bun src/scripts/set-payment-reference.ts --method tabby --on 2026-10-31 --set IN-00001=ref-a,IN-00002=ref-b
 *   bun src/scripts/set-payment-reference.ts --method tabby --on 2026-10-31 --set IN-00001=ref-a,IN-00002=ref-b --write
 *   bun src/scripts/set-payment-reference.ts --undo backups/<file> --write
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import mongoose from "mongoose";
import { formatMoney } from "@delta/shared";
import { Invoice } from "../modules/invoice/invoice.model";
import { assertReferenceFree } from "../modules/invoice/payment-reference";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? "" : ""; };
const write = args.includes("--write");

await mongoose.connect(process.env.MONGODB_URI!);
console.log(`Database: ${mongoose.connection.host} / ${mongoose.connection.name}${write ? "" : "   (showing only — add --write to change it)"}\n`);

type Saved = { invoiceId: string; invoiceNumber: string; paymentId: string; before: string; after: string };

try {
  const undo = flag("--undo");
  if (undo) {
    const saved = JSON.parse(readFileSync(undo, "utf8")) as Saved[];
    for (const s of saved) {
      const inv = await Invoice.findById(s.invoiceId).lean<any>();
      const p = inv?.payments?.find((x: any) => String(x._id) === s.paymentId);
      if (!p || String(p.reference ?? "") !== s.after) { console.log(`${s.invoiceNumber}: skipped — the payment is gone or its reference was changed since`); continue; }
      console.log(`${s.invoiceNumber}: "${s.after}" → "${s.before}"`);
      if (write) await Invoice.updateOne({ _id: inv._id, "payments._id": p._id }, { $set: { "payments.$.reference": s.before } });
    }
    console.log(write ? "\nPut back." : "\nNothing changed — add --write.");
  } else {
    const method = flag("--method"), on = flag("--on");
    const pairs = flag("--set").split(",").map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.indexOf("="); return [x.slice(0, i).trim(), x.slice(i + 1).trim()] as const; });
    if (!method || !/^\d{4}-\d{2}-\d{2}$/.test(on) || !pairs.length || pairs.some(([n, r]) => !n || !r)) {
      throw new Error("Usage: --method <method> --on YYYY-MM-DD --set <invoice>=<reference>[,<invoice>=<reference>…] [--write]");
    }
    const todo: Saved[] = [];
    for (const [number, reference] of pairs) {
      const invoices = await Invoice.find({ invoiceNumber: number, status: { $ne: "void" } }).lean<any[]>();
      const hits = invoices.flatMap((inv) => (inv.payments ?? [])
        .filter((p: any) => p.method === method && new Date(p.paidOn).toISOString().slice(0, 10) === on)
        .map((p: any) => ({ inv, p })));
      if (hits.length !== 1) { console.log(`${number}: skipped — ${hits.length} payments by ${method} on ${on} (need exactly one)`); continue; }
      const { inv, p } = hits[0]!;
      const what = `${formatMoney(p.amountMinor, inv.currency ?? "AED")} ${p.receiptNumber ?? ""}`.trim();
      if (String(p.reference ?? "").trim()) { console.log(`${number}: skipped — ${what} already has the reference "${p.reference}"`); continue; }
      try { await assertReferenceFree(String(inv.organizationId), reference, String(p._id)); }
      catch (err) { console.log(`${number}: skipped — ${err instanceof Error ? err.message : String(err)}`); continue; }
      console.log(`${number}: ${what} — reference "" → "${reference}"`);
      todo.push({ invoiceId: String(inv._id), invoiceNumber: number, paymentId: String(p._id), before: String(p.reference ?? ""), after: reference });
    }
    console.log(`\n${todo.length} of ${pairs.length} to change.`);
    if (write && todo.length) {
      mkdirSync("backups", { recursive: true });
      const file = `backups/set-payment-reference-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      writeFileSync(file, JSON.stringify(todo, null, 2));
      for (const s of todo) {
        await Invoice.updateOne({ _id: new mongoose.Types.ObjectId(s.invoiceId), "payments._id": new mongoose.Types.ObjectId(s.paymentId) }, { $set: { "payments.$.reference": s.after } });
      }
      console.log(`Changed. To put back: bun src/scripts/set-payment-reference.ts --undo ${file} --write`);
    } else if (!write) console.log("Nothing changed — add --write.");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
