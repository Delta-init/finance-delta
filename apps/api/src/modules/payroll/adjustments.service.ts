import { Types } from "mongoose";
import { MENTORS_CRM } from "@delta/shared";
import { AppError } from "../../lib/http";
import { hrmsClient, type HrmsAdjustmentOutcome, type HrmsBatch, type HrmsSettle } from "../../lib/hrms-client";
import { CommissionRecord } from "../commission/commission-record.model";
import { CrmCommissionPayout } from "../crm-commission/crm-commission-payout.model";
import { CsCommissionPayout } from "../cs-commission/cs-commission-payout.model";
import { periodLabel } from "../cs-commission/cs-commission.service";
import { fromRoot, slabsFromRoot } from "../crm-commission/crm-commission.service";
import { Employee } from "../employee/employee.model";
import { User } from "../user/user.model";
import { PayrollRun, type PayrollRunDoc } from "./payroll-run.model";
import { toMinor, formatMinor } from "./money";
import { recalculate, lineAdjustmentTotal, type RecalcAdjustment, type RecalcRun } from "./recalculate";
import { basisFromWords, correctionLabel, isAttendance, slabCheck, slabDifference, type SlabBasis } from "./slab";
import { afterPayChange, lastPaymentOf } from "./payment.service";
import { requireHrmsRun } from "./run-source";
import { payslipLinesNow, sameLines } from "./payslip-lines";

const oid = (id: string) => new Types.ObjectId(id);

/**
 * Step two of the handover: what accounts add to, or take off, a month.
 *
 * Two sources feed it. Commission is pulled automatically, because finance
 * already knows what it owes each salesperson and making somebody retype those
 * figures into a payroll screen would be both tedious and a chance to get them
 * wrong. Everything else is typed by hand.
 *
 * Either way the item is written back to HRMS, so the payslip an employee
 * downloads matches the money that leaves the bank. Keeping additions only on
 * this side would mean no payslip in the company was true.
 */

const STATUSES_OPEN_TO_ADJUSTMENT = ["imported", "additions"];

/**
 * Pulling commission and salary slabs: only before approval. They rewrite items across everybody on the run, the
 * people already paid among them.
 */
function requireOpen(run: PayrollRunDoc) {
  if (!STATUSES_OPEN_TO_ADJUSTMENT.includes(run.status)) {
    throw new AppError(
      "CONFLICT",
      `${run.runNumber} is ${run.status.replace("_", " ")} and can no longer be adjusted.`,
    );
  }
}

/**
 * Approved — and paid too, in part or in full: one person's additions and deductions can still change (the user,
 * 2026-11-04: "edit this payroll after the approve also … same as before the approval, for specific people";
 * 2026-11-06: "after the paid also we can add or deduct — it will auto change to part paid"). Somebody already paid some
 * or all of theirs is never taken below what they have been paid: an addition makes them owed more (part paid), a
 * deduction can take what is still owed and no more (all of it marks them paid). Their status, the run's and their
 * payslip in HRMS follow (payment.service afterPayChange).
 */
const STATUSES_OPEN_AFTER_APPROVAL = ["approved", "partially_paid", "paid"];

function requireAdjustable(run: PayrollRunDoc) {
  if (!STATUSES_OPEN_TO_ADJUSTMENT.includes(run.status) && !STATUSES_OPEN_AFTER_APPROVAL.includes(run.status)) {
    throw new AppError(
      "CONFLICT",
      `${run.runNumber} is ${run.status.replace("_", " ")} and can no longer be adjusted.`,
    );
  }
}

type RunLineDoc = PayrollRunDoc["lines"][number];

/** Somebody already paid some or all of theirs is never left owing it back: what has gone to them stays theirs. */
function requireNotOverpaid(run: PayrollRunDoc, line: RunLineDoc, payableAfterMinor: number, what: string) {
  if (!(line.amountPaidMinor > 0) || payableAfterMinor >= line.amountPaidMinor) return;
  const cur = line.currency || run.currency;
  const owed = Math.max(0, line.payableMinor - line.amountPaidMinor);
  throw new AppError(
    "CONFLICT",
    owed > 0
      ? `${line.name} is still owed ${formatMinor(owed, cur)} — ${what} can take at most that: the rest of their pay (${formatMinor(line.amountPaidMinor, cur)}) has already been paid to them.`
      : `${line.name} has been paid in full (${formatMinor(line.amountPaidMinor, cur)}) — nothing is left for ${what} to take. Put it on next month's payroll instead.`,
  );
}

/** What finance has paid them, for HRMS to mark their payslip paid or not (2026-11-06); none for somebody not paid yet. */
function settleFor(run: PayrollRunDoc, line: RunLineDoc): HrmsSettle | null {
  if (!(line.amountPaidMinor > 0)) return null;
  const last = lastPaymentOf(run, line._id);
  if (!last) return null;
  return {
    employeeId: line.hrmsEmployeeId, paidSoFar: line.amountPaidMinor / 100, paymentId: last.paymentId,
    paidOn: last.paidOn.toISOString(), reference: last.reference ?? "", method: last.method,
  };
}

async function loadRun(orgId: string, runId: string) {
  const run = await PayrollRun.findOne({ _id: oid(runId), organizationId: oid(orgId) });
  if (!run) throw new AppError("NOT_FOUND", "Payroll run not found");
  return run;
}
/** A run as loaded, which can be saved. */
type LoadedRun = Awaited<ReturnType<typeof loadRun>>;

/**
 * A stable, unique id for one adjustment.
 *
 * Derived from the run and the line rather than random, so that a request
 * rebuilt after a crash produces the same id and HRMS recognises it as the same
 * item. The counter keeps two additions to one person distinct.
 */
function makeExternalId(runNumber: string, lineId: string, seq: number): string {
  return `${runNumber}:${lineId}:${seq}`;
}

/**
 * The next counter for a person's item: one past the highest they have, not one past how many. After a removal those
 * differ, and a counter already in use makes HRMS overwrite that item (it upserts on the id) — a manual addition taken
 * off and another added would have replaced a commission payment on the payslip.
 */
function nextSeq(run: PayrollRunDoc, lineId: string): number {
  const mine = run.adjustments.filter((a) => String(a.lineId) === lineId);
  return Math.max(mine.length, ...mine.map((a) => Number(a.externalId.split(":").pop()) || 0)) + 1;
}

/**
 * Fold HRMS's answer back into the run.
 *
 * The important field is `appliedAmount`. HRMS only recovers what a month can
 * afford, so a deduction may come back smaller than it was sent — and the run
 * has to hold what happened, not what was asked for.
 */
function absorbOutcomes(run: PayrollRunDoc, outcomes: HrmsAdjustmentOutcome[]) {
  const byExternal = new Map(outcomes.map((o) => [o.externalId, o]));
  for (const adj of run.adjustments) {
    const outcome = byExternal.get(adj.externalId);
    if (!outcome) continue;
    adj.recoveredMinor = toMinor(outcome.appliedAmount);
    adj.outstandingMinor = toMinor(outcome.outstanding);
    adj.syncedAt = new Date();
  }
  for (const line of run.lines) {
    const outcome = outcomes.find((o) => o.employeeId === line.hrmsEmployeeId);
    if (!outcome) continue;
    // HRMS reports the net *including* the adjustment it just applied, so the
    // run's own adjustments have to come back off to leave HRMS's own figure.
    // Computed from run.adjustments rather than read off the line, whose
    // adjustmentsMinor is still the total from before this item landed —
    // reading it there added a commission payment to the payable twice.
    const mine = lineAdjustmentTotal(run.adjustments as unknown as RecalcAdjustment[], line._id);
    line.netFromHrmsMinor = toMinor(outcome.netAfter) - mine;
  }
}

/**
 * Each payslip's earnings and deductions as HRMS has them now (payslip-lines.ts) — for these people, or everybody.
 * Only what is shown moves: the lines and their two totals. What somebody is owed is not touched here; where HRMS's
 * net pay is not the run's, they are named so accounts can look.
 */
