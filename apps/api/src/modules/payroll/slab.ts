/** The attendance deductions HRMS prices off the salary, a day at a time. */
export const ATTENDANCE_PREFIXES = ["Loss of Pay", "Late Penalty", "Early-Out Penalty"];

export const isAttendance = (label: string) => ATTENDANCE_PREFIXES.some((p) => label.startsWith(p));

/**
 * What putting somebody on their CRM salary slab changes on a payslip (2026-11-01), in minor units:
 *
 *   slab on this payslip   = slab × (salary paid ÷ contract salary)        a part month keeps its share
 *   attendance on the slab = each attendance deduction × slab ÷ contract salary, never more than the slab paid
 *   difference             = (slab on this payslip − salary paid) − (attendance on the slab − attendance HR sent)
 *
 * Positive is an addition, negative a deduction. `monthly` must be above zero.
 */
export function slabDifference(input: { monthly: number; paid: number; slab: number; attendance: number[] }) {
  const { monthly, paid, slab, attendance } = input;
  const onSlip = Math.round(slab * Math.min(1, paid / monthly));
  const hrAttendance = attendance.reduce((t, a) => t + a, 0);
  const slabAttendance = Math.min(onSlip, attendance.reduce((t, a) => t + Math.round((a * slab) / monthly), 0));
  return { onSlip, hrAttendance, slabAttendance, difference: onSlip - paid - (slabAttendance - hrAttendance) };
}

/**
 * The figures a slab item was worked out from (2026-12-04), kept on the item: the contract salary and how much of it
 * the payslip paid at the time, and the slab. Before this they were only in the item's words.
 */
export interface SlabBasis { monthlyMinor: number; paidMinor: number; slabMinor: number }

/** "AED 5,000.00" → 500000; null when it isn't an amount. */
const minorOf = (s: string | undefined) => {
  const m = /^[A-Z]{3} ([\d,]+(?:\.\d{1,2})?)$/.exec((s ?? "").trim());
  return m ? Math.round(Number(m[1]!.replace(/,/g, "")) * 100) : null;
};

/**
 * An item from before the figures were kept: the slab from its label ("Salary slab — Sales CRM A, AED 15,000.00"),
 * the contract and the payslip from its notes ("Contract AED 12,000.00, this payslip AED 12,000.00 → …"). What can't be
 * read is null.
 */
export function basisFromWords(label: string, notes: string): { slabMinor: number | null; monthlyMinor: number | null; paidMinor: number | null } {
  const slab = /, ([A-Z]{3} [\d,]+(?:\.\d{1,2})?)$/.exec(label.trim());
  const worked = /Contract ([A-Z]{3} [\d,]+(?:\.\d{1,2})?), this payslip ([A-Z]{3} [\d,]+(?:\.\d{1,2})?)/.exec(notes);
  return { slabMinor: minorOf(slab?.[1]), monthlyMinor: minorOf(worked?.[1]), paidMinor: minorOf(worked?.[2]) };
}

/**
 * Whether somebody's slab items still match their payslip (2026-12-04: HR changed three payslips' Basic after the slabs
 * were pulled, and the items stayed as first worked out). `onRun` is what their slab items come to now, signed. What
 * the slab should come to on the payslip as it is now, and the gap — zero when it matches.
 */
export function slabCheck(input: { monthly: number; paid: number; slab: number; attendance: number[]; onRun: number }) {
  const { difference, onSlip } = slabDifference(input);
  return { onSlip, shouldBe: difference, gap: difference - input.onRun };
}

/**
 * The label of a slab correction, from the item it corrects: "Salary slab — X" → "Salary slab correction — X", or
 * "Slab correction — X" where that would pass the 60 letters an HRMS payslip line holds. Never the item's own label:
 * HRMS takes a line off a payslip by its label.
 */
export function correctionLabel(label: string) {
  const rest = label.replace(/^(Salary slab correction|Salary slab|Slab correction) — /, "");
  const long = `Salary slab correction — ${rest}`;
  if (long.length <= 60) return long;
  const short = `Slab correction — ${rest}`;
  if (short.length <= 60) return short;
  // Still too long: the CRM and level are cut, the slab's amount kept.
  const amount = /, [A-Z]{3} [\d,]+(?:\.\d{1,2})?$/.exec(rest)?.[0] ?? "";
  const name = rest.slice(0, rest.length - amount.length);
  return `Slab correction — ${name.slice(0, Math.max(0, 60 - 19 - amount.length - 1))}…${amount}`.slice(0, 60);
}
