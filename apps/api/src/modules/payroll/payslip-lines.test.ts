import { describe, expect, test } from "bun:test";
import { payslipLinesNow, sameLines } from "./payslip-lines";

describe("payslipLinesNow", () => {
  test("a deduction HRMS added after the import shows", () => {
    const out = payslipLinesNow(
      { earnings: [{ label: "Basic", amountMinor: 400000 }], deductions: [{ label: "Salary advance", amountMinor: 10000 }] },
      [],
    );
    expect(out.deductions).toEqual([{ label: "Salary advance", amountMinor: 10000 }]);
    expect(out.grossMinor).toBe(400000);
    expect(out.deductionsMinor).toBe(10000);
  });

  test("accounts' own items come off, once each", () => {
    const out = payslipLinesNow(
      {
        earnings: [
          { label: "Basic", amountMinor: 500000 },
          { label: "Sales commission", amountMinor: 120000 },
          { label: "Sales commission", amountMinor: 120000 },
        ],
        deductions: [
          { label: "Loss of Pay (1d)", amountMinor: 10000 },
          { label: "Salary slab", amountMinor: 40000 },
        ],
      },
      [
        { kind: "addition", label: "Sales commission", amountMinor: 120000, recoveredMinor: 0 },
        // Asked 500, HRMS could take 400: the line on the payslip is the 400.
        { kind: "deduction", label: "Salary slab", amountMinor: 50000, recoveredMinor: 40000 },
      ],
    );
    expect(out.earnings).toEqual([{ label: "Basic", amountMinor: 500000 }, { label: "Sales commission", amountMinor: 120000 }]);
    expect(out.deductions).toEqual([{ label: "Loss of Pay (1d)", amountMinor: 10000 }]);
    expect(out.grossMinor).toBe(620000);
    expect(out.deductionsMinor).toBe(10000);
  });

  test("a deduction HRMS took nothing of removes no line", () => {
    const out = payslipLinesNow(
      { earnings: [{ label: "Basic", amountMinor: 100000 }], deductions: [{ label: "Fine", amountMinor: 5000 }] },
      [{ kind: "deduction", label: "Fine", amountMinor: 5000, recoveredMinor: 0 }],
    );
    expect(out.deductions).toEqual([{ label: "Fine", amountMinor: 5000 }]);
  });

  test("label match forgives case and spaces; falls back to label when the amount differs", () => {
    const out = payslipLinesNow(
      { earnings: [{ label: "Basic", amountMinor: 100000 }, { label: " bonus ", amountMinor: 999 }], deductions: [] },
      [{ kind: "addition", label: "Bonus", amountMinor: 1000, recoveredMinor: 0 }],
    );
    expect(out.earnings).toEqual([{ label: "Basic", amountMinor: 100000 }]);
  });
});

test("sameLines", () => {
  expect(sameLines([{ label: "a", amountMinor: 1 }], [{ label: "a", amountMinor: 1 }])).toBe(true);
  expect(sameLines([{ label: "a", amountMinor: 1 }], [{ label: "a", amountMinor: 2 }])).toBe(false);
  expect(sameLines([], [{ label: "a", amountMinor: 1 }])).toBe(false);
});
