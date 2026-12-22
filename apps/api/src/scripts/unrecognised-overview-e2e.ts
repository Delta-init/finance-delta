/**
 * Unrecognised receipts in the overview Root's Report Org reads (2026-12-22), against a throwaway mongod
 * (scripts/unrecognised-overview-e2e.sh). Test receipts of every status, in two currencies, across every age band:
 *   - what is still unclaimed now: per currency, never added across; by age; the oldest five;
 *   - allocated, returned and voided ones are not unclaimed; part-allocated counts only what is left;
 *   - the period's money in: received, claimed since, sent back — one from before the period left out;
 *   - the portal overview carries it, and leaves it out with a CRM picked (receipts say no CRM).
 * With OVERVIEW_OUT set, the overview is written there as JSON, as test data for Root's screen.
 */
import mongoose, { Types } from "mongoose";
import { writeFileSync } from "node:fs";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}

const ur = await import("../modules/unidentified-receipt/unidentified-receipt.service");
const { financeOverviewForPortal } = await import("../modules/integrations/portal-finance-reports.service");

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
const same = (label: string, got: unknown, want: unknown) => check(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);

await mongoose.connect(uri);
if (mongoose.connection.host !== "127.0.0.1") { console.error("Refusing: not 127.0.0.1"); process.exit(1); }
await mongoose.connection.db!.dropDatabase();
const db = mongoose.connection.db!;
const ORG = new Types.ObjectId(), org = String(ORG);
const { Organization } = await import("../modules/organization/organization.model");
await Organization.create({ _id: ORG, name: "Delta International Management", baseCurrency: "AED" } as never);
const ADCB = new Types.ObjectId(), TABBY = new Types.ObjectId(), HDFC = new Types.ObjectId();
await db.collection("bankaccounts").insertMany([
  { _id: ADCB, organizationId: ORG, accountName: "ADCB Current", accountType: "current", currency: "AED", currentBalanceMinor: 0, openingBalanceMinor: 0, openingDate: new Date("2026-01-01"), isActive: true },
  { _id: TABBY, organizationId: ORG, accountName: "Tabby settlements", accountType: "psp", currency: "AED", currentBalanceMinor: 0, openingBalanceMinor: 0, openingDate: new Date("2026-01-01"), isActive: true },
  { _id: HDFC, organizationId: ORG, accountName: "HDFC Bangalore", accountType: "current", currency: "INR", currentBalanceMinor: 0, openingBalanceMinor: 0, openingDate: new Date("2026-01-01"), isActive: true },
]);

const NOW = Date.now(), DAY = 86_400_000;
// A receipt that came in `back` days ago, an hour into that stretch so it is exactly that many whole days old.
const ago = (back: number) => new Date(NOW - back * DAY - 3_600_000);
const dayOf = (back: number) => ago(back).toISOString().slice(0, 10);
const alloc = (amountMinor: number, reversed = false) => ({ _id: new Types.ObjectId(), invoiceId: new Types.ObjectId(), invoiceNumber: "INV-00412", paymentId: new Types.ObjectId(), customerName: "Fatima Rashid", amountMinor, allocatedAt: ago(1), allocatedByName: "Accountant Ammu", ...(reversed ? { reversedAt: ago(0), reversedByName: "Accountant Ammu", reversedReason: "Wrong student" } : {}) });
let n = 0;
const receipt = (o: Record<string, unknown>) => ({
  _id: new Types.ObjectId(), organizationId: ORG, receiptNumber: `UR-2026-${String(++n).padStart(4, "0")}`, status: "open", bankAccountId: ADCB, accountName: "ADCB Current", currency: "AED",
  bankTransactionId: null, lineMadeHere: false, reference: "", pspReference: "", description: "", notes: "", departmentId: null, departmentName: "", assignedToId: null, assignedToName: "",
  customerId: null, customerName: "", allocations: [], attachments: [], createdAt: ago(0), updatedAt: ago(0), ...o,
});

step("Test receipts: every status, AED and INR, every age band, one from before the period");
await db.collection("unidentifiedreceipts").insertMany([
  receipt({ receivedOn: ago(2), amountMinor: 1_500_000, reference: "TT FROM M AHMED" }),                                                         // 0001 open, 2 days, AED 15,000
  receipt({ receivedOn: ago(6), amountMinor: 850_000, status: "part_allocated", allocations: [alloc(300_000), alloc(100_000, true)], assignedToName: "Nadia (Sales)", reference: "IBFT 88213" }), // 0002 part, 6 days, 5,500 left
  receipt({ receivedOn: ago(20), amountMinor: 2_275_000, reference: "CASH DEP DUBAI MALL" }),                                                    // 0003 open, 20 days, nobody
  receipt({ receivedOn: ago(10), amountMinor: 420_000, departmentName: "CS", bankAccountId: TABBY, accountName: "Tabby settlements", pspReference: "TBY-55120" }), // 0004 open, 10 days
  receipt({ receivedOn: ago(5), amountMinor: 1_200_000, status: "allocated", allocations: [alloc(1_200_000)] }),                                 // 0005 allocated: claimed
  receipt({ receivedOn: ago(8), amountMinor: 300_000, status: "returned", returned: { on: ago(1), reference: "RTN-1", reason: "Not ours", byName: "Accountant Ammu" } }), // 0006 sent back
  receipt({ receivedOn: ago(1), amountMinor: 4_500_000, currency: "INR", bankAccountId: HDFC, accountName: "HDFC Bangalore", reference: "NEFT RAVI K" }), // 0007 INR 45,000
  receipt({ receivedOn: ago(3), amountMinor: 999_900, status: "voided" }),                                                                         // 0008 voided
  receipt({ receivedOn: ago(40), amountMinor: 600_000, assignedToName: "Imran (CS)", reference: "CHQ 001245" }),                                  // 0009 open, 40 days, before the period
]);
const period = { from: dayOf(30), to: dayOf(0) };
const u = await ur.unidentifiedOverview(org, period, NOW);

