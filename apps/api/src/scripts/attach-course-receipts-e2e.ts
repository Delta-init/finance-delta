/**
 * scripts/attach-course-receipts.ts against a scratch database: a course payment made in two payments but recorded
 * as one gets its missing receipt under the invoice's Documents — the payment itself untouched; the dry run changes
 * nothing; a second run adds nothing; one split properly, a single payment and a void invoice are left alone; a full
 * Documents list is refused; the undo takes off exactly what was added.
 *
 * Run through scripts/attach-course-receipts-e2e.sh (throwaway mongod, no .env anywhere).
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}
const { Invoice } = await import("../modules/invoice/invoice.model");
const { TetraDepositModel } = await import("../modules/tetra-deposit/tetra-deposit.model");
const { attachCourseReceipts, undoAttachCourseReceipts } = await import("./attach-course-receipts");

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
await mongoose.connect(uri);
await mongoose.connection.dropDatabase();
const org = new Types.ObjectId();
const url = (n: string) => `https://files.e2e.test/${n}.jpeg`;

/** A request with these receipts, and an invoice holding payments with these proofs. */
async function make(number: string, receipts: string[], proofs: string[], over: { status?: string; attachments?: any[]; split?: boolean } = {}) {
  const externalId = String(new Types.ObjectId());
  await TetraDepositModel.collection.insertOne({
    organizationId: org, externalId, type: "BONUS", status: "approved", amountMinor: 1000, currency: "USD",
    payments: receipts.map((r, i) => ({ method: i ? "USDT" : "Card", amountMinor: 100000 * (i + 1), currency: "AED", receiptUrl: url(r), receiptName: `${r}.jpeg` })),
  });
  const { insertedId } = await Invoice.collection.insertOne({
    organizationId: org, invoiceNumber: number, status: over.status ?? "partial", currency: "AED",
    payments: proofs.map((p, i) => ({ _id: new Types.ObjectId(), method: "card", amountMinor: 300000, paidOn: new Date(), proofUrl: url(p),
      externalRef: i ? `tetra:${externalId}#${i + 1}` : `tetra:${externalId}`, receiptNumber: `RCT-${number.slice(3)}${i || ""}` })),
    attachments: over.attachments ?? [],
  });
  return insertedId;
}
const docs = async (id: unknown) => ((await Invoice.collection.findOne({ _id: id as any }))?.attachments ?? []) as any[];
const pays = async (id: unknown) => JSON.stringify((await Invoice.collection.findOne({ _id: id as any }))?.payments);

const one = await make("IN-1", ["a1", "a2"], ["a1"]);
const three = await make("IN-2", ["b1", "b2", "b3"], ["b1"], { attachments: [{ name: "contract.pdf", url: url("contract"), key: "invoices/contract.pdf" }] });
const split = await make("IN-3", ["c1", "c2"], ["c1", "c2"]);
const single = await make("IN-4", ["d1"], ["d1"]);
const voided = await make("IN-5", ["e1", "e2"], ["e1"], { status: "void" });
const full = await make("IN-6", ["f1", "f2"], ["f1"], { attachments: Array.from({ length: 10 }, (_, i) => ({ name: `d${i}`, url: url(`d${i}`), key: `k${i}` })) });
const before = await pays(one);

console.log("\nShowing only");
let r = await attachCourseReceipts({ write: false });
check("finds the three missing receipts", r.added.length === 3 && r.added.map((a) => a.invoiceNumber).join() === "IN-1,IN-2,IN-2", JSON.stringify(r.added));
check("and changes nothing", (await docs(one)).length === 0 && (await docs(three)).length === 1);
check("says the full one is left", r.lines.some((l) => l.startsWith("IN-6") && /left as it is/.test(l)));

console.log("\nOnly one invoice, written");
r = await attachCourseReceipts({ only: ["in-1"], write: true });
let d = await docs(one);
check("the second receipt is under Documents", r.added.length === 1 && d.length === 1 && d[0].url === url("a2") && d[0].mimeType === "image/jpeg");
check("named after its payment", /RCT-1 · payment 2 of 2 · USDT AED 2,000\.00 — a2\.jpeg/.test(d[0].name), d[0]?.name);
check("the payment is untouched", (await pays(one)) === before);
check("the others are not touched yet", (await docs(three)).length === 1);

console.log("\nThe rest, except one");
r = await attachCourseReceipts({ except: ["IN-2"], write: true });
check("nothing more to add", r.added.length === 0 && (await docs(one)).length === 1);
r = await attachCourseReceipts({ write: true });
d = await docs(three);
check("both missing receipts added after the document already there", r.added.length === 2 && d.length === 3 && d[0].key === "invoices/contract.pdf" && d[1].url === url("b2") && d[2].url === url("b3"));
const undo = r.added;

console.log("\nLeft alone");
check("one recorded payment by payment", (await docs(split)).length === 0);
check("a single payment", (await docs(single)).length === 0);
check("a void invoice", (await docs(voided)).length === 0);
check("a full Documents list", (await docs(full)).length === 10);
r = await attachCourseReceipts({ write: true });
check("a second run adds nothing", r.added.length === 0 && (await docs(one)).length === 1 && (await docs(three)).length === 3);

console.log("\nUndo");
let lines = await undoAttachCourseReceipts(undo, false);
check("shown only: nothing taken off", lines.length === 2 && (await docs(three)).length === 3);
lines = await undoAttachCourseReceipts(undo, true);
d = await docs(three);
check("takes off exactly what was added", d.length === 1 && d[0].key === "invoices/contract.pdf" && (await docs(one)).length === 1);
lines = await undoAttachCourseReceipts(undo, true);
check("again: already gone", lines.every((l) => /already gone/.test(l)));

await mongoose.connection.dropDatabase();
await mongoose.disconnect();
console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
