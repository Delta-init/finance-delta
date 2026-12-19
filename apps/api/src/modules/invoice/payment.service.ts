import { Types, type PipelineStage } from "mongoose";
import type { PaymentListSummary } from "@delta/shared";
import { Invoice } from "./invoice.model";
import { paidAmountExpr, paidCurrencyExpr } from "./payment-tax-invoice";

export interface PaymentDTO {
  id: string;
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  method: string;
  amountMinor: number;
  paidOn: string;
  accountName: string;
  reference: string;
  notes: string;
  currency: string;
  createdAt: string;
  /** The invoice's salesperson (2026-11-25). */
  salespersonId: string | null;
  salespersonName: string;
}

/** What the Payments list is filtered by — the table and its cards alike. */
export interface PaymentFilters {
  invoiceId?: string;
  method?: string;
  dateFrom?: string;
  dateTo?: string;
  q?: string;
  /** Only payments on one salesperson's invoices (2026-11-25: "add a salesperson filter in the payments area"). */
  salespersonId?: string;
  /** Only payments on invoices carrying any of these tags (2026-12-19: "we need tag filter in the payment page"). */
  tagIds?: string[];
}

/**
 * One row per payment the filters match: the invoices of the organization with a payment, unwound, then the payment's
 * own filters and the search. The list and its cards (2026-11-20) both start here, so they always agree.
 */