step("Unclaimed now, each currency on its own");
same("two currencies, biggest first", u.byCurrency.map((c) => c.currency), ["AED", "INR"]);
const aed = u.byCurrency.find((c) => c.currency === "AED")!, inr = u.byCurrency.find((c) => c.currency === "INR")!;
same("AED unclaimed: 15,000 + 5,500 left of a part-claimed one + 22,750 + 4,200 + 6,000", aed.leftMinor, 5_345_000);
same("AED receipts waiting: five (claimed, returned and voided ones are not)", aed.count, 5);
same("AED oldest: 40 days", aed.oldestDays, 40);
same("INR is never added into AED", [inr.leftMinor, inr.count], [4_500_000, 1]);
same("AED by age: 0–3, 4–7, 8–15, above 15", aed.bands.map((b) => [b.key, b.count, b.leftMinor]), [["d0_3", 1, 1_500_000], ["d4_7", 1, 550_000], ["d8_15", 1, 420_000], ["d16", 2, 2_875_000]]);
same("a taken-back allocation counts as not claimed", aed.bands.find((b) => b.key === "d4_7")!.leftMinor, 550_000);

step("The oldest still waiting");
same("five, oldest first", u.oldest.map((r) => r.receiptNumber), ["UR-2026-0009", "UR-2026-0003", "UR-2026-0004", "UR-2026-0002", "UR-2026-0001"]);
same("with their days", u.oldest.map((r) => r.days), [40, 20, 10, 6, 2]);
const part = u.oldest.find((r) => r.receiptNumber === "UR-2026-0002")!;
same("a part-claimed one shows what is left and what came in", [part.status, part.leftMinor, part.amountMinor, part.assignedTo], ["part_allocated", 550_000, 850_000, "Nadia (Sales)"]);
same("who is finding out: a person, a department, or nobody", u.oldest.map((r) => r.assignedTo || r.department || "-"), ["Imran (CS)", "-", "CS", "Nadia (Sales)", "-"]);
same("its account", u.oldest.find((r) => r.receiptNumber === "UR-2026-0004")!.accountName, "Tabby settlements");

step("The period's money in");
const pa = u.period.find((p) => p.currency === "AED")!, pi = u.period.find((p) => p.currency === "INR")!;
same("AED in the last 30 days: six received (the voided one and the 40-day one left out)", [pa.receivedCount, pa.receivedMinor], [6, 6_545_000]);
same("…claimed since: 3,000 of the part one + the 12,000 one", pa.identifiedMinor, 1_500_000);
same("…sent back: 3,000", pa.returnedMinor, 300_000);
same("INR in the period", [pi.receivedCount, pi.receivedMinor, pi.identifiedMinor], [1, 4_500_000, 0]);
const later = await ur.unidentifiedOverview(org, { from: dayOf(60), to: dayOf(35) }, NOW);
same("an older period finds only the 40-day one, while what is unclaimed now stays the same", [later.period.map((p) => p.receivedCount), later.byCurrency[0]!.leftMinor], [[1], 5_345_000]);
const other = await ur.unidentifiedOverview(String(new Types.ObjectId()), period, NOW);
same("another organization sees none of it", [other.byCurrency.length, other.oldest.length, other.period.length], [0, 0, 0]);

step("The overview Root reads");
const o = await financeOverviewForPortal({ org, from: period.from, to: period.to }) as any;
check("the overview answers", typeof o === "object" && !!o, String(o));
same("…with the unrecognised receipts", o?.unidentified?.byCurrency?.[0]?.leftMinor, 5_345_000);
const kept = await financeOverviewForPortal({ org, from: period.from, to: period.to, crm: "delta" }) as any;
same("with a CRM picked they are left out (receipts say no CRM)", kept?.unidentified, null);
if (process.env.OVERVIEW_OUT) { writeFileSync(process.env.OVERVIEW_OUT, JSON.stringify({ overview: o, organizations: [{ id: org, name: "Delta International Management", currency: "AED" }] })); console.log(`\n  overview written for Root's screen`); }

console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
await mongoose.disconnect();
process.exit(failures ? 1 : 0);
