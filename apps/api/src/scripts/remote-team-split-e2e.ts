/**
 * Remote CRM split by team (2026-11-30), on a scratch database through the real services: a close carrying its team
 * stores it; a resend changes it; filling in teams sets only the team and counts what it did not find; the Revenue
 * report's CRM list shows each Remote team (and "no team"), other CRMs whole; asking for "remote" still finds every
 * Remote team; asking for one team finds only it.
 *
 * Run through scripts/remote-team-split-e2e.sh. Scratch database only.
 */
export {};
const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri) || /:27017\//.test(uri)) { console.error("Refusing: scratch e2e database only"); process.exit(1); }

const { Organization } = await import("../modules/organization/organization.model");
const { Invoice } = await import("../modules/invoice/invoice.model");
const intake = await import("../modules/integrations/enrolment-intake.service");
const an = await import("../modules/reports/analysis.service");
const { inboundEnrolmentSchema, inboundEnrolmentTeamsSchema } = await import("@delta/shared");
const mongoose = (Organization as any).base;
const { Types } = mongoose;

let failures = 0, checks = 0;
const check = (label: string, ok: boolean, detail = "") => { checks++; if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`); else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); } };
const j = JSON.stringify;

await mongoose.connect(uri);
await mongoose.connection.dropDatabase();
const now = new Date();
const O = (await Organization.collection.insertOne({ name: "Test Org", slug: `t-${Date.now()}`, baseCurrency: "AED", currency: "AED", createdAt: now, updatedAt: now })).insertedId;
const org = String(O);
const today = now.toISOString().slice(0, 10);
const inv = (n: string, crm: string | undefined, team: string | undefined, source = "crm", extra: Record<string, unknown> = {}) => ({
  organizationId: O, invoiceNumber: n, customerId: new Types.ObjectId(), customerName: n, status: "sent", currency: "AED", issueDate: now, dueDate: now,
  lineItems: [{ description: "Course" }], subtotalMinor: 1_000_00, taxTotalMinor: 50_00, totalMinor: 1_050_00, amountPaidMinor: 0, balanceMinor: 1_050_00, payments: [], exchangeRate: 1, baseTotalMinor: 1_050_00,
  external: { source, externalId: `x-${n}` }, enrolment: { course: "Course", ...(crm ? { crm } : {}), ...(team ? { team } : {}) }, createdAt: now, updatedAt: now, ...extra,
});

try {
  console.log("\n\x1b[1mThe team on a close\x1b[0m");
  const shape = (inboundEnrolmentSchema as any)._def?.schema?._def?.schema?.shape ?? (inboundEnrolmentSchema as any)._def?.schema?.shape;
  const teamField = shape?.team;
  check("the close schema takes a team, trimmed, at most 80", !!teamField && teamField.safeParse("  AI Academy ").data === "AI Academy" && !teamField.safeParse("x".repeat(81)).success, String(!!teamField));
  await Invoice.collection.insertMany([
    inv("R-AI", "remote", "AI Academy"), inv("R-AI2", "remote", "AI Academy"), inv("R-RT", "remote", "REMOTE TEAM"),
    inv("R-NONE", "remote", undefined), inv("R-OLD", "remote", undefined), inv("D-1", "delta", "Team Titan"), inv("DR-1", "draw", undefined), inv("TYPED", undefined, undefined, ""),
  ]);

  console.log("\n\x1b[1mFilling in teams\x1b[0m");
  const t = inboundEnrolmentTeamsSchema.parse({ items: [{ externalId: "x-R-OLD", team: "CMA TEAM" }, { externalId: "x-R-AI", team: "AI Academy" }, { externalId: "nope", team: "AI Academy" }] });
  const r = await intake.updateEnrolmentTeams(org, t);
  check("one filled in, one already had it, one not found", r.updated === 1 && r.unchanged === 1 && r.notFound === 1, j(r));
  const old = await Invoice.collection.findOne({ invoiceNumber: "R-OLD" });
  check("only the team changed (status, totals, CRM as they were)", old?.enrolment.team === "CMA TEAM" && old?.status === "sent" && old?.totalMinor === 1_050_00 && old?.enrolment.crm === "remote");
  check("source defaults to crm; an empty team is refused", t.source === "crm" && !inboundEnrolmentTeamsSchema.safeParse({ items: [{ externalId: "a", team: " " }] }).success);
  check("more than 500 at once is refused", !inboundEnrolmentTeamsSchema.safeParse({ items: Array.from({ length: 501 }, (_, i) => ({ externalId: `a${i}`, team: "T" })) }).success);
  const other = await intake.updateEnrolmentTeams(String(new Types.ObjectId()), inboundEnrolmentTeamsSchema.parse({ items: [{ externalId: "x-R-RT", team: "Wrong" }] }));
  check("another organization's enrolment is not touched", other.notFound === 1 && (await Invoice.collection.findOne({ invoiceNumber: "R-RT" }))?.enrolment.team === "REMOTE TEAM");

  console.log("\n\x1b[1mRevenue report CRM list\x1b[0m");
  const q = (filters: Record<string, string> = {}) => an.getRevenueAnalysis(org, { from: today, to: today, basis: "invoiced", groupBy: "crm", filters });
  const all = await q();
  const opts = Object.fromEntries((all.options?.crm ?? (all as any).options?.crm ?? []).map((o: any) => [o.name, o.count]));
  check("Remote CRM split: AI Academy 2, REMOTE TEAM 1, CMA TEAM 1, no team 1", opts["Remote CRM — AI Academy"] === 2 && opts["Remote CRM — REMOTE TEAM"] === 1 && opts["Remote CRM — CMA TEAM"] === 1 && opts["Remote CRM — no team"] === 1, j(opts));
  check("Sales CRM and Draw stay whole (a Sales CRM team is not split)", Object.keys(opts).some((k) => k === "Sales CRM" || /^Sales/.test(k) && !k.includes("—")) && !Object.keys(opts).some((k) => k.includes("Team Titan")), j(opts));
  check("groups add up to the total", all.groups.reduce((n: number, g: any) => n + g.amountMinor, 0) === all.totals.amountMinor);
  const remote = await q({ crm: "remote" });
  check("asking for \"remote\" finds every Remote team (5 invoices)", remote.totals.count === 5, String(remote.totals.count));
  const ai = await q({ crm: "remote|team:AI Academy" });
  check("asking for one team finds only it (2)", ai.totals.count === 2, String(ai.totals.count));
  const two = await q({ crm: ["remote|team:AI Academy", "draw"].join("\u001f") });
  check("a team and another CRM together (3)", two.totals.count === 3, String(two.totals.count));
  const none = await q({ crm: "remote|team:" });
  check("no team on its own (1)", none.totals.count === 1, String(none.totals.count));
} catch (e) { failures++; console.error(e); } finally { await mongoose.disconnect(); }
console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
