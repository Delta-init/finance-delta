/**
 * A CS Portal course payment made in several payments, approved before each was recorded on its own (2026-12-09):
 * it went on the invoice as ONE payment, and a payment holds one receipt — so only the first receipt can be opened
 * from the invoice; the others stayed on the request. This puts each missing receipt under the invoice's Documents,
 * named after the payment it belongs to. Nothing else changes: no amount, no payment, no bank line, no settlement —
 * which is why it works where splitting the payment is refused (one settled by a PSP, one reconciled).
 *
 * The receipts are links to the files CS Portal already holds; nothing is copied or uploaded.
 *
 *   bun src/scripts/attach-course-receipts.ts                         every such invoice, showing only
 *   bun src/scripts/attach-course-receipts.ts --invoices IN-1,IN-2    only these
 *   bun src/scripts/attach-course-receipts.ts --except IN-3           all but these
 *   … --write                                                         do it (an undo file is written first)
 *   bun src/scripts/attach-course-receipts.ts --undo <file> --write   take off exactly what that run added
 *
 * Safe to repeat: a receipt already on the invoice (on a payment or under Documents) is not added again.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import mongoose from "mongoose";
import { formatMoney } from "@delta/shared";
import { TetraDepositModel } from "../modules/tetra-deposit/tetra-deposit.model";
import { Invoice } from "../modules/invoice/invoice.model";

const MAX_DOCUMENTS = 10;

export interface AttachedReceipt { invoiceId: string; invoiceNumber: string; name: string; url: string }
export interface AttachResult { added: AttachedReceipt[]; lines: string[] }

const mimeOf = (name: string) => {
  const ext = name.toLowerCase().split("?")[0]!.split(".").pop() ?? "";
  return ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", pdf: "application/pdf" } as Record<string, string>)[ext];
};

/** Every approved course payment made in several payments whose receipts are not all on its invoice: the missing ones, added. */
export async function attachCourseReceipts(opts: { only?: string[]; except?: string[]; write: boolean }): Promise<AttachResult> {
  const only = new Set((opts.only ?? []).map((n) => n.toUpperCase()));
  const except = new Set((opts.except ?? []).map((n) => n.toUpperCase()));
  const rows = await TetraDepositModel.find({ type: "BONUS", status: "approved", "payments.1": { $exists: true } })
    .select("organizationId externalId payments").sort({ _id: 1 }).lean<any[]>();
  const added: AttachedReceipt[] = [];
  const lines: string[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const ref = `tetra:${row.externalId}`;
    const ours = (x: unknown) => x === ref || String(x ?? "").startsWith(`${ref}#`);
    const refs = [ref, ...Array.from({ length: 9 }, (_, i) => `${ref}#${i + 2}`)];
    const invoices = await Invoice.find({ organizationId: row.organizationId, status: { $ne: "void" }, "payments.externalRef": { $in: refs } })
      .select("invoiceNumber currency payments attachments").lean<any[]>();
    // Its payments on one invoice only: anything else was changed by hand and is left to be looked at.
    if (invoices.length !== 1) continue;
    const inv = invoices[0];
    const number = String(inv.invoiceNumber ?? "");
    if (only.size && !only.has(number.toUpperCase())) continue;
    if (except.has(number.toUpperCase())) continue;
    seen.add(number.toUpperCase());

    const recorded = (inv.payments ?? []).filter((p: any) => ours(p.externalRef));
    const receipts = recorded.map((p: any) => String(p.receiptNumber ?? "")).filter(Boolean).join(", ");
    const have = new Set<string>([
      ...(inv.payments ?? []).map((p: any) => String(p.proofUrl ?? "")),
      ...(inv.attachments ?? []).map((a: any) => String(a.url ?? "")),
    ].filter(Boolean));
    const missing = (row.payments as any[])
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => /^https?:\/\//i.test(String(p.receiptUrl ?? "")) && !have.has(String(p.receiptUrl)));
    if (!missing.length) continue;

    const room = MAX_DOCUMENTS - (inv.attachments ?? []).length;
    if (missing.length > room) {
      lines.push(`${number}: ${missing.length} receipt(s) missing but only ${Math.max(room, 0)} more document(s) fit — left as it is`);
      continue;
    }
    const files = missing.map(({ p, i }) => {
      const original = String(p.receiptName ?? "").trim();
      const what = `${receipts || "Course payment"} · payment ${i + 1} of ${row.payments.length} · ${String(p.method ?? "").trim()} ${formatMoney(Number(p.amountMinor) || 0, String(p.currency || "AED"))}`;
      const mimeType = mimeOf(original) ?? mimeOf(String(p.receiptUrl));
      return { name: `${what}${original ? ` — ${original}` : ""}`.slice(0, 200), url: String(p.receiptUrl), ...(mimeType ? { mimeType } : {}), uploadedAt: new Date() };
    });
    lines.push(`${number}: ${recorded.length} payment(s) on it (${receipts || "no receipt number"}), ${row.payments.length} paid — ${opts.write ? "added" : "would add"} ${files.length}:`);
    for (const f of files) lines.push(`    + ${f.name}`);
    if (opts.write) {
      // Only if nobody changed its documents meanwhile.
      const res = await Invoice.updateOne(
        { _id: inv._id, attachments: { $size: (inv.attachments ?? []).length } },
        { $push: { attachments: { $each: files } } },
      );
      if (res.modifiedCount !== 1) { lines.push("    ! its documents changed meanwhile — not added, run again"); continue; }
    }
    for (const f of files) added.push({ invoiceId: String(inv._id), invoiceNumber: number, name: f.name, url: f.url });
  }
  for (const n of only) if (!seen.has(n)) lines.push(`${n}: nothing to add (not such an invoice, or its receipts are all there)`);
  return { added, lines };
}

