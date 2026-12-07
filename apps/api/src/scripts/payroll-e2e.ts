/**
 * Drives the whole payroll handover against real databases and a real HRMS
 * server, over the signed HTTP the two systems actually use.
 *
 * Everything before this was typechecks and unit tests on pure functions. This
 * is the part that answers "does it work" — mapping, import, commission,
 * adjustments, approval, payment, reversal — and it exists because a payroll
 * whose round trip has never executed is a payroll nobody should run.
 *
 * Scope: the finance side runs in-process, calling its services directly. Its
 * HTTP layer is thin and typechecked; the untested weight is in the services
 * and in the HRMS round trip, and both are exercised here. HRMS runs as a real
 * server, so signing, the org scope and every integration route are real.
 *
 * Run through scripts/payroll-e2e.sh, which sets up the throwaway databases and
 * tears them down again. It refuses to run against anything that does not look
 * like a scratch database.
 */
import mongoose, { Types } from "mongoose";
import { Organization } from "../modules/organization/organization.model";
import { Department } from "../modules/department/department.model";
import { Role } from "../modules/role/role.model";
import { User } from "../modules/user/user.model";
import { BankAccount } from "../modules/banking/bank-account.model";
import { BankTransaction } from "../modules/banking/bank-transaction.model";
import { CommissionStructure } from "../modules/commission/commission-structure.model";
import { CommissionRecord } from "../modules/commission/commission-record.model";
import { Employee } from "../modules/employee/employee.model";
import { Expense } from "../modules/expense/expense.model";
import { PayrollRun } from "../modules/payroll/payroll-run.model";
import * as mapping from "../modules/payroll-mapping/mapping.service";
import * as payroll from "../modules/payroll/payroll.service";
import * as adjustments from "../modules/payroll/adjustments.service";
import * as payments from "../modules/payroll/payment.service";
import { hrmsClient } from "../lib/hrms-client";
import { formatMinor } from "../modules/payroll/money";
import { CrmCommissionPayout } from "../modules/crm-commission/crm-commission-payout.model";
import { CsCommissionPayout } from "../modules/cs-commission/cs-commission-payout.model";
import * as crmCommission from "../modules/crm-commission/crm-commission.service";
import http from "node:http";