function syncLines(run: PayrollRunDoc, batch: HrmsBatch, only?: Set<string>) {
  const byEmployee = new Map(batch.lines.map((l) => [l.employeeId, l]));
  const changed: string[] = [];
  const netDiffers: string[] = [];
  for (const line of run.lines) {
    if (only && !only.has(line.hrmsEmployeeId)) continue;
    const slip = byEmployee.get(line.hrmsEmployeeId);
    if (!slip) continue;
    const own = run.adjustments.filter((a) => String(a.lineId) === String(line._id))
      .map((a) => ({ kind: a.kind, label: a.label, amountMinor: a.amountMinor, recoveredMinor: a.recoveredMinor ?? 0 }));
    const now = payslipLinesNow(
      {
        earnings: slip.earnings.map((e) => ({ label: e.label, amountMinor: toMinor(e.amount) })),
        deductions: slip.deductions.map((d) => ({ label: d.label, amountMinor: toMinor(d.amount) })),
      },
      own,
    );
    const was = {
      earnings: line.earnings.map((e) => ({ label: e.label, amountMinor: e.amountMinor })),
      deductions: line.deductions.map((d) => ({ label: d.label, amountMinor: d.amountMinor })),
    };
    if (!sameLines(was.earnings, now.earnings) || !sameLines(was.deductions, now.deductions)) {
      line.earnings = now.earnings as never;
      line.deductions = now.deductions as never;
      line.grossMinor = now.grossMinor;
      line.deductionsMinor = now.deductionsMinor;
      changed.push(line.name);
    }
    if (toMinor(slip.netPay) !== line.payableMinor) netDiffers.push(line.name);
  }
  if (changed.length) {
    run.hrmsGrossMinor = run.lines.reduce((a, l) => a + l.grossMinor, 0);
    run.hrmsDeductionsMinor = run.lines.reduce((a, l) => a + l.deductionsMinor, 0);
  }
  // Whose salary slab no longer matches their payslip, now the lines are HRMS's (2026-12-04). Only the people just
  // brought up to date are worked out again: somebody else's attendance lines may not be HRMS's yet.
  const synced = only ? new Set(run.lines.filter((l) => only.has(l.hrmsEmployeeId)).map((l) => String(l._id))) : null;
  const slabs = [
    ...(synced ? (run.slabChecks ?? []).filter((c) => !synced.has(String(c.lineId))) : []),
    ...slabChecksFor(run, batch, synced ?? undefined),
  ];
  const key = (list: Array<{ lineId: unknown; gapMinor: number; shouldBeMinor: number; paidNowMinor: number }>) =>
    JSON.stringify(list.map((c) => [String(c.lineId), c.gapMinor, c.shouldBeMinor, c.paidNowMinor]));
  const slabsMoved = key(run.slabChecks ?? []) !== key(slabs);
  if (slabsMoved) run.slabChecks = slabs as never;
  return { changed, netDiffers, slabsMoved };
}

type SlabCheckRow = {
  lineId: Types.ObjectId; label: string; crm: string; slabMinor: number; monthlyMinor: number; paidThenMinor: number | null;
  paidNowMinor: number; onRunMinor: number; shouldBeMinor: number; gapMinor: number; checkedAt: Date;
};

/**
 * Everybody on the run whose salary slab items no longer match their payslip as HRMS has it now (2026-12-04: HR
 * changed three payslips' Basic after the slabs were pulled, and the items stayed as first worked out). The slab is
 * worked out again exactly as the pull does (slabDifference) — the contract and how much of it the payslip pays from
 * HRMS, the attendance lines from the payslip — and set against what their slab items come to. Somebody whose slab
 * can't be read, or whom HRMS sends no salary for, is left out.
 */
function slabChecksFor(run: PayrollRunDoc, batch: HrmsBatch, onlyLines?: Set<string>): SlabCheckRow[] {
  // By payslip, as the pull finds it; by employee for a line imported before payslips were carried.
  const bySlip = new Map(batch.lines.map((l) => [l.payslipId, l]));
  const byEmployee = new Map(batch.lines.map((l) => [l.employeeId, l]));
  const out: SlabCheckRow[] = [];
  for (const line of run.lines) {
    if (onlyLines && !onlyLines.has(String(line._id))) continue;
    const items = run.adjustments
      .filter((a) => a.source === "crm_slab" && String(a.lineId) === String(line._id))
      .sort((a, b) => new Date((a as { createdAt?: Date }).createdAt ?? 0).getTime() - new Date((b as { createdAt?: Date }).createdAt ?? 0).getTime());
    if (!items.length) continue;
    const salary = ((line.hrmsPayslipId && bySlip.get(line.hrmsPayslipId)) || byEmployee.get(line.hrmsEmployeeId))?.salary;
    if (!salary) continue;
    const monthly = toMinor(salary.monthly), paid = toMinor(salary.paid);
    if (monthly <= 0) continue;
    const first = items[0]!, last = items[items.length - 1]!;
    const basisOf = (a: typeof first) => (a as { slabBasis?: SlabBasis | null }).slabBasis ?? null;
    const words = basisFromWords(first.label, first.notes ?? "");
    const slab = basisOf(last)?.slabMinor ?? basisOf(first)?.slabMinor ?? words.slabMinor;
    if (slab === null || slab === undefined) continue;
    const onRun = items.reduce((t, a) => t + (a.kind === "deduction" ? -a.amountMinor : a.amountMinor), 0);
    const attendance = line.deductions.filter((d) => isAttendance(d.label)).map((d) => d.amountMinor);
    const c = slabCheck({ monthly, paid, slab, attendance, onRun });
    if (c.gap === 0) continue;
    out.push({
      lineId: line._id as Types.ObjectId, label: first.label, crm: first.crm ?? "", slabMinor: slab, monthlyMinor: monthly,
      paidThenMinor: basisOf(last)?.paidMinor ?? basisFromWords(last.label, last.notes ?? "").paidMinor,
      paidNowMinor: paid, onRunMinor: onRun, shouldBeMinor: c.shouldBe, gapMinor: c.gap, checkedAt: new Date(),
    });
  }
  return out;
}

/**
 * After HRMS rebuilt somebody's payslip for one of accounts' items: their lines again, so the run shows what the new
 * net pay is made of. Best effort — the item itself has landed, and a run whose lines are a step behind says so on the
 * page and has "Refresh from HRMS".
 */
async function syncLinesQuietly(run: PayrollRunDoc, hrmsEmployeeIds: string[]) {
  if (!hrmsEmployeeIds.length) return;
  try {
    syncLines(run, await hrmsClient.payrollBatch(run.hrmsOrgId, run.period), new Set(hrmsEmployeeIds));
  } catch { /* shown as a difference on the page */ }
}

/**
 * "Refresh from HRMS" on a run: every payslip's lines as HRMS has them now. Nobody's pay changes — except, before
 * approval, a salary slab item worked out on a payslip HR has since changed, which is worked out again (2026-12-04), as
 * pulling the slabs again would. After approval those are named, for Correct slab.
 */
export async function refreshLinesFromHrms(orgId: string, runId: string, actor: { userId: string }) {
  const run = await loadRun(orgId, runId);
  requireHrmsRun(run, "Refresh from HRMS");
  const batch = await hrmsClient.payrollBatch(run.hrmsOrgId, run.period);
  const { changed, netDiffers, slabsMoved } = syncLines(run, batch);
  if (changed.length || slabsMoved) await run.save();
  const parts = [changed.length
    ? `${changed.length} payslip(s) brought up to date: ${changed.join(", ")}.`
    : "Every payslip already reads as HRMS has it."];
  const out = run.slabChecks ?? [];
  let slabsRedone = 0;
  if (out.length && STATUSES_OPEN_TO_ADJUSTMENT.includes(run.status)) {
    const fixed = await fixSlabs(orgId, run, out.map((c) => String(c.lineId)), actor);
    slabsRedone = fixed.corrected;
    parts.push(fixed.message);
  } else if (out.length) {
    parts.push(`${out.length} salary slab(s) no longer match the payslip HR changed: ${out.map((c) => nameOfLine(run, c.lineId)).join(", ")} — Correct slab on the run.`);
  }
  if (netDiffers.length) {
    parts.push(`HRMS has a different net pay for ${netDiffers.join(", ")} — their pay was not changed here; add or remove something for them, or send the month back to HR.`);
  }
  return { changed: changed.length, netDiffers, slabsOutOfStep: (run.slabChecks ?? []).length, slabsRedone, message: parts.join(" ") };
}

const nameOfLine = (run: PayrollRunDoc, lineId: unknown) => run.lines.find((l) => String(l._id) === String(lineId))?.name ?? String(lineId);

/**
 * Correct slab (2026-12-04): put somebody's salary slab right for the payslip as HRMS has it now — these people, or
 * everybody out of step. Before approval their slab items are worked out again; after it, the difference is added as a
 * correction, as Add or deduct would. A correction that would take somebody below what they have been paid is not made:
 * they are named, for next month.
 */
export async function correctSlabs(orgId: string, runId: string, actor: { userId: string }, lineIds?: string[]) {
  const run = await loadRun(orgId, runId);
  requireHrmsRun(run, "Correct slab");
  requireAdjustable(run);
  syncLines(run, await hrmsClient.payrollBatch(run.hrmsOrgId, run.period));
  const want = (run.slabChecks ?? []).map((c) => String(c.lineId)).filter((id) => !lineIds?.length || lineIds.includes(id));
  if (!want.length) {
    await run.save();
    return { corrected: 0, held: [] as string[], message: "Every salary slab already matches its payslip." };
  }
  return fixSlabs(orgId, run, want, actor);
}

