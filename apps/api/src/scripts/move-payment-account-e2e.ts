/**
 * scripts/move-payment-account.ts against a scratch database (2026-12-08): payments recorded into the bank account
 * are moved to the provider's account, and back.
 *
 * What it proves: showing only changes nothing; --write moves each payment's line and both balances, leaving its
 * amount, date, reference and method; an invoice with no such payment, or with two, is skipped; one whose line was
 * reconciled is refused and left; --undo puts them back.
 *
 * Run through scripts/move-payment-account-e2e.sh (throwaway mongod, no .env anywhere).
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}

const { Organization } = await import("../modules/organization/organization.model");
const { User } = await import("../modules/user/user.model");
const { Invoice } = await import("../modules/invoice/invoice.model");
const { BankAccount } = await import("../modules/banking/bank-account.model");
const { BankTransaction } = await import("../modules/banking/bank-transaction.model");
const { createBankAccount } = await import("../modules/banking/banking.service");
const inv = await import("../modules/invoice/invoice.service");
const { findOrCreateCustomer } = await import("../modules/customer/customer.service");

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);

await mongoose.connect(uri);
if (mongoose.connection.host !== "127.0.0.1") { console.error("Refusing: not 127.0.0.1"); process.exit(1); }
await mongoose.connection.db!.dropDatabase();

const org = await Organization.create({ name: "Move E2E", baseCurrency: "AED" });
const ORG = String(org._id);
const user = await User.create({ name: "Asha", email: "asha@e2e-move.test", passwordHash: "x", status: "active", memberships: [{ organizationId: org._id, roleId: new Types.ObjectId(), status: "active" }] });
const acct = (accountName: string) => createBankAccount(ORG, { accountName, currency: "AED", accountType: "current", openingBalanceMinor: 0, openingDate: "2026-01-01" } as never);
const bank = await acct("Bank"), wallet = await acct("Provider");
const balanceOf = async (id: string) => (await BankAccount.findById(id).lean<any>())?.currentBalanceMinor ?? 0;
const { customer } = await findOrCreateCustomer(ORG, { name: "Client One", email: "one@e2e-move.test", phone: "+971500000000" } as never);
const numbers: string[] = [];
const invoice = async (pays: { amountMinor: number; reference: string; on?: string }[]) => {
  const made = await inv.createInvoice(ORG, {
    customerId: customer.id, salespersonId: String(user._id), issueDate: "2026-10-31", dueDate: "2026-10-31", currency: "AED",
    reference: `E2E-${numbers.length}`, notes: "", taxInclusive: true, lineItems: [{ description: "Course", quantity: 1, unitPriceMinor: 1_000_000, taxes: [] }],
  } as never, { all: true } as never);
  await Invoice.updateOne({ _id: made.id }, { $set: { status: "sent" } });
  for (const p of pays) await inv.recordPayment(ORG, made.id, { method: "tabby", amountMinor: p.amountMinor, paidOn: p.on ?? "2026-10-31", reference: p.reference, notes: "kept", accountName: "", chargesMinor: 0, bankAccountId: bank.id } as never);
  numbers.push(made.invoiceNumber);
  return made.id as string;
};
const A = await invoice([{ amountMinor: 225_000, reference: "ref-a" }]);
const B = await invoice([{ amountMinor: 500_000, reference: "ref-b" }]);
const two = await invoice([{ amountMinor: 100_000, reference: "ref-c" }, { amountMinor: 100_000, reference: "ref-d" }]);
const otherDay = await invoice([{ amountMinor: 100_000, reference: "ref-e", on: "2026-10-30" }]);
const locked = await invoice([{ amountMinor: 300_000, reference: "ref-f" }]);
const lockedLine = (await Invoice.findById(locked).lean<any>()).payments[0].bankTransactionId;
await BankTransaction.updateOne({ _id: lockedLine }, { $set: { isReconciled: true, reconciliationId: new Types.ObjectId() } });
const payOf = async (id: string) => (await Invoice.findById(id).lean<any>()).payments[0];
const run = (...extra: string[]) => {
  const r = Bun.spawnSync(["bun", "--no-env-file", "src/scripts/move-payment-account.ts", ...extra], { env: process.env as Record<string, string> });
  return r.stdout.toString() + r.stderr.toString();
};
const common = ["--method", "tabby", "--on", "2026-10-31", "--from", "Bank", "--to", "Provider", "--invoices", numbers.join(",")];
const before = { bank: await balanceOf(bank.id), wallet: await balanceOf(wallet.id) };

step("1. Showing only");
let out = run(...common);
check("lists the ones it would move, skips the invoice with two and the other day's", /3 of 5 to move/.test(out) && /skipped — 2 payments/.test(out) && /skipped — 0 payments/.test(out) && /Nothing changed/.test(out), out);
check("nothing changed", (await balanceOf(bank.id)) === before.bank && String((await payOf(A)).bankAccountId) === bank.id);

step("2. --write");
out = run(...common, "--write");
const file = /--undo (backups\/\S+\.json)/.exec(out)?.[1] ?? "";
check("two moved; the reconciled one refused and said", /2 moved/.test(out) && /not moved/.test(out) && !!file, out);
const a = await payOf(A), b = await payOf(B);
check("each payment is in the provider's account, its amount, date, reference, notes and method as they were",
  String(a.bankAccountId) === wallet.id && String(b.bankAccountId) === wallet.id && a.amountMinor === 225_000 && a.reference === "ref-a" && a.notes === "kept" && a.method === "tabby" && new Date(a.paidOn).toISOString().slice(0, 10) === "2026-10-31");
const lineA = await BankTransaction.findById(a.bankTransactionId).lean<any>();
check("its line is in the provider's account", String(lineA?.accountId) === wallet.id && lineA?.amountMinor === 225_000);
check("the bank is down by 7,250 and the provider up by it", before.bank - (await balanceOf(bank.id)) === 725_000 && (await balanceOf(wallet.id)) - before.wallet === 725_000, `${await balanceOf(bank.id)} ${await balanceOf(wallet.id)}`);
check("the reconciled one, the two-payment invoice and the other day's stay in the bank", String((await payOf(locked)).bankAccountId) === bank.id && String((await payOf(two)).bankAccountId) === bank.id && String((await payOf(otherDay)).bankAccountId) === bank.id);
check("the invoices' paid figures are as they were", (await Invoice.findById(A).lean<any>()).amountPaidMinor === 225_000 && (await Invoice.findById(B).lean<any>()).amountPaidMinor === 500_000);

step("3. --undo");
out = run("--undo", file, "--write");
check("put back: both in the bank again, balances as before", /Put back/.test(out) && String((await payOf(A)).bankAccountId) === bank.id && String((await payOf(B)).bankAccountId) === bank.id
  && (await balanceOf(bank.id)) === before.bank && (await balanceOf(wallet.id)) === before.wallet, out);

step("4. By tag: every such payment of the tag's invoices, whatever its day");
const tagId = new Types.ObjectId();
await mongoose.connection.db!.collection("tags").insertOne({ _id: tagId, organizationId: org._id, name: "Tagged", color: "blue" });
await Invoice.updateMany({ _id: { $in: [two, otherDay, locked].map((x) => new Types.ObjectId(x)) } }, { $set: { tagIds: [tagId] } });
const byTag = ["--method", "tabby", "--tag", "Tagged", "--from", "Bank", "--to", "Provider"];
check("a tag with a day or invoice numbers is refused", /Usage/.test(run(...byTag, "--on", "2026-10-31")) && /Usage/.test(run(...byTag, "--invoices", numbers[0]!)));
check("an unknown tag is said", /No tag is called/.test(run("--method", "tabby", "--tag", "Nope", "--from", "Bank", "--to", "Provider")));
out = run(...byTag);
check("shown only: four payments listed, nothing moved", /4 of 4 to move/.test(out) && /Nothing changed/.test(out) && String((await payOf(two)).bankAccountId) === bank.id, out);
out = run(...byTag, "--write");
const paysOf = async (id: string) => (await Invoice.findById(id).lean<any>()).payments as any[];
check("both payments of one invoice and the other day's moved", (await paysOf(two)).every((x) => String(x.bankAccountId) === wallet.id) && String((await payOf(otherDay)).bankAccountId) === wallet.id, out);
check("the reconciled one refused and still in the bank", /3 moved/.test(out) && /not moved/.test(out) && String((await payOf(locked)).bankAccountId) === bank.id, out);
check("invoices without the tag untouched", String((await payOf(A)).bankAccountId) === bank.id && String((await payOf(B)).bankAccountId) === bank.id);
check("the balances follow: 3,000.00 across", (await balanceOf(bank.id)) === before.bank - 300_000 && (await balanceOf(wallet.id)) === before.wallet + 300_000);
const file2 = /--undo (backups\/\S+\.json)/.exec(out)?.[1] ?? "";
out = run("--undo", file2, "--write");
check("undone: balances as before", (await balanceOf(bank.id)) === before.bank && (await balanceOf(wallet.id)) === before.wallet, out);

const { rmSync } = await import("node:fs");
if (file2) rmSync(file2, { force: true });
if (file) rmSync(file, { force: true });
await mongoose.disconnect();
console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
process.exit(failures ? 1 : 0);
