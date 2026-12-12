/**
 * Undo a payroll payment's reversal made by mistake (the user, 2026-12-12: a payment reversed with "some mistake" —
 * "undo the reversal"). The money never came back, so the payment stands again:
 *   - its reversal line (the In) is deleted and the account's balance worked out again — its own Out line stays;
 *   - the payment is no longer reversed; the people it paid are paid what it gave them again; the run's status follows;
 *   - its expense comes back as approved;
 *   - the commission it settled, if any, is paid again;
 *   - HRMS (an HRMS month) is sent the payment again, as "Send to HRMS again" does: its reversal dropped it there.
 *
 * Refused when the reversal line was reconciled, or anything has changed since the reversal (another payment
 * finished somebody it paid, the expense is no longer the voided one, the people aren't where the reversal left them).
 *
 * Reads and prints only, unless --write. From apps/api (Bun reads MONGODB_URI from the .env):
 *   bun src/scripts/undo-payroll-reversal.ts --run <run number> --payment <payment id>
 *   bun src/scripts/undo-payroll-reversal.ts --run <run number> --payment <payment id> --write
 * With --write it saves what it changed in backups/ first.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { Types } from "mongoose";
import { formatMinor } from "../modules/payroll/money";
import { PayrollRun } from "../modules/payroll/payroll-run.model";
import { BankTransaction } from "../modules/banking/bank-transaction.model";
import { Expense } from "../modules/expense/expense.model";
import { CommissionRecord } from "../modules/commission/commission-record.model";
import { recalculate, type RecalcRun } from "../modules/payroll/recalculate";
import { isManualRun } from "../modules/payroll/run-source";

export interface UndoResult { ok: boolean; lines: string[]; backupFile?: string }

export async function undoPayrollReversal(input: { run: string; payment: string; write: boolean; backupDir?: string }): Promise<UndoResult> {
  const lines: string[] = [];
  const no = (why: string): UndoResult => ({ ok: false, lines: [...lines, `Refused: ${why}`] });

  const run = await PayrollRun.findOne({ runNumber: input.run });
  if (!run) return no(`no payroll run ${input.run}`);
  const orgId = String(run.organizationId);
  const payment = run.payments.find((p) => p.paymentId === input.payment);
  if (!payment) return no(`${input.run} has no payment ${input.payment}`);
  if (!payment.reversedAt) return no(`${input.payment} is not reversed`);
  const cur = payment.currency || run.currency;
  const total = payment.amountMinor + (payment.chargesMinor ?? 0);
  lines.push(`${run.runNumber} (${run.period}, ${isManualRun(run) ? "entered in finance" : "HRMS"}) — payment ${payment.paymentId}: ${formatMinor(total, cur)}`
    + ` to ${payment.allocations.length} people, paid ${payment.paidOn.toISOString().slice(0, 10)}, reversed ${payment.reversedAt.toISOString().slice(0, 10)} ("${payment.reversalReason ?? ""}")`);

  // The reversal line: the In, never reconciled.
  const reversal = payment.reversalTransactionId
    ? await BankTransaction.findOne({ _id: payment.reversalTransactionId, organizationId: run.organizationId })
    : null;
  if (payment.reversalTransactionId && !reversal) return no("its reversal line is not in the bank any more");
  if (reversal) {
    if (reversal.isReconciled) return no(`its reversal line (${reversal.accountName}) was reconciled — unreconcile it first`);
    if (reversal.amountMinor !== total || reversal.type !== "credit") return no(`its reversal line is ${formatMinor(reversal.amountMinor, cur)}, not ${formatMinor(total, cur)} in`);
    lines.push(`Bank: delete the reversal line In ${formatMinor(reversal.amountMinor, cur)} on ${reversal.date.toISOString().slice(0, 10)} in ${reversal.accountName}; the payment's Out line stays`);
  } else {
    lines.push("Bank: the payment had no account — no reversal line to delete");
  }
  if (payment.bankTransactionId && !(await BankTransaction.exists({ _id: payment.bankTransactionId }))) {
    return no("the payment's own Out line is not in the bank any more — the balance would be wrong without it");
  }

  // Its people: where the reversal left them, and nobody overpaid by it.
  const people: { lineId: string; name: string; before: number; after: number; status: string }[] = [];
  for (const alloc of payment.allocations) {
    const line = run.lines.find((l) => String(l._id) === String(alloc.lineId));
    if (!line) return no(`somebody it paid is no longer on the run (${String(alloc.lineId)})`);
    const after = line.amountPaidMinor + alloc.amountMinor;
    if (after > line.payableMinor) return no(`${line.name} would be paid ${formatMinor(after, cur)} of ${formatMinor(line.payableMinor, cur)} — paid again since the reversal?`);
    const status = line.status === "on_hold" ? "on_hold" : after >= line.payableMinor ? "paid" : "partially_paid";
    people.push({ lineId: String(line._id), name: line.name, before: line.amountPaidMinor, after, status });
  }
  for (const p of people) lines.push(`  ${p.name}: paid ${formatMinor(p.before, cur)} → ${formatMinor(p.after, cur)} (${p.status})`);

  // Its expense: the voided one.
  const expense = payment.expenseId ? await Expense.findOne({ _id: payment.expenseId, organizationId: run.organizationId }) : null;
  if (payment.expenseId && !expense) return no("its expense is gone");
  if (expense) {
    if (expense.status !== "voided") return no(`its expense ${expense.expenseNumber} is ${expense.status}, not voided`);
    lines.push(`Expense ${expense.expenseNumber} ${formatMinor(expense.totalMinor, cur)}: voided → approved`);
  }

  // The commission the reversal put back: only that on the people it finished.
  const finished = new Set((payment.finishedLineIds ?? []).map(String));
  const comm = run.adjustments.filter((a) => finished.has(String(a.lineId)) && ["commission", "crm_commission", "mentor_commission", "cs_commission"].includes(String(a.source)));
  if (comm.length) lines.push(`Commission: ${comm.length} adjustment(s) on the people it finished — paid again`);
  if (!isManualRun(run) && finished.size) lines.push("HRMS: the payment sent again, so its payslip(s) say paid");

  if (!input.write) return { ok: true, lines };

  // ── Write ──
  const dir = input.backupDir ?? "backups";
  mkdirSync(dir, { recursive: true });
  const backupFile = `${dir}/undo-payroll-reversal-${payment.paymentId}-${Date.now()}.json`;
  writeFileSync(backupFile, JSON.stringify({
    at: new Date().toISOString(), run: run.runNumber, runId: String(run._id), payment: payment.toObject?.() ?? payment,
    reversalLine: reversal?.toObject() ?? null, runStatus: run.status, runAmountPaidMinor: run.amountPaidMinor,
    people, expense: expense ? { id: String(expense._id), status: expense.status, rejectedReason: expense.rejectedReason } : null,
  }, null, 2));

  if (reversal) {
    await BankTransaction.deleteOne({ _id: reversal._id });
    const { recalculateRunningBalances } = await import("../modules/banking/banking.service");
    await recalculateRunningBalances(orgId, reversal.accountId as Types.ObjectId);
  }
  for (const p of people) {
    const line = run.lines.find((l) => String(l._id) === p.lineId)!;
    line.amountPaidMinor = p.after;
    line.status = p.status as typeof line.status;
  }
  run.amountPaidMinor += payment.amountMinor;
  payment.reversedAt = null as never;
  payment.reversalReason = null as never;
  payment.reversalTransactionId = null as never;
  if (!isManualRun(run) && finished.size) { payment.syncedToHrms = false; payment.syncError = ""; }
  recalculate(run as unknown as RecalcRun);
  const allSettled = run.lines.every((l) => l.status === "paid" || l.status === "on_hold");
  run.status = allSettled ? "paid" : run.lines.some((l) => l.amountPaidMinor > 0) ? "partially_paid" : "approved";
  if (run.status === "paid" && !run.paidAt) run.paidAt = new Date();
  await run.save();
  if (expense) await Expense.updateOne({ _id: expense._id }, { $set: { status: "approved" }, $unset: { rejectedReason: 1 } });

  // Commission it settled, settled again: the same as when it was paid.
  if (comm.length) {
    const { CrmCommissionPayout } = await import("../modules/crm-commission/crm-commission-payout.model");
    const { CsCommissionPayout } = await import("../modules/cs-commission/cs-commission-payout.model");
    const paid = { paidAt: new Date(), paidOn: payment.paidOn, paidByName: `Payroll ${run.runNumber}`, paymentMethod: "payroll", reference: run.runNumber };
    const crmIds = comm.filter((a) => a.source === "crm_commission" || a.source === "mentor_commission").flatMap((a) => a.crmPayoutIds ?? []);
    if (crmIds.length) await CrmCommissionPayout.updateMany({ _id: { $in: crmIds }, state: "approved" }, { $set: { state: "paid", ...paid } });
    const csIds = comm.filter((a) => a.source === "cs_commission").flatMap((a) => a.csPayoutIds ?? []);
    if (csIds.length) await CsCommissionPayout.updateMany({ _id: { $in: csIds }, state: "approved" }, { $set: { state: "paid", ...paid } });
    const recIds = comm.filter((a) => a.source === "commission").flatMap((a) => a.commissionRecordIds ?? []);
    if (recIds.length) await CommissionRecord.updateMany({ _id: { $in: recIds }, status: "earned" }, { $set: { status: "paid", paidAt: payment.paidOn } });
  }
  lines.push("Written.");

  if (!isManualRun(run) && finished.size) {
    const { retrySync } = await import("../modules/payroll/payment.service");
    try {
      const r = await retrySync(orgId, String(run._id), payment.paymentId);
      lines.push(r.synced ? "HRMS: confirmed — payslip(s) paid again" : `HRMS: not confirmed (${r.message}) — use "Send to HRMS again" on the run`);
    } catch (err) {
      lines.push(`HRMS: not confirmed (${(err as Error).message}) — use "Send to HRMS again" on the run`);
    }
  }
  return { ok: true, lines, backupFile };
}

if (import.meta.main) {
  const argv = process.argv;
  const arg = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? String(argv[i + 1] ?? "") : ""; };
  if (!arg("--run") || !arg("--payment")) {
    console.log("Usage: bun src/scripts/undo-payroll-reversal.ts --run <run number> --payment <payment id> [--write]");
    process.exit(1);
  }
  const { connectDb } = await import("../config/db");
  await connectDb();
  const write = argv.includes("--write");
  const r = await undoPayrollReversal({ run: arg("--run"), payment: arg("--payment"), write });
  for (const l of r.lines) console.log(l);
  if (r.backupFile) console.log(`\nBackup: ${r.backupFile}`);
  if (r.ok && !write) console.log("\nNothing written. Check it, then run the same command with --write.");
  const mongoose = (await import("mongoose")).default;
  await mongoose.disconnect();
  process.exit(r.ok ? 0 : 1);
}
