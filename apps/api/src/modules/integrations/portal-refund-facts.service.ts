import { Types } from "mongoose";
import { AppError } from "../../lib/http";
import { CustomerRefundModel } from "../customer-refund/customer-refund.model";
import { organizationsForPortal } from "./portal-finance-reports.service";

/**
 * GET /api/v1/service/reports/refund-facts?org&from&to&status&cursor&limit — customer refunds, for Root's performance
 * system (DPMS, 2026-12-26). Read-only.
 *
 * Ids, days, states and the amount in its own currency: no customer, payee, bank account, note or attachment. Never
 * converted and never netted against what was collected. `org` is required: no organization is picked for the caller.
 */
const DAY = /^\d{4}-\d{2}-\d{2}$/, DAY_MS = 86_400_000, MAX_DAYS = 93, MAX_LIMIT = 200, PER_MINUTE = 60;
let calls: number[] = [];

export async function refundFactsForPortal(q: Record<string, unknown>) {
  const day = (v: unknown) => { const t = typeof v === "string" && DAY.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN; return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v ? t : NaN; };
  const from = day(q.from), to = day(q.to), cursor = typeof q.cursor === "string" ? q.cursor : "";
  if (!Number.isFinite(from) || !Number.isFinite(to)) return "from and to are dates, YYYY-MM-DD";
  if (to < from) return "The period ends before it starts";
  if (to + DAY_MS - from > MAX_DAYS * DAY_MS) return `${MAX_DAYS} days at most`;
  if (cursor && !/^[a-f\d]{24}$/i.test(cursor)) return "cursor isn't one this route gave";
  const org = (await organizationsForPortal()).find((o) => o.id === q.org);
  if (!org) return "No such organization";
  const now = Date.now();
  calls = calls.filter((t) => now - t < 60_000);
  if (calls.length >= PER_MINUTE) throw new AppError("RATE_LIMITED", "Too many requests, try again in a minute");
  calls.push(now);
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(q.limit) || 100)));
  const found = await CustomerRefundModel.find(
    { organizationId: new Types.ObjectId(org.id), paidOn: { $gte: new Date(from), $lt: new Date(to + DAY_MS) }, ...(cursor ? { _id: { $gt: new Types.ObjectId(cursor) } } : {}) },
    { invoiceId: 1, status: 1, paidOn: 1, currency: 1, amountMinor: 1, "approved.at": 1, "voided.at": 1, updatedAt: 1 },
  ).sort({ _id: 1 }).limit(limit + 1).maxTimeMS(15_000).lean();
  const rows = found.slice(0, limit).map((r) => ({
    id: String(r._id), invoiceId: String(r.invoiceId), status: r.status, paidOn: r.paidOn.toISOString().slice(0, 10), currency: r.currency, amountMinor: r.amountMinor,
    approvedAt: r.approved?.at?.toISOString() ?? null, voidedAt: r.voided?.at?.toISOString() ?? null, updatedAt: r.updatedAt?.toISOString() ?? null,
  }));
  return { org: { id: org.id, currency: org.currency }, rows, nextCursor: found.length > limit ? rows[rows.length - 1]!.id : null };
}