/** The slab of these people, out of step, put right — see correctSlabs. The run's slab checks are worked out already. */
async function fixSlabs(orgId: string, run: LoadedRun, lineIds: string[], actor: { userId: string }) {
  const user = await User.findById(oid(actor.userId)).select("name").lean();
  const checks = (run.slabChecks ?? []).filter((c) => lineIds.includes(String(c.lineId)));
  const open = STATUSES_OPEN_TO_ADJUSTMENT.includes(run.status);
  const working = (c: (typeof checks)[number], line: RunLineDoc, cur: string) => {
    const f = (m: number) => formatMinor(m, cur);
    const attendance = line.deductions.filter((d) => isAttendance(d.label));
    const r = slabDifference({ monthly: c.monthlyMinor, paid: c.paidNowMinor, slab: c.slabMinor, attendance: attendance.map((d) => d.amountMinor) });
    return [`Contract ${f(c.monthlyMinor)}, this payslip ${f(c.paidNowMinor)} → ${f(r.onSlip)} on the slab`,
      ...(attendance.length ? [`${attendance.map((d) => d.label).join(", ")}: ${f(r.hrAttendance)} → ${f(r.slabAttendance)}`] : [])];
  };
  const was = (c: (typeof checks)[number], cur: string) =>
    `worked out again: HR changed the payslip${c.paidThenMinor !== null && c.paidThenMinor !== undefined ? ` (it paid ${formatMinor(c.paidThenMinor, cur)})` : ""}`;

  if (open) {
    // Before approval: their slab items come off and one worked out on the payslip as it is now goes on — as a pull.
    for (const c of checks) {
      for (const a of run.adjustments.filter((x) => x.source === "crm_slab" && String(x.lineId) === String(c.lineId))) {
        await hrmsClient.removeAdjustment(run.hrmsOrgId, run.period, a.externalId);
        run.adjustments.splice(run.adjustments.findIndex((x) => x.externalId === a.externalId), 1);
      }
    }
    recalculate(run as unknown as RecalcRun);
    await run.save();
    const staged: Array<{ externalId: string; employeeId: string; kind: "payment" | "deduction"; label: string; amount: number; notes?: string }> = [];
    for (const c of checks) {
      if (c.shouldBeMinor === 0) continue;
      const line = run.lines.find((l) => String(l._id) === String(c.lineId))!;
      const cur = (line.currency || run.currency || "AED").toUpperCase();
      const lineId = String(line._id);
      const externalId = makeExternalId(run.runNumber, lineId, nextSeq(run, lineId));
      const kind = c.shouldBeMinor > 0 ? "addition" : "deduction";
      const amountMinor = Math.abs(c.shouldBeMinor);
      const notes = [...working(c, line, cur), was(c, cur)].join("; ").slice(0, 500);
      run.adjustments.push({
        externalId, hrmsEmployeeId: line.hrmsEmployeeId, lineId: line._id, kind, source: "crm_slab", label: c.label, amountMinor, notes,
        commissionRecordIds: [], crmPayoutIds: [], crm: c.crm, slabBasis: { monthlyMinor: c.monthlyMinor, paidMinor: c.paidNowMinor, slabMinor: c.slabMinor },
        recoveredMinor: kind === "addition" ? amountMinor : 0, outstandingMinor: 0, syncedAt: null, createdById: oid(actor.userId), createdByName: user?.name ?? "",
      } as never);
      staged.push({ externalId, employeeId: line.hrmsEmployeeId, kind: kind === "addition" ? "payment" : "deduction", label: c.label, amount: amountMinor / 100, notes });
    }
    const done = new Set(checks.map((c) => String(c.lineId)));
    run.slabChecks = (run.slabChecks ?? []).filter((c) => !done.has(String(c.lineId))) as never;
    let outcomes: HrmsAdjustmentOutcome[] = [];
    if (staged.length) {
      outcomes = (await hrmsClient.applyAdjustments(run.hrmsOrgId, run.period, staged)).outcomes;
      absorbOutcomes(run, outcomes);
      recalculate(run as unknown as RecalcRun);
    }
    await syncLinesQuietly(run, checks.map((c) => nameToEmployee(run, c.lineId)));
    await run.save();
    return {
      corrected: checks.length, held: [] as string[],
      message: `${checks.length} salary slab(s) worked out again on the payslip HR changed: ${checks.map((c) => nameOfLine(run, c.lineId)).join(", ")}.`,
      ...summariseOutcomes(run, outcomes),
    };
  }

  // After approval: the difference as a correction, through Add or deduct's own path; somebody it would take below what
  // they have been paid keeps theirs.
  const held: string[] = [];
  const items: NewItem[] = [];
  for (const c of checks) {
    const line = run.lines.find((l) => String(l._id) === String(c.lineId));
    if (!line) continue;
    const cur = (line.currency || run.currency || "AED").toUpperCase();
    if (c.gapMinor < 0 && line.amountPaidMinor > 0 && line.payableMinor + c.gapMinor < line.amountPaidMinor) {
      held.push(`${line.name} (${formatMinor(-c.gapMinor, cur)} too much — already paid; take it off next month's payroll)`);
      continue;
    }
    items.push({
      line, kind: c.gapMinor > 0 ? "addition" : "deduction", label: correctionLabel(c.label), amountMinor: Math.abs(c.gapMinor), source: "crm_slab", crm: c.crm,
      slabBasis: { monthlyMinor: c.monthlyMinor, paidMinor: c.paidNowMinor, slabMinor: c.slabMinor },
      notes: [...working(c, line, cur), `${formatMinor(c.onRunMinor, cur)} on the run before, ${formatMinor(c.shouldBeMinor, cur)} now`, was(c, cur)].join("; ").slice(0, 500),
    });
  }
  if (!items.length) {
    await run.save();
    return { corrected: 0, held, message: `Nothing corrected. Not corrected here: ${held.join(", ")}.` };
  }
  const result = await addItems(orgId, run, items, actor);
  return {
    corrected: items.length, held,
    message: [`${items.length} salary slab(s) corrected: ${items.map((i) => i.line.name).join(", ")}.`, ...(held.length ? [`Not corrected here: ${held.join(", ")}.`] : [])].join(" "),
    ...result,
  };
}

const nameToEmployee = (run: PayrollRunDoc, lineId: unknown) => run.lines.find((l) => String(l._id) === String(lineId))?.hrmsEmployeeId ?? "";

export interface AddAdjustmentInput {
  lineId: string;
  kind: "addition" | "deduction";
  label: string;
  amountMinor: number;
  notes?: string;
}

export async function addAdjustments(
  orgId: string,
  runId: string,
  inputs: AddAdjustmentInput[],
  actor: { userId: string },
) {
  const run = await loadRun(orgId, runId);
  // Every addition and deduction is written to the payslip in HRMS: a manual run has none (2026-11-11).
  requireHrmsRun(run, "an addition or deduction written to the HRMS payslip");
  requireAdjustable(run);
  if (!inputs.length) throw new AppError("VALIDATION_ERROR", "Nothing to add");
  const items: NewItem[] = inputs.map((input) => {
    const line = run.lines.find((l) => String(l._id) === input.lineId);
    if (!line) throw new AppError("NOT_FOUND", `No such person on this run: ${input.lineId}`);
    return { line, kind: input.kind, label: input.label, amountMinor: input.amountMinor, notes: input.notes, source: "manual" };
  });
  return addItems(orgId, run, items, actor);
}

/** One item accounts put on somebody's payslip: typed (Add or deduct), or a salary slab correction (2026-12-04). */
type NewItem = {
  line: RunLineDoc; kind: "addition" | "deduction"; label: string; amountMinor: number; notes?: string;
  source: "manual" | "crm_slab"; crm?: string; slabBasis?: SlabBasis;
};

/**
 * Put these items on the run and on the payslips in HRMS — before approval or after it, never taking somebody below
 * what they have been paid. The run is loaded and checked by the caller.
 */
