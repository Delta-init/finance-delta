/**
 * An approved enrolment that was never queued for the LMS (2026-12-19; IN-00716, approved 15 Dec, had no row and
 * nothing went back for it) — on a scratch database, with a stand-in LMS:
 *   - the invoice says so (getLmsHandover: "missing"), and sendLmsHandover queues it and the worker sends it;
 *   - a stopped or unmapped one is made anew from the invoice as it is now; a sent one is refused;
 *   - the worker's sweep (queueMissedProvisions) queues a missed one itself — not one approved in the last minutes,
 *     not one older than two weeks, not a void one, not one that is no sales CRM's.
 * Run through scripts/lms-handover-retry-e2e.sh.
 */
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) { console.error(`Refusing: ${uri}`); process.exit(1); }
let failures = 0, checks = 0;
const check = (label: string, ok: boolean, detail = "") => { checks++; if (ok) console.log(`  ✓ ${label}`); else { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); } };
const j = (v: unknown) => String(JSON.stringify(v)).slice(0, 400);

// The stand-in LMS: takes every enrolment, counts them; refuses the slug "gone".
const taken: { email: string; courseSlug: string }[] = [];
const lms = Bun.serve({
  port: Number(new URL(process.env.LMS_API_URL!).port), hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as { email?: string; courseSlug?: string };
    if (body.courseSlug === "gone") return Response.json({ error: { message: 'No course with slug "gone"' } }, { status: 404 });
    taken.push({ email: body.email ?? "", courseSlug: body.courseSlug ?? "" });
    return Response.json({ success: true, data: { userId: new Types.ObjectId().toString(), created: true, courseSlug: body.courseSlug, courseTitle: "Course One", courseProgram: "other" } });
  },
});

await mongoose.connect(uri);
await mongoose.connection.db!.dropDatabase();
const db = mongoose.connection.db!;
const svc = await import("../modules/invoice/invoice.service");
const { drainLmsProvisions, queueMissedProvisions } = await import("../jobs/lms-provision.worker");

const org = new Types.ObjectId();
const MIN = 60_000, DAY = 24 * 60 * MIN;
let n = 0;
async function enrolment(o: { approvedAgoMs?: number; state?: string; source?: string; status?: string; slug?: string; email?: string } = {}) {
  n++;
  const customerId = new Types.ObjectId(), _id = new Types.ObjectId();
  await db.collection("customers").insertOne({ _id: customerId, organizationId: org, customerCode: `CUST-${n}`, name: `Student ${n}`, email: o.email ?? `student${n}@e2e.local`, phone: `05000000${n}` });
  await db.collection("invoices").insertOne({
    _id, organizationId: org, invoiceNumber: `IN-${n}`, customerId, customerName: `Student ${n}`, salespersonId: new Types.ObjectId(), salespersonName: "Rep",
    status: o.status ?? "paid", currency: "AED", totalMinor: 225000, amountPaidMinor: 225000, balanceMinor: 0, lineItems: [], payments: [],
    issueDate: new Date(), dueDate: new Date(),
    external: { source: o.source ?? "draw-crm", externalId: `close-${n}` },
    enrolment: { course: "Course One", modeOfStudy: "online", language: "English", lmsCourseSlug: o.slug ?? "course-one", crm: "draw", academy: "dubai" },
    approval: { state: o.state ?? "approved", at: new Date(Date.now() - (o.approvedAgoMs ?? DAY)) },
    createdAt: new Date(), updatedAt: new Date(),
  });
  return String(_id);
}
const rowOf = async (id: string) => (await db.collection("lmsprovisions").findOne({ invoiceId: new Types.ObjectId(id) })) as any;
const refusal = async (f: () => Promise<unknown>) => { try { await f(); return ""; } catch (e) { return (e as Error).message; } };

console.log("\nThe button");
const a = await enrolment();
const before = await svc.getLmsHandover(String(org), a);
check("approved with no row: the invoice says it was never sent, and offers Create", before.applies && before.state === "missing" && before.action === "create", j(before));
const queued = await svc.sendLmsHandover(String(org), a);
check("Create: a row is queued, waiting", queued.state === "pending" && (await rowOf(a))?.status === "pending", j(queued));
await drainLmsProvisions();
const after = await svc.getLmsHandover(String(org), a);
check("…and the worker sends it: the LMS took the student, the invoice says done, nothing more to do", taken.length === 1 && taken[0]!.courseSlug === "course-one" && after.state === "sent" && after.action === null, j({ taken, after }));
check("a sent one is refused, and the LMS is not asked twice", /already has its LMS account/.test(await refusal(() => svc.sendLmsHandover(String(org), a))) && taken.length === 1);

