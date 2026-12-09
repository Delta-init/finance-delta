/**
 * One CS's approved commission period approved again at the CS Portal's figure now (the user, 2026-12-09: loyalty
 * credits were added to a November already approved and on payroll — finance kept the amount it froze, "CS Portal counts
 * USD … now"). The four steps finance's buttons take, in order, with the same functions:
 *   1. their CS commission taken off each payroll run it is on (and off the HRMS payslip) — removeAdjustment;
 *   2. finance's approval undone, the frozen amount(s) deleted                            — revokeCsCommission;
 *   3. approved again with --reason, freezing the CS Portal's figure now                   — approveCsCommission;
 *   4. CS commission pulled into the same run(s) again                                     — pullCsCommission.
 * Refused before anything changes if a part is already paid. Stops at the first step that fails and says what is left
 * to do by hand. Step 4 pulls every approved CS commission waiting for that run, as the button does — listed first.
 *
 * Run it from apps/api on the server:
 *   bun src/scripts/cs-commission-reapprove.ts --recipient <CS Portal user id> --period 2026-11 --by <finance login email> --reason "November incl. loyalty"
 *   … the same, then --write
 *   --kind deposit for a deposit quarter (--period 2026-Q4)
 */
import { Types } from "mongoose";

const argv = process.argv;
const arg = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? String(argv[i + 1] ?? "").trim() : ""; };
const write = argv.includes("--write");
const money = (minor: number, cur: string) => `${cur} ${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const { connectDb, disconnectDb } = await import("../config/db");
const { CsCommissionPayout } = await import("../modules/cs-commission/cs-commission-payout.model");
const { PayrollRun } = await import("../modules/payroll/payroll-run.model");
const { User } = await import("../modules/user/user.model");
const { revokeCsCommission, approveCsCommission, csCommissionPeriod } = await import("../modules/cs-commission/cs-commission.service");
const { removeAdjustment, pullCsCommission } = await import("../modules/payroll/adjustments.service");

await connectDb();
try {
  const kind = (arg("--kind") || "bonus") as "bonus" | "deposit";
  const period = arg("--period");
  const recipientId = arg("--recipient");
  const reason = arg("--reason");
  const byEmail = arg("--by").toLowerCase();
  if (!period || !recipientId || !reason || !byEmail) throw new Error('Give --recipient, --period, --by <finance login email> and --reason "…"');
  const by = await User.findOne({ email: byEmail }).select("_id name").lean<any>();
  if (!by) throw new Error(`No finance login ${byEmail}`);
  const userId = String(by._id);

  const key = `${kind}:${period}:${recipientId}`;
  const payouts = await CsCommissionPayout.find({ key: { $in: [key, `${key}:inr`] } }).lean<any[]>();
  console.log(`${write ? "" : "Dry run — nothing is written.\n"}`);
  if (!payouts.length) throw new Error(`Nothing approved in finance for ${key}`);
  const name = payouts[0].personName || recipientId;
  const orgId = String(payouts.find((p) => p.part !== "inr")?.organizationId ?? payouts[0].organizationId);
  console.log(`${name} · ${kind} ${period} — approved in finance by ${payouts[0].approvedByName || "?"}:`);
  for (const p of payouts) console.log(`  ${p.part === "inr" ? "rupee part" : "main part "}  ${money(p.amountMinor, p.currency)}  ${p.state}${p.payrollRunNumber ? `, on payroll ${p.payrollRunNumber}` : ""}`);
  const paid = payouts.find((p) => p.state !== "approved");
  if (paid) throw new Error(`Their ${paid.part === "inr" ? "rupee part" : "main part"} is paid already — not approved again. Pay the difference as an addition on a later month.`);

  // The CS Portal's figure now.
  const live = await csCommissionPeriod(orgId, userId, [], true, kind, period);
  const person: any = (live as any).people?.find((x: any) => x.recipientId === recipientId);
  console.log(`  CS Portal counts now: USD ${Number(person?.totalUsd ?? 0).toFixed(2)}${person ? ` — ${money(person.payableMinor ?? person.amountMinor ?? 0, person.currency ?? "AED")}${person.inrMinor ? ` + ${money(person.inrMinor, "INR")}` : ""}` : " (not listed)"}`);

  // Step 1's adjustments, on whichever run(s) hold them.
  const steps: Array<{ run: any; externalId: string; amountMinor: number }> = [];
  for (const p of payouts.filter((x) => x.payrollRunId)) {
    const run = await PayrollRun.findById(p.payrollRunId).lean<any>();
    if (!run) throw new Error(`Payroll run ${p.payrollRunNumber} not found`);
    const adj = (run.adjustments ?? []).find((a: any) => (a.csPayoutIds ?? []).some((id: Types.ObjectId) => String(id) === String(p._id)));
    if (!adj) throw new Error(`${p.payrollRunNumber} has no line for this payout`);
    if (!steps.some((s) => s.externalId === adj.externalId)) steps.push({ run, externalId: adj.externalId, amountMinor: adj.amountMinor });
  }
  for (const s of steps) {
    console.log(`  ${s.run.runNumber} (${s.run.status}): their line ${money(s.amountMinor, s.run.currency)} comes off, then CS commission is pulled again.`);
    const others = (await CsCommissionPayout.find({ state: "approved", payrollRunId: null, lastMonth: { $lte: s.run.period }, key: { $nin: [key, `${key}:inr`] } }).select("personName period kind amountMinor currency").lean<any[]>());
    if (others.length) console.log(`    The pull also brings in what else is approved and waiting: ${others.map((o) => `${o.personName} ${o.kind} ${o.period} ${money(o.amountMinor, o.currency)}`).join("; ")}`);
  }

  if (!write) {
    console.log(`\nAdd --write to do it.`);
  } else {
    let at = "1 — take it off the payroll run";
    try {
      for (const s of steps) await removeAdjustment(String(s.run.organizationId), String(s.run._id), s.externalId);
      at = "2 — undo finance's approval (CS commission page → Undo approval)";
      await revokeCsCommission(orgId, userId, true, { kind, period, recipientId });
      at = `3 — approve again (CS commission page → Approve, reason "${reason}")`;
      await approveCsCommission(orgId, userId, true, { kind, period, recipientId, note: "", reason });
      at = "4 — pull CS commission into the run (payroll run → Pull CS commission)";
      for (const s of steps) {
        const r = await pullCsCommission(String(s.run.organizationId), String(s.run._id), { userId });
        console.log(`  ${s.run.runNumber}: ${r.message}`);
      }
    } catch (err) {
      console.error(`\nStopped at step ${at}: ${(err as Error).message}\nThe steps before it are done; finish from that step with finance's buttons.`);
      process.exitCode = 1;
    }
    const now = await CsCommissionPayout.find({ key: { $in: [key, `${key}:inr`] } }).lean<any[]>();
    console.log(`\nNow:`);
    for (const p of now) console.log(`  ${p.part === "inr" ? "rupee part" : "main part "}  ${money(p.amountMinor, p.currency)}  ${p.state}${p.payrollRunNumber ? `, on payroll ${p.payrollRunNumber}` : ""}`);
    if (!now.length) console.log("  not approved in finance");
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await disconnectDb();
}
