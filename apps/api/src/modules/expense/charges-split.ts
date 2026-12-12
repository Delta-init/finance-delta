/**
 * The bank's charges on a payment, counted as bank charges (the user, 2026-12-12: "Bank charges should be recorded as
 * a separate expense allocation within the same payment"). An expense with charges stays one record and one line in
 * the account; reports that go by category read it as two parts — what was bought, under its own category, and the
 * charges under Bank Fees & Charges (a payroll payment's under "Bank Charges – WPS"). No VAT on the charges: the
 * expense's tax stays with its own part.
 */
import type { PipelineStage } from "mongoose";

export const BANK_CHARGES = {
  category: "bank_fees", categoryName: "Bank Fees & Charges", subcategory: "bank_charges", subcategoryName: "Bank Charges",
} as const;
export const BANK_CHARGES_WPS = { ...BANK_CHARGES, subcategory: "bank_charges_wps", subcategoryName: "Bank Charges – WPS" } as const;

/** The fields a split needs: select them alongside the report's own. */
export const SPLIT_FIELDS = "chargesMinor source.kind category categoryName subcategory subcategoryName amountMinor taxMinor totalMinor";

type Splittable = {
  chargesMinor?: number | null; source?: { kind?: string | null } | null;
  category?: string | null; categoryName?: string | null; subcategory?: string | null; subcategoryName?: string | null;
  amountMinor?: number | null; taxMinor?: number | null; totalMinor?: number | null;
};

/** One expense as its parts: itself, or itself less its charges plus the charges as bank charges. */
export function splitCharges<T extends Splittable>(e: T): (T & { chargesPart?: boolean })[] {
  const charges = Math.max(0, Number(e.chargesMinor) || 0);
  if (!charges) return [e];
  const as = e.source?.kind === "payroll" ? BANK_CHARGES_WPS : BANK_CHARGES;
  return [
    { ...e, amountMinor: (Number(e.amountMinor) || 0) - charges, totalMinor: (Number(e.totalMinor) || 0) - charges, chargesMinor: 0 },
    { ...e, ...as, amountMinor: charges, taxMinor: 0, totalMinor: charges, chargesMinor: 0, chargesPart: true },
  ];
}

/** Every expense of a list as its parts. */
export const splitAllCharges = <T extends Splittable>(rows: T[]) => rows.flatMap((r) => splitCharges(r));

/**
 * The same in an aggregation, right after its $match: each expense with charges becomes two documents. A $match on
 * category after these stages sees the parts.
 */
export function chargesSplitStages(): PipelineStage[] {
  const charges = { $max: [0, { $ifNull: ["$chargesMinor", 0] }] };
  const wps = { $eq: ["$source.kind", "payroll"] };
  return [
    {
      $set: {
        _parts: {
          $cond: [
            { $gt: [charges, 0] },
            [
              { main: true },
              { main: false },
            ],
            [{ main: true }],
          ],
        },
      },
    },
    { $unwind: "$_parts" },
    {
      $set: {
        category: { $cond: ["$_parts.main", "$category", BANK_CHARGES.category] },
        categoryName: { $cond: ["$_parts.main", "$categoryName", BANK_CHARGES.categoryName] },
        subcategory: { $cond: ["$_parts.main", "$subcategory", { $cond: [wps, BANK_CHARGES_WPS.subcategory, BANK_CHARGES.subcategory] }] },
        subcategoryName: { $cond: ["$_parts.main", "$subcategoryName", { $cond: [wps, BANK_CHARGES_WPS.subcategoryName, BANK_CHARGES.subcategoryName] }] },
        amountMinor: { $cond: ["$_parts.main", { $subtract: [{ $ifNull: ["$amountMinor", 0] }, charges] }, charges] },
        totalMinor: { $cond: ["$_parts.main", { $subtract: [{ $ifNull: ["$totalMinor", 0] }, charges] }, charges] },
        taxMinor: { $cond: ["$_parts.main", "$taxMinor", 0] },
        chargesPart: { $not: ["$_parts.main"] },
      },
    },
    { $unset: "_parts" },
  ];
}