const b = await enrolment({ slug: "gone" });
await svc.sendLmsHandover(String(org), b);
await db.collection("lmsprovisions").updateOne({ invoiceId: new Types.ObjectId(b) }, { $set: { status: "failed", lastError: 'No course with slug "gone"', attempts: 9 } });
const stopped = await svc.getLmsHandover(String(org), b);
check("a stopped one says why, and offers to send again", stopped.state === "failed" && /No course with slug/.test(stopped.detail) && stopped.action === "retry", j(stopped));
await db.collection("invoices").updateOne({ _id: new Types.ObjectId(b) }, { $set: { "enrolment.lmsCourseSlug": "course-two" } });
await svc.sendLmsHandover(String(org), b);
const remade = await rowOf(b);
check("Send again: made anew from the invoice as it is now — the corrected course, attempts from 0", remade?.status === "pending" && remade?.payload?.courseSlug === "course-two" && (remade?.attempts ?? 0) === 0, j(remade));
await drainLmsProvisions();
check("…and it goes", (await rowOf(b))?.status === "sent" && taken.some((t) => t.courseSlug === "course-two"));

const c = await enrolment({ state: "pending" });
const notYet = await svc.getLmsHandover(String(org), c);
check("not approved yet: nothing shown, and sending is refused", !notYet.applies && /Only an approved enrolment/.test(await refusal(() => svc.sendLmsHandover(String(org), c))), j(notYet));
check("another organization's invoice is not found", /not found/i.test(await refusal(() => svc.getLmsHandover(String(new Types.ObjectId()), a))));

console.log("\nAsked by the sales CRM");
const d = await enrolment();
const byCrm = await svc.sendLmsHandoverFor(String(org), "draw-crm", `close-${n}`);
check("the CRM's own enrolment, by the id it sent: queued", byCrm.state === "pending" && (await rowOf(d))?.status === "pending", j(byCrm));
check("another system's id, or another organization: not found", /no enrolment with that id/.test(await refusal(() => svc.sendLmsHandoverFor(String(org), "crm", `close-${n}`))) && /no enrolment with that id/.test(await refusal(() => svc.sendLmsHandoverFor(String(new Types.ObjectId()), "draw-crm", `close-${n}`))));
await drainLmsProvisions();
check("…sent, and asking again is refused", (await rowOf(d))?.status === "sent" && /already has its LMS account/.test(await refusal(() => svc.sendLmsHandoverFor(String(org), "draw-crm", `close-${n}`))));

console.log("\nA course linked to the LMS only after the close (2026-12-24; IN-00790)");
const e = await enrolment({ slug: "" });
const stuck = await svc.sendLmsHandoverFor(String(org), "draw-crm", `close-${n}`);
check("the invoice names no LMS course: stopped as unmapped", stuck.state === "unmapped" && (await rowOf(e))?.status === "unmapped", j(stuck));
const linked = await svc.sendLmsHandoverFor(String(org), "draw-crm", `close-${n}`, ["linked-later"]);
await drainLmsProvisions();
check("asked again with the course's link: taken, and sent on that course", linked.state === "pending" && (await rowOf(e))?.status === "sent" && taken.at(-1)?.courseSlug === "linked-later", j([linked, taken.at(-1)]));
const f = await enrolment();
await svc.sendLmsHandoverFor(String(org), "draw-crm", `close-${n}`, ["something-else"]);
await drainLmsProvisions();
check("an invoice that names its course keeps it, whatever the CRM says now", (await rowOf(f))?.status === "sent" && taken.at(-1)?.courseSlug === "course-one", j(taken.at(-1)));

console.log("\nThe sweep");
const missed = await enrolment({ approvedAgoMs: 4 * DAY });
const fresh = await enrolment({ approvedAgoMs: 1 * MIN });
const old = await enrolment({ approvedAgoMs: 20 * DAY });
const voided = await enrolment({ status: "void" });
const manual = await enrolment({ source: "manual" });
const sentBefore = taken.length;
const q = await queueMissedProvisions();
check("one missed four days ago is queued — and only that one", q === 1 && (await rowOf(missed))?.status === "pending", `queued ${q}`);
check("approved a minute ago: left to its own approval", !(await rowOf(fresh)));
check("older than two weeks: left for the backfill script", !(await rowOf(old)));
check("void, and not a sales CRM's: never", !(await rowOf(voided)) && !(await rowOf(manual)));
check("already sent or queued ones are not touched", (await rowOf(a))?.status === "sent" && (await db.collection("lmsprovisions").countDocuments({ invoiceId: new Types.ObjectId(a) })) === 1);
await drainLmsProvisions();
check("the worker then sends the missed one", (await rowOf(missed))?.status === "sent" && taken.length === sentBefore + 1);
check("a second sweep finds nothing", (await queueMissedProvisions()) === 0);

console.log(`\n${checks - failures}/${checks} checks passed`);
lms.stop(true);
await mongoose.disconnect();
process.exit(failures ? 1 : 0);
