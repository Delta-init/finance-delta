import { describe, expect, it } from "bun:test";
import { basisFromWords, correctionLabel, isAttendance, slabCheck, slabDifference } from "./slab";

// Minor units throughout: 3,000.00 is 300_000.
describe("putting somebody on their CRM salary slab", () => {
  it("a slab above the contract, half a day off: Basic 4,000 and the day priced off it", () => {
    // Contract 3,000, 0.5 day off cost 50; on a 4,000 slab the half day costs 66.67 — net 3,933.33.
    const r = slabDifference({ monthly: 300_000, paid: 300_000, slab: 400_000, attendance: [5_000] });
    expect(r).toEqual({ onSlip: 400_000, hrAttendance: 5_000, slabAttendance: 6_667, difference: 98_333 });
    expect(300_000 - 5_000 + r.difference).toBe(393_333);
  });

  it("a slab below the contract is a deduction, the days off cheaper with it", () => {
    // Contract 3,500, 1.5 days off cost 175; on a 2,000 slab they cost 100 — net 1,900.
    const r = slabDifference({ monthly: 350_000, paid: 350_000, slab: 200_000, attendance: [17_500] });
    expect(r.difference).toBe(-142_500);
    expect(350_000 - 17_500 + r.difference).toBe(190_000);
  });

  it("a part month keeps its share of the slab", () => {
    // Joined mid-month: the sheet paid 1,100 of a 3,000 contract, 2 days off cost 200. A 2,000 slab → 733.33, 133.33 off.
    const r = slabDifference({ monthly: 300_000, paid: 110_000, slab: 200_000, attendance: [20_000] });
    expect(r.onSlip).toBe(73_333);
    expect(r.slabAttendance).toBe(13_333);
    expect(110_000 - 20_000 + r.difference).toBe(73_333 - 13_333);
  });

  it("each attendance line priced off the slab, never more than the slab paid", () => {
    const r = slabDifference({ monthly: 300_000, paid: 300_000, slab: 600_000, attendance: [10_000, 2_500] });
    expect(r.slabAttendance).toBe(25_000);
    const capped = slabDifference({ monthly: 300_000, paid: 30_000, slab: 300_000, attendance: [300_000] });
    expect(capped.slabAttendance).toBe(capped.onSlip);
  });

  it("no difference when the slab is the contract; a payslip paying more than the contract counts as a whole month", () => {
    expect(slabDifference({ monthly: 300_000, paid: 300_000, slab: 300_000, attendance: [5_000] }).difference).toBe(0);
    expect(slabDifference({ monthly: 300_000, paid: 320_000, slab: 400_000, attendance: [] }).onSlip).toBe(400_000);
  });

  it("knows the attendance lines by HRMS's labels, nothing else", () => {
    expect(["Loss of Pay (0.5d)", "Late Penalty (1d)", "Early-Out Penalty (2d)"].every(isAttendance)).toBe(true);
    expect(["Advance recovery", "Loan EMI", "Pension"].some(isAttendance)).toBe(false);
  });
});

// 2026-12-04: HR changed a payslip's Basic after the slab was worked out, and the slab item stayed as it was.
describe("a salary slab out of step with its payslip", () => {
  it("reads the figures back from an item's words, for items from before they were kept", () => {
    const b = basisFromWords("Salary slab — Sales CRM Level 2, AED 8,000.00", "Contract AED 6,000.00, this payslip AED 6,500.00 → AED 8,000.00 on the slab");
    expect(b).toEqual({ slabMinor: 800_000, monthlyMinor: 600_000, paidMinor: 650_000 });
    const withDays = basisFromWords(
      "Salary slab — Remote CRM L1, INR 1,25,000.50",
      "Contract INR 90,000.00, this payslip INR 45,000.00 → INR 62,500.25 on the slab; Loss of Pay (1d): INR 3,000.00 → INR 4,166.68",
    );
    expect(withDays).toEqual({ slabMinor: 12_500_050, monthlyMinor: 9_000_000, paidMinor: 4_500_000 });
    expect(basisFromWords("Bonus", "")).toEqual({ slabMinor: null, monthlyMinor: null, paidMinor: null });
  });

  it("the payslip paid less than when the slab was worked out: more slab owed", () => {
    // Worked out on a payslip of 6,500 (contract 6,000, slab 8,000): +1,500. HR made it 6,000: +2,000, so +500 more.
    expect(slabCheck({ monthly: 600_000, paid: 650_000, slab: 800_000, attendance: [], onRun: 150_000 }).gap).toBe(0);
    expect(slabCheck({ monthly: 600_000, paid: 600_000, slab: 800_000, attendance: [], onRun: 150_000 })).toEqual({ onSlip: 800_000, shouldBe: 200_000, gap: 50_000 });
  });

  it("the payslip paid more than when it was worked out: a slab below the contract takes more off", () => {
    // Contract 7,000, slab 4,000. Worked out on 5,000 paid: 4,000 × 5,000/7,000 = 2,857.14 → −2,142.86. HR made it 7,000: −3,000.
    const then = slabDifference({ monthly: 700_000, paid: 500_000, slab: 400_000, attendance: [] });
    expect(then.difference).toBe(-214_286);
    const c = slabCheck({ monthly: 700_000, paid: 700_000, slab: 400_000, attendance: [], onRun: then.difference });
    expect(c.shouldBe).toBe(-300_000);
    expect(c.gap).toBe(-85_714);
  });

  it("counts a correction already on the run, and days off priced off the slab", () => {
    const r = slabDifference({ monthly: 300_000, paid: 300_000, slab: 400_000, attendance: [5_000] });
    // The first item plus a correction already made: nothing left to do.
    expect(slabCheck({ monthly: 300_000, paid: 300_000, slab: 400_000, attendance: [5_000], onRun: r.difference - 10_000 + 10_000 }).gap).toBe(0);
    expect(slabCheck({ monthly: 300_000, paid: 300_000, slab: 400_000, attendance: [5_000], onRun: 90_000 }).gap).toBe(r.difference - 90_000);
  });

  it("names a correction after the slab, never longer than a payslip line and never the same as the item", () => {
    expect(correctionLabel("Salary slab — Sales CRM Level 2, AED 5,000.00")).toBe("Salary slab correction — Sales CRM Level 2, AED 5,000.00");
    const long = "Salary slab — Remote Bangalore CRM Senior Level 3, INR 1,25,000.00";
    expect(correctionLabel(long)).toBe("Slab correction — Remote Bangalore CRM Se…, INR 1,25,000.00");
    const longest = "Salary slab — Delta Remote Bangalore Inside Sales CRM Senior Level 3, INR 1,25,000.00";
    expect(correctionLabel(longest).endsWith(", INR 1,25,000.00")).toBe(true);
    for (const item of [long, longest, "Salary slab — Sales CRM Level 2, AED 5,000.00"]) {
      const c = correctionLabel(item);
      expect(c.length).toBeLessThanOrEqual(60);
      expect(c).not.toBe(item);
      expect(c.startsWith("Salary slab correction — ") || c.startsWith("Slab correction — ")).toBe(true);
      expect(correctionLabel(c)).toBe(c);
    }
    // A correction of a correction reads the same, not "correction — correction".
    expect(correctionLabel(correctionLabel("Salary slab — Sales CRM Level 2, AED 5,000.00"))).toBe("Salary slab correction — Sales CRM Level 2, AED 5,000.00");
  });
});