function matchedPayments(orgId: string, params: PaymentFilters): PipelineStage[] {
  const invoiceMatch: Record<string, unknown> = {
    organizationId: new Types.ObjectId(orgId),
    "payments.0": { $exists: true },
  };
  if (params.invoiceId) invoiceMatch._id = new Types.ObjectId(params.invoiceId);
  if (params.salespersonId) invoiceMatch.salespersonId = new Types.ObjectId(params.salespersonId);
  // A payment has no tags of its own: its invoice's, any of them — as the Invoices list filters.
  if (params.tagIds?.length) invoiceMatch.tagIds = { $in: params.tagIds.map((id) => new Types.ObjectId(id)) };

  // Payment-level filters applied after $unwind
  const paymentMatch: Record<string, unknown> = {};
  if (params.method) paymentMatch["payments.method"] = params.method;
  if (params.dateFrom || params.dateTo) {
    // paidOn is a date (the day, at midnight UTC): compared as one — as text it matched nothing (2026-10-18), so the
    // page's From/To always came back empty.
    const day = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00.000Z`) : null;
    const range: Record<string, Date> = {};
    const from = params.dateFrom ? day(params.dateFrom) : null;
    const to = params.dateTo ? day(params.dateTo) : null;
    if (from) range.$gte = from;
    if (to) range.$lt = new Date(to.getTime() + 86_400_000);
    if (Object.keys(range).length) paymentMatch["payments.paidOn"] = range;
  }

  const hasPaymentFilter = Object.keys(paymentMatch).length > 0;

  // Search: match invoice number or customer name
  const searchMatch: Record<string, unknown> = {};
  if (params.q) {
    const re = new RegExp(params.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    searchMatch.$or = [{ invoiceNumber: re }, { customerName: re }];
  }

  return [
    { $match: invoiceMatch },
    { $unwind: "$payments" },
    ...(hasPaymentFilter ? [{ $match: paymentMatch }] : []),
    ...(params.q ? [{ $match: searchMatch }] : []),
  ];
}

export async function listPayments(
  orgId: string,
  params: PaymentFilters & {
    sort?: string;
    dir?: string;
    limit?: number;
    page?: number;
  },
): Promise<{ data: PaymentDTO[]; meta: { total: number; page: number; pageSize: number; totalPages: number } }> {
  const SORT_FIELDS: Record<string, string> = {
    paidOn: "payments.paidOn",
    amount: "payments.amountMinor",
    method: "payments.method",
    invoice: "invoiceNumber",
    customer: "customerName",
  };
  const sortField = SORT_FIELDS[params.sort ?? ""] ?? "payments.paidOn";
  const sortDir = params.dir === "asc" ? 1 : -1;

  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.limit ?? 25));
  const skip = (page - 1) * pageSize;

  const pipeline: PipelineStage[] = [
    ...matchedPayments(orgId, params),
    // Ending in the payment's id, so paging (and an export reading every page) never repeats or skips one.
    { $sort: { [sortField]: sortDir as 1 | -1, "payments.createdAt": -1, "payments._id": -1 } },
  ];

  const [rows, countResult] = await Promise.all([
    Invoice.aggregate([
      ...pipeline,
      { $skip: skip },
      { $limit: pageSize },
      {
        $project: {
          _id: 0,
          id: { $toString: "$payments._id" },
          invoiceId: { $toString: "$_id" },
          invoiceNumber: 1,
          customerId: { $toString: "$customerId" },
          customerName: 1,
          method: "$payments.method",
          amountMinor: "$payments.amountMinor",
          paidOn: "$payments.paidOn",
          accountName: { $ifNull: ["$payments.accountName", ""] },
          reference: { $ifNull: ["$payments.reference", ""] },
          notes: { $ifNull: ["$payments.notes", ""] },
          currency: 1,
          createdAt: { $toString: "$payments.createdAt" },
          salespersonId: { $cond: [{ $ifNull: ["$salespersonId", false] }, { $toString: "$salespersonId" }, null] },
          salespersonName: { $ifNull: ["$salespersonName", ""] },
        },
      },
    ]),
    Invoice.aggregate([...pipeline, { $count: "total" }]),
  ]);

  const total = (countResult[0]?.total as number) ?? 0;

  return {
    data: rows as PaymentDTO[],
    meta: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) },
  };
}

/*
 * The Payments list's cards (the user, 2026-11-20: "add stats cards in the payments page also"): what the same filters
 * match — how many payments, what was received, by method — a line per currency, never added together and never
 * converted.
 *
 * A payment made in another currency than its invoice's (rupees on an AED invoice: the original, or a rupee method)
 * whose amount there was recorded is counted in that currency, as it was paid — in Paid in other currencies and under
 * its method — and not in Received, as the Invoices cards do (2026-11-13). One whose amount there was never recorded
 * stays in Received at what was recorded, and the card says how many.
 */
export async function paymentSummary(orgId: string, params: PaymentFilters): Promise<PaymentListSummary> {
  const own = { $let: { vars: { c: { $toUpper: { $ifNull: ["$currency", ""] } } }, in: { $cond: [{ $eq: ["$$c", ""] }, "AED", "$$c"] } } };
  const [out] = await Invoice.aggregate<{
    total: Array<{ n: number }>;
    received: Array<{ _id: string; count: number; amountMinor: number }>;
    methods: Array<{ _id: { o: string; c: string; m: string }; count: number; amountMinor: number }>;
    foreign: Array<{ _id: { c: string; f: string }; count: number; amountMinor: number; recordedMinor: number; unknownCount: number; unknownMinor: number }>;
  }>([
    ...matchedPayments(orgId, params),
    { $addFields: { _own: own, _cur: paidCurrencyExpr("$payments"), _paid: { $ifNull: ["$payments.amountMinor", 0] } } },
    { $addFields: { _amt: paidAmountExpr("$payments", "$_cur") } },
    // Shown as it was paid when that is known: its own currency and amount; else the invoice's, as recorded.
    {
      $addFields: {
        _away: { $and: [{ $ne: ["$_cur", ""] }, { $gt: ["$_amt", 0] }] },
      },
    },
    {
      $facet: {
        total: [{ $count: "n" }],
        received: [
          { $group: { _id: "$_own", count: { $sum: 1 }, amountMinor: { $sum: { $cond: ["$_away", 0, "$_paid"] } } } },
        ],
        methods: [
          {
            $group: {
              _id: { o: "$_own", c: { $cond: ["$_away", "$_cur", "$_own"] }, m: { $ifNull: ["$payments.method", ""] } },
              count: { $sum: 1 },
              amountMinor: { $sum: { $cond: ["$_away", "$_amt", "$_paid"] } },
            },
          },
        ],
        foreign: [
          { $match: { _cur: { $ne: "" } } },
          {
            $group: {
              _id: { c: "$_own", f: "$_cur" },
              count: { $sum: { $cond: ["$_away", 1, 0] } },
              amountMinor: { $sum: { $cond: ["$_away", "$_amt", 0] } },
              recordedMinor: { $sum: { $cond: ["$_away", "$_paid", 0] } },
              unknownCount: { $sum: { $cond: ["$_away", 0, 1] } },
              unknownMinor: { $sum: { $cond: ["$_away", 0, "$_paid"] } },
            },
          },
        ],
      },
    },
  ]);

  const byCurrency = (out?.received ?? []).map((g) => {
    const methods = (out?.methods ?? [])
      .filter((m) => m._id.o === g._id && m._id.c === g._id)
      .map((m) => ({ method: m._id.m, count: m.count, amountMinor: m.amountMinor }))
      .sort((a, b) => b.amountMinor - a.amountMinor || b.count - a.count || a.method.localeCompare(b.method));
    const foreign = (out?.foreign ?? [])
      .filter((f) => f._id.c === g._id)
      .map((f) => ({
        currency: f._id.f,
        count: f.count,
        amountMinor: f.amountMinor,
        recordedMinor: f.recordedMinor,
        unknownCount: f.unknownCount,
        unknownMinor: f.unknownMinor,
        // How it was paid in that currency, by method.
        byMethod: (out?.methods ?? [])
          .filter((m) => m._id.o === g._id && m._id.c === f._id.f)
          .map((m) => ({ method: m._id.m, count: m.count, amountMinor: m.amountMinor }))
          .sort((a, b) => b.amountMinor - a.amountMinor || b.count - a.count || a.method.localeCompare(b.method)),
      }))
      .sort((a, b) => b.count - a.count || a.currency.localeCompare(b.currency));
    return { currency: g._id, count: g.count, amountMinor: g.amountMinor, byMethod: methods, ...(foreign.length ? { foreign } : {}) };
  });

  return { count: out?.total[0]?.n ?? 0, byCurrency };
}

export async function getPayment(orgId: string, paymentId: string): Promise<PaymentDTO | null> {
  const rows = await Invoice.aggregate([
    {
      $match: {
        organizationId: new Types.ObjectId(orgId),
        "payments._id": new Types.ObjectId(paymentId),
      },
    },
    { $unwind: "$payments" },
    { $match: { "payments._id": new Types.ObjectId(paymentId) } },
    {
      $project: {
        _id: 0,
        id: { $toString: "$payments._id" },
        invoiceId: { $toString: "$_id" },
        invoiceNumber: 1,
        customerId: { $toString: "$customerId" },
        customerName: 1,
        method: "$payments.method",
        amountMinor: "$payments.amountMinor",
        paidOn: "$payments.paidOn",
        accountName: { $ifNull: ["$payments.accountName", ""] },
        reference: { $ifNull: ["$payments.reference", ""] },
        notes: { $ifNull: ["$payments.notes", ""] },
        currency: 1,
        createdAt: { $toString: "$payments.createdAt" },
      },
    },
    { $limit: 1 },
  ]);
  return (rows[0] as PaymentDTO) ?? null;
}