async function addItems(orgId: string, run: LoadedRun, items: NewItem[], actor: { userId: string }) {
  const afterApproval = STATUSES_OPEN_AFTER_APPROVAL.includes(run.status);

  const user = await User.findById(oid(actor.userId)).select("name").lean();
  const staged: Array<{ externalId: string; employeeId: string; kind: "payment" | "deduction"; label: string; amount: number; notes?: string }> = [];
  // What these items do to each person's pay, so somebody paid in part is checked against all of theirs at once.
  const change = new Map<string, number>();

  for (const input of items) {
    const line = input.line;
    const lineId = String(line._id);
    if (input.amountMinor <= 0) throw new AppError("VALIDATION_ERROR", `"${input.label}" must be a positive amount`);
    const moved = (change.get(lineId) ?? 0) + (input.kind === "addition" ? input.amountMinor : -input.amountMinor);
    change.set(lineId, moved);
    requireNotOverpaid(run, line, line.payableMinor + moved, "a deduction");

    const externalId = makeExternalId(run.runNumber, lineId, nextSeq(run, lineId));

    run.adjustments.push({
      externalId,
      hrmsEmployeeId: line.hrmsEmployeeId,
      lineId: line._id,
      kind: input.kind,
      source: input.source,
      label: input.label,
      amountMinor: input.amountMinor,
      notes: input.notes ?? "",
      commissionRecordIds: [],
      ...(input.source === "crm_slab" ? { crm: input.crm ?? "", ...(input.slabBasis ? { slabBasis: input.slabBasis } : {}) } : {}),
      recoveredMinor: input.kind === "addition" ? input.amountMinor : 0,
      outstandingMinor: 0,
      syncedAt: null,
      createdById: oid(actor.userId),
      createdByName: user?.name ?? "",
      afterApproval,
    } as never);

    staged.push({
      externalId,
      employeeId: line.hrmsEmployeeId,
      kind: input.kind === "addition" ? "payment" : "deduction",
      label: input.label,
      amount: input.amountMinor / 100,
      notes: input.notes,
    });
  }

  // HRMS first. If it refuses, nothing is saved here either, and the run is
  // left exactly as it was rather than holding an addition the payslip does not
  // know about.
  // Those already paid something go with what they have been paid, so HRMS marks their payslip paid or not with it.
  const touched = run.lines.filter((l) => change.has(String(l._id)));
  const settle = touched.map((l) => settleFor(run, l)).filter((x): x is HrmsSettle => !!x);
  const result = await hrmsClient.applyAdjustments(run.hrmsOrgId, run.period, staged, settle);

  absorbOutcomes(run, result.outcomes);
  recalculate(run as unknown as RecalcRun);
  await syncLinesQuietly(run, [...new Set(result.outcomes.map((o) => o.employeeId))]);

  // HRMS rebuilds the payslip as it applies an item, and the rebuilt one could still take somebody below what they
  // have been paid. Then the items come back off HRMS, their payslip as it was, and nothing here is saved.
  const overpaid = touched.filter((l) => l.amountPaidMinor > 0 && l.payableMinor < l.amountPaidMinor);
  if (overpaid.length) {
    for (const item of staged) {
      const line = touched.find((l) => l.hrmsEmployeeId === item.employeeId);
      const back = line ? settleFor(run, line) : null;
      await hrmsClient.removeAdjustment(run.hrmsOrgId, run.period, item.externalId, back ?? undefined).catch(() => undefined);
    }
    throw new AppError(
      "CONFLICT",
      `${overpaid.map((l) => l.name).join(", ")} would be paid more than their pay after HRMS worked out the payslip again — nothing was changed. Use a smaller amount.`,
    );
  }
  await afterPayChange(orgId, run, touched.map((l) => String(l._id)));
  await run.save();

  return summariseOutcomes(run, result.outcomes);
}

/**
 * Pull every commission this run's people have earned and not yet been paid.
 *
 * Commission is currently settled by marking records paid against an expense,
 * outside payroll. Routing it through the run closes that loop and removes the
 * double-payment risk of the same commission being paid both ways.
 */
export async function pullCommissions(orgId: string, runId: string, actor: { userId: string }) {
  const run = await loadRun(orgId, runId);
  requireHrmsRun(run, "Pull earned commission");
  requireOpen(run);
  const user = await User.findById(oid(actor.userId)).select("name").lean();
  const staged: Array<{ externalId: string; employeeId: string; kind: "payment"; label: string; amount: number }> = [];
  const notes: string[] = [];

  // Finance's own commission records — salespeople linked to a finance login.
  const records = await stageCommissionRecords(orgId, run, actor, user?.name ?? "", staged);
  if (records.note) notes.push(records.note);
  // The sales CRMs' commission (2026-11-01: "commission through payroll") — approved on the CRM commission page.
  const crm = await stageCrmCommission(orgId, run, actor, user?.name ?? "", staged);
  if (crm.note) notes.push(crm.note);
  // The CS Portal's commission has its own button since 2026-11-06: pullCsCommission.

  if (!staged.length) {
    return { pulled: 0, message: notes.join(" ") || "No unpaid commission is outstanding for anybody on this run.", outcomes: [] };
  }

  // Finance's commission records and the CRM commission are claimed for this run BEFORE they go on any payslip, each
  // only while still unpaid and on no run — so one paid another way meanwhile, or pulled by another run, is never added
  // twice (audit F22). Nothing is marked paid until the run pays the line (see settleCommissions).
  await claimRecords(records.recordIds, run);
  try {
    await claimPayouts(CrmCommissionPayout, crm.payoutIds, run);
  } catch (err) {
    await releaseRecords(records.recordIds, run);
    throw err;
  }
  let result;
  try {
    result = await hrmsClient.applyAdjustments(run.hrmsOrgId, run.period, staged);
  } catch (err) {
    await releaseRecords(records.recordIds, run);
    await releasePayouts(CrmCommissionPayout, crm.payoutIds, run);
    throw err;
  }

  absorbOutcomes(run, result.outcomes);
  recalculate(run as unknown as RecalcRun);
  await syncLinesQuietly(run, [...new Set(result.outcomes.map((o) => o.employeeId))]);
  await run.save();

  // The commission records themselves are NOT marked paid here. They are paid
  // when the payroll is, and marking them now would report money as paid that
  // is still sitting in a run nobody has transferred.
  return {
    pulled: staged.length,
    message: [`${staged.length} commission payment(s) added, ${formatMinor(staged.reduce((a, s) => a + toMinor(s.amount), 0), run.currency)} in total.`, ...notes].join(" "),
    ...summariseOutcomes(run, result.outcomes),
  };
}

/**
 * Pull CS commission, on its own (the user, 2026-11-06: "a separate pull CS commission option, like pull commission"):
 * every CS commission a manager approved on the CS commission page, not yet paid, onto the CS's line — matched by their
 * CS Portal email — and onto their payslip in HRMS. Before approval like Pull commission, and after it too: it only
 * adds, so somebody already paid becomes part paid, owed it, and their payslip in HRMS says so (afterPayChange). Paid
 * with the run, which settles it.
 */
export async function pullCsCommission(orgId: string, runId: string, actor: { userId: string }) {
  const run = await loadRun(orgId, runId);
  requireHrmsRun(run, "Pull CS commission");
  requireAdjustable(run);
  const user = await User.findById(oid(actor.userId)).select("name").lean();
  const staged: Staged = [];
  const cs = await stageCsCommission(orgId, run, actor, user?.name ?? "", staged);
  if (!staged.length) {
    return { pulled: 0, message: cs.note || "No approved CS commission is waiting for anybody on this run.", outcomes: [], notes: [] as string[] };
  }
  const afterApproval = STATUSES_OPEN_AFTER_APPROVAL.includes(run.status);
  const mine = new Set(staged.map((x) => x.externalId));
  if (afterApproval) for (const a of run.adjustments) if (mine.has(a.externalId)) (a as unknown as { afterApproval: boolean }).afterApproval = true;

  const touched = run.lines.filter((l) => staged.some((x) => x.employeeId === l.hrmsEmployeeId));
  const settle = touched.map((l) => settleFor(run, l)).filter((x): x is HrmsSettle => !!x);
  // Claimed for this run before it goes on any payslip, state-checked, every one or none (audit F22); paid when the
  // run pays the line (settleCommissions).
  await claimPayouts(CsCommissionPayout, cs.payoutIds, run);
  let result;
  try {
    result = await hrmsClient.applyAdjustments(run.hrmsOrgId, run.period, staged, settle);
  } catch (err) {
    await releasePayouts(CsCommissionPayout, cs.payoutIds, run);
    throw err;
  }
  absorbOutcomes(run, result.outcomes);
  recalculate(run as unknown as RecalcRun);
  await syncLinesQuietly(run, [...new Set(result.outcomes.map((o) => o.employeeId))]);
  await afterPayChange(orgId, run, touched.map((l) => String(l._id)));
  await run.save();
  const total = staged.reduce((a, x) => a + toMinor(x.amount), 0);
  return {
    pulled: staged.length,
    message: [`${staged.length} CS commission payment(s) added, ${formatMinor(total, run.currency)} in total.`, cs.note].filter(Boolean).join(" "),
    ...summariseOutcomes(run, result.outcomes),
  };
}

/**
 * Pull mentor meeting commission, on its own (the user, 2026-12-07: "also add pull mentor meeting commission button"):
 * every mentor's meeting fees a manager approved on the CRM commission page (Mentors), not yet paid — this run's month
 * and any before it — onto the mentor's line, found by their email, and onto their payslip in HRMS. Before approval and
 * after it, exactly as Pull CS commission: it only adds. Paid with the run, which settles it; until a run takes it, it
 * can still be paid on that page instead (whichever comes first — the other is refused).
 */
