/**
 * Set balance on a bank account (the user, 2026-12-08: "set balance — from that time the balance will be that, and
 * count from there"): the banking service against a scratch database.
 *
 * What it proves:
 *   - a balance set for the start of a day: that day's lines and later count on top, earlier lines keep the balance
 *     they had, the account's balance follows; what the books said is kept beside it, with who and why;
 *   - "end of day" counts from the next day; the preview says the same figures before anything is saved;
 *   - set again for the same day replaces; a later one takes over from its own day; removing one restores the count;
 *   - a line added or edited before the set day moves "books said", never the balance; one after moves the balance;
 *   - the period totals and a reconciliation's opening read the set figure; the cash position report agrees;
 *   - refused on or before a reconciled day (setting and removing), for a day not yet come, on another org's account.
 *
 * Run through scripts/bank-set-balance-e2e.sh (throwaway mongod, no .env anywhere).
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}

const { BankAccount } = await import("../modules/banking/bank-account.model");
const { BankTransaction } = await import("../modules/banking/bank-transaction.model");
const { ReconciliationSession } = await import("../modules/banking/reconciliation.model");
const { User } = await import("../modules/user/user.model");
const svc = await import("../modules/banking/banking.service");
const fp = await import("../modules/reports/financial-position.service");
const { bankTransactionQuerySchema, setBalanceSchema } = await import("@delta/shared");

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const j = (v: unknown) => JSON.stringify(v);
const refused = (p: Promise<unknown>, code: string) => p.then(() => false, (e: { code?: string }) => e.code === code);

await mongoose.connect(uri);
if (mongoose.connection.host !== "127.0.0.1") { console.error("Refusing: not 127.0.0.1"); process.exit(1); }
await mongoose.connection.db!.dropDatabase();

const ORG = new Types.ObjectId(), ORG_S = String(ORG);
const userId = new Types.ObjectId();
await User.collection.insertOne({ _id: userId, name: "Finance Admin", email: "admin@e2e.test", organizationId: ORG });
const actor = { userId: String(userId) };
const acc = await BankAccount.create({ organizationId: ORG, accountName: "Main Bank", accountType: "current", currency: "AED", openingBalanceMinor: 1_000_00, currentBalanceMinor: 1_000_00, openingDate: new Date("2026-10-01") });
const ID = String(acc._id);
let seq = 0;
const line = (date: string, amountMinor: number, description: string) => ({
  organizationId: ORG, accountId: acc._id, accountName: acc.accountName, currency: "AED", date: new Date(`${date}T00:00:00.000Z`),
  description, reference: "", amountMinor, type: amountMinor < 0 ? "debit" : "credit", runningBalanceMinor: 0, source: "manual", status: "unmatched",
  createdAt: new Date(Date.UTC(2026, 10, 16, 0, 0, seq++)), updatedAt: new Date(),
});
// Opening 1,000. Nov 1 +500 → 1,500; Nov 5 −200 → 1,300; Nov 10 +100 → 1,400; Nov 12 −50 → 1,350.
await BankTransaction.collection.insertMany([line("2026-11-01", 500_00, "a"), line("2026-11-05", -200_00, "b"), line("2026-11-10", 100_00, "c"), line("2026-11-12", -50_00, "d")]);
await svc.recalculateRunningBalances(ORG_S, acc._id);
const balances = async () => Object.fromEntries((await BankTransaction.find({ accountId: acc._id }).sort({ date: 1 }).lean()).map((t) => [t.description, t.runningBalanceMinor]));
const current = async () => (await BankAccount.findById(acc._id).lean())!.currentBalanceMinor;
const sum = (q: Record<string, string> = {}) => svc.transactionSummary(ORG_S, ID, bankTransactionQuerySchema.parse(q));
const input = (v: Record<string, unknown>) => setBalanceSchema.parse(v);

step("Before: every line counts");
check("balance 1,350", (await current()) === 1_350_00, String(await current()));

step("Preview, then set for the start of 10 Nov");
const pv = await svc.previewSetBalance(ORG_S, ID, { date: "2026-11-10", when: "start", balanceMinor: 9_000_00 });
check("preview: books 1,300, now 1,350, after 9,050, counts from 10 Nov", pv.bookMinor === 1_300_00 && pv.currentBalanceMinor === 1_350_00 && pv.nextBalanceMinor === 9_050_00 && pv.countsFrom === "2026-11-10", j(pv));
check("the preview saved nothing", (await current()) === 1_350_00 && !(await BankAccount.findById(acc._id).lean() as any).balancePoints?.length);
let dto = await svc.setBalance(ORG_S, ID, input({ date: "2026-11-10", when: "start", balanceMinor: 9_000_00, reason: "matched to the statement" }), actor);
check("account balance 9,050", dto.currentBalanceMinor === 9_050_00, String(dto.currentBalanceMinor));
check("earlier lines keep their balance, later ones count on top", j(await balances()) === j({ a: 1_500_00, b: 1_300_00, c: 9_100_00, d: 9_050_00 }), j(await balances()));
const p0 = dto.balancePoints![0]!;
check("kept: day, figure, books said, who, why", p0.date === "2026-11-10" && p0.when === "start" && p0.countsFrom === "2026-11-10" && p0.balanceMinor === 9_000_00 && p0.bookMinor === 1_300_00 && p0.byName === "Finance Admin" && p0.reason === "matched to the statement", j(p0));
check("no line was added or deleted", (await BankTransaction.countDocuments({ accountId: acc._id })) === 4);

step("Lines before and after the set day");
await BankTransaction.collection.insertOne(line("2026-11-03", 40_00, "early"));
await svc.recalculateRunningBalances(ORG_S, acc._id);
const after1 = (await BankAccount.findById(acc._id).lean()) as any;
check("a line before the day: balance unchanged, books said moves to 1,340", after1.currentBalanceMinor === 9_050_00 && after1.balancePoints[0].bookMinor === 1_340_00, j([after1.currentBalanceMinor, after1.balancePoints[0].bookMinor]));
await BankTransaction.collection.insertOne(line("2026-11-15", -1_000_00, "late"));
await svc.recalculateRunningBalances(ORG_S, acc._id);
check("a line after the day: balance 8,050", (await current()) === 8_050_00, String(await current()));

step("Period totals and a reconciliation's opening");
const nov = await sum({ dateFrom: "2026-11-10", dateTo: "2026-11-30" });
check("10–30 Nov opens at the set 9,000 and closes 8,050", nov.startBalanceMinor === 9_000_00 && nov.endBalanceMinor === 8_050_00, j(nov));
const early = await sum({ dateFrom: "2026-11-01", dateTo: "2026-11-09" });
check("1–9 Nov still reads the old count (1,000 → 1,340)", early.startBalanceMinor === 1_000_00 && early.endBalanceMinor === 1_340_00, j(early));
const ro = await svc.reconciliationOpening(ORG_S, ID, "2026-11-10");
check("a reconciliation from 10 Nov opens at 9,000", ro.openingBalanceMinor === 9_000_00, j(ro));
const data = await fp.bankData(ORG_S);
check("cash position: 8,050 at month end, 1,340 on 9 Nov", fp.balancesAt(data, "2026-11-30").get(ID) === 8_050_00 && fp.balancesAt(data, "2026-11-09").get(ID) === 1_340_00, j([fp.balancesAt(data, "2026-11-30").get(ID), fp.balancesAt(data, "2026-11-09").get(ID)]));

step("End of day, same day again, a second one");
dto = await svc.setBalance(ORG_S, ID, input({ date: "2026-11-09", when: "end", balanceMinor: 5_000_00, reason: "counted again" }), actor);
check("end of 9 Nov = start of 10 Nov: replaces the one there", dto.balancePoints!.length === 1 && dto.balancePoints![0]!.when === "end" && dto.balancePoints![0]!.countsFrom === "2026-11-10" && dto.currentBalanceMinor === 4_050_00, j(dto.balancePoints));
dto = await svc.setBalance(ORG_S, ID, input({ date: "2026-11-15", balanceMinor: 100_00, reason: "second" }), actor);
check("a later one takes over from its day: 100 − 1,000 = −900", dto.currentBalanceMinor === -900_00 && dto.balancePoints!.length === 2 && dto.balancePoints![0]!.date === "2026-11-15", j([dto.currentBalanceMinor, dto.balancePoints]));
check("its books-said builds on the earlier set: 5,000 + 100 − 50 = 5,050", dto.balancePoints![0]!.bookMinor === 5_050_00, String(dto.balancePoints![0]!.bookMinor));

step("Remove");
dto = await svc.removeSetBalance(ORG_S, ID, dto.balancePoints![0]!.id);
check("the later one off: back to 4,050", dto.currentBalanceMinor === 4_050_00 && dto.balancePoints!.length === 1);
dto = await svc.removeSetBalance(ORG_S, ID, dto.balancePoints![0]!.id);
check("both off: every line counts again, 390", dto.currentBalanceMinor === 390_00 && dto.balancePoints!.length === 0, String(dto.currentBalanceMinor));
check("line balances as they were", j(await balances()) === j({ a: 1_500_00, early: 1_540_00, b: 1_340_00, c: 1_440_00, d: 1_390_00, late: 390_00 }), j(await balances()));

step("Refusals");
check("the form: a reason is required", !setBalanceSchema.safeParse({ date: "2026-11-10", balanceMinor: 1, reason: " " }).success);
check("a day not yet come", await refused(svc.setBalance(ORG_S, ID, input({ date: "2099-01-01", balanceMinor: 1, reason: "x" }), actor), "VALIDATION_ERROR"));
check("another organisation's account", await refused(svc.setBalance(String(new Types.ObjectId()), ID, input({ date: "2026-11-10", balanceMinor: 1, reason: "x" }), actor), "NOT_FOUND"));
dto = await svc.setBalance(ORG_S, ID, input({ date: "2026-11-20", balanceMinor: 700_00, reason: "before reconciling" }), actor);
await ReconciliationSession.collection.insertOne({ organizationId: ORG, accountId: acc._id, status: "completed", periodFrom: new Date("2026-11-01"), periodTo: new Date("2026-11-30"), statementDate: new Date("2026-11-30"), createdAt: new Date(), updatedAt: new Date() });
check("on a reconciled day: refused", await refused(svc.setBalance(ORG_S, ID, input({ date: "2026-11-25", balanceMinor: 1, reason: "x" }), actor), "CONFLICT"));
check("end of the last reconciled day (counts from the next): allowed", await svc.setBalance(ORG_S, ID, input({ date: "2026-11-30", when: "end", balanceMinor: 800_00, reason: "statement close" }), actor).then((d) => d.currentBalanceMinor === 800_00, () => false));
check("taking one off inside the reconciled period: refused", await refused(svc.removeSetBalance(ORG_S, ID, dto.balancePoints![0]!.id), "CONFLICT"));
check("one that isn't there: NOT_FOUND", await refused(svc.removeSetBalance(ORG_S, ID, String(new Types.ObjectId())), "NOT_FOUND"));

console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
await mongoose.disconnect();
process.exit(failures ? 1 : 0);
