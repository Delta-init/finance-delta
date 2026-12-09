/**
 * A bank account's lines by how they were paid and by their invoice's tags (the user, 2026-12-09): the list's and the
 * period totals' shared filter (banking.service transactionFilter) against a scratch database.
 *
 * What it proves:
 *   - `methods` keeps the lines an invoice payment or an expense of those methods made, its charges line with it;
 *     several methods; `methodsNot` keeps everything else, lines nothing recorded included;
 *   - `tagIds` keeps the payments of invoices carrying one of the tags; `tagsNot` everything else;
 *   - both together, and with a date range; the totals follow; another account's payments never count;
 *   - a query string's repeated keys and "1" flags parse as the page sends them.
 *
 * Run through scripts/bank-paid-by-filter-e2e.sh (throwaway mongod, no .env anywhere).
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}
const { BankAccount } = await import("../modules/banking/bank-account.model");
const { BankTransaction } = await import("../modules/banking/bank-transaction.model");
const { Invoice } = await import("../modules/invoice/invoice.model");
const { Expense } = await import("../modules/expense/expense.model");
const svc = await import("../modules/banking/banking.service");
const { bankTransactionQuerySchema } = await import("@delta/shared");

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

const ORG = new Types.ObjectId();
const mk = (name: string) => BankAccount.create({ organizationId: ORG, accountName: name, accountType: "savings", currency: "AED", openingBalanceMinor: 0, currentBalanceMinor: 0, openingDate: new Date("2026-11-01") });
const acc = await mk("Main"), other = await mk("Other");
let seq = 0;
const ids: Record<string, Types.ObjectId> = {};
const line = (name: string, account: typeof acc, date: string, amountMinor: number) => {
  ids[name] = new Types.ObjectId();
  return { _id: ids[name], organizationId: ORG, accountId: account._id, accountName: account.accountName, currency: "AED", date: new Date(`${date}T00:00:00.000Z`),
    description: name, reference: "", amountMinor, type: amountMinor < 0 ? "debit" : "credit", runningBalanceMinor: 0, source: "manual", status: "unmatched",
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, seq++)), updatedAt: new Date() };
};
await BankTransaction.collection.insertMany([
  line("tabby1", acc, "2026-12-01", 100_000),      // invoice A (Sales) · tabby
  line("tabbyFee", acc, "2026-12-01", -5_000),     // …its charges
  line("card1", acc, "2026-12-02", 200_000),       // invoice A (Sales) · card
  line("card2", acc, "2026-12-03", 300_000),       // invoice B (Remote) · card
  line("crypto1", acc, "2026-12-04", 400_000),     // invoice C (no tag) · crypto
  line("expCard", acc, "2026-12-05", -70_000),     // an expense paid by card
  line("expBank", acc, "2026-12-06", -30_000),     // an expense paid by bank transfer
  line("byHand", acc, "2026-12-07", 10_000),       // nothing recorded made it
  line("elsewhere", other, "2026-12-02", 999_000), // invoice B's tabby payment into another account
]);
const SALES = new Types.ObjectId(), REMOTE = new Types.ObjectId();
const pay = (method: string, name: string, account: typeof acc, fee?: string) => ({
  _id: new Types.ObjectId(), method, amountMinor: 1, paidOn: new Date(), bankAccountId: account._id, bankTransactionId: ids[name], bankChargesTransactionId: fee ? ids[fee] : null,
});
await Invoice.collection.insertMany([
  { organizationId: ORG, invoiceNumber: "IN-A", status: "paid", tagIds: [SALES], payments: [pay("tabby", "tabby1", acc, "tabbyFee"), pay("card", "card1", acc)] },
  { organizationId: ORG, invoiceNumber: "IN-B", status: "paid", tagIds: [REMOTE], payments: [pay("card", "card2", acc), pay("tabby", "elsewhere", other)] },
  { organizationId: ORG, invoiceNumber: "IN-C", status: "paid", tagIds: [], payments: [pay("crypto", "crypto1", acc)] },
]);
await Expense.collection.insertMany([
  { organizationId: ORG, expenseNumber: "EXP-1", paymentMethod: "card", bankAccountId: acc._id, bankTransactionId: ids.expCard },
  { organizationId: ORG, expenseNumber: "EXP-2", paymentMethod: "bank_transfer", bankAccountId: acc._id, bankTransactionId: ids.expBank },
]);

const parse = (q: Record<string, unknown>) => bankTransactionQuerySchema.parse({ pageSize: "100", sort: "date", dir: "asc", ...q });
const names = async (q: Record<string, unknown>) => (await svc.listTransactions(String(ORG), String(acc._id), parse(q))).data.map((d) => d.description).join(",");
const sum = (q: Record<string, unknown>) => svc.transactionSummary(String(ORG), String(acc._id), parse(q));
const ALL = "tabby1,tabbyFee,card1,card2,crypto1,expCard,expBank,byHand";

step("1. No filter");
check("every line of the account", (await names({})) === ALL, await names({}));

step("2. Payment method");
check("tabby: the payment and its charges line", (await names({ methods: "tabby" })) === "tabby1,tabbyFee", await names({ methods: "tabby" }));
check("card: invoice payments and the expense", (await names({ methods: "card" })) === "card1,card2,expCard", await names({ methods: "card" }));
check("several methods", (await names({ methods: ["tabby", "crypto"] })) === "tabby1,tabbyFee,crypto1", await names({ methods: ["tabby", "crypto"] }));
check("not tabby: everything else, the line made by hand too", (await names({ methods: "tabby", methodsNot: "1" })) === "card1,card2,crypto1,expCard,expBank,byHand", await names({ methods: "tabby", methodsNot: "1" }));
check("a method nothing was paid by: no line", (await names({ methods: "cheque" })) === "");
check("…and left out: every line", (await names({ methods: "cheque", methodsNot: "1" })) === ALL);
check("methodsNot alone changes nothing", (await names({ methodsNot: "1" })) === ALL);

step("3. Tags");
check("Sales: invoice A's payments", (await names({ tagIds: String(SALES) })) === "tabby1,tabbyFee,card1", await names({ tagIds: String(SALES) }));
check("Sales or Remote", (await names({ tagIds: [String(SALES), String(REMOTE)] })) === "tabby1,tabbyFee,card1,card2");
check("not Sales: everything else", (await names({ tagIds: String(SALES), tagsNot: "1" })) === "card2,crypto1,expCard,expBank,byHand", await names({ tagIds: String(SALES), tagsNot: "1" }));
check("an id that is not one is ignored", (await names({ tagIds: "nonsense" })) === ALL);

step("4. Together, with dates, and the totals");
check("card and Sales", (await names({ methods: "card", tagIds: String(SALES) })) === "card1");
check("card, not Sales", (await names({ methods: "card", tagIds: String(SALES), tagsNot: "1" })) === "card2,expCard");
check("card up to 2 Dec", (await names({ methods: "card", dateTo: "2026-12-02" })) === "card1");
let s = await sum({ methods: "card" });
check("totals for card: in 5,000 (2), out 700 (1), net 4,300", s.count === 3 && s.inMinor === 500_000 && s.inCount === 2 && s.outMinor === 70_000 && s.outCount === 1 && s.netMinor === 430_000, JSON.stringify(s));
s = await sum({ methods: "tabby", methodsNot: "1" });
check("totals for not tabby: in 9,100, out 1,000", s.count === 6 && s.inMinor === 910_000 && s.outMinor === 100_000, JSON.stringify(s));
s = await sum({ tagIds: String(SALES) });
check("totals for Sales: in 3,000, out 50 (the charges)", s.count === 3 && s.inMinor === 300_000 && s.outMinor === 5_000, JSON.stringify(s));

step("4b. Each line says how it was paid");
const listed = (await svc.listTransactions(String(ORG), String(acc._id), parse({}))).data;
const how = Object.fromEntries(listed.map((d) => [d.description, d.paymentMethod ?? ""]));
check("the invoice payments' and the charges line's method", how.tabby1 === "tabby" && how.tabbyFee === "tabby" && how.card1 === "card" && how.crypto1 === "crypto", JSON.stringify(how));
check("the expenses' method", how.expCard === "card" && how.expBank === "bank_transfer", JSON.stringify(how));
check("none on a line nothing recorded made", how.byHand === "" && !("paymentMethod" in listed.find((d) => d.description === "byHand")!));

step("5. The other account");
const there = (await svc.listTransactions(String(ORG), String(other._id), parse({ methods: "tabby" }))).data.map((d) => d.description).join(",");
check("its own tabby payment is found there", there === "elsewhere", there);
check("…and never on this account", !(await names({ methods: "tabby" })).includes("elsewhere"));

await mongoose.connection.db!.dropDatabase();
await mongoose.disconnect();
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