export async function pullMentorCommission(orgId: string, runId: string, actor: { userId: string }) {
  const run = await loadRun(orgId, runId);
  requireHrmsRun(run, "Pull mentor meeting commission");
  requireAdjustable(run);
  const user = await User.findById(oid(actor.userId)).select("name").lean();
  const staged: Staged = [];
  const mentors = await stageMentorCommission(orgId, run, actor, user?.name ?? "", staged);
  if (!staged.length) {
    return { pulled: 0, message: mentors.note || "No approved mentor meeting commission is waiting for anybody on this run.", outcomes: [], notes: [] as string[] };
  }
  const afterApproval = STATUSES_OPEN_AFTER_APPROVAL.includes(run.status);
  const mine = new Set(staged.map((x) => x.externalId));
  if (afterApproval) for (const a of run.adjustments) if (mine.has(a.externalId)) (a as unknown as { afterApproval: boolean }).afterApproval = true;

  const touched = run.lines.filter((l) => staged.some((x) => x.employeeId === l.hrmsEmployeeId));
  const settle = touched.map((l) => settleFor(run, l)).filter((x): x is HrmsSettle => !!x);
  await claimPayouts(CrmCommissionPayout, mentors.payoutIds, run);
  let result;
  try {
    result = await hrmsClient.applyAdjustments(run.hrmsOrgId, run.period, staged, settle);
  } catch (err) {
    await releasePayouts(CrmCommissionPayout, mentors.payoutIds, run);
    throw err;
  }
  absorbOutcomes(run, result.outcomes);
  recalculate(run as unknown as RecalcRun);
  await syncLinesQuietly(run, [...new Set(result.outcomes.map((o) => o.employeeId))]);
  await afterPayChange(orgId, run, touched.map((l) => String(l._id)));
  await run.save();
  const total = staged.reduce((a, x) => a + toMinor(x.amount), 0);
  return {
    pulled: staged.length,
    message: [`${staged.length} mentor meeting commission payment(s) added, ${formatMinor(total, run.currency)} in total.`, mentors.note].filter(Boolean).join(" "),
    ...summariseOutcomes(run, result.outcomes),
  };
}

/** The mentors' approved, unpaid meeting fees for this run's people: a payout's userId is the mentor's email. */
async function stageMentorCommission(orgId: string, run: PayrollRunDoc, actor: { userId: string }, actorName: string, staged: Staged): Promise<{ note: string; payoutIds: Types.ObjectId[] }> {
  const onRun = new Set(run.adjustments.flatMap((a) => (a.crmPayoutIds ?? []).map(String)));
  const payouts = (await CrmCommissionPayout.find({ state: "approved", crm: MENTORS_CRM, payrollRunId: { $in: [null, run._id] }, month: { $lte: run.period } }).sort({ month: 1 }).lean<any[]>())
    .filter((p) => !onRun.has(String(p._id)));
  if (!payouts.length) return { note: "", payoutIds: [] };
  const emailOf = (p: { userId?: string }) => String(p.userId ?? "").trim().toLowerCase();
  const emails = [...new Set(payouts.map(emailOf).filter(Boolean))];
  const employees = emails.length ? await Employee.find({
    organizationId: oid(orgId), hrmsOrgId: run.hrmsOrgId, email: { $in: emails }, hrmsEmployeeId: { $in: run.lines.map((l) => l.hrmsEmployeeId) },
  }).lean() : [];
  const employeeOf = new Map(employees.map((e) => [String(e.email).toLowerCase(), e]));
  const payoutIds: Types.ObjectId[] = [];
  const missed: string[] = [];
  for (const p of payouts) {
    const employee = employeeOf.get(emailOf(p));
    const line = employee ? run.lines.find((l) => l.hrmsEmployeeId === employee.hrmsEmployeeId) : undefined;
    const lineCurrency = (line?.currency || run.currency || "AED").toUpperCase();
    // A payslip carries one currency: the fees are in AED, so a mentor on a rupee payslip is paid on the page.
    if (!line || lineCurrency !== String(p.currency || "AED").toUpperCase()) {
      missed.push(`${p.personName} (${monthName(p.month)})`);
      continue;
    }
    if (p.amountMinor <= 0) continue;
    const externalId = makeExternalId(run.runNumber, String(line._id), nextSeq(run, String(line._id)));
    const label = `Mentor meeting commission — ${monthName(p.month)}`;
    run.adjustments.push({
      externalId, hrmsEmployeeId: line.hrmsEmployeeId, lineId: line._id, kind: "addition", source: "mentor_commission", label, amountMinor: p.amountMinor,
      notes: `Approved by ${p.approvedByName || "a manager"}`.slice(0, 500), commissionRecordIds: [], crmPayoutIds: [p._id],
      recoveredMinor: p.amountMinor, outstandingMinor: 0, syncedAt: null, createdById: oid(actor.userId), createdByName: actorName,
    } as never);
    staged.push({ externalId, employeeId: line.hrmsEmployeeId, kind: "payment", label, amount: p.amountMinor / 100 });
    payoutIds.push(p._id);
  }
  return {
    note: missed.length ? `Approved mentor meeting commission not on this run (no employee here with the mentor's email, or another currency): ${missed.join(", ")}. It can be paid on the CRM commission page.` : "",
    payoutIds,
  };
}

type Staged = Array<{ externalId: string; employeeId: string; kind: "payment"; label: string; amount: number }>;

/**
 * Claim commission payouts for a run (audit F22): each one only while it is still approved and on no run, and every
 * one or none. A payout paid directly meanwhile, deleted, or claimed by another run makes the whole pull stop with
 * nothing claimed and nothing sent to HRMS, so the payslip can never carry commission that was paid another way.
 */
type PayoutModel = typeof CrmCommissionPayout | typeof CsCommissionPayout;
async function claimPayouts(Model: PayoutModel, ids: Types.ObjectId[], run: PayrollRunDoc): Promise<void> {
  const claimed: Types.ObjectId[] = [];
  for (const id of ids) {
    const r = await (Model as typeof CrmCommissionPayout).updateOne(
      { _id: id, state: "approved", payrollRunId: { $in: [null, run._id] } },
      { $set: { payrollRunId: run._id, payrollRunNumber: run.runNumber } },
    );
    if (r.matchedCount !== 1) {
      await releasePayouts(Model, claimed, run);
      throw new AppError("CONFLICT", "Some of this commission was paid, changed or taken by another payroll run just now — nothing was added. Pull again.");
    }
    claimed.push(id);
  }
}

/** Finance's own commission records claimed for a run, like the payouts: still earned and on no run, all or none. */
async function claimRecords(ids: Types.ObjectId[], run: PayrollRunDoc): Promise<void> {
  const claimed: Types.ObjectId[] = [];
  for (const id of ids) {
    // Free, or already this run's from a pull whose save failed (matchedCount: re-claiming changes nothing).
    const r = await CommissionRecord.updateOne({ _id: id, status: "earned", payrollRunId: { $in: [null, run._id] } }, { $set: { payrollRunId: run._id, payrollRunNumber: run.runNumber } });
    if (r.matchedCount !== 1) {
      await releaseRecords(claimed, run);
      throw new AppError("CONFLICT", "Some of this commission was paid, cancelled or taken by another payroll run just now — nothing was added. Pull again.");
    }
    claimed.push(id);
  }
}

async function releaseRecords(ids: Types.ObjectId[], run: PayrollRunDoc): Promise<void> {
  if (!ids.length) return;
  await CommissionRecord.updateMany({ _id: { $in: ids }, payrollRunId: run._id, status: "earned" }, { $set: { payrollRunId: null, payrollRunNumber: "" } });
}

/** Give claimed payouts back — only those this run holds and still unpaid. */
async function releasePayouts(Model: PayoutModel, ids: Types.ObjectId[], run: PayrollRunDoc): Promise<void> {
  if (!ids.length) return;
  await (Model as typeof CrmCommissionPayout).updateMany(
    { _id: { $in: ids }, payrollRunId: run._id, state: "approved" },
    { $set: { payrollRunId: null, payrollRunNumber: "" } },
  );
}

