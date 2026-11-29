/**
 * Changing the salesperson on the invoice's edit page (2026-11-29): on a CRM's close the enrolment's own salesperson
 * (meetingBy, meetingByEmail — the Enrolment box's "Salesperson") follows the change; an edit that keeps the person
 * leaves it alone, and so does an invoice that is no CRM close. Run by scripts/invoice-salesperson-edit-e2e.sh on a
 * scratch database.
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/127\.0\.0\.1|localhost/.test(uri) || !/e2e|test|scratch/i.test(uri)) { console.error(`Refusing: ${uri}`); process.exit(1); }
let failures = 0, checks = 0;
const check = (label: string, ok: boolean, detail = "") => { checks++; if (ok) console.log(`  ✓ ${label}`); else { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); } };
const j = (v: unknown) => (JSON.stringify(v) ?? "undefined").slice(0, 400);

await mongoose.connect(uri);
await mongoose.connection.dropDatabase();
const db = mongoose.connection.db!;
const { updateInvoice } = await import("../modules/invoice/invoice.service");

const org = new Types.ObjectId(), approver = new Types.ObjectId(), rep = new Types.ObjectId(), customer = new Types.ObjectId();
await db.collection("organizations").insertOne({ _id: org, name: "E2E Org", baseCurrency: "INR", country: "IN" });
const member = [{ organizationId: org }];
await db.collection("users").insertMany([
  { _id: approver, email: "approver@e2e.test", name: "Approver", memberships: member },
  { _id: rep, email: "Rep@E2E.test", name: "New Rep", memberships: member },
]);
await db.collection("customers").insertOne({ _id: customer, organizationId: org, name: "Client One" });
const inv = (n: string, enrolment?: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(), organizationId: org, invoiceNumber: n, customerId: customer, customerName: "Client One",
  salespersonId: approver, salespersonName: "Approver", currency: "INR", status: "paid",
  issueDate: new Date("2026-11-06T00:00:00.000Z"), dueDate: new Date("2026-11-06T00:00:00.000Z"),
  lineItems: [{ description: "Course", quantity: 1, unitPriceMinor: 99900, discountPercent: 0, lineSubtotalMinor: 99900, discountMinor: 0, taxableMinor: 99900, taxTotalMinor: 0, lineTotalMinor: 99900 }],
  subtotalMinor: 99900, taxMinor: 0, totalMinor: 99900, amountPaidMinor: 99900, balanceMinor: 0, payments: [], createdAt: new Date("2026-11-06T00:00:00.000Z"), updatedAt: new Date("2026-11-06T00:00:00.000Z"),
  ...(enrolment ? { enrolment } : {}), ...extra,
});
const close = inv("IN-1", { crm: "remote", course: "Course", modeOfStudy: "online", language: "English", meetingBy: "Old Rep", meetingByEmail: "old.rep@e2e.test" }, { external: { source: "crm", externalId: "x1" } });
const same = inv("IN-2", { crm: "remote", course: "Course", modeOfStudy: "online", language: "English", meetingBy: "Old Rep", meetingByEmail: "old.rep@e2e.test" }, { external: { source: "crm", externalId: "x2", flags: ["The CRM's salesperson has no account here"] } });
// Changed before this fix: the invoice already names the new person, the enrolment still the old one.
const stale = inv("IN-5", { crm: "remote", course: "Course", modeOfStudy: "online", language: "English", meetingBy: "Old Rep", meetingByEmail: "old.rep@e2e.test" }, { external: { source: "crm", externalId: "x5" }, salespersonId: rep, salespersonName: "New Rep" });
const plain = inv("IN-3");
const manual = inv("IN-4", { course: "Course", modeOfStudy: "online", language: "English", meetingBy: "A Colleague" });
await db.collection("invoices").insertMany([close, same, plain, manual, stale]);
const read = async (id: Types.ObjectId) => (await db.collection("invoices").findOne({ _id: id })) as any;
const all = { all: true } as const;

await updateInvoice(String(org), String(close._id), { salespersonId: String(rep) } as never, all);
let d = await read(close._id);
check("a CRM close: the invoice's salesperson changes", String(d.salespersonId) === String(rep) && d.salespersonName === "New Rep", j([d.salespersonId, d.salespersonName]));
check("…and the enrolment's own salesperson follows, the email in small letters", d.enrolment.meetingBy === "New Rep" && d.enrolment.meetingByEmail === "rep@e2e.test", j(d.enrolment));
check("…the rest of the enrolment stays", d.enrolment.crm === "remote" && d.enrolment.course === "Course", j(d.enrolment));

await updateInvoice(String(org), String(same._id), { salespersonId: String(approver), reference: "changed" } as never, all);
d = await read(same._id);
check("a rep with no account here, billed against the approver: an edit that keeps the person leaves the rep", d.reference === "changed" && d.enrolment.meetingBy === "Old Rep" && d.enrolment.meetingByEmail === "old.rep@e2e.test", j([d.reference, d.enrolment]));

await updateInvoice(String(org), String(plain._id), { salespersonId: String(rep) } as never, all);
d = await read(plain._id);
check("an invoice with no enrolment: only its salesperson changes, no enrolment made", d.salespersonName === "New Rep" && !d.enrolment?.meetingBy && !d.enrolment?.meetingByEmail, j(d.enrolment));

await updateInvoice(String(org), String(manual._id), { salespersonId: String(rep) } as never, all);
d = await read(manual._id);
check("an enrolment typed in finance (no CRM): who it is credited to is left alone", d.salespersonName === "New Rep" && d.enrolment.meetingBy === "A Colleague" && !d.enrolment.meetingByEmail, j(d.enrolment));

await updateInvoice(String(org), String(stale._id), { salespersonId: String(rep) } as never, all);
d = await read(stale._id);
check("changed before this fix: saving it again with the same person brings the enrolment's salesperson along", d.enrolment.meetingBy === "New Rep" && d.enrolment.meetingByEmail === "rep@e2e.test", j(d.enrolment));

console.log(`\n${checks - failures}/${checks} checks passed`);
await mongoose.disconnect();
process.exit(failures ? 1 : 0);