/** Exactly what a run added, taken off again: by invoice and link, so a document added since stays. */
export async function undoAttachCourseReceipts(added: AttachedReceipt[], write: boolean): Promise<string[]> {
  const lines: string[] = [];
  for (const a of added) {
    const there = await Invoice.exists({ _id: a.invoiceId, attachments: { $elemMatch: { url: a.url, key: { $in: [null, ""] } } } });
    if (!there) { lines.push(`${a.invoiceNumber}: already gone — ${a.name}`); continue; }
    if (write) await Invoice.updateOne({ _id: a.invoiceId }, { $pull: { attachments: { url: a.url, key: { $in: [null, ""] } } } });
    lines.push(`${a.invoiceNumber}: ${write ? "taken off" : "would take off"} — ${a.name}`);
  }
  return lines;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? "" : ""; };
  const list = (name: string) => flag(name).split(",").map((x) => x.trim()).filter(Boolean);
  const write = args.includes("--write");
  await mongoose.connect(process.env.MONGODB_URI!);
  console.log(`Database: ${mongoose.connection.host} / ${mongoose.connection.name}${write ? "" : "   (showing only — add --write to change it)"}\n`);
  try {
    if (flag("--undo")) {
      const file = JSON.parse(readFileSync(flag("--undo"), "utf8")) as { added: AttachedReceipt[] };
      for (const l of await undoAttachCourseReceipts(file.added ?? [], write)) console.log(l);
    } else {
      // The undo file first, from a dry pass: what is about to be added, before anything is.
      if (write) {
        const plan = await attachCourseReceipts({ only: list("--invoices"), except: list("--except"), write: false });
        if (plan.added.length) {
          mkdirSync("backups", { recursive: true });
          const path = `backups/attach-course-receipts-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
          writeFileSync(path, JSON.stringify({ at: new Date().toISOString(), added: plan.added }, null, 2));
          console.log(`Undo file: ${path}\n`);
        }
      }
      const out = await attachCourseReceipts({ only: list("--invoices"), except: list("--except"), write });
      for (const l of out.lines) console.log(l);
      const invoices = new Set(out.added.map((a) => a.invoiceNumber)).size;
      console.log(`\n${out.added.length} receipt(s) on ${invoices} invoice(s) ${write ? "added" : "to add"}.${write ? "" : " Nothing changed. Add --write to do it."}`);
    }
  } finally {
    await mongoose.disconnect();
  }
}