/** Finance's own commission records for this run's people, one addition per person. */
async function stageCommissionRecords(orgId: string, run: PayrollRunDoc, actor: { userId: string }, actorName: string, staged: Staged): Promise<{ note: string; recordIds: Types.ObjectId[] }> {
  // Only people this run can actually reach: a commission owed to somebody not
  // on this payroll is not this run's to pay.
  const employees = await Employee.find({
    organizationId: oid(orgId),
    hrmsOrgId: run.hrmsOrgId,
    hrmsEmployeeId: { $in: run.lines.map((l) => l.hrmsEmployeeId) },
    userId: { $ne: null },
  }).lean();
  if (!employees.length) return { note: "", recordIds: [] };

  const userToEmployee = new Map(employees.map((e) => [String(e.userId), e]));
  const alreadyPulled = new Set(
    run.adjustments.filter((a) => a.source === "commission").flatMap((a) => a.commissionRecordIds.map(String)),
  );
  // Only records no other run holds (audit F22): by the claim marker, and — for runs from before the marker existed —
  // by being listed on another run's commission adjustment (validation, 2026-11-27). A record this run claimed whose
  // adjustment never got saved (HRMS took it, the run's save failed) is this run's to pull again: HRMS upserts on the
  // same adjustment id, so the payslip still gets it once.
  const records = await CommissionRecord.find({
    organizationId: oid(orgId),
    salespersonId: { $in: employees.map((e) => e.userId) },
    status: "earned",
    payrollRunId: { $in: [null, run._id] },
  }).lean();
  const onOtherRuns = new Set(
    (await PayrollRun.find({ organizationId: oid(orgId), _id: { $ne: run._id }, "adjustments.commissionRecordIds": { $in: records.map((r) => r._id) } })
      .select("adjustments.commissionRecordIds").lean<{ adjustments: { commissionRecordIds?: Types.ObjectId[] }[] }[]>())
      .flatMap((r) => r.adjustments.flatMap((a) => (a.commissionRecordIds ?? []).map(String))),
  );
  const fresh = records.filter((r) => !alreadyPulled.has(String(r._id)) && !onOtherRuns.has(String(r._id)));
  if (!fresh.length) return { note: "", recordIds: [] };
  const recordIds: Types.ObjectId[] = [];

  // One addition per person, not per invoice. A payslip listing forty
  // commission lines is unreadable, and the individual records stay linked on
  // the adjustment for anyone who needs the breakdown.
  const byPerson = new Map<string, typeof fresh>();
  for (const r of fresh) {
    const key = String(r.salespersonId);
    if (!byPerson.has(key)) byPerson.set(key, []);
    byPerson.get(key)!.push(r);
  }
  for (const [userId, rows] of byPerson) {
    const employee = userToEmployee.get(userId);
    if (!employee) continue;
    const line = run.lines.find((l) => l.hrmsEmployeeId === employee.hrmsEmployeeId);
    if (!line) continue;
    const amountMinor = rows.reduce((a, r) => a + r.commissionMinor, 0);
    if (amountMinor <= 0) continue;
    const externalId = makeExternalId(run.runNumber, String(line._id), nextSeq(run, String(line._id)));
    const label = `Sales commission (${rows.length} invoice${rows.length === 1 ? "" : "s"})`;
    run.adjustments.push({
      externalId, hrmsEmployeeId: line.hrmsEmployeeId, lineId: line._id, kind: "addition", source: "commission", label, amountMinor,
      notes: rows.map((r) => r.invoiceNumber).join(", ").slice(0, 500), commissionRecordIds: (recordIds.push(...rows.map((r) => r._id as Types.ObjectId)), rows.map((r) => r._id)),
      recoveredMinor: amountMinor, outstandingMinor: 0, syncedAt: null, createdById: oid(actor.userId), createdByName: actorName,
    } as never);
    staged.push({ externalId, employeeId: line.hrmsEmployeeId, kind: "payment", label, amount: amountMinor / 100 });
  }
  return { note: "", recordIds };
}

