/**
 * A payslip's lines as HRMS has them now, less what accounts put on it themselves.
 *
 * A run copies each payslip's earnings and deductions once, when the month is imported. HRMS can change a payslip
 * after that — an advance recovered, a penalty waived — and the run learns the new net pay the next time accounts add
 * or remove something for that person, but its lines stayed as they were on the day of the import. So somebody's pay
 * read 4,000 with no deduction and 3,900 payable (the user, 2026-12-04: "there is no deduction, then how is 100
 * deducted"). This brings the lines back in step.
 *
 * Accounts' own additions and deductions are on the HRMS payslip too, as lines of their own. The run shows those under
 * "Added by accounts", so they come off here — once each, by label and amount — or they would be shown twice.
 *
 * Free of every other import, like `recalculate.ts`, so it can be tested alone.
 */

export interface MinorLine {
  label: string;
  amountMinor: number;
}

export interface OwnAdjustment {
  kind: "addition" | "deduction";
  label: string;
  amountMinor: number;
  /** What HRMS actually took of a deduction. */
  recoveredMinor: number;
}

const sum = (lines: MinorLine[]) => lines.reduce((a, l) => a + l.amountMinor, 0);
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Takes one line off for each of accounts' items: the one with its label and amount, else the one with its label. */
function without(lines: MinorLine[], items: Array<{ label: string; amountMinor: number }>): MinorLine[] {
  const rest = [...lines];
  for (const item of items) {
    let at = rest.findIndex((l) => same(l.label, item.label) && l.amountMinor === item.amountMinor);
    if (at === -1) at = rest.findIndex((l) => same(l.label, item.label));
    if (at !== -1) rest.splice(at, 1);
  }
  return rest;
}

export function payslipLinesNow(
  hrms: { earnings: MinorLine[]; deductions: MinorLine[] },
  own: OwnAdjustment[],
): { earnings: MinorLine[]; deductions: MinorLine[]; grossMinor: number; deductionsMinor: number } {
  const earnings = without(hrms.earnings, own.filter((a) => a.kind === "addition"));
  // A deduction HRMS could take nothing of has no line on the payslip.
  const deductions = without(
    hrms.deductions,
    own.filter((a) => a.kind === "deduction" && a.recoveredMinor > 0).map((a) => ({ label: a.label, amountMinor: a.recoveredMinor })),
  );
  return { earnings, deductions, grossMinor: sum(earnings), deductionsMinor: sum(deductions) };
}

/** Whether two sets of lines read the same, in the same order. */
export function sameLines(a: MinorLine[], b: MinorLine[]): boolean {
  return a.length === b.length && a.every((l, i) => l.label === b[i]!.label && l.amountMinor === b[i]!.amountMinor);
}