const uri = process.env.MONGODB_URI ?? "";
if (!/127\.0\.0\.1|localhost/.test(uri) || !/e2e|test/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch database, got "${uri}"`);
  process.exit(1);
}

const seed = JSON.parse(process.env.E2E_HRMS_SEED ?? "{}") as {
  orgId: string; month: string; netTotal: number; employeeCount: number; hrEmail: string;
  employees: Array<{ id: string; code: string; name: string; email: string }>;
};

let failures = 0;
let checks = 0;

function check(label: string, condition: boolean, detail = "") {
  checks++;
  if (condition) {
    console.log(`  \x1b[32m✓\x1b[0m ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures++;
    console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`);
  }
}

function step(name: string) {
  console.log(`\n\x1b[1m${name}\x1b[0m`);
}

async function main() {
  await mongoose.connect(uri);
  await mongoose.connection.dropDatabase();

  // ── Finance-side fixtures ──────────────────────────────────────────────
  step("Setting up the finance book");
  const org = await Organization.create({ name: "Delta HQ", baseCurrency: "AED" });
  const orgId = String(org._id);
  const role = await Role.create({
    organizationId: org._id, key: "e2e-admin", name: "E2E Admin", permissions: ["*"],
  });
  const admin = await User.create({
    name: "E2E Accountant", email: `acct.${Date.now()}@e2e.local`, passwordHash: "x",
    memberships: [{ organizationId: org._id, roleId: role._id, status: "active" }],
  });
  const actor = { userId: String(admin._id) };

  // The salesperson gets a finance login, because commission hangs off one.
  const salesLogin = await User.create({
    name: "Aisha Rahman", email: "e2e001@e2e.local", passwordHash: "x",
    memberships: [{ organizationId: org._id, roleId: role._id, status: "active" }],
  });

  const bank = await BankAccount.create({
    organizationId: org._id, accountName: "Main AED Current", accountType: "current",
    currency: "AED", currentBalanceMinor: 500_000_00, openingBalanceMinor: 500_000_00,
    openingDate: new Date("2024-01-01"),
  });
  check("bank account opened", bank.currentBalanceMinor === 500_000_00, formatMinor(bank.currentBalanceMinor, "AED"));

  // ── Reachability ───────────────────────────────────────────────────────
  step("1. Signed connection to HRMS");
  const pong = await hrmsClient.ping();
  check("HRMS answered a signed request", Boolean(pong.time), `service=${pong.service}`);

  const orgs = await hrmsClient.organizations();
  check("directory lists the HRMS organization", orgs.some((o) => o.id === seed.orgId));

  // ── Mapping ────────────────────────────────────────────────────────────
  step("2. Mapping (phase 0)");
  const link = await mapping.createOrgLink(orgId, { hrmsOrgId: seed.orgId }, actor);
  check("organization linked", Boolean(link.id), link.hrmsOrgName);
  check("no currency mismatch flagged", link.currencyMismatch === null);

  const preview = await mapping.previewSync(orgId, seed.orgId);
  check("preview found every employee", preview.employees.length === seed.employeeCount,
    `${preview.employees.length} of ${seed.employeeCount}`);
  check("departments proposed for creation", preview.departments.length === 2,
    preview.departments.map((d) => `${d.hrmsDepartmentName}:${d.state}`).join(", "));
  check("salesperson matched to a finance login by email",
    preview.employees.some((e) => e.employeeCode === "E2E001" && e.state === "proposed"));
  check("unbanked employee flagged before payroll",
    preview.employees.some((e) => e.employeeCode === "E2E003" && !e.hasBankDetails));

  const decisions = [
    ...preview.departments.map((d) => ({ kind: "department" as const, hrmsId: d.hrmsDepartmentId, action: "create" as const })),
    ...preview.employees.map((e) => ({
      kind: "employee" as const, hrmsId: e.hrmsEmployeeId,
      action: (e.state === "proposed" ? "link" : "create") as "link" | "create",
      targetUserId: e.state === "proposed" ? (e.userId ?? undefined) : undefined,
    })),
  ];
  const applied = await mapping.applySync(orgId, seed.orgId, decisions, actor);
  check("sync applied with no errors", applied.errors.length === 0, JSON.stringify(applied.errors));
  check("three employees imported", applied.employeesCreated + applied.employeesLinked === 3,
    `${applied.employeesCreated} created, ${applied.employeesLinked} linked`);

  const mapped = await Employee.countDocuments({ organizationId: org._id });
  check("employees persisted in finance", mapped === 3, `${mapped} rows`);
  // Every mapped employee gets one, because an invoice's salesperson and a
  // commission structure both reference a User — without a login they could not
  // be picked on either.
  const withLogin = await Employee.countDocuments({ organizationId: org._id, userId: { $ne: null } });
  check("every mapped employee is a salesperson", withLogin === 3, `${withLogin} of 3 have a login`);

  const provisioned = await User.findOne({ email: "e2e002@e2e.local" }).lean();
  check("a provisioned login exists for somebody who had none", Boolean(provisioned), provisioned?.email);
  check(
    "provisioned logins carry no permissions",
    Boolean(provisioned) &&
      (await Role.findById(provisioned!.memberships[0]!.roleId).lean())?.permissions.length === 0,
  );

  // ── Commission owed ────────────────────────────────────────────────────
  step("3. Commission the salesperson has earned");
  const structure = await CommissionStructure.create({
    organizationId: org._id, salespersonId: salesLogin._id, salespersonName: "Aisha Rahman",
    type: "percentage", percentage: 5, basis: "invoice_raised", effectiveFrom: new Date("2024-01-01"),
    createdById: admin._id,
  });
  for (const [i, amount] of [40_000_00, 60_000_00].entries()) {
    await CommissionRecord.create({
      organizationId: org._id, structureId: structure._id, salespersonId: salesLogin._id,
      salespersonName: "Aisha Rahman", invoiceId: new Types.ObjectId(), invoiceNumber: `INV-E2E-${i + 1}`,
      invoiceTotalMinor: amount, commissionMinor: Math.round(amount * 0.05),
      basis: "invoice_raised", status: "earned",
    });
  }
  check("two commissions earned and unpaid", (await CommissionRecord.countDocuments({ status: "earned" })) === 2,
    formatMinor(5_000_00, "AED"));

  // ── Import ─────────────────────────────────────────────────────────────
  step("4. Import the submitted month (phase 2)");
  const available = await payroll.listAvailable(orgId);
  check("HRMS is offering the month", available.some((b) => b.period === seed.month && !b.imported));

  const importPreview = await payroll.previewImport(orgId, seed.orgId, seed.month);
  check("import preflight passes", importPreview.canImport, importPreview.blockers.join(" "));
  check("net matches what HR submitted", importPreview.totals.netMinor === Math.round(seed.netTotal * 100),
    `${formatMinor(importPreview.totals.netMinor, "AED")} vs HR ${seed.netTotal}`);
  check("unbanked person warned about", importPreview.unpayable.length === 1,
    importPreview.unpayable.map((u) => u.name).join(", "));

  // Marcus has left (inactive here) by the time the month comes over: he must start held (2026-10-30).
  await Employee.updateOne({ organizationId: org._id, employeeCode: "E2E002" }, { $set: { status: "inactive" } });
  const imported = await payroll.importRun(orgId, seed.orgId, seed.month, actor);
  check("run created", Boolean(imported.runNumber), imported.runNumber);
  check("import raised no sync warning", imported.warnings.filter((w) => w.includes("could not be told")).length === 0);

  const claimed = await hrmsClient.payrollBatch(seed.orgId, seed.month);
  check("HRMS now shows the month as in_finance", claimed.status === "in_finance", claimed.status);

  const runId = imported.id;
  let run = await payroll.getRun(orgId, runId);
  const leaver = run.lines.find((l) => l.employeeCode === "E2E002")!;
  check("somebody who has left imported on hold, and why", leaver.status === "on_hold" && leaver.holdReason === payroll.LEFT_HOLD_REASON, leaver.holdReason);
  check("…and marked as left; nobody else is", leaver.left && run.lines.filter((l) => l.left).length === 1);
  const refused = async (p: Promise<unknown>, re: RegExp) => { try { await p; return false; } catch (e) { return re.test((e as Error).message); } };
  const e2e003 = run.lines.find((l) => l.employeeCode === "E2E003")!;
  // No bank details in HRMS is no longer a hold (2026-11-05: "if the person has no bank we can also send his money").
  check("somebody with no bank details: imported to be paid, not held — marked as having none",
    e2e003.status === "pending" && e2e003.payable === false && e2e003.holdReason === "", `${e2e003.status} ${e2e003.holdReason}`);
  const heldNadia = await payments.setLineHold(orgId, runId, e2e003.id, { hold: true, reason: "Waiting for her bank details" }, actor);
  check("…accounts can still hold her by hand", heldNadia.status === "on_hold" && /^Waiting for her bank details/.test(heldNadia.holdReason), heldNadia.holdReason);
  check("a held person cannot be held again", await refused(payments.setLineHold(orgId, runId, leaver.id, { hold: true }, actor), /only somebody not paid yet/));
  const released = await payments.setLineHold(orgId, runId, leaver.id, { hold: false }, actor);
  check("accounts release him: his final salary is owed", released.status === "pending" && released.holdReason === "");
  const aishaLine = run.lines.find((l) => l.employeeCode === "E2E001")!;
  const held = await payments.setLineHold(orgId, runId, aishaLine.id, { hold: true, reason: "Checking her bank" }, actor);
  check("anybody not paid yet can be held, with the reason and by whom", held.status === "on_hold" && /^Checking her bank \(held by /.test(held.holdReason), held.holdReason);
  check("…and released again", (await payments.setLineHold(orgId, runId, aishaLine.id, { hold: false }, actor)).status === "pending");
  await Employee.updateOne({ organizationId: org._id, employeeCode: "E2E002" }, { $set: { status: "active" } });
  run = await payroll.getRun(orgId, runId);
  check("the left mark follows finance now: back on, not left", !run.lines.some((l) => l.left));
  check("one person held", run.totals.heldCount === 1);
  check("held person is the one accounts held",
    run.lines.find((l) => l.status === "on_hold")?.employeeCode === "E2E003");

  // ── Adjustments ────────────────────────────────────────────────────────
  step("5. Commission and adjustments (phase 3)");
  // The sales CRMs' commission through payroll (2026-11-01): a stand-in Root names Aisha's CRM login by her email.
  // It also gives the CRM salary slabs (2026-11-01), as `slabs` says.
  const slabs: { people: unknown[]; failures: unknown[] } = { people: [], failures: [] };
  const rootApi = http.createServer((req, res) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.headers["x-portal-secret"] !== "e2e-root-secret") return send(401, { success: false, message: "Invalid service credential" });
    if ((req.url ?? "").startsWith("/api/v1/service/finance/slab-pay")) return send(200, { success: true, data: { month: seed.month, ...slabs } });
    if (!(req.url ?? "").startsWith("/api/v1/service/crm-commission")) return send(404, { success: false, message: "Route not found" });
    send(200, { success: true, data: { crms: [{ code: "delta", name: "Sales CRM", currency: "AED", error: null, total: 0, pending: { progress: 0, waiting: 0 }, people: [
      { userId: "crm-aisha", name: "Aisha", email: "E2E001@e2e.local", roles: ["sales"], amount: 230, sales: 1, lines: [] },
      { userId: "crm-ghost", name: "Ghost", email: "ghost@e2e.local", roles: ["sales"], amount: 100, sales: 1, lines: [] },
    ] }] } });
  });
  await new Promise<void>((ok) => rootApi.listen(Number(process.env.E2E_ROOT_PORT), "127.0.0.1", ok));
  const payout = (userId: string, name: string, month: string, amountMinor: number, state: "approved" | "paid") => ({
    key: `delta:${month}:${userId}`, organizationId: org._id, crm: "delta", crmName: "Sales CRM", month, userId, personName: name, currency: "AED",
    amountMinor, state, approvedById: new Types.ObjectId(actor.userId), approvedByName: "Mona Manager", approvedAt: new Date(),
  });
  const prev = `${Number(seed.month.slice(0, 4)) - (seed.month.slice(5) === "01" ? 1 : 0)}-${seed.month.slice(5) === "01" ? "12" : String(Number(seed.month.slice(5)) - 1).padStart(2, "0")}`;
  await CrmCommissionPayout.insertMany([
    payout("crm-aisha", "Aisha", seed.month, 230_00, "approved"),
    payout("crm-ghost", "Ghost", seed.month, 100_00, "approved"),
    payout("crm-aisha", "Aisha", prev, 150_00, "paid"),
    payout("crm-aisha", "Aisha", "2099-01", 999_00, "approved"),
    // The part of her month earned in rupees (2026-11-13): its own payout, in INR — her payslip is in AED.
    { ...payout("crm-aisha", "Aisha", seed.month, 2_500_00, "approved"), key: `delta:${seed.month}:crm-aisha:INR`, currency: "INR", part: "inr" },
  ]);
  const pulled = await adjustments.pullCommissions(orgId, runId, actor);
  check("commission pulled onto the run: hers, and her approved CRM commission", pulled.pulled === 2, pulled.message);
  check("…the approved CRM commission of somebody not on this run said, not added", /Ghost \(Sales CRM/.test(pulled.message), pulled.message);
  check("…her rupee part is not put on an AED payslip: said, left to be paid by receipt", /Aisha \(Sales CRM, [^)]*the part in rupees\)/.test(pulled.message)
    && (await CrmCommissionPayout.findOne({ key: `delta:${seed.month}:crm-aisha:INR` }).lean())?.payrollRunId == null, pulled.message);
  await CrmCommissionPayout.deleteOne({ key: `delta:${seed.month}:crm-aisha:INR` });

  run = await payroll.getRun(orgId, runId);
  const aisha = run.lines.find((l) => l.employeeCode === "E2E001")!;
  check("commission raised her payable by exactly the commission — 5,000 and the CRM's 230",
    aisha.adjustmentsMinor === 5_230_00, formatMinor(aisha.adjustmentsMinor, "AED"));
  const crmAdj = run.adjustments.find((a) => a.source === "crm_commission");
  check("…the CRM's as its own addition, named for the CRM and month", !!crmAdj && /^Sales commission \(CRM\) — Sales CRM, /.test(crmAdj.label) && crmAdj.amountMinor === 230_00, crmAdj?.label);
  let mine = await CrmCommissionPayout.findOne({ key: `delta:${seed.month}:crm-aisha` }).lean();
  check("…the CRM commission is now on this run, still approved", mine?.state === "approved" && mine.payrollRunNumber === run.runNumber);
  check("…the paid month, the month to come and Ghost's left as they were", (await CrmCommissionPayout.countDocuments({ payrollRunId: { $ne: null } })) === 1);
  const refusedHere = async (p: Promise<unknown>, re: RegExp) => { try { await p; return false; } catch (e) { return re.test((e as Error).message); } };
  check("on a run, the CRM commission page won't pay it, nor take the approval back",
    await refusedHere(crmCommission.payCrmCommission(orgId, actor.userId, { crm: "delta", month: seed.month, userId: "crm-aisha", paidOn: "2026-01-01", paymentMethod: "bank_transfer", receipt: { key: `expenses/${orgId}/uploads/x.pdf`, name: "x.pdf", url: "https://x/x.pdf", size: 1, mimeType: "application/pdf" } } as never), /payroll/)
    && await refusedHere(crmCommission.revokeCrmCommission(orgId, actor.userId, true, { crm: "delta", month: seed.month, userId: "crm-aisha" }), /payroll/));
  await adjustments.removeAdjustment(orgId, runId, crmAdj!.externalId);
  mine = await CrmCommissionPayout.findOne({ key: `delta:${seed.month}:crm-aisha` }).lean();
  check("taken off the run: the CRM commission is free again", mine?.state === "approved" && !mine.payrollRunId, String(mine?.payrollRunNumber));
  const again = await adjustments.pullCommissions(orgId, runId, actor);
  check("…and pulled again: only it", again.pulled === 1, again.message);
  // The mentors' meeting commission through payroll (2026-12-07): its own button. A mentor's payout is keyed by their
  // email; Pull earned commission leaves it, somebody not on the run is named, Undo frees it for the page again.
  {
    const mentorPayout = (email: string, name: string, month: string, amountMinor: number) => ({
      ...payout(email, name, month, amountMinor, "approved"), key: `mentors:${month}:${email}`, crm: "mentors", crmName: "Mentors",
    });
    await CrmCommissionPayout.insertMany([
      mentorPayout("e2e001@e2e.local", "Aisha", seed.month, 85_00),
      mentorPayout("ghost@e2e.local", "Ghost Mentor", seed.month, 45_00),
      mentorPayout("e2e001@e2e.local", "Aisha", "2099-01", 999_00),
    ]);
    const before = await payroll.getRun(orgId, runId);
    const left = await adjustments.pullCommissions(orgId, runId, actor);
    check("Pull earned commission leaves the mentors' meeting commission to its own button", left.pulled === 0
      && !(await payroll.getRun(orgId, runId)).adjustments.some((x) => x.source === "mentor_commission"), left.message);
    const got = await adjustments.pullMentorCommission(orgId, runId, actor);
    const after = await payroll.getRun(orgId, runId);
    const item = after.adjustments.find((x) => x.source === "mentor_commission");
    check("Pull mentor meeting commission: AED 85 on her line, named for the month; the month to come left", got.pulled === 1
      && item?.amountMinor === 85_00 && /^Mentor meeting commission — /.test(item.label) && after.totals.payableMinor === before.totals.payableMinor + 85_00,
      `${got.message} | ${item?.label}`);
    check("…a mentor not on this run is named, not added", /Ghost Mentor/.test(got.message), got.message);
    const held = await CrmCommissionPayout.findOne({ key: `mentors:${seed.month}:e2e001@e2e.local` }).lean();
    check("…on this run, still approved; the others on no run", held?.state === "approved" && held.payrollRunNumber === after.runNumber
      && (await CrmCommissionPayout.countDocuments({ crm: "mentors", payrollRunId: { $ne: null } })) === 1);
    check("…pulled again: nothing more", (await adjustments.pullMentorCommission(orgId, runId, actor)).pulled === 0);
    const undone = await adjustments.undoPull(orgId, runId, "mentor_commission");
    const back = await payroll.getRun(orgId, runId);
    const freed = await CrmCommissionPayout.findOne({ key: `mentors:${seed.month}:e2e001@e2e.local` }).lean();
    check("Undo mentor meeting commission: off the run, approved and on no run again, the rest untouched", undone.removed === 1
      && !back.adjustments.some((x) => x.source === "mentor_commission") && freed?.state === "approved" && !freed.payrollRunId
      && back.totals.payableMinor === before.totals.payableMinor && back.adjustments.length === before.adjustments.length, undone.message);
    await CrmCommissionPayout.deleteMany({ crm: "mentors" });
  }
  // The CS Portal's commission through payroll (2026-11-03): a CS period approved on the CS commission page, found by
  // the CS's CS Portal email; one a later month ends isn't this run's.
  await CsCommissionPayout.insertMany([
    { key: `bonus:${seed.month}:cs-aisha`, organizationId: org._id, kind: "bonus", period: seed.month, lastMonth: seed.month, recipientId: "cs-aisha", personName: "Aisha",
      email: "e2e001@e2e.local", location: "dubai", currency: "AED", amountMinor: 367_00, amountUsd: 100, creditIds: ["c1"], state: "approved",
      approvedById: new Types.ObjectId(actor.userId), approvedByName: "Mona Manager", approvedAt: new Date() },
    { key: "deposit:2099-Q1:cs-aisha", organizationId: org._id, kind: "deposit", period: "2099-Q1", lastMonth: "2099-03", recipientId: "cs-aisha", personName: "Aisha",
      email: "e2e001@e2e.local", location: "dubai", currency: "AED", amountMinor: 999_00, amountUsd: 272.21, creditIds: ["c9"], state: "approved",
      approvedById: new Types.ObjectId(actor.userId), approvedByName: "Mona Manager", approvedAt: new Date() },
  ]);
  // Its own button since 2026-11-06: Pull commission leaves it, Pull CS commission takes it.
  const notCs = await adjustments.pullCommissions(orgId, runId, actor);
  check("Pull commission leaves CS commission to its own button", notCs.pulled === 0 && !(await payroll.getRun(orgId, runId)).adjustments.some((a) => a.source === "cs_commission"), notCs.message);
  const csPulled = await adjustments.pullCsCommission(orgId, runId, actor);
  const csAdj = (await payroll.getRun(orgId, runId)).adjustments.find((a) => a.source === "cs_commission");
  check("Pull CS commission: AED 367 for her bonus month, named for it; the quarter to come left", csPulled.pulled === 1
    && csAdj?.amountMinor === 367_00 && /^CS commission — Bonus, /.test(csAdj.label), `${csPulled.message} | ${csAdj?.label}`);
  check("…pulled again: nothing more", (await adjustments.pullCsCommission(orgId, runId, actor)).pulled === 0);
  // Her rupee part (2026-12-04): its own payout in INR — never on an AED payslip, and said so; left for Bangalore's books.
  await CsCommissionPayout.create({ key: `bonus:${seed.month}:cs-aisha:inr`, part: "inr", organizationId: org._id, kind: "bonus", period: seed.month, lastMonth: seed.month,
    recipientId: "cs-aisha", personName: "Aisha", email: "e2e001@e2e.local", location: "dubai", currency: "INR", amountMinor: 2_000_00, amountUsd: 20, creditIds: ["c1"],
    state: "approved", approvedById: new Types.ObjectId(actor.userId), approvedByName: "Mona Manager", approvedAt: new Date() });
  const rupeePull = await adjustments.pullCsCommission(orgId, runId, actor);
  const rupeePart = await CsCommissionPayout.findOne({ key: `bonus:${seed.month}:cs-aisha:inr` }).lean();
  check("a rupee part is not put on an AED payslip: named as left out, still on no run", rupeePull.pulled === 0 && /Aisha \(Bonus, .*, rupee part\)/.test(rupeePull.message)
    && !rupeePart?.payrollRunId && !(await payroll.getRun(orgId, runId)).adjustments.some((x) => x.amountMinor === 2_000_00), rupeePull.message);
  await CsCommissionPayout.deleteOne({ key: `bonus:${seed.month}:cs-aisha:inr` });
  const csMine = await CsCommissionPayout.findOne({ key: `bonus:${seed.month}:cs-aisha` }).lean();
  check("…on this run, still approved", csMine?.state === "approved" && csMine.payrollRunNumber === (await payroll.getRun(orgId, runId)).runNumber
    && !(await CsCommissionPayout.findOne({ key: "deposit:2099-Q1:cs-aisha" }).lean())?.payrollRunId);
  // Undo a pull (2026-12-04): everything that pull put on the run comes off — the payslip, the run, the claim — and
  // pulling again brings back exactly what was there.
  {
    const before = await payroll.getRun(orgId, runId);
    const sig = (r: typeof before) => r.adjustments.filter((x) => x.source !== "manual").map((x) => `${x.source}:${x.lineId}:${x.amountMinor}`).sort().join("|");
    const commissionLines = before.adjustments.filter((x) => x.source === "commission" || x.source === "crm_commission").length;
    const undoCs = await adjustments.undoPull(orgId, runId, "cs_commission");
    const afterCs = await payroll.getRun(orgId, runId);
    const csFreed = await CsCommissionPayout.findOne({ key: `bonus:${seed.month}:cs-aisha` }).lean();
    check("Undo CS commission: its one line off the run, the payout approved and on no run again", undoCs.removed === 1
      && !afterCs.adjustments.some((x) => x.source === "cs_commission") && csFreed?.state === "approved" && !csFreed.payrollRunId
      && afterCs.totals.payableMinor === before.totals.payableMinor - 367_00, undoCs.message);
    check("…the earned commission left alone", afterCs.adjustments.filter((x) => x.source === "commission" || x.source === "crm_commission").length === commissionLines);
    check("…undone again: nothing to take off", (await adjustments.undoPull(orgId, runId, "cs_commission")).removed === 0);
    const undoCommission = await adjustments.undoPull(orgId, runId, "commission");
    const afterBoth = await payroll.getRun(orgId, runId);
    check("Undo earned commission: every commission line off, finance's and the CRMs'", commissionLines > 0 && undoCommission.removed === commissionLines
      && !afterBoth.adjustments.some((x) => x.source === "commission" || x.source === "crm_commission"), undoCommission.message);
    check("…nothing of it left claimed for this run", (await CommissionRecord.countDocuments({ payrollRunId: before.id })) === 0
      && (await CrmCommissionPayout.countDocuments({ payrollRunId: before.id })) === 0);
    await adjustments.pullCommissions(orgId, runId, actor);
    await adjustments.pullCsCommission(orgId, runId, actor);
    const back = await payroll.getRun(orgId, runId);
    check("…pulled again: the run is as it was", sig(back) === sig(before) && back.totals.payableMinor === before.totals.payableMinor, `${sig(back)} vs ${sig(before)}`);
  }

  // ── Refresh from HRMS (2026-12-04) ─────────────────────────────────────
  // A payslip changed in HRMS after the import kept its old lines here while its net pay moved: 4,000 of earnings, no
  // deduction, 3,900 payable. Here one person's lines are put a step behind by hand — a deduction dropped — and the
  // refresh brings them back; accounts' own items, on the HRMS payslip too, are not listed a second time.
  {
    const before = await payroll.getRun(orgId, runId);
    const adds = (r: typeof before, up: boolean) => (l: (typeof before.lines)[number]) =>
      l.grossMinor - l.deductionsMinor === l.netFromHrmsMinor
      && (!up || !r.adjustments.some((a) => a.lineId === l.id && a.kind === "addition" && l.earnings.some((e) => e.label === a.label)));
    check("every payslip's lines add up to its net pay from HRMS", before.lines.every(adds(before, false)),
      before.lines.filter((l) => !adds(before, false)(l)).map((l) => l.name).join(", "));
    const victim = before.lines.find((l) => l.deductions.length > 0 && before.adjustments.some((a) => a.lineId === l.id))
      ?? before.lines.find((l) => l.deductions.length > 0)!;
    await PayrollRun.updateOne({ _id: before.id, "lines._id": victim.id }, { $set: { "lines.$.deductions": [], "lines.$.deductionsMinor": 0 } });
    const stale = (await payroll.getRun(orgId, runId)).lines.find((l) => l.id === victim.id)!;
    check("a payslip a step behind: no deduction listed, the pay less than the earnings", stale.deductions.length === 0 && stale.grossMinor !== stale.netFromHrmsMinor);
    const refreshed = await adjustments.refreshLinesFromHrms(orgId, runId, actor);
    const after = await payroll.getRun(orgId, runId);
    const fixed = after.lines.find((l) => l.id === victim.id)!;
    check("Refresh from HRMS: that payslip's deductions are back", refreshed.changed === 1 && fixed.deductions.length === victim.deductions.length
      && fixed.deductionsMinor === victim.deductionsMinor, refreshed.message);
    check("…every payslip adds up, accounts' own additions not listed twice", after.lines.every(adds(after, true)),
      after.lines.filter((l) => !adds(after, true)(l)).map((l) => l.name).join(", "));
    check("…HRMS's net pay is the run's for everybody", refreshed.netDiffers.length === 0, refreshed.netDiffers.join(", "));
    check("…nobody's pay moved", after.totals.payableMinor === before.totals.payableMinor
      && after.lines.every((l) => l.payableMinor === before.lines.find((b) => b.id === l.id)!.payableMinor));
    check("…refreshed again: nothing to change", (await adjustments.refreshLinesFromHrms(orgId, runId, actor)).changed === 0);
  }
  // The CRM salary slabs (2026-11-01): Aisha's contract is 12,000; HR sent a whole month, no days off.
  const onSlab = (salary: number, more: object[] = []) => [
    { crm: "delta", crmName: "Sales CRM", userId: "crm-aisha", name: "Aisha", email: "E2E001@e2e.local", role: "sales", level: "A", salary, currency: "AED", percent: 100, earned: 230, payable: 230 },
    ...more,
  ];
  const slabItems = async () => (await payroll.getRun(orgId, runId)).adjustments.filter((a) => a.source === "crm_slab");
  const aishaEarnings = async () => (await hrmsClient.payrollBatch(seed.orgId, seed.month)).lines.find((l) => l.employeeCode === "E2E001")!;
  slabs.people = onSlab(15_000, [
    { crm: "delta", crmName: "Sales CRM", userId: "crm-nadia", name: "Nadia", email: "e2e003@e2e.local", role: "sales", level: "Base", salary: 50_000, currency: "INR", percent: 0, earned: 0, payable: 0 },
    { crm: "draw", crmName: "Draw", userId: "crm-ghost", name: "Ghost", email: "ghost@e2e.local", role: "sales", level: "Base", salary: 2_000, currency: "AED", percent: 0, earned: 0, payable: 0 },
  ]);
  const hrSalary = (await aishaEarnings()).salary;
  check("HRMS sends Aisha's salary: 12,000 a month, 12,000 on this payslip", hrSalary?.monthly === 12_000 && hrSalary.paid === 12_000, JSON.stringify(hrSalary));
  let slabbed = await adjustments.pullSlabSalaries(orgId, runId, actor);
  let items = await slabItems();
  check("salary slabs pulled: Aisha on A, 15,000 — 3,000 added; Nadia's slab in another currency said, not added; Ghost isn't here",
    slabbed.pulled === 1 && items.length === 1 && items[0]!.kind === "addition" && items[0]!.amountMinor === 3_000_00 && /Nadia Okafor \(paid in AED, Sales CRM's slab is INR\)/.test(slabbed.message), slabbed.message);
  check("…named for the CRM, level and slab, the working in its notes", items[0]!.label === "Salary slab — Sales CRM A, AED 15,000.00" && /Contract AED 12,000\.00, this payslip AED 12,000\.00 → AED 15,000\.00/.test(items[0]!.notes), `${items[0]!.label} | ${items[0]!.notes}`);
  let slip = await aishaEarnings();
  check("…on the HRMS payslip as an earning; HRMS still counts 12,000 of it as salary", slip.earnings.some((e) => e.label === items[0]!.label && e.amount === 3_000) && slip.salary?.paid === 12_000);
  slabbed = await adjustments.pullSlabSalaries(orgId, runId, actor);
  check("pulled again, nothing moved: left as it was", slabbed.pulled === 0 && (await slabItems()).length === 1 && /1 as they were/.test(slabbed.message), slabbed.message);

  // A manual item after it, so replacing the slab item can't reuse a counter still in use (HRMS would overwrite it).
  await adjustments.addAdjustments(orgId, runId, [{ lineId: aisha.id, kind: "addition", label: "Phone allowance", amountMinor: 100_00 }], actor);
  slabs.people = onSlab(10_000);
  slabbed = await adjustments.pullSlabSalaries(orgId, runId, actor);
  items = await slabItems();
  check("the slab moved down to 10,000: the 3,000 taken off, 2,000 deducted in its place", items.length === 1 && items[0]!.kind === "deduction" && items[0]!.amountMinor === 2_000_00 && /1 earlier item taken off/.test(slabbed.message), slabbed.message);
  slip = await aishaEarnings();
  check("…HRMS has the deduction, not the old addition; the phone allowance and both commissions still there",
    slip.deductions.some((d) => d.label === items[0]!.label && d.amount === 2_000) && !slip.earnings.some((e) => e.label.startsWith("Salary slab"))
    && slip.earnings.some((e) => e.label === "Phone allowance") && slip.earnings.filter((e) => e.label.startsWith("Sales commission")).length === 2,
    JSON.stringify({ e: slip.earnings.map((e) => e.label), d: slip.deductions.map((d) => d.label) }));
  const ids = (await payroll.getRun(orgId, runId)).adjustments.map((a) => a.externalId);
  check("…every item's id its own", new Set(ids).size === ids.length, ids.join(", "));
  slabs.people = []; slabs.failures = [{ crm: "delta", error: "Its database can't be reached" }];
  slabbed = await adjustments.pullSlabSalaries(orgId, runId, actor);
  check("Root couldn't read the Sales CRM: Aisha's slab item stays, and it says so", (await slabItems()).length === 1 && /Root couldn't read delta/.test(slabbed.message), slabbed.message);
  slabs.failures = [];
  slabbed = await adjustments.pullSlabSalaries(orgId, runId, actor);
  slip = await aishaEarnings();
  check("Aisha no longer on a slab: her item taken off, here and on the payslip", (await slabItems()).length === 0 && !slip.deductions.some((d) => d.label.startsWith("Salary slab")), slabbed.message);
  slabs.people = onSlab(15_000);
  await adjustments.pullSlabSalaries(orgId, runId, actor);
  check("back on 15,000 for the rest of the month: +3,000", (await slabItems())[0]?.amountMinor === 3_000_00);

  // ── A salary slab worked out on a payslip HR changed afterwards (2026-12-04) ──
  // HR changes Aisha's salary in the scratch HRMS, and her payslip with it. (Until 2026-12-07 HRMS rebuilt a payslip
  // whenever accounts put something on it, so changing the salary alone was enough; now a handed-over payslip only
  // changes when HR changes it — see "frozen" below.)
  const hrmsDb = process.env.E2E_HRMS_DB ?? "";
  if (!/127\.0\.0\.1|localhost/.test(hrmsDb) || !/e2e/i.test(hrmsDb)) throw new Error(`E2E_HRMS_DB must be the scratch HRMS database, got "${hrmsDb}"`);
  const hrConn = await mongoose.createConnection(hrmsDb).asPromise();
  const hrSetsSalary = async (salary: number) => {
    const emp = await hrConn.collection("employees").findOneAndUpdate({ employeeCode: "E2E001" }, { $set: { salary } });
    if (!emp) throw new Error("Aisha isn't in the scratch HRMS");
    const slip = await hrConn.collection("payslips").findOne({ employee: emp._id, month: seed.month });
    if (!slip) throw new Error("Aisha has no payslip in the scratch HRMS");
    const earnings = (slip.earnings as Array<{ label: string; amount: number }>).map((e) => (e.label === "Basic" ? { ...e, amount: salary } : e));
    const grossPay = earnings.reduce((t, e) => t + e.amount, 0);
    await hrConn.collection("payslips").updateOne({ _id: slip._id }, { $set: { earnings, grossPay, netPay: grossPay - (slip.totalDeductions ?? 0) } });
  };
  // The slab items as stored, with the figures they were worked out from.
  const rawSlab = async () => ((await PayrollRun.findById(runId).lean())!.adjustments as any[]).filter((a) => a.source === "crm_slab");
  const slabEarnings = (l: { earnings: Array<{ label: string; amount: number }> }) => l.earnings.filter((e) => e.label.startsWith("Salary slab")).map((e) => e.amount).join(",");
  const aishaPayable = async () => (await payroll.getRun(orgId, runId)).lines.find((l) => l.id === aisha.id)!.payableMinor;
  // Something on her payslip and off again: the run learns the payslip's pay as HRMS has it now.
  const nudge = async () => {
    await adjustments.addAdjustments(orgId, runId, [{ lineId: aisha.id, kind: "addition", label: "E2E nudge", amountMinor: 1_00 }], actor);
    const n = (await payroll.getRun(orgId, runId)).adjustments.find((a) => a.label === "E2E nudge")!;
    await adjustments.removeAdjustment(orgId, runId, n.externalId);
  };
  // ── A handed-over payslip is frozen (2026-12-07) ──────────────────────
  // Accounts adding something used to make HRMS work the whole payslip out again: a deduction HR typed was dropped,
  // loss of pay and the salary moved. Now only accounts' own line moves.
  {
    const emp = (await hrConn.collection("employees").findOne({ employeeCode: "E2E001" }))!;
    const typed = { label: "Typed by HR", amount: 100 };
    await hrConn.collection("payslips").updateOne({ employee: emp._id, month: seed.month }, { $push: { deductions: typed } as never, $inc: { totalDeductions: 100, netPay: -100 } });
    // The contract changes in HRMS, the payslip does not: a rebuild would show.
    await hrConn.collection("employees").updateOne({ _id: emp._id }, { $set: { salary: 9_000 } });
    const basic = (l: { earnings: Array<{ label: string; amount: number }> }) => l.earnings.find((e) => e.label === "Basic")?.amount;
    const was = await aishaEarnings();
    await adjustments.addAdjustments(orgId, runId, [{ lineId: aisha.id, kind: "addition", label: "E2E frozen", amountMinor: 50_00 }], actor);
    const plus = await aishaEarnings();
    check("frozen: accounts add 50 — the payslip's pay rises by exactly 50",
      Math.round((plus.netPay - was.netPay) * 100) === 50_00, `${was.netPay} → ${plus.netPay}`);
    check("…the deduction HR typed is still on it, the Basic as HR handed it over, every other line as it was",
      plus.deductions.some((d) => d.label === "Typed by HR" && d.amount === 100) && basic(plus) === basic(was) && basic(plus) === 12_000
      && plus.earnings.length === was.earnings.length + 1 && plus.deductions.length === was.deductions.length,
      JSON.stringify({ basic: basic(plus), e: plus.earnings.map((e) => e.label), d: plus.deductions.map((d) => `${d.label} ${d.amount}`) }));
    check("…the run's payable is HRMS's pay", Math.round(plus.netPay * 100) === (await aishaPayable()), `${plus.netPay} vs ${(await aishaPayable()) / 100}`);
    const item = (await payroll.getRun(orgId, runId)).adjustments.find((a) => a.label === "E2E frozen")!;
    await adjustments.removeAdjustment(orgId, runId, item.externalId);
    const minus = await aishaEarnings();
    check("frozen: taken off again — the pay as before, the typed deduction still there, the lines as they were",
      Math.round(minus.netPay * 100) === Math.round(was.netPay * 100) && minus.deductions.some((d) => d.label === "Typed by HR")
      && minus.earnings.map((e) => `${e.label} ${e.amount}`).join() === was.earnings.map((e) => `${e.label} ${e.amount}`).join()
      && minus.deductions.map((d) => `${d.label} ${d.amount}`).join() === was.deductions.map((d) => `${d.label} ${d.amount}`).join(),
      JSON.stringify({ net: minus.netPay, d: minus.deductions.map((d) => `${d.label} ${d.amount}`) }));
    // Back as it was for the rest of the run.
    await hrConn.collection("payslips").updateOne({ employee: emp._id, month: seed.month }, { $pull: { deductions: { label: "Typed by HR" } } as never, $inc: { totalDeductions: -100, netPay: 100 } });
    await hrConn.collection("employees").updateOne({ _id: emp._id }, { $set: { salary: 12_000 } });
    await nudge();
  }
  {
    const stored = (await rawSlab())[0];
    check("the slab item keeps what it was worked out from: contract 12,000, payslip 12,000, slab 15,000",
      stored?.slabBasis?.monthlyMinor === 12_000_00 && stored.slabBasis.paidMinor === 12_000_00 && stored.slabBasis.slabMinor === 15_000_00, JSON.stringify(stored?.slabBasis));
    // An item from before the figures were kept: read back from its words.
    await PayrollRun.updateOne({ _id: runId }, { $unset: { "adjustments.$[a].slabBasis": "" } }, { arrayFilters: [{ "a.source": "crm_slab" }] });
    const quiet = await adjustments.refreshLinesFromHrms(orgId, runId, actor);
    check("…an older item with no figures kept: read from its words, nothing out of step", (await rawSlab())[0]?.slabBasis == null && quiet.slabsOutOfStep === 0 && quiet.slabsRedone === 0, quiet.message);

    await hrSetsSalary(10_000);
    await nudge();
    let r = await payroll.getRun(orgId, runId);
    const c = r.slabChecks.find((x) => x.lineId === aisha.id);
    check("HR made Aisha's salary 10,000, her payslip rebuilt: her slab named out of step — should be +5,000, 2,000 more",
      r.slabChecks.length === 1 && c?.paidThenMinor === 12_000_00 && c.paidNowMinor === 10_000_00 && c.monthlyMinor === 10_000_00
      && c.onRunMinor === 3_000_00 && c.shouldBeMinor === 5_000_00 && c.gapMinor === 2_000_00 && c.heldMinor === 0, JSON.stringify(c));
    const redo = await adjustments.refreshLinesFromHrms(orgId, runId, actor);
    r = await payroll.getRun(orgId, runId);
    let raw = await rawSlab();
    let slipNow = await aishaEarnings();
    check("Refresh from HRMS before approval: her slab worked out again — one item, +5,000, on the 10,000 payslip",
      redo.slabsRedone === 1 && raw.length === 1 && raw[0].kind === "addition" && raw[0].amountMinor === 5_000_00 && raw[0].label === "Salary slab — Sales CRM A, AED 15,000.00"
      && raw[0].slabBasis?.paidMinor === 10_000_00 && /worked out again/.test(raw[0].notes), `${redo.message} | ${raw.map((a) => `${a.kind} ${a.amountMinor}`).join(", ")}`);
    check("…HRMS's payslip has the 5,000, not the 3,000; nothing out of step; HRMS's net is the run's",
      slabEarnings(slipNow) === "5000" && r.slabChecks.length === 0 && Math.round(slipNow.netPay * 100) === r.lines.find((l) => l.id === aisha.id)!.payableMinor,
      `${slabEarnings(slipNow)} | ${slipNow.netPay} vs ${r.lines.find((l) => l.id === aisha.id)!.payableMinor / 100}`);
    // Back as it was, for the rest of the run.
    await hrSetsSalary(12_000);
    await nudge();
    check("…HR put it back to 12,000: out of step again, 2,000 too much", (await payroll.getRun(orgId, runId)).slabChecks[0]?.gapMinor === -2_000_00);
    const back = await adjustments.refreshLinesFromHrms(orgId, runId, actor);
    r = await payroll.getRun(orgId, runId);
    raw = await rawSlab();
    slipNow = await aishaEarnings();
    check("…refreshed: +3,000 again, here and in HRMS, nothing out of step",
      back.slabsRedone === 1 && raw.length === 1 && raw[0].amountMinor === 3_000_00 && slabEarnings(slipNow) === "3000" && r.slabChecks.length === 0
      && Math.round(slipNow.netPay * 100) === r.lines.find((l) => l.id === aisha.id)!.payableMinor, back.message);
  }

  run = await payroll.getRun(orgId, runId);
  check("commission written back to the payslip in HRMS",
    run.adjustments.every((a) => a.syncedAt !== null));

  const hrmsAfterCommission = await hrmsClient.payrollBatch(seed.orgId, seed.month);
  const aishaSlip = hrmsAfterCommission.lines.find((l) => l.employeeCode === "E2E001")!;
  check("HRMS payslip shows the commission as an earning",
    aishaSlip.earnings.some((e) => e.label.startsWith("Sales commission")),
    aishaSlip.earnings.map((e) => e.label).join(", "));
  const aishaNow = run.lines.find((l) => l.employeeCode === "E2E001")!;
  check("HRMS net rose to match — the commission, her slab and the allowance", Math.round(aishaSlip.netPay * 100) === aishaNow.payableMinor,
    `HRMS ${aishaSlip.netPay} vs finance ${aishaNow.payableMinor / 100}`);

  // A deduction larger than the month can absorb, on top of one already
  // carrying forward. This is the case the whole allocator exists for.
  const marcus = run.lines.find((l) => l.employeeCode === "E2E002")!;
  const deducted = await adjustments.addAdjustments(orgId, runId, [{
    lineId: marcus.id, kind: "deduction", label: "Equipment damage", amountMinor: 3_000_00,
  }], actor);
  check("oversized deduction accepted", deducted.outcomes.length === 1);
  check("system reported what it actually recovered", deducted.notes.length > 0,
    deducted.notes[0] ?? "(no note)");

  run = await payroll.getRun(orgId, runId);
  const marcusAfter = run.lines.find((l) => l.employeeCode === "E2E002")!;
  check("payable never went negative", marcusAfter.payableMinor >= 0,
    formatMinor(marcusAfter.payableMinor, "AED"));

  // ── Approve and pay ────────────────────────────────────────────────────
  step("6. Approve and pay (phase 4)");
  const approved = await payments.approveRun(orgId, runId, actor);
  check("run approved", approved.status === "approved");
  const hrmsApproved = await hrmsClient.payrollBatch(seed.orgId, seed.month);
  check("HRMS agrees the month is approved", hrmsApproved.status === "approved", hrmsApproved.status);

  // Approved by mistake (2026-11-01): one step back — HRMS has it back with accounts — then approved again.
  const undone = await payments.unapproveRun(orgId, runId, "Approved by mistake");
  check("approval undone: back to before it (Additions — it has adjustments)", undone.status === "additions", undone.status);
  const hrmsBack = await hrmsClient.payrollBatch(seed.orgId, seed.month);
  check("…HRMS has the month back with accounts, not with HR", hrmsBack.status === "in_finance", hrmsBack.status);
  let notApproved = "";
  try { await payments.unapproveRun(orgId, runId, "again"); } catch (e) { notApproved = (e as Error).message; }
  check("…undoing it again: refused, it isn't approved", /only an approved run/.test(notApproved), notApproved);
  const reapproved = await payments.approveRun(orgId, runId, actor);
  check("…and approved again, HRMS too", reapproved.status === "approved" && (await hrmsClient.payrollBatch(seed.orgId, seed.month)).status === "approved");

  const paid = await payments.payRun(orgId, runId, {
    bankAccountId: String(bank._id), method: "bank_transfer",
    paidOn: new Date().toISOString().slice(0, 10), reference: "WPS-E2E-001",
  }, actor);
  check("payment recorded", Boolean(paid.paymentId), `${paid.paymentId} ${paid.amountFormatted}`);
  let afterPaid = "";
  try { await payments.unapproveRun(orgId, runId, "too late"); } catch (e) { afterPaid = (e as Error).message; }
  check("undoing the approval once money is paid: refused", /already been paid|only an approved run/.test(afterPaid), afterPaid);
  check("HRMS acknowledged the payment", paid.synced, paid.warning ?? "");
  // One of the three has nothing to transfer: his whole salary went to the
  // advance recovery. Held plus zero-payable leaves exactly one real transfer.
  check("only people actually owed money were paid", paid.paidCount === 1, `${paid.paidCount} paid`);
  check("held person never entered the transfer", paid.heldCount === 1);
  check("commission settled by the payment", paid.commissionsSettled === 2, `${paid.commissionsSettled} records`);
  const crmPaid = await CrmCommissionPayout.findOne({ key: `delta:${seed.month}:crm-aisha` }).lean();
  check("…the CRM commission paid with it: paid through payroll, its run the reference",
    crmPaid?.state === "paid" && crmPaid.paymentMethod === "payroll" && crmPaid.reference === run.runNumber, JSON.stringify({ s: crmPaid?.state, m: crmPaid?.paymentMethod }));
  const csPaid = await CsCommissionPayout.findOne({ key: `bonus:${seed.month}:cs-aisha` }).lean();
  check("…the CS commission too", csPaid?.state === "paid" && csPaid.paymentMethod === "payroll" && csPaid.reference === run.runNumber, JSON.stringify({ s: csPaid?.state }));

  const bankAfter = await BankAccount.findById(bank._id).lean();
  check("bank balance fell by the payment",
    bankAfter!.currentBalanceMinor === 500_000_00 - paid.amountMinor,
    formatMinor(bankAfter!.currentBalanceMinor, "AED"));

  const tx = await BankTransaction.findById(paid.bankTransactionId).lean();
  check("bank transaction is matchable against the run",
    tx?.matches?.[0]?.type === "payroll" && tx.matches[0].referenceNumber === imported.runNumber);

  const expense = await Expense.findOne({ organizationId: org._id }).lean();
  check("payroll posted to the P&L", Boolean(expense) && expense!.status === "approved",
    expense ? `${expense.expenseNumber} ${formatMinor(expense.totalMinor ?? 0, "AED")}` : "no expense");
  // 2026-11-05: posted unpaid and in no account, the expense was marked paid in Expenses and the money left twice.
  const ex = expense as unknown as { _id: unknown; paidOn?: Date; bankAccountId?: unknown; bankTransactionId?: unknown; source?: { kind?: string } };
  check("…paid on the payment's day, in its account, through the payment's own bank line — none of its own",
    !!ex.paidOn && String(ex.bankAccountId) === String(bank._id) && String(ex.bankTransactionId) === String(paid.bankTransactionId) && ex.source?.kind === "payroll"
    && (await BankTransaction.countDocuments({ "matches.type": "expense", "matches.referenceId": String(ex._id) })) === 0,
    JSON.stringify({ paidOn: ex.paidOn, acc: String(ex.bankAccountId), line: String(ex.bankTransactionId), src: ex.source }));
  const expenses = await import("../modules/expense/expense.service");
  const balanceNow = (await BankAccount.findById(bank._id).lean())!.currentBalanceMinor;
  check("…marking it paid in Expenses: refused, it was paid by the payroll payment",
    await refused(expenses.markExpensePaid(orgId, String(ex._id), { paidOn: new Date().toISOString().slice(0, 10), paymentMethod: "bank_transfer" } as never), /paid by payroll .*-P1/));
  check("…marking it unpaid, or voiding it: refused too",
    await refused(expenses.markExpenseUnpaid(orgId, String(ex._id)), /paid by payroll/) && await refused(expenses.voidExpense(orgId, String(ex._id)), /paid by payroll/));
  check("…another amount on it: refused", await refused(expenses.updateExpense(orgId, String(ex._id), { amountMinor: 1 } as never, { all: true } as never), /paid by payroll/));
  await expenses.updateExpense(orgId, String(ex._id), { description: "October payroll" } as never, { all: true } as never);
  await expenses.syncExpenseLine(orgId, ex._id);
  check("…its words can change, and that puts no line of its own in the account: the balance as it was",
    (await Expense.findById(ex._id).lean())?.description === "October payroll" && (await BankAccount.findById(bank._id).lean())!.currentBalanceMinor === balanceNow
    && (await BankTransaction.countDocuments({ "matches.type": "expense" })) === 0);

  const hrmsPaid = await hrmsClient.payrollBatch(seed.orgId, seed.month);
  check("HRMS shows the month partly paid", hrmsPaid.status === "partially_paid", hrmsPaid.status);
  const paidSlips = hrmsPaid.lines.filter((l) => l.status === "paid").length;
  check("the paid payslip says paid in HRMS", paidSlips === 1, `${paidSlips} paid`);
  check("held person's payslip still says issued",
    hrmsPaid.lines.find((l) => l.employeeCode === "E2E003")?.status === "issued");

  // Idempotency: the caller cannot tell a timeout from a failure, so the same
  // payment arriving twice must be recognised rather than applied again.
  const replay = await hrmsClient.recordPayment(seed.orgId, seed.month, {
    paymentId: paid.paymentId, paidOn: new Date().toISOString(),
    lines: [{ payslipId: hrmsPaid.lines[0]!.payslipId, amount: 1 }],
  });
  check("a replayed payment is recognised, not re-applied", replay.duplicate === true, replay.message);

  // ── Reversal ───────────────────────────────────────────────────────────
  step("7. Reverse a bounced payment (phase 5)");
  const reversed = await payments.reversePayment(orgId, runId, paid.paymentId, "Bank returned the transfer");
  check("payment reversed", !reversed.alreadyReversed, reversed.message);
  check("commission returned to unpaid", reversed.commissionsReopened === 2);
  const crmBack = await CrmCommissionPayout.findOne({ key: `delta:${seed.month}:crm-aisha` }).lean();
  check("…the CRM commission owed again, still on the run", crmBack?.state === "approved" && !crmBack.paymentMethod && crmBack.payrollRunNumber === run.runNumber);
  const csBack = await CsCommissionPayout.findOne({ key: `bonus:${seed.month}:cs-aisha` }).lean();
  check("…the CS commission too", csBack?.state === "approved" && !csBack.paymentMethod && csBack.payrollRunNumber === run.runNumber);
  rootApi.close();

  const bankReversed = await BankAccount.findById(bank._id).lean();
  check("bank balance restored", bankReversed!.currentBalanceMinor === 500_000_00,
    formatMinor(bankReversed!.currentBalanceMinor, "AED"));

  const expenseVoided = await Expense.findOne({ organizationId: org._id }).lean();
  check("expense voided rather than deleted", expenseVoided?.status === "voided");

  const hrmsReversed = await hrmsClient.payrollBatch(seed.orgId, seed.month);
  const stillPaid = hrmsReversed.lines.filter((l) => l.status === "paid").length;
  check("no payslip still claims to be paid", stillPaid === 0, `${stillPaid} paid`);
  check("payslips returned to issued, not draft",
    hrmsReversed.lines.every((l) => l.status === "issued"));

  const earnedAgain = await CommissionRecord.countDocuments({ status: "earned" });
  check("commission is owed again", earnedAgain === 2, `${earnedAgain} earned`);

  const runFinal = await PayrollRun.findById(runId).lean();
  check("run no longer counts the money as paid", runFinal!.amountPaidMinor === 0,
    formatMinor(runFinal!.amountPaidMinor, "AED"));

  // ── Paid in parts ──────────────────────────────────────────────────────
  step("8. One person paid in parts — part by bank transfer, the rest in cash (2026-11-03)");
  run = await payroll.getRun(orgId, runId);
  check("the run says this API pays in parts", run.payInParts === true);
  const partLine = run.lines.find((l) => l.employeeCode === "E2E001")!;
  const owedMinor = partLine.payableMinor - partLine.amountPaidMinor;
  const firstPart = Math.round(owedMinor * 0.6);
  const today = new Date().toISOString().slice(0, 10);
  const payPart = (amountMinor: number, method: payments.PayInput["method"], reference: string, lineId = partLine.id) =>
    payments.payRun(orgId, runId, { amounts: [{ lineId, amountMinor }], bankAccountId: String(bank._id), method, paidOn: today, reference }, actor);
  const crmKey = `delta:${seed.month}:crm-aisha`;
  const balance = async () => (await BankAccount.findById(bank._id).lean())!.currentBalanceMinor;
  const slipOf = async (code: string) => (await hrmsClient.payrollBatch(seed.orgId, seed.month)).lines.find((l) => l.employeeCode === code)?.status;

  check("more than she is owed: refused whole", await refused(payPart(owedMinor + 1, "bank_transfer", "TOO-MUCH"), /is owed .*Nothing was recorded/));
  check("…no money moved", (await balance()) === 500_000_00, formatMinor(await balance(), "AED"));

  const part1 = await payPart(firstPart, "bank_transfer", "WPS-PART-1");
  check("the bank part recorded: that amount, nobody finished", part1.amountMinor === firstPart && part1.finishedCount === 0, part1.amountFormatted);
  check("…nothing for HRMS to wait on", part1.synced, part1.warning ?? "");
  run = await payroll.getRun(orgId, runId);
  const half = run.lines.find((l) => l.id === partLine.id)!;
  check("…she is part paid, the rest still owed", half.status === "partially_paid" && half.amountPaidMinor === firstPart, half.status);
  check("…the run is part paid", run.status === "partially_paid", run.status);
  check("…her payslip still says issued in HRMS: not all of it is paid", (await slipOf("E2E001")) === "issued");
  check("…her commission isn't settled yet",
    (await CommissionRecord.countDocuments({ status: "earned" })) === 2 && (await CrmCommissionPayout.findOne({ key: crmKey }).lean())?.state === "approved");

  check("the cash part can't be more than what's left", await refused(payPart(owedMinor - firstPart + 1, "cash", "TOO-MUCH-2"), /is owed/));
  const part2 = await payPart(owedMinor - firstPart, "cash", "CASH-PART-2");
  check("the rest in cash: she is finished", part2.finishedCount === 1 && part2.synced, part2.warning ?? "");
  run = await payroll.getRun(orgId, runId);
  const whole = run.lines.find((l) => l.id === partLine.id)!;
  check("…paid in full across the two", whole.status === "paid" && whole.amountPaidMinor === whole.payableMinor);
  check("…each payment its own method and amount",
    run.payments.filter((p) => !p.reversedAt).map((p) => `${p.method}:${p.amountMinor}`).join(",") === `bank_transfer:${firstPart},cash:${owedMinor - firstPart}`);
  check("…her payslip says paid in HRMS now", (await slipOf("E2E001")) === "paid");
  check("…her commission settled with the last part", part2.commissionsSettled === 2 && (await CrmCommissionPayout.findOne({ key: crmKey }).lean())?.state === "paid");
  check("…the account fell by all she was owed", (await balance()) === 500_000_00 - owedMinor, formatMinor(await balance(), "AED"));
  const partExpenses = await Expense.find({ organizationId: org._id, status: "approved" }).lean();
  check("…an expense for each part", partExpenses.map((e) => e.totalMinor).sort((a, b) => (a ?? 0) - (b ?? 0)).join(",") === [firstPart, owedMinor - firstPart].sort((a, b) => a - b).join(","));

  check("the bank part can't be reversed while the cash part that finished her stands",
    await refused(payments.reversePayment(orgId, runId, part1.paymentId, "Bounced"), new RegExp(`finished by ${part2.paymentId}.*reverse that first`)));
  const back2 = await payments.reversePayment(orgId, runId, part2.paymentId, "Wrong cash voucher");
  check("the cash part reversed: her commission owed again", back2.commissionsReopened === 2 && (await CrmCommissionPayout.findOne({ key: crmKey }).lean())?.state === "approved");
  run = await payroll.getRun(orgId, runId);
  check("…she is back to part paid, the bank part kept", run.lines.find((l) => l.id === partLine.id)!.amountPaidMinor === firstPart);
  check("…her payslip back to issued", (await slipOf("E2E001")) === "issued");
  const back1 = await payments.reversePayment(orgId, runId, part1.paymentId, "Bank returned it");
  check("then the bank part: reversed, though HRMS never had it", !back1.alreadyReversed, back1.message);
  run = await payroll.getRun(orgId, runId);
  const none = run.lines.find((l) => l.id === partLine.id)!;
  check("…she is owed in full again", none.status === "pending" && none.amountPaidMinor === 0, none.status);
  check("…the account is back where it was", (await balance()) === 500_000_00, formatMinor(await balance(), "AED"));

  // ── Same day ───────────────────────────────────────────────────────────
  step("9. Two payments the same day: reversing one leaves the other's payslips paid");
  // E2E003 still has no bank details in HRMS: released all the same (2026-11-05) and paid in cash.
  const nadiaReleased = await payments.setLineHold(orgId, runId, e2e003.id, { hold: false }, actor);
  check("somebody with no bank details released to be paid", nadiaReleased.status === "pending" && nadiaReleased.holdReason === "", nadiaReleased.message);
  const byBank = await payPart(owedMinor, "bank_transfer", "WPS-SAME-DAY");
  const byCash = await payments.payRun(orgId, runId, { lineIds: [e2e003.id], bankAccountId: String(bank._id), method: "cash", paidOn: today }, actor);
  check("two payments, the same day, one person each", byBank.finishedCount === 1 && byCash.paidCount === 1 && byCash.synced);
  check("…both payslips say paid", (await slipOf("E2E001")) === "paid" && (await slipOf("E2E003")) === "paid");
  await payments.reversePayment(orgId, runId, byCash.paymentId, "Cash came back");
  check("reversing the cash one: only its payslip goes back to issued", (await slipOf("E2E003")) === "issued");
  check("…the bank one's payslip stays paid", (await slipOf("E2E001")) === "paid", await slipOf("E2E001"));

  // ── The wallet ─────────────────────────────────────────────────────────
  step("10. The wallet: HRMS asks finance what somebody was paid (2026-11-04)");
  // Finance's integration routes as a real server, so HRMS's signed request is checked exactly as in production.
  const { default: express } = await import("express");
  const { default: integrationRoutes } = await import("../modules/integrations/integrations.routes");
  const { errorHandler } = await import("../middleware/errorHandler");
  const finApp = express();
  finApp.use(express.json({ verify: (req, _res, buf) => { (req as typeof req & { rawBody?: Buffer }).rawBody = buf; } }));
  finApp.use("/api/v1/integrations", integrationRoutes);
  finApp.use(errorHandler);
  const finServer = await new Promise<http.Server>((ok) => { const srv = finApp.listen(Number(process.env.E2E_FIN_PORT), "127.0.0.1", () => ok(srv)); });

  const hrmsApi = String(process.env.HRMS_API_URL).replace(/\/+$/, "");
  const loginAs = async (email: string) => {
    const res = await fetch(`${hrmsApi}/api/v1/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "Password123!" }),
    });
    return ((await res.json()) as { data?: { accessToken?: string } }).data?.accessToken ?? "";
  };
  type Wallet = {
    status: string; currency: string; employee: { employeeCode: string };
    totals: { credited: number; deducted: number; net: number; paid: number; balance: number; financePayable: number | null };
    finance: { connected: boolean; error: string | null; crmError: string | null };
    salary: { monthTotal: number; daysInMonth: number };
    days: Array<{ credit: number; counted: boolean }>;
    items: Array<{ label: string; amount: number; group: string; direction: string }>;
    commission: Array<{ source: string; state: string; inBalance: boolean; amount: number; note: string | null }>;
    payments: Array<{ source: string; reference: string; amount: number; reversed: boolean; note: string | null; method: string }>;
  };
  const walletAt = async (token: string, path: string) => {
    const res = await fetch(`${hrmsApi}/api/v1/wallet/${path}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, wallet: ((await res.json().catch(() => ({}))) as { data?: Wallet }).data };
  };
  const sumOf = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

  const hrToken = await loginAs(seed.hrEmail);
  check("HR signed in to HRMS", !!hrToken);
  const seedAisha = seed.employees.find((e) => e.code === "E2E001")!;
  const seedNadia = seed.employees.find((e) => e.code === "E2E003")!;
  // Root closed after step 7: the CRMs' commission can't be read, and the wallet says so rather than failing.
  const { wallet: noRoot } = await walletAt(hrToken, `${seedAisha.id}?month=${seed.month}`);
  check("Root down: the wallet opens, says the CRM commission can't be read", !!noRoot?.finance.crmError && !noRoot.commission.some((c) => c.source === "crm"),
    noRoot?.finance.crmError ?? "");
  await new Promise<void>((ok) => rootApi.listen(Number(process.env.E2E_ROOT_PORT), "127.0.0.1", ok));
  const { wallet: w } = await walletAt(hrToken, `${seedAisha.id}?month=${seed.month}`);
  check("HR opens her wallet", w?.employee.employeeCode === "E2E001");
  check("…finance answered HRMS's signed request", w?.finance.connected === true, w?.finance.error ?? "");
  run = await payroll.getRun(orgId, runId);
  const walletLine = run.lines.find((l) => l.id === partLine.id)!;
  check("…what finance owes her is her payroll line", w?.totals.financePayable === walletLine.payableMinor / 100, `${w?.totals.financePayable}`);
  check("…the days, the payslip and finance agree", w?.totals.net === w?.totals.financePayable && !w?.items.some((i) => /differs/.test(i.label)),
    `net ${w?.totals.net}`);
  check("…paid in full, nothing left", w?.status === "paid" && w.totals.paid === walletLine.payableMinor / 100 && w.totals.balance === 0,
    `paid ${w?.totals.paid}, balance ${w?.totals.balance}`);
  check("…a day for every day of the month, adding up to her salary",
    w?.days.length === w?.salary.daysInMonth && sumOf(w!.days.map((d) => d.credit)) === w!.salary.monthTotal, `${w?.salary.monthTotal}`);
  const live = w?.payments.filter((p) => p.source === "payroll" && !p.reversed) ?? [];
  check("…the payment that paid her, with its reference", live.length === 1 && live[0]!.reference === "WPS-SAME-DAY" && live[0]!.amount === owedMinor / 100,
    live.map((p) => `${p.reference}:${p.amount}`).join(","));
  const reversedPays = w?.payments.filter((p) => p.reversed) ?? [];
  check("…the bank and cash parts that were reversed, marked so", ["WPS-PART-1", "CASH-PART-2"].every((r) => reversedPays.some((p) => p.reference === r && /^Reversed/.test(p.note ?? ""))),
    reversedPays.map((p) => p.reference).join(","));
  const crmRow = w?.commission.find((c) => c.source === "crm");
  check("…her CRM commission, carried by payroll and paid with it", crmRow?.state === "paid" && crmRow.inBalance === false && /payroll/.test(crmRow.note ?? ""),
    `${crmRow?.state} · ${crmRow?.note}${w?.finance.crmError ? ` · ${w.finance.crmError}` : ""}`);
  check("…on her payslip as commission once, not counted twice",
    (w?.items.filter((i) => i.group === "commission").length ?? 0) >= 1 && !w?.commission.some((c) => c.inBalance));

  const { wallet: wn } = await walletAt(hrToken, `${seedNadia.id}?month=${seed.month}`);
  const nadiaLine = run.lines.find((l) => l.id === e2e003.id)!;
  check("somebody whose only payment was reversed: all of it still owed",
    wn?.totals.paid === 0 && wn.totals.balance === nadiaLine.payableMinor / 100 && wn.payments.some((p) => p.reversed),
    `balance ${wn?.totals.balance}`);

  const ownToken = await loginAs(seedAisha.email);
  const own = await walletAt(ownToken, `mine?month=${seed.month}`);
  check("she opens her own wallet: the same figures", own.status === 200 && own.wallet?.totals.balance === 0 && own.wallet?.totals.paid === w?.totals.paid);
  check("…but not somebody else's", (await walletAt(ownToken, `${seedNadia.id}?month=${seed.month}`)).status === 403);

  rootApi.close();
  await new Promise<void>((ok) => finServer.close(() => ok()));
  const { wallet: down } = await walletAt(hrToken, `${seedAisha.id}?month=${seed.month}`);
  check("finance down: the wallet still opens and says so", down?.finance.connected === false && /reached|connected/.test(down?.finance.error ?? ""), down?.finance.error ?? "");
  check("…and falls back on what HRMS recorded: paid", down?.status === "paid" && down.payments.length === 1 && /HRMS/.test(down.payments[0]!.note ?? ""),
    `${down?.status}`);

  // ── After approval ─────────────────────────────────────────────────────
  step("11. Additions and deductions after approval, for somebody not paid yet or paid in part (2026-11-04, 2026-11-06)");
  run = await payroll.getRun(orgId, runId);
  check("the run is approved and part paid", run.status === "partially_paid", run.status);
  const nadiaBefore = run.lines.find((l) => l.id === e2e003.id)!;
  const aishaPaid = run.lines.find((l) => l.employeeCode === "E2E001")!;
  check("…she is not paid yet, Aisha is", nadiaBefore.status === "pending" && nadiaBefore.amountPaidMinor === 0 && aishaPaid.status === "paid",
    `${nadiaBefore.status} / ${aishaPaid.status}`);
  const slipLine = async (code: string) => (await hrmsClient.payrollBatch(seed.orgId, seed.month)).lines.find((l) => l.employeeCode === code)!;
  const nadiaSlipBefore = await slipLine("E2E003");

  const bonus = await adjustments.addAdjustments(orgId, runId, [{ lineId: e2e003.id, kind: "addition", label: "Late bonus", amountMinor: 500_00 }], actor);
  check("an addition for her after approval: accepted", bonus.outcomes.length === 1);
  run = await payroll.getRun(orgId, runId);
  const nadiaPlus = run.lines.find((l) => l.id === e2e003.id)!;
  check("…her payable rose by it", nadiaPlus.payableMinor === nadiaBefore.payableMinor + 500_00,
    `${formatMinor(nadiaBefore.payableMinor, "AED")} → ${formatMinor(nadiaPlus.payableMinor, "AED")}`);
  const bonusAdj = run.adjustments.find((a) => a.lineId === e2e003.id && a.label === "Late bonus");
  check("…marked as added after approval, and by whom", bonusAdj?.afterApproval === true && !!bonusAdj.createdByName && !!bonusAdj.syncedAt, JSON.stringify(bonusAdj));
  check("…the run stays approved and part paid", run.status === "partially_paid", run.status);
  const nadiaSlipPlus = await slipLine("E2E003");
  check("…her payslip in HRMS carries it, net matching finance",
    nadiaSlipPlus.earnings.some((e) => e.label === "Late bonus" && e.amount === 500) && Math.round(nadiaSlipPlus.netPay * 100) === nadiaPlus.payableMinor,
    `HRMS ${nadiaSlipPlus.netPay} vs finance ${nadiaPlus.payableMinor / 100} (was ${nadiaSlipBefore.netPay})`);
  check("…HRMS still has the month part paid", (await hrmsClient.payrollBatch(seed.orgId, seed.month)).status === "partially_paid");

  const fine = await adjustments.addAdjustments(orgId, runId, [{ lineId: e2e003.id, kind: "deduction", label: "Late fine", amountMinor: 200_00 }], actor);
  run = await payroll.getRun(orgId, runId);
  const nadiaMinus = run.lines.find((l) => l.id === e2e003.id)!;
  check("a deduction for her too: her payable fell by it", fine.outcomes.length === 1 && nadiaMinus.payableMinor === nadiaPlus.payableMinor - 200_00,
    formatMinor(nadiaMinus.payableMinor, "AED"));
  check("…HRMS agrees", Math.round((await slipLine("E2E003")).netPay * 100) === nadiaMinus.payableMinor);

  check("pulling commission after approval: still refused", await refused(adjustments.pullCommissions(orgId, runId, actor), /can no longer be adjusted/));

  // ── Somebody paid in full (2026-11-06): added to, part paid; taken off, paid again ──
  const finishedCountOf = (paymentId: string) => run.payments.find((p) => p.paymentId === paymentId)?.finishedCount;
  check("somebody paid in full: a deduction refused — nothing is left for it to take",
    await refused(adjustments.addAdjustments(orgId, runId, [{ lineId: aishaPaid.id, kind: "deduction", label: "Too late", amountMinor: 100_00 }], actor), /has been paid in full .* nothing is left for a deduction to take/));
  await adjustments.addAdjustments(orgId, runId, [{ lineId: aishaPaid.id, kind: "addition", label: "Late bonus", amountMinor: 100_00 }], actor);
  run = await payroll.getRun(orgId, runId);
  const aishaUp = run.lines.find((l) => l.id === aishaPaid.id)!;
  const aishaSlipUp = await slipLine("E2E001");
  check("…an addition for her: accepted — part paid now, owed just it", aishaUp.status === "partially_paid" && aishaUp.payableMinor - aishaUp.amountPaidMinor === 100_00,
    `${aishaUp.status} owed ${formatMinor(aishaUp.payableMinor - aishaUp.amountPaidMinor, "AED")}`);
  check("…her payslip back to issued in HRMS, its net matching finance", aishaSlipUp.status === "issued" && Math.round(aishaSlipUp.netPay * 100) === aishaUp.payableMinor,
    `${aishaSlipUp.status} ${aishaSlipUp.netPay}`);
  check("…the payment that paid her no longer says it finished her", finishedCountOf(byBank.paymentId) === 0, String(finishedCountOf(byBank.paymentId)));
  check("…the run part paid", run.status === "partially_paid", run.status);
  const aishaBonus = run.adjustments.find((a) => a.lineId === aishaPaid.id && a.label === "Late bonus")!;
  await adjustments.removeAdjustment(orgId, runId, aishaBonus.externalId);
  run = await payroll.getRun(orgId, runId);
  const aishaBack = run.lines.find((l) => l.id === aishaPaid.id)!;
  check("…taken off again: paid in full once more, by the same payment, her payslip paid",
    aishaBack.status === "paid" && aishaBack.payableMinor === aishaBack.amountPaidMinor && finishedCountOf(byBank.paymentId) === 1 && (await slipOf("E2E001")) === "paid",
    `${aishaBack.status} ${await slipOf("E2E001")}`);
  check("…her commission still paid", (await CrmCommissionPayout.findOne({ key: crmKey }).lean())?.state === "paid");

  // Pull CS commission after approval (2026-11-06): only adds — Aisha, paid in full, is part paid for it.
  await CsCommissionPayout.create({ key: `deposit:${seed.month.slice(0, 4)}-Q1:cs-aisha`, organizationId: org._id, kind: "deposit", period: `${seed.month.slice(0, 4)}-Q1`,
    lastMonth: seed.month, recipientId: "cs-aisha", personName: "Aisha", email: "e2e001@e2e.local", location: "dubai", currency: "AED", amountMinor: 110_00, amountUsd: 29.97,
    creditIds: ["c2"], state: "approved", approvedById: new Types.ObjectId(actor.userId), approvedByName: "Mona Manager", approvedAt: new Date() });
  const csAfter = await adjustments.pullCsCommission(orgId, runId, actor);
  run = await payroll.getRun(orgId, runId);
  const aishaCs = run.lines.find((l) => l.id === aishaPaid.id)!;
  const csItem = run.adjustments.find((a) => a.lineId === aishaPaid.id && a.source === "cs_commission" && a.amountMinor === 110_00);
  check("Pull CS commission after approval: added to Aisha, paid in full — part paid now, owed it; her payslip issued",
    csAfter.pulled === 1 && !!csItem?.afterApproval && aishaCs.status === "partially_paid" && aishaCs.payableMinor - aishaCs.amountPaidMinor === 110_00 && (await slipOf("E2E001")) === "issued",
    `${csAfter.message} ${aishaCs.status}`);
  check("…the CS commission on this run", (await CsCommissionPayout.findOne({ key: `deposit:${seed.month.slice(0, 4)}-Q1:cs-aisha` }).lean())?.payrollRunNumber === run.runNumber);
  await adjustments.removeAdjustment(orgId, runId, csItem!.externalId);
  run = await payroll.getRun(orgId, runId);
  check("…taken off again: paid in full, the CS commission free to pull or pay", run.lines.find((l) => l.id === aishaPaid.id)!.status === "paid" && (await slipOf("E2E001")) === "paid"
    && !(await CsCommissionPayout.findOne({ key: `deposit:${seed.month.slice(0, 4)}-Q1:cs-aisha` }).lean())?.payrollRunId);

  const fineAdj = run.adjustments.find((a) => a.lineId === e2e003.id && a.label === "Late fine")!;
  await adjustments.removeAdjustment(orgId, runId, fineAdj.externalId);
  run = await payroll.getRun(orgId, runId);
  const nadiaBack = run.lines.find((l) => l.id === e2e003.id)!;
  check("her deduction taken off again: payable back, HRMS too",
    nadiaBack.payableMinor === nadiaPlus.payableMinor && Math.round((await slipLine("E2E003")).netPay * 100) === nadiaBack.payableMinor,
    formatMinor(nadiaBack.payableMinor, "AED"));

  // ── Paid in part, then added to and deducted from (2026-11-06) ──
  const nadiaPart = await payPart(nadiaBack.payableMinor - 200_00, "cash", "NADIA-PART-1", e2e003.id);
  run = await payroll.getRun(orgId, runId);
  const nadiaHalf = run.lines.find((l) => l.id === e2e003.id)!;
  check("she is paid all but 200 in cash: part paid, her payslip still issued",
    nadiaPart.finishedCount === 0 && nadiaHalf.status === "partially_paid" && nadiaHalf.payableMinor - nadiaHalf.amountPaidMinor === 200_00 && (await slipOf("E2E003")) === "issued",
    `${nadiaHalf.status} owed ${formatMinor(nadiaHalf.payableMinor - nadiaHalf.amountPaidMinor, "AED")}`);
  await adjustments.addAdjustments(orgId, runId, [{ lineId: e2e003.id, kind: "addition", label: "Late allowance", amountMinor: 300_00 }], actor);
  run = await payroll.getRun(orgId, runId);
  const nadiaUp = run.lines.find((l) => l.id === e2e003.id)!;
  check("paid in part: an addition accepted — still owed 500, HRMS net matching",
    nadiaUp.payableMinor - nadiaUp.amountPaidMinor === 500_00 && Math.round((await slipLine("E2E003")).netPay * 100) === nadiaUp.payableMinor && nadiaUp.status === "partially_paid",
    formatMinor(nadiaUp.payableMinor - nadiaUp.amountPaidMinor, "AED"));
  const slipBeforeRefusal = await slipLine("E2E003");
  check("…a deduction of more than she is still owed: refused",
    await refused(adjustments.addAdjustments(orgId, runId, [{ lineId: e2e003.id, kind: "deduction", label: "Too big", amountMinor: 600_00 }], actor), /is still owed AED 500\.00 — a deduction can take at most that/));
  check("…two that together take more: refused, nothing written",
    await refused(adjustments.addAdjustments(orgId, runId, [
      { lineId: e2e003.id, kind: "deduction", label: "Half", amountMinor: 300_00 }, { lineId: e2e003.id, kind: "deduction", label: "Other half", amountMinor: 300_00 }], actor), /still owed/)
    && (await slipLine("E2E003")).netPay === slipBeforeRefusal.netPay && (await payroll.getRun(orgId, runId)).adjustments.every((a) => !/half/i.test(a.label)));
  await adjustments.addAdjustments(orgId, runId, [{ lineId: e2e003.id, kind: "deduction", label: "Uniform", amountMinor: 250_00 }], actor);
  run = await payroll.getRun(orgId, runId);
  const nadiaDown = run.lines.find((l) => l.id === e2e003.id)!;
  check("…a deduction under it: accepted — still owed 250, HRMS agrees",
    nadiaDown.payableMinor - nadiaDown.amountPaidMinor === 250_00 && Math.round((await slipLine("E2E003")).netPay * 100) === nadiaDown.payableMinor && nadiaDown.status === "partially_paid",
    formatMinor(nadiaDown.payableMinor - nadiaDown.amountPaidMinor, "AED"));
  const allowance = run.adjustments.find((a) => a.lineId === e2e003.id && a.label === "Late allowance")!;
  check("…taking the addition off would pay her more than her pay: refused",
    await refused(adjustments.removeAdjustment(orgId, runId, allowance.externalId), /is still owed AED 250\.00 — taking "Late allowance" off can take at most that/));

  // A deduction of all that is left: she is paid, on its own.
  await adjustments.addAdjustments(orgId, runId, [{ lineId: e2e003.id, kind: "deduction", label: "Uniform balance", amountMinor: 250_00 }], actor);
  run = await payroll.getRun(orgId, runId);
  const nadiaZero = run.lines.find((l) => l.id === e2e003.id)!;
  check("a deduction of all that is left: accepted — she shows as paid, nothing owed",
    nadiaZero.status === "paid" && nadiaZero.payableMinor === nadiaZero.amountPaidMinor, `${nadiaZero.status} owed ${formatMinor(nadiaZero.payableMinor - nadiaZero.amountPaidMinor, "AED")}`);
  check("…her payslip paid in HRMS, closed by her cash payment", (await slipOf("E2E003")) === "paid" && finishedCountOf(nadiaPart.paymentId) === 1,
    `${await slipOf("E2E003")} ${finishedCountOf(nadiaPart.paymentId)}`);
  // As a payment settles a run: everybody paid or owed nothing, nobody held.
  const everyoneSettled = run.lines.every((l) => l.status === "paid" || l.payableMinor - l.amountPaidMinor <= 0) && !run.lines.some((l) => l.status === "on_hold");
  check("…the run follows: paid once nobody is owed", run.status === (everyoneSettled ? "paid" : "partially_paid") && run.status === "paid", run.status);
  // A payslip of nothing (E2E002's) is never sent to HRMS by any payment — as before — so HRMS's month stays part paid on it.
  const hb = await hrmsClient.payrollBatch(seed.orgId, seed.month);
  check("…HRMS: every payslip with pay on it paid", hb.lines.filter((l) => l.netPay > 0).every((l) => l.status === "paid"),
    JSON.stringify(hb.lines.filter((l) => l.status !== "paid").map((l) => [l.employeeCode, l.status, l.netPay])));

  // Paid in full, then an addition: part paid again.
  await adjustments.addAdjustments(orgId, runId, [{ lineId: e2e003.id, kind: "addition", label: "Overtime", amountMinor: 400_00 }], actor);
  run = await payroll.getRun(orgId, runId);
  const nadiaAgain = run.lines.find((l) => l.id === e2e003.id)!;
  check("an addition after she is paid: part paid, owed 400; her payslip issued again; her cash payment no longer closes it",
    nadiaAgain.status === "partially_paid" && nadiaAgain.payableMinor - nadiaAgain.amountPaidMinor === 400_00 && (await slipOf("E2E003")) === "issued" && finishedCountOf(nadiaPart.paymentId) === 0,
    `${nadiaAgain.status} ${await slipOf("E2E003")}`);
  check("…the run and HRMS's month part paid again", run.status === "partially_paid" && (await hrmsClient.payrollBatch(seed.orgId, seed.month)).status === "partially_paid", run.status);
  check("…a deduction over the 400: refused", await refused(adjustments.addAdjustments(orgId, runId, [{ lineId: e2e003.id, kind: "deduction", label: "Over", amountMinor: 500_00 }], actor), /is still owed AED 400\.00/));

  const payNadia = await payments.payRun(orgId, runId, { lineIds: [e2e003.id], bankAccountId: String(bank._id), method: "cash", paidOn: today }, actor);
  check("she is paid the 400: paid in full, her payslip paid", payNadia.amountMinor === 400_00 && payNadia.finishedCount === 1 && payNadia.synced && (await slipOf("E2E003")) === "paid",
    `${payNadia.amountFormatted} ${payNadia.warning ?? ""}`);
  await payments.reversePayment(orgId, runId, payNadia.paymentId, "Paid twice");
  run = await payroll.getRun(orgId, runId);
  const nadiaRev = run.lines.find((l) => l.id === e2e003.id)!;
  check("…that payment reversed: part paid again, owed 400, her payslip issued",
    nadiaRev.status === "partially_paid" && nadiaRev.payableMinor - nadiaRev.amountPaidMinor === 400_00 && (await slipOf("E2E003")) === "issued", nadiaRev.status);
  const payNadia2 = await payments.payRun(orgId, runId, { lineIds: [e2e003.id], bankAccountId: String(bank._id), method: "cash", paidOn: today }, actor);
  check("…paid again: paid, her payslip paid", payNadia2.finishedCount === 1 && (await slipOf("E2E003")) === "paid");

  // ── A salary slab out of step after approval (2026-12-04) ─────────────
  step("12. A salary slab worked out on a payslip HR changed after approval: named, then Correct slab");
  {
    const aishaLine = async () => (await payroll.getRun(orgId, runId)).lines.find((l) => l.id === aisha.id)!;
    const payAisha = async () => {
      const l = await aishaLine();
      if (l.payableMinor - l.amountPaidMinor > 0) await payments.payRun(orgId, runId, { lineIds: [aisha.id], bankAccountId: String(bank._id), method: "cash", paidOn: today }, actor);
    };
    await payAisha();
    check("Aisha paid in full, her slab +3,000", (await aishaLine()).status === "paid" && (await rawSlab()).map((a) => a.amountMinor).join() === "300000");
    // HR makes her salary 10,000; a bonus lands on her payslip after approval, and HRMS rebuilds it on the 10,000.
    await hrSetsSalary(10_000);
    await adjustments.addAdjustments(orgId, runId, [{ lineId: aisha.id, kind: "addition", label: "Year-end bonus", amountMinor: 2_500_00 }], actor);
    let r = await payroll.getRun(orgId, runId);
    let c = r.slabChecks.find((x) => x.lineId === aisha.id);
    check("her slab named out of step: should be +5,000, 2,000 more, nothing held",
      c?.shouldBeMinor === 5_000_00 && c.gapMinor === 2_000_00 && c.paidThenMinor === 12_000_00 && c.paidNowMinor === 10_000_00 && c.heldMinor === 0, JSON.stringify(c));
    const payableBefore = await aishaPayable();
    const flagged = await adjustments.refreshLinesFromHrms(orgId, runId, actor);
    check("Refresh from HRMS after approval: named for Correct slab, her pay and her slab as they were",
      flagged.slabsRedone === 0 && flagged.slabsOutOfStep === 1 && /Correct slab/.test(flagged.message) && (await aishaPayable()) === payableBefore && (await rawSlab()).length === 1, flagged.message);

    const corrected = await adjustments.correctSlabs(orgId, runId, actor, [aisha.id]);
    r = await payroll.getRun(orgId, runId);
    const raw = await rawSlab();
    const fix = raw.find((a) => a.afterApproval);
    check("Correct slab: +2,000 as an after-approval line, named for the slab, its figures kept",
      corrected.corrected === 1 && raw.length === 2 && fix?.kind === "addition" && fix.amountMinor === 2_000_00
      && fix.label === "Salary slab correction — Sales CRM A, AED 15,000.00" && fix.slabBasis?.paidMinor === 10_000_00, corrected.message);
    const l = r.lines.find((x) => x.id === aisha.id)!;
    const s = await aishaEarnings();
    check("…on her HRMS payslip; owed the bonus less the 2,000 Basic, plus the correction — 2,500, part paid; HRMS's net is the run's",
      s.earnings.some((e) => e.label === fix?.label && e.amount === 2_000) && l.payableMinor - l.amountPaidMinor === 2_500_00 && l.status === "partially_paid"
      && Math.round(s.netPay * 100) === l.payableMinor, `${formatMinor(l.payableMinor - l.amountPaidMinor, "AED")} ${l.status} | ${s.netPay} vs ${l.payableMinor / 100}`);
    check("…nothing out of step now; Correct slab again does nothing", r.slabChecks.length === 0 && (await adjustments.correctSlabs(orgId, runId, actor)).corrected === 0);

    // Paid; then HR makes it 14,000 and she is paid that too: her slab should come down by 4,000 she has already had.
    await payAisha();
    await hrSetsSalary(14_000);
    await adjustments.addAdjustments(orgId, runId, [{ lineId: aisha.id, kind: "addition", label: "Travel", amountMinor: 1_00 }], actor);
    await payAisha();
    r = await payroll.getRun(orgId, runId);
    c = r.slabChecks.find((x) => x.lineId === aisha.id);
    check("HR made it 14,000 after she was paid it: out of step by 4,000 too much, held — already paid",
      (await aishaLine()).status === "paid" && c?.shouldBeMinor === 1_000_00 && c.gapMinor === -4_000_00 && c.heldMinor === 4_000_00, JSON.stringify(c));
    const payableHeld = await aishaPayable();
    const items = (await rawSlab()).length;
    const held = await adjustments.correctSlabs(orgId, runId, actor);
    check("…Correct slab takes nothing off her: named for next month's payroll, her pay as it was, still out of step",
      held.corrected === 0 && held.held.length === 1 && /next month's payroll/.test(held.message) && (await rawSlab()).length === items
      && (await aishaPayable()) === payableHeld && (await payroll.getRun(orgId, runId)).slabChecks.length === 1, held.message);
  }
  await hrConn.close();

  // ── Result ─────────────────────────────────────────────────────────────
  console.log(`\n${"─".repeat(60)}`);
  if (failures === 0) {
    console.log(`\x1b[32m${checks} checks passed.\x1b[0m The handover works end to end.`);
  } else {
    console.log(`\x1b[31m${failures} of ${checks} checks FAILED.\x1b[0m`);
  }
  await mongoose.disconnect();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error(`\n\x1b[31mFAILED: ${(err as Error).message}\x1b[0m`);
  console.error((err as Error).stack?.split("\n").slice(1, 5).join("\n"));
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