const monthName = (m: string) =>
  new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${m}-01T00:00:00Z`));

/**
 * The sales CRMs' commission for this run's people (2026-11-01: "commission through payroll"): every month a manager
 * approved on the CRM commission page and nobody has paid — this run's month and any before it — found on the run by
 * the person's CRM email (an employee's email here), in the line's currency. Mentors' meeting fees have their own
 * button (pullMentorCommission, 2026-12-07), never this one. One addition per CRM month, at the
 * approved figure.
 */
async function stageCrmCommission(orgId: string, run: PayrollRunDoc, actor: { userId: string }, actorName: string, staged: Staged): Promise<{ note: string; payoutIds: Types.ObjectId[] }> {
  // Free, or this run's from a pull whose save failed — but never one already on this run (validation, 2026-11-27).
  const onRun = new Set(run.adjustments.flatMap((a) => (a.crmPayoutIds ?? []).map(String)));
  const payouts = (await CrmCommissionPayout.find({ state: "approved", crm: { $ne: MENTORS_CRM }, payrollRunId: { $in: [null, run._id] }, month: { $lte: run.period } }).sort({ month: 1 }).lean<any[]>())
    .filter((p) => !onRun.has(String(p._id)));
  if (!payouts.length) return { note: "", payoutIds: [] };
  // Each person's CRM email, from Root, a month at a time.
  const emailOf = new Map<string, string>();
  const unread: string[] = [];
  for (const month of [...new Set(payouts.map((p) => p.month as string))]) {
    try {
      for (const c of await fromRoot(month)) for (const p of c.people ?? []) if (p.email) emailOf.set(`${c.code}:${month}:${p.userId}`, p.email.toLowerCase());
    } catch {
      unread.push(monthName(month));
    }
  }
  // The person's own key: a rupee part's payout (2026-11-13, its key ending ":INR") is the same person's.
  const personKey = (p: { crm?: string; month?: string; userId?: string }) => `${p.crm}:${p.month}:${p.userId}`;
  const emails = [...new Set(payouts.map((p) => emailOf.get(personKey(p))).filter(Boolean) as string[])];
  const employees = emails.length ? await Employee.find({
    organizationId: oid(orgId), hrmsOrgId: run.hrmsOrgId, email: { $in: emails }, hrmsEmployeeId: { $in: run.lines.map((l) => l.hrmsEmployeeId) },
  }).lean() : [];
  const employeeOf = new Map(employees.map((e) => [String(e.email).toLowerCase(), e]));
  const payoutIds: Types.ObjectId[] = [];
  const missed: string[] = [];
  for (const p of payouts) {
    const email = emailOf.get(personKey(p));
    const employee = email ? employeeOf.get(email) : undefined;
    const line = employee ? run.lines.find((l) => l.hrmsEmployeeId === employee.hrmsEmployeeId) : undefined;
    const lineCurrency = (line?.currency || run.currency || "AED").toUpperCase();
    // A payslip carries one currency: the rupee part goes on a rupee payslip only — otherwise it is paid by receipt.
    const rupees = p.part === "inr";
    if (!line || lineCurrency !== String(p.currency || "AED").toUpperCase()) {
      missed.push(`${p.personName} (${p.crmName || p.crm}, ${monthName(p.month)}${rupees ? ", the part in rupees" : ""})`);
      continue;
    }
    if (p.amountMinor <= 0) continue;
    const externalId = makeExternalId(run.runNumber, String(line._id), nextSeq(run, String(line._id)));
    const label = `Sales commission (CRM) — ${p.crmName || p.crm}, ${monthName(p.month)}${rupees ? " (earned in rupees)" : ""}`;
    run.adjustments.push({
      externalId, hrmsEmployeeId: line.hrmsEmployeeId, lineId: line._id, kind: "addition", source: "crm_commission", label, amountMinor: p.amountMinor,
      notes: `Approved by ${p.approvedByName || "a manager"}`.slice(0, 500), commissionRecordIds: [], crmPayoutIds: [p._id],
      recoveredMinor: p.amountMinor, outstandingMinor: 0, syncedAt: null, createdById: oid(actor.userId), createdByName: actorName,
    } as never);
    staged.push({ externalId, employeeId: line.hrmsEmployeeId, kind: "payment", label, amount: p.amountMinor / 100 });
    payoutIds.push(p._id);
  }
  const notes = [
    ...(missed.length ? [`Approved CRM commission not on this run (no employee here with their CRM email, or another currency): ${missed.join(", ")}.`] : []),
    ...(unread.length ? [`The CRMs' people couldn't be read from Root for ${unread.join(", ")} — pull again later.`] : []),
  ];
  return { note: notes.join(" "), payoutIds };
}

/**
 * Put this run's salespeople on their CRM salary slab (2026-11-01: the slab pulled in finance, not HRMS). Each person
 * Root has on a slab this month — found on the run by their CRM email, in the line's currency — gets the difference
 * between the slab and the salary HR sent (see slabDifference), as one addition or deduction written back to their
 * payslip. HR's figures (contract salary, how much of it the payslip pays) come from HRMS at the time of the pull. Pulled again,
 * a person's earlier slab item is replaced when the figure moved, and taken off when Root no longer has them on a slab
 * — unless their CRM couldn't be read, when it stays as it was.
 */
export async function pullSlabSalaries(orgId: string, runId: string, actor: { userId: string }) {
  const run = await loadRun(orgId, runId);
  requireHrmsRun(run, "Pull salary slabs");
  requireOpen(run);
  const [root, batch] = await Promise.all([slabsFromRoot(run.period), hrmsClient.payrollBatch(run.hrmsOrgId, run.period)]);
  if (!batch.lines.some((l) => l.salary)) {
    throw new AppError("UNAVAILABLE", "HRMS needs updating before salary slabs can be pulled — it doesn't send each payslip's contract salary yet.");
  }
  const salaryOf = new Map(batch.lines.map((l) => [l.payslipId, l.salary]));
  const user = await User.findById(oid(actor.userId)).select("name").lean();
  const unread = new Set(root.failures.map((f) => f.crm));

  // Each person on a slab by their CRM email; somebody on two CRMs' slabs can't be told apart, so is left for a person.
  const byEmail = new Map<string, typeof root.people>();
  for (const p of root.people) {
    const email = (p.email ?? "").trim().toLowerCase();
    if (!email) continue;
    byEmail.set(email, [...(byEmail.get(email) ?? []), p]);
  }
  const employees = byEmail.size ? await Employee.find({
    organizationId: oid(orgId), hrmsOrgId: run.hrmsOrgId, email: { $in: [...byEmail.keys()] }, hrmsEmployeeId: { $in: run.lines.map((l) => l.hrmsEmployeeId) },
  }).lean() : [];

  type Want = { line: (typeof run.lines)[number]; crm: string; kind: "addition" | "deduction"; amountMinor: number; label: string; notes: string; basis: SlabBasis };
  const wanted = new Map<string, Want | null>();
  const missed: string[] = [];
  for (const e of employees) {
    const on = byEmail.get(String(e.email).toLowerCase()) ?? [];
    const line = run.lines.find((l) => l.hrmsEmployeeId === e.hrmsEmployeeId);
    if (!line) continue;
    if (on.length > 1) { missed.push(`${line.name} (on ${on.map((p) => p.crmName).join(" and ")}'s slabs)`); continue; }
    const p = on[0]!;
    const currency = (line.currency || run.currency || "AED").toUpperCase();
    if (currency !== String(p.currency || "AED").toUpperCase()) { missed.push(`${line.name} (paid in ${currency}, ${p.crmName}'s slab is ${p.currency})`); continue; }
    const salary = salaryOf.get(line.hrmsPayslipId);
    const monthly = toMinor(salary?.monthly ?? 0), paid = toMinor(salary?.paid ?? 0), slab = toMinor(p.salary);
    if (monthly <= 0) { missed.push(`${line.name} (no contract salary in HRMS)`); continue; }
    const attendance = line.deductions.filter((d) => isAttendance(d.label));
    const { onSlip, hrAttendance, slabAttendance, difference } = slabDifference({ monthly, paid, slab, attendance: attendance.map((d) => d.amountMinor) });
    const f = (m: number) => formatMinor(m, currency);
    wanted.set(String(line._id), difference === 0 ? null : {
      line, crm: p.crm, kind: difference > 0 ? "addition" : "deduction", amountMinor: Math.abs(difference),
      label: `Salary slab — ${p.crmName} ${p.level}, ${f(slab)}`,
      notes: [`Contract ${f(monthly)}, this payslip ${f(paid)} → ${f(onSlip)} on the slab`,
        ...(attendance.length ? [`${attendance.map((d) => d.label).join(", ")}: ${f(hrAttendance)} → ${f(slabAttendance)}`] : [])].join("; ").slice(0, 500),
      basis: { monthlyMinor: monthly, paidMinor: paid, slabMinor: slab },
    });
  }

  // What changes: an item whose figure moved goes and its replacement comes; an item for somebody no longer on a slab
  // goes, unless their CRM couldn't be read this time.
  const existing = run.adjustments.filter((a) => a.source === "crm_slab");
  const same = (a: (typeof existing)[number], w: Want) => a.kind === w.kind && a.amountMinor === w.amountMinor && a.label === w.label;
  const drop = existing.filter((a) => {
    const lineId = String(a.lineId);
    if (!wanted.has(lineId)) return !unread.has(a.crm ?? "");
    const w = wanted.get(lineId);
    return !w || !existing.some((x) => String(x.lineId) === lineId && same(x, w)) || existing.filter((x) => String(x.lineId) === lineId).length > 1;
  });
  // HRMS first, item by item, so a refusal leaves both sides saying the same; the run is saved once they're gone.
  for (const a of drop) {
    await hrmsClient.removeAdjustment(run.hrmsOrgId, run.period, a.externalId);
    run.adjustments.splice(run.adjustments.findIndex((x) => x.externalId === a.externalId), 1);
  }
  if (drop.length) { recalculate(run as unknown as RecalcRun); await run.save(); }

  const staged: Array<{ externalId: string; employeeId: string; kind: "payment" | "deduction"; label: string; amount: number; notes?: string }> = [];
  let unchanged = 0;
  for (const [lineId, w] of wanted) {
    if (!w) continue;
    if (run.adjustments.some((a) => a.source === "crm_slab" && String(a.lineId) === lineId)) { unchanged++; continue; }
    const externalId = makeExternalId(run.runNumber, lineId, nextSeq(run, lineId));
    run.adjustments.push({
      externalId, hrmsEmployeeId: w.line.hrmsEmployeeId, lineId: w.line._id, kind: w.kind, source: "crm_slab", label: w.label, amountMinor: w.amountMinor,
      notes: w.notes, commissionRecordIds: [], crmPayoutIds: [], crm: w.crm, slabBasis: w.basis,
      recoveredMinor: w.kind === "addition" ? w.amountMinor : 0, outstandingMinor: 0, syncedAt: null, createdById: oid(actor.userId), createdByName: user?.name ?? "",
    } as never);
    staged.push({ externalId, employeeId: w.line.hrmsEmployeeId, kind: w.kind === "addition" ? "payment" : "deduction", label: w.label, amount: w.amountMinor / 100, notes: w.notes });
  }
  let outcomes: HrmsAdjustmentOutcome[] = [];
  if (staged.length) {
    outcomes = (await hrmsClient.applyAdjustments(run.hrmsOrgId, run.period, staged)).outcomes;
    absorbOutcomes(run, outcomes);
    recalculate(run as unknown as RecalcRun);
    await syncLinesQuietly(run, [...new Set(outcomes.map((o) => o.employeeId))]);
  }
  // Worked out just now on the same payslips, so nobody should be out of step — unless an item was kept as it was.
  run.slabChecks = slabChecksFor(run, batch) as never;
  await run.save();

  const notes = [
    ...(missed.length ? [`On a CRM salary slab but not put on it here: ${missed.join(", ")}.`] : []),
    ...(root.failures.length ? [`Root couldn't read ${root.failures.map((f) => f.crm).join(", ")} — their people keep what they had; pull again later.`] : []),
  ];
  const level = [...wanted.values()].filter((w) => w === null).length;
  return {
    pulled: staged.length,
    message: [
      staged.length || drop.length || unchanged || level
        ? `${staged.length} put on their salary slab${drop.length ? `, ${drop.length} earlier item${drop.length === 1 ? "" : "s"} taken off` : ""}${unchanged ? `, ${unchanged} as they were` : ""}${level ? `, ${level} already paid their slab` : ""}.`
        : "Nobody on this run is on a CRM salary slab this month.",
      ...notes,
    ].join(" "),
    ...summariseOutcomes(run, outcomes),
  };
}

/**
 * The CS Portal's commission for this run's people (2026-11-03), like the CRMs': every period a manager approved on
 * the CS commission page and nobody has paid — ending this run's month or before — found on the run by the CS's CS
 * Portal email (an employee's email here), in the line's currency. One addition per period, at the approved figure.
 */
async function stageCsCommission(orgId: string, run: PayrollRunDoc, actor: { userId: string }, actorName: string, staged: Staged): Promise<{ note: string; payoutIds: Types.ObjectId[] }> {
  const onRun = new Set(run.adjustments.flatMap((a) => (a.csPayoutIds ?? []).map(String)));
  const payouts = (await CsCommissionPayout.find({ state: "approved", payrollRunId: { $in: [null, run._id] }, lastMonth: { $lte: run.period } }).sort({ lastMonth: 1 }).lean<any[]>())
    .filter((p) => !onRun.has(String(p._id)));
  if (!payouts.length) return { note: "", payoutIds: [] };
  const emails = [...new Set(payouts.map((p) => String(p.email ?? "").toLowerCase()).filter(Boolean))];
  const employees = emails.length ? await Employee.find({
    organizationId: oid(orgId), hrmsOrgId: run.hrmsOrgId, email: { $in: emails }, hrmsEmployeeId: { $in: run.lines.map((l) => l.hrmsEmployeeId) },
  }).lean() : [];
  const employeeOf = new Map(employees.map((e) => [String(e.email).toLowerCase(), e]));
  const payoutIds: Types.ObjectId[] = [];
  const missed: string[] = [];
  for (const p of payouts) {
    const employee = employeeOf.get(String(p.email ?? "").toLowerCase());
    const line = employee ? run.lines.find((l) => l.hrmsEmployeeId === employee.hrmsEmployeeId) : undefined;
    const lineCurrency = (line?.currency || run.currency || "AED").toUpperCase();
    if (!line || lineCurrency !== String(p.currency || "AED").toUpperCase()) {
      missed.push(`${p.personName} (${periodLabel(p.kind, p.period)}${p.part === "inr" ? ", rupee part" : ""})`);
      continue;
    }
    if (p.amountMinor <= 0) continue;
    const externalId = makeExternalId(run.runNumber, String(line._id), nextSeq(run, String(line._id)));
    // Their rupee part (2026-12-04) is its own payout in INR: on a rupee payslip only, like any other — said on its line.
    const label = `CS commission — ${periodLabel(p.kind, p.period)}${p.part === "inr" ? " (rupee payments)" : ""}`;
    run.adjustments.push({
      externalId, hrmsEmployeeId: line.hrmsEmployeeId, lineId: line._id, kind: "addition", source: "cs_commission", label, amountMinor: p.amountMinor,
      notes: `Approved by ${p.approvedByName || "a manager"}`.slice(0, 500), commissionRecordIds: [], crmPayoutIds: [], csPayoutIds: [p._id],
      recoveredMinor: p.amountMinor, outstandingMinor: 0, syncedAt: null, createdById: oid(actor.userId), createdByName: actorName,
    } as never);
    staged.push({ externalId, employeeId: line.hrmsEmployeeId, kind: "payment", label, amount: p.amountMinor / 100 });
    payoutIds.push(p._id);
  }
  return {
    note: missed.length ? `Approved CS commission not on this run (no employee here with their CS Portal email, or another currency): ${missed.join(", ")}.` : "",
    payoutIds,
  };
}

export async function removeAdjustment(orgId: string, runId: string, externalId: string) {
  const run = await loadRun(orgId, runId);
  requireHrmsRun(run, "removing an addition or deduction from the HRMS payslip");
  requireAdjustable(run);

  const index = run.adjustments.findIndex((a) => a.externalId === externalId);
  if (index === -1) throw new AppError("NOT_FOUND", "No such adjustment on this run");
  const line = run.lines.find((l) => String(l._id) === String(run.adjustments[index]!.lineId));
  if (line) {
    const rest = run.adjustments.filter((_, i) => i !== index) as unknown as RecalcAdjustment[];
    requireNotOverpaid(run, line, line.netFromHrmsMinor + lineAdjustmentTotal(rest, line._id), `taking "${run.adjustments[index]!.label}" off`);
  }

  // HRMS first again: if it refuses, this side is untouched and the two stay in
  // step. Removing here first would leave a payslip carrying money the run no
  // longer knows about.
  await hrmsClient.removeAdjustment(run.hrmsOrgId, run.period, externalId, (line && settleFor(run, line)) || undefined);

  // Finance's commission records taken off the run are free to be pulled or paid again (audit F22).
  const recordIds = (run.adjustments[index]!.commissionRecordIds ?? []) as unknown as Types.ObjectId[];
  if (recordIds.length) await releaseRecords(recordIds, run);
  // CRM commission taken off the run is the CRM commission page's to pay again.
  const crmPayouts = run.adjustments[index]!.crmPayoutIds ?? [];
  if (crmPayouts.length) await CrmCommissionPayout.updateMany({ _id: { $in: crmPayouts }, state: "approved" }, { $set: { payrollRunId: null, payrollRunNumber: "" } });
  // CS commission likewise (2026-11-03).
  const csPayouts = run.adjustments[index]!.csPayoutIds ?? [];
  if (csPayouts.length) await CsCommissionPayout.updateMany({ _id: { $in: csPayouts }, state: "approved" }, { $set: { payrollRunId: null, payrollRunNumber: "" } });
  run.adjustments.splice(index, 1);
  recalculate(run as unknown as RecalcRun);
  if (line) await syncLinesQuietly(run, [line.hrmsEmployeeId]);
  // Somebody with no salary slab left on the run has none out of step.
  const slabbed = new Set(run.adjustments.filter((a) => a.source === "crm_slab").map((a) => String(a.lineId)));
  if ((run.slabChecks ?? []).some((c) => !slabbed.has(String(c.lineId)))) {
    run.slabChecks = (run.slabChecks ?? []).filter((c) => slabbed.has(String(c.lineId))) as never;
  }
  if (line) await afterPayChange(orgId, run, [String(line._id)]);
  await run.save();
  return { message: "Adjustment removed", externalId };
}

/** What each pull puts on a run, by the adjustment's source. */
const PULL_SOURCES = {
  commission: ["commission", "crm_commission"],
  cs_commission: ["cs_commission"],
  mentor_commission: ["mentor_commission"],
  slabs: ["crm_slab"],
} as const;
const PULL_NAME = { commission: "earned commission", cs_commission: "CS commission", mentor_commission: "mentor meeting commission", slabs: "salary slab" } as const;
export type PullKind = keyof typeof PULL_SOURCES;

/**
 * Undo a pull (the user, 2026-12-04: "we need option undo the pull … undo the CS commission and earned commission"):
 * every line that pull put on the run comes off, one after another, each exactly as its own ✕ takes it off — HRMS's
 * payslip first, then the run, and the commission is free to be pulled or paid again. Somebody already paid more than
 * they would be owed without it keeps theirs and is named. If HRMS fails part-way, what came off stays off and the
 * answer says so: Undo again takes the rest.
 */
export async function undoPull(orgId: string, runId: string, what: PullKind) {
  const run = await loadRun(orgId, runId);
  requireHrmsRun(run, `Undo ${PULL_NAME[what]}`);
  requireAdjustable(run);
  const sources: readonly string[] = PULL_SOURCES[what];
  const mine = run.adjustments.filter((a) => sources.includes(a.source)).map((a) => ({
    externalId: a.externalId,
    amountMinor: a.kind === "deduction" ? -a.amountMinor : a.amountMinor,
    name: run.lines.find((l) => String(l._id) === String(a.lineId))?.name ?? "",
  }));
  if (!mine.length) return { removed: 0, skipped: [] as string[], message: `No ${PULL_NAME[what]} is on this run.` };

  let removed = 0;
  let totalMinor = 0;
  const skipped: string[] = [];
  let failure = "";
  for (const a of mine) {
    try {
      await removeAdjustment(orgId, runId, a.externalId);
      removed += 1;
      totalMinor += a.amountMinor;
    } catch (err) {
      // Already paid to them: theirs stays, the others still come off.
      if (err instanceof AppError && err.code === "CONFLICT") { skipped.push(a.name || a.externalId); continue; }
      // Gone meanwhile (somebody's ✕): nothing left to take off.
      if (err instanceof AppError && err.code === "NOT_FOUND") continue;
      if (!removed) throw err;
      failure = err instanceof Error ? err.message : "it failed";
      break;
    }
  }
  const parts = [`${removed} ${PULL_NAME[what]} line(s) taken off, ${formatMinor(totalMinor, run.currency)} in total.`];
  if (skipped.length) parts.push(`Kept, already paid to them: ${[...new Set(skipped)].join(", ")}.`);
  if (failure) parts.push(`Then it stopped (${failure}) — ${mine.length - removed - skipped.length} still on the run. Undo again to take the rest.`);
  return { removed, skipped, message: parts.join(" ") };
}

/**
 * Turns HRMS's answer into something worth reading.
 *
 * The point of this is the surprise: adding money can change deductions,
 * because a bonus can make a loan instalment affordable that last month was
 * carried forward. So a person who was given 500 may see their net rise by 300.
 * Saying so plainly here is the difference between accounts trusting the
 * system and accounts thinking it ate their money.
 */
function summariseOutcomes(run: PayrollRunDoc, outcomes: HrmsAdjustmentOutcome[]) {
  const notes: string[] = [];
  for (const o of outcomes) {
    const line = run.lines.find((l) => l.hrmsEmployeeId === o.employeeId);
    const who = line?.name ?? o.employeeId;
    // HRMS answers in the payslip's own currency, which need not be the run's.
    const cur = line?.currency || run.currency;
    const asked = toMinor(o.amount);
    const applied = toMinor(o.appliedAmount);
    const movement = toMinor(o.netAfter) - toMinor(o.netBefore);

    if (o.kind === "deduction" && applied < asked) {
      notes.push(
        `${who}: only ${formatMinor(applied, cur)} of the ${formatMinor(asked, cur)} ` +
          `deduction could be recovered this month; ${formatMinor(toMinor(o.outstanding), cur)} carries to next month.`,
      );
    }
    if (o.kind === "payment" && movement !== asked) {
      notes.push(
        `${who}: ${formatMinor(asked, cur)} was added but net pay moved by ` +
          `${formatMinor(movement, cur)} — the difference went to loan or advance recovery that the month can now afford.`,
      );
    }
  }
  return {
    runId: String(run._id),
    adjustmentsMinor: run.adjustmentsMinor,
    payableMinor: run.payableMinor,
    outcomes,
    notes,
  };
}
