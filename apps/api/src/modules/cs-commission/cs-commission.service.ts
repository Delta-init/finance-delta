import { Types } from "mongoose";
import {
  CS_AED_PER_USD, CS_INR_PER_USD, EXPENSE_DEFAULTS, computeExpenseTax, csAdjustmentNetMinor, hasPermission, resolveCategoryName,
  type AddCsCommissionAdjustmentInput, type CsCommissionAdjustment, type RemoveCsCommissionAdjustmentInput, type ResumeCsCommissionInput, type StopCsCommissionInput,
  type ApproveCsCommissionInput, type CsCommissionKind, type CsCommissionMeeting, type CsCommissionPayoutView, type CsCommissionPerson, type CsCommissionPeriod,
  type CsCommissionState, type PayCsCommissionInput, type RecordCsCommissionPaymentInput, type RevokeCsCommissionInput,
  type CsCommissionPool, type CsCommissionPoolShare, type SplitCsCommissionPoolInput, type CsCommissionPart,
} from "@delta/shared";
import { AppError } from "../../lib/http";
import {
  CsCommissionRefusedError, addPortalCsAdjustment, approvePortalCsCommission, portalCsCommission, removePortalCsAdjustment, resumePortalCsCommission,
  splitPortalCsPool, stopPortalCsCommission, unapprovePortalCsCommission, type PortalCsAdjustment, type PortalCsCommissionPerson, type PortalCsMeeting,
} from "../../lib/commission-client";
import { User } from "../user/user.model";
import { Organization } from "../organization/organization.model";
import { Department } from "../department/department.model";
import { Expense } from "../expense/expense.model";
import { placeExpenseInBank, uploadFormFile } from "../expense/expense.service";
import { resolveExpenseCategory } from "../expense-category/expense-category.service";
import { nextNumber } from "../sequence/sequence.service";
import { isManager } from "../late-entry/late-entry.service";
import type { ParsedFile } from "../../middleware/upload";
import { CsCommissionPayout } from "./cs-commission-payout.model";
import { Invoice } from "../invoice/invoice.model";
import { TetraDepositModel } from "../tetra-deposit/tetra-deposit.model";
import { COURSE_INVOICE_SOURCE } from "../tetra-deposit/course-invoice";

/*
 * The CS Portal's commission in finance (the user, 2026-11-03) — see cs-commission.schema.ts. A period's commission
 * is read live from the CS Portal (POST /api/v1/integrations/finance/cs-commission, finance's own secret); approvals
 * and payments are kept here. A manager approves a CS's period — which is the CS Portal's Finance step, so it
 * releases their credits there — its amount frozen; accounts pay it with the receipt (a paid expense in its method's
 * bank or cash book), or a payroll run's "Pull commission" pays it with the CS's salary.
 */

const keyOf = (kind: string, period: string, recipientId: string) => `${kind}:${period}:${recipientId}`;
const currencyOf = (location: string): "AED" | "INR" => (location === "bangalore" ? "INR" : "AED");
/** USD at the CS Portal's fixed rate, in the CS's currency's minor units. */
const minorOf = (usd: number, currency: string) => Math.round((Number(usd) || 0) * (currency === "INR" ? CS_INR_PER_USD : CS_AED_PER_USD) * 100);
/** Their rupee part's own payout (2026-12-04): the same period and person, apart. */
const inrKeyOf = (key: string) => `${key}:inr`;
const keyOfPart = (key: string, part: CsCommissionPart | undefined) => (part === "inr" ? inrKeyOf(key) : key);
/**
 * An amount with what of it came from rupee payments (2026-12-04, see cs-commission.schema.ts): `inr` rupees standing
 * for `inrUsd` of its dollars. Somebody paid in rupees: one figure — those rupees as they are, the rest at the fixed
 * rate. Somebody paid in AED: the rest in AED (`minor`), and the rupees apart (`inrMinor`), never added.
 */
function splitOf(usd: number, inr: number | undefined, inrUsd: number | undefined, currency: string): { minor: number; inrMinor: number } {
  const whole = Number(usd) || 0, rupees = Math.round((Number(inr) || 0) * 100), stands = Number(inrUsd) || 0;
  if (!rupees && !stands) return { minor: minorOf(whole, currency), inrMinor: 0 };
  return currency === "INR" ? { minor: minorOf(whole - stands, "INR") + rupees, inrMinor: 0 } : { minor: minorOf(whole - stands, currency), inrMinor: rupees };
}
/** A line's rupee fields for the page — none when it has no rupee part. */
const rupeeLine = (c: { base_inr?: number; amount_inr?: number; inr_usd?: number }, currency: string) => {
  const inrMinor = splitOf(0, c.amount_inr, c.inr_usd, currency).inrMinor;
  const baseInrMinor = Math.round((Number(c.base_inr) || 0) * 100);
  return { ...(inrMinor ? { inrMinor } : {}), ...(baseInrMinor ? { baseInrMinor } : {}) };
};
/** A period's last month: YYYY-MM, or a quarter's third month. */
export const lastMonthOf = (kind: CsCommissionKind, period: string) => {
  if (kind === "bonus") return period;
  const [y, q] = period.split("-Q");
  return `${y}-${String(Number(q) * 3).padStart(2, "0")}`;
};
const monthName = (m: string) => new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${m}-01T00:00:00Z`));
/** "Bonus, September 2026" / "Deposit, Q3 2026". */
export const periodLabel = (kind: string, period: string) =>
  kind === "bonus" ? `Bonus, ${monthName(period)}` : `Deposit, ${period.replace(/^(\d{4})-(Q\d)$/, "$2 $1")}`;

async function userName(userId: string): Promise<string> {
  return (await User.findById(userId).select("name").lean<{ name?: string } | null>())?.name ?? "";
}

/** The CS Portal's answer, or why it couldn't give one, said plainly. */
async function fromPortal<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (err) {
    if (err instanceof CsCommissionRefusedError) throw new AppError(err.status === 400 ? "VALIDATION_ERROR" : "CONFLICT", err.message);
    throw new AppError("UNAVAILABLE", (err as Error).message);
  }
}

/** The CS Portal's additions and deductions, as finance's own (2026-11-13). */
const adjustmentsOf = (list: PortalCsAdjustment[] | undefined): CsCommissionAdjustment[] =>
  (list ?? []).map((a) => ({ id: a.id, type: a.type === "deduction" ? "deduction" : "addition", amountMinor: Number(a.amount_minor) || 0, currency: String(a.currency || ""), reason: a.reason ?? "", by: a.by ?? "", at: a.at ?? "" }));
const moneyOf = (minor: number, currency: string) => `${currency} ${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The meeting behind a line, in its person's currency (2026-12-03). */
const meetingView = (m: PortalCsMeeting | null | undefined, currency: string): CsCommissionMeeting | null => (m ? {
  name: m.name ?? "", none: m.none === true, chief: m.chief === true, stopped: m.stopped === true,
  percentage: Number(m.percentage) || 0, baseMinor: minorOf(m.base_usd, currency), amountMinor: minorOf(m.amount_usd, currency), amountUsd: Number(m.amount_usd) || 0,
  chiefPercentage: Number(m.chief_percentage) || 0, chiefMinor: minorOf(m.chief_usd, currency), chiefUsd: Number(m.chief_usd) || 0,
} : null);

const stateOf = (p: PortalCsCommissionPerson, payout: any): CsCommissionState => {
  if (payout) return payout.state;
  const s = p.approval.overall_status;
  if (s === "rejected") return "rejected";
  return s === "pending_finance_approval" || s === "released" ? "ready" : "waiting";
};

/** A period, per CS: their credits and total in their currency, where the CS Portal's chain has got, and our payout. */
export async function csCommissionPeriod(orgId: string, userId: string, permissions: string[], isSuperAdmin: boolean, kind: CsCommissionKind, period: string): Promise<CsCommissionPeriod> {
  const [portal, payouts] = await Promise.all([
    fromPortal(() => portalCsCommission(kind, period)),
    CsCommissionPayout.find({ kind, period }).lean<any[]>(),
  ]);
  const byRecipient = new Map(payouts.filter((p) => p.part !== "inr").map((p) => [String(p.recipientId), p]));
  // Their rupee part's payout, apart (2026-12-04).
  const inrByRecipient = new Map(payouts.filter((p) => p.part === "inr").map((p) => [String(p.recipientId), p]));
  const orgIds = [...new Set(payouts.map((p) => String(p.organizationId)))];
  const expenseIds = payouts.map((p) => p.expenseId).filter(Boolean);
  const [orgs, expenses] = await Promise.all([
    orgIds.length ? Organization.find({ _id: { $in: orgIds } }).select("name").lean<any[]>() : [],
    expenseIds.length ? Expense.find({ _id: { $in: expenseIds } }).select("expenseNumber status").lean<any[]>() : [],
  ]);
  const orgName = new Map(orgs.map((o) => [String(o._id), String(o.name ?? "")]));
  const expenseOf = new Map(expenses.map((e) => [String(e._id), e]));
  const view = (p: any): CsCommissionPayoutView => {
    const e = p.expenseId ? expenseOf.get(String(p.expenseId)) : null;
    return {
      state: p.state, amountMinor: p.amountMinor, currency: p.currency ?? "AED", amountUsd: p.amountUsd ?? 0,
      approvedByName: p.approvedByName ?? "", approvedAt: new Date(p.approvedAt).toISOString(), approvalNote: p.approvalNote ?? "",
      ...(p.beforePortal ? { beforePortal: true } : {}),
      ...(Array.isArray(p.adjustments) && p.adjustments.length ? { baseMinor: p.baseMinor ?? p.amountMinor, adjustments: p.adjustments } : {}),
      ...(p.state === "paid" ? {
        paidByName: p.paidByName ?? "", paidOn: p.paidOn ? new Date(p.paidOn).toISOString().slice(0, 10) : "", paymentMethod: p.paymentMethod ?? "",
        reference: p.reference ?? "",
        expense: e ? { id: String(e._id), expenseNumber: String(e.expenseNumber), status: String(e.status) } : p.expenseNumber ? { id: String(p.expenseId ?? ""), expenseNumber: p.expenseNumber, status: "gone" } : null,
        receipt: p.receipt?.url ? { name: p.receipt.name ?? "Receipt", url: p.receipt.url } : null,
      } : {}),
      orgId: String(p.organizationId), orgName: orgName.get(String(p.organizationId)) ?? "", payrollRunNumber: p.payrollRunNumber ?? "",
    };
  };

  // Each credit's course invoice (the user, 2026-11-07: "click the invoice and see it, as the CRM commission's") — by
  // the funding request it came from (finance's bonus record of it). A CS Portal that doesn't say which request: by
  // the student and what they paid that day — a course payment's commission is on the AED paid, at 3.67 — when exactly
  // one of their course payments here has it ("still not showing the invoice", 2026-11-07: the transaction id it
  // used to try is not kept on the record here, so nothing matched). None, or two alike: no invoice, never a guess.
  // The pools' accruals too (2026-11-07): each is a % of one bonus or deposit, with its invoice like a CS's credit.
  const credits = [...portal.people.flatMap((p) => p.credits), ...portal.people.flatMap((p) => (p.pool ?? []).flatMap((g) => g.credits))];
  const fundingIds = [...new Set(credits.map((c) => c.funding_id ?? "").filter(Boolean))];
  const unnamed = [...new Set(credits.filter((c) => !c.funding_id && c.student).map((c) => c.student.trim()))];
  const requests = fundingIds.length || unnamed.length
    ? await TetraDepositModel.find({ $or: [
      ...(fundingIds.length ? [{ externalId: { $in: fundingIds } }] : []),
      ...(unnamed.length ? [{ "student.name": { $in: unnamed } }] : []),
    ], "courseInvoice.invoiceId": { $exists: true } })
      .collation({ locale: "en", strength: 2 })
      .select("externalId student.name coursePayment.paidTodayAed courseInvoice.invoiceId").lean<any[]>()
    : [];
  const invoiceIds = [...new Set(requests.map((r) => String(r.courseInvoice?.invoiceId ?? "")).filter(Boolean))];
  const invoices = invoiceIds.length
    ? await Invoice.find({ _id: { $in: invoiceIds } }).select("invoiceNumber organizationId").lean<any[]>()
    : [];
  const invoiceById = new Map(invoices.map((i) => [String(i._id), { id: String(i._id), number: String(i.invoiceNumber ?? ""), orgId: String(i.organizationId) }]));
  const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  const invoiceOf = (c: { fundingId: string; student: string; baseUsd: number }) => {
    let r = c.fundingId ? requests.find((x) => x.externalId === c.fundingId) : undefined;
    if (!r && !c.fundingId && c.student) {
      const paidAed = (Number(c.baseUsd) || 0) * CS_AED_PER_USD;
      const same = requests.filter((x) => norm(String(x.student?.name ?? "")) === norm(c.student)
        && Math.abs((Number(x.coursePayment?.paidTodayAed) || -1e9) - paidAed) < 1.5);
      r = same.length === 1 ? same[0] : undefined;
    }
    return r ? invoiceById.get(String(r.courseInvoice?.invoiceId)) ?? null : null;
  };

  const people: CsCommissionPerson[] = portal.people.map((p) => {
    const payout = byRecipient.get(p.recipient_id) ?? null;
    const currency = currencyOf(p.location);
    // Their share of the Senior/Junior pools not split yet (2026-11-07): Juniors and Seniors are paid through their
    // Chief's pool, split when the period has ended — until then this is what splitting would pay them.
    const pool: CsCommissionPoolShare[] = (p.pool ?? []).map((g) => ({
      groupId: g.group_id, groupName: g.group_name, method: g.method, totalUsd: g.total_usd, totalMinor: minorOf(g.total_usd, currency),
      members: g.members.map((m) => m.name), shareUsd: g.share_usd, shareMinor: minorOf(g.share_usd, currency),
      memberShares: g.members.filter((m) => m.share_usd !== undefined)
        .map((m) => ({ name: m.name, shareUsd: m.share_usd ?? 0, shareMinor: minorOf(m.share_usd ?? 0, currency) })),
      credits: g.credits.map((c) => ({
        id: c.id, date: c.date, student: c.student, method: c.method, level: c.level, position: c.position, percentage: c.percentage,
        amountUsd: c.amount_usd, amountMinor: splitOf(c.amount_usd, c.amount_inr, c.inr_usd, currency).minor, heldBy: c.held_by, ...rupeeLine(c, currency),
        baseUsd: c.base_usd, baseMinor: minorOf(c.base_usd, currency), txnId: c.txn_id, initiator: c.initiator, fundingId: c.funding_id ?? "",
        invoice: invoiceOf({ fundingId: c.funding_id ?? "", student: c.student, baseUsd: c.base_usd }),
        meeting: meetingView(c.meeting, currency),
      })),
    }));
    // Additions and deductions (2026-11-13), in their own currency: what approving the period now would pay.
    const adjustments = adjustmentsOf(p.adjustments);
    const adjustmentMinor = csAdjustmentNetMinor(adjustments, currency);
    // What came from rupee payments, apart for somebody paid in AED (2026-12-04) — their own, then with their pools'.
    const own = splitOf(p.total_usd, p.total_inr, p.total_inr_usd, currency);
    const withPool = splitOf(p.total_usd + (p.pool_usd ?? 0), (p.total_inr ?? 0) + (p.pool_inr ?? 0), (p.total_inr_usd ?? 0) + (p.pool_inr_usd ?? 0), currency);
    const inrPayout = inrByRecipient.get(p.recipient_id) ?? null;
    return {
      stopped: p.stopped ?? null, adjustments, adjustmentMinor, payableMinor: Math.max(0, own.minor + adjustmentMinor),
      recipientId: p.recipient_id, name: p.name, email: p.email, location: p.location, currency, totalUsd: p.total_usd,
      amountMinor: own.minor,
      ...(own.inrMinor || withPool.inrMinor || inrPayout ? { inrMinor: own.inrMinor, poolInrMinor: withPool.inrMinor - own.inrMinor, inrPayout: inrPayout ? view(inrPayout) : null } : {}),
      // Converted with their own credits as one sum, so the two together never come out a fils off the whole.
      poolUsd: p.pool_usd ?? 0, poolMinor: withPool.minor - own.minor, pool,
      credits: p.credits.map((c) => ({
        id: c.id, date: c.date, student: c.student, method: c.method, level: c.level, position: c.position, percentage: c.percentage,
        baseUsd: c.base_usd, amountUsd: c.amount_usd, baseMinor: minorOf(c.base_usd, currency), amountMinor: splitOf(c.amount_usd, c.amount_inr, c.inr_usd, currency).minor,
        ...rupeeLine(c, currency),
        status: c.status, txnId: c.txn_id, initiator: c.initiator, fundingId: c.funding_id ?? "",
        invoice: c.from_pool ? null : invoiceOf({ fundingId: c.funding_id ?? "", student: c.student, baseUsd: c.base_usd }),
        meeting: meetingView(c.meeting, currency),
        ...(c.from_pool ? { fromPool: true } : {}),
      })),
      approval: {
        overall: p.approval.overall_status, broker: p.approval.broker, academic: p.approval.academic, finance: p.approval.finance,
        releasedAt: p.approval.released_at, releasedBy: p.approval.released_by, byFinance: p.approval.by_finance,
        ...(p.approval.finance_override ? { override: true, overrideReason: p.approval.override_reason ?? "" } : {}),
      },
      // Only a rupee part approved (nothing else of theirs to pay): approved all the same.
      state: stateOf(p, payout ?? inrPayout),
      payout: payout ? view(payout) : null,
    };
  });
  // Approved or paid, yet no longer in the CS Portal's period (its credits gone): still shown, so nothing paid goes missing.
  for (const p of payouts) {
    if (people.some((x) => x.recipientId === String(p.recipientId))) continue;
    const empty = { status: "", by: "", at: null };
    const main = byRecipient.get(String(p.recipientId)) ?? null, inr = inrByRecipient.get(String(p.recipientId)) ?? null;
    people.push({
      recipientId: String(p.recipientId), name: p.personName ?? "", email: p.email ?? "", location: p.location ?? "dubai", currency: currencyOf(p.location ?? "dubai"),
      totalUsd: 0, amountMinor: 0, credits: [], poolUsd: 0, poolMinor: 0, pool: [],
      approval: { overall: "", broker: empty, academic: empty, finance: empty, releasedAt: null, releasedBy: "", byFinance: false },
      state: (main ?? p).state, payout: main ? view(main) : null,
      ...(inr ? { inrMinor: 0, poolInrMinor: 0, inrPayout: view(inr) } : {}),
    });
  }

  const totals = new Map<string, { currency: string; amountMinor: number; approvedMinor: number; paidMinor: number }>();
  for (const p of people) {
    const t = totals.get(p.currency) ?? { currency: p.currency, amountMinor: 0, approvedMinor: 0, paidMinor: 0 };
    // What the period comes to: the pools' shares too, before they're split.
    t.amountMinor += p.amountMinor + (p.poolMinor ?? 0);
    if (p.payout?.state === "approved") t.approvedMinor += p.payout.amountMinor;
    if (p.payout?.state === "paid") t.paidMinor += p.payout.amountMinor;
    totals.set(p.currency, t);
    // Their rupee part counts with the rupees (2026-12-04).
    const rupees = (p.inrMinor ?? 0) + (p.poolInrMinor ?? 0);
    if (rupees || p.inrPayout) {
      const r = totals.get("INR") ?? { currency: "INR", amountMinor: 0, approvedMinor: 0, paidMinor: 0 };
      r.amountMinor += rupees;
      if (p.inrPayout?.state === "approved") r.approvedMinor += p.inrPayout.amountMinor;
      if (p.inrPayout?.state === "paid") r.paidMinor += p.inrPayout.amountMinor;
      totals.set("INR", r);
    }
  }
  const pools: CsCommissionPool[] = (portal.pools ?? []).map((g) => {
    const currency = currencyOf(g.members[0]?.location ?? "dubai");
    return {
      groupId: g.group_id, groupName: g.group_name, method: g.method, currency, totalUsd: g.total_usd, totalMinor: minorOf(g.total_usd, currency),
      shareUsd: g.share_usd, shareMinor: minorOf(g.share_usd, currency),
      members: g.members.map((m) => ({ ...m, ...(m.share_usd !== undefined ? { shareUsd: m.share_usd, shareMinor: minorOf(m.share_usd, currency) } : {}) })),
    };
  });
  return {
    kind, period, ended: portal.ended, people, totals: [...totals.values()], pools,
    canApprove: isSuperAdmin || (await isManager(orgId, userId)),
    canPay: isSuperAdmin || hasPermission(permissions, "commission:write"),
  };
}

/**
 * A manager approves a CS's period: the CS Portal's Finance step (their credits released there), then the amount
 * frozen here. Once the broker admin and academic head have approved it there — or a Super Admin released it — or,
 * with a reason, before them (the user, 2026-12-04: "we need approve option so it can pull on the payroll"): released
 * there as finance's, the reason kept on the release, and the approved amount then pulled into payroll.
 */
export async function approveCsCommission(orgId: string, userId: string, isSuperAdmin: boolean, input: ApproveCsCommissionInput, early?: { reason: string }) {
  if (!isSuperAdmin && !(await isManager(orgId, userId))) throw new AppError("FORBIDDEN", "Only somebody tagged Manager approves commission");
  const key = keyOf(input.kind, input.period, input.recipientId);
  if (await CsCommissionPayout.exists({ key: { $in: [key, inrKeyOf(key)] } })) throw new AppError("CONFLICT", "It is already approved here");
  const by = await userName(userId);
  const ask = (e?: { reason: string }) => approvePortalCsCommission(input.kind, input.period, input.recipientId, by || "Finance", e);
  const done = await fromPortal(async () => {
    try {
      return await ask(early);
    } catch (err) {
      // Somebody whose counting is stopped, in a period still running (2026-11-13): the CS Portal's broker admin and
      // academic head cannot approve an open period, so finance's approval is the one there is — released there as
      // finance's, with the reason their counting was stopped. Anybody else waits for them as before.
      if (early || !(err instanceof CsCommissionRefusedError) || err.code !== "NOT_READY") throw err;
      if (input.reason) return ask({ reason: input.reason });
      const list = await portalCsCommission(input.kind, input.period);
      const person = list.people.find((x) => x.recipient_id === input.recipientId);
      if (list.ended || !person?.stopped) {
        throw new CsCommissionRefusedError(`${err.message} Give a reason to approve it before them.`.trim(), 409, "NOT_READY");
      }
      return ask({ reason: `Commission counting stopped — ${person.stopped.reason}`.slice(0, 300) });
    }
  });
  const currency = currencyOf(done.location);
  // What is frozen and paid (2026-11-13): the commission plus the period's additions, less its deductions — as the
  // CS Portal has them at this release.
  const adjustments = adjustmentsOf(done.adjustments).filter((a) => a.currency.toUpperCase() === currency);
  // What came from rupee payments is frozen apart, in rupees, for somebody paid in AED (2026-12-04).
  const split = splitOf(done.total_usd, done.total_inr, done.total_inr_usd, currency);
  const baseMinor = split.minor;
  const amountMinor = baseMinor + csAdjustmentNetMinor(adjustments, currency);
  const inrUsd = split.inrMinor ? Number(done.total_inr_usd) || 0 : 0;
  if (amountMinor < 0 || !(amountMinor > 0 || split.inrMinor > 0)) {
    // Released there a moment ago, and nothing to pay here: put it back, so it is not left released and unpaid.
    if (!done.already) await unapprovePortalCsCommission(input.kind, input.period, input.recipientId, by || "Finance").catch(() => undefined);
    throw new AppError("CONFLICT", adjustments.length && baseMinor > 0
      ? `Nothing is payable to ${done.name || "them"} for ${periodLabel(input.kind, input.period)}: the deductions come to the whole commission or more.`
      : `Nothing is payable to ${done.name || "them"} for ${periodLabel(input.kind, input.period)}.`);
  }
  const common = {
    organizationId: new Types.ObjectId(orgId), kind: input.kind, period: input.period, lastMonth: lastMonthOf(input.kind, input.period),
    recipientId: input.recipientId, personName: done.name, email: done.email, location: done.location, creditIds: done.credit_ids, state: "approved" as const,
    approvedById: new Types.ObjectId(userId), approvedByName: by, approvedAt: new Date(), approvalNote: input.note || input.reason || "",
    beforePortal: done.finance_override === true,
  };
  const made: string[] = [];
  try {
    // Nothing but rupees to pay them (and no addition): only the rupee part is made.
    if (amountMinor > 0) {
      await CsCommissionPayout.create({ ...common, key, part: "main", currency, amountMinor, amountUsd: Math.max(0, done.total_usd - inrUsd), ...(adjustments.length ? { baseMinor, adjustments } : {}) });
      made.push(key);
    }
    if (split.inrMinor > 0) {
      await CsCommissionPayout.create({ ...common, key: inrKeyOf(key), part: "inr", currency: "INR", amountMinor: split.inrMinor, amountUsd: inrUsd });
      made.push(inrKeyOf(key));
    }
  } catch (err) {
    // Both or neither: one made a moment ago goes again.
    if (made.length) await CsCommissionPayout.deleteMany({ key: { $in: made }, state: "approved", payrollRunId: null }).catch(() => undefined);
    if ((err as { code?: number }).code === 11000) throw new AppError("CONFLICT", "It is already approved here");
    throw err;
  }
  return { approved: true, alreadyReleased: done.already, ...(split.inrMinor > 0 ? { inrMinor: split.inrMinor } : {}) };
}

/**
 * Split a Senior/Junior pool (the user, 2026-11-07: "why are the junior and senior mentors not visible here"): one
 * Chief's pool of an ended period paid out in the CS Portal, as its Distribute button does — each member their own share,
 * what their position's % put in (2026-11-07; it was equal) —
 * each then has the share as their own commission there, approved by the broker admin and academic head as usual.
 * A manager, with commission:write (the route). It can't be undone, here or there.
 */
export async function splitCsCommissionPool(orgId: string, userId: string, isSuperAdmin: boolean, input: SplitCsCommissionPoolInput) {
  if (!isSuperAdmin && !(await isManager(orgId, userId))) throw new AppError("FORBIDDEN", "Only somebody tagged Manager splits a pool");
  const by = (await userName(userId)) || "Finance";
  const done = await fromPortal(() => splitPortalCsPool(input.kind, input.period, input.poolGroupId, input.method, by));
  if (!done.split.length) throw new AppError("CONFLICT", "Nothing in that pool to split — split already, or empty.");
  return { split: done.split.map((g) => ({ method: g.method, totalUsd: g.pool_total, members: g.members, shareUsd: g.share_each,
    shares: (g.shares ?? []).map((s) => ({ name: s.name, shareUsd: s.share_usd })) })) };
}

/**
 * A credit's course invoice, whole, for the CS commission page's pop-up (the user, 2026-11-07: "click the invoice and
 * see it, like the CRM commission breakdown") — from any organization, as the page reads every CS; only an invoice a
 * CS Portal course payment made, nothing else. Read-only.
 */
export async function csCommissionInvoice(id: string) {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Invoice not found");
  const inv = await Invoice.findById(id).select("organizationId external.source").lean<any>();
  if (!inv || inv.external?.source !== COURSE_INVOICE_SOURCE) throw new AppError("NOT_FOUND", "Invoice not found");
  const { getInvoice } = await import("../invoice/invoice.service");
  const org = await Organization.findById(inv.organizationId).select("name").lean<{ name?: string } | null>();
  return { invoice: await getInvoice(String(inv.organizationId), id, { all: true }), orgId: String(inv.organizationId), orgName: org?.name ?? "" };
}

/** A manager takes an approval back — only before it is paid; the CS Portal's Finance step goes back with it. */
export async function revokeCsCommission(orgId: string, userId: string, isSuperAdmin: boolean, input: RevokeCsCommissionInput) {
  if (!isSuperAdmin && !(await isManager(orgId, userId))) throw new AppError("FORBIDDEN", "Only somebody tagged Manager approves commission");
  const key = keyOf(input.kind, input.period, input.recipientId);
  // The approval is one release in the CS Portal for both their amounts (2026-12-04): it goes back only while neither
  // is paid or on a payroll run.
  const keys = [key, inrKeyOf(key)];
  const mine = await CsCommissionPayout.find({ key: { $in: keys } }).select("state part payrollRunId payrollRunNumber").lean<any[]>();
  if (!mine.length || mine.every((p) => p.state !== "approved")) throw new AppError("CONFLICT", "It is not waiting to be paid — paid already, or not approved");
  const paid = mine.find((p) => p.state !== "approved");
  if (paid) throw new AppError("CONFLICT", `Their ${paid.part === "inr" ? "rupee part" : "AED part"} is paid already — the approval can't be taken back.`);
  const onRun = mine.find((p) => p.payrollRunId);
  if (onRun) throw new AppError("CONFLICT", `It is on payroll ${onRun.payrollRunNumber} — take it off the run first`);
  try {
    await unapprovePortalCsCommission(input.kind, input.period, input.recipientId, (await userName(userId)) || "Finance");
  } catch (err) {
    // Released by a Super Admin in the CS Portal, not by us: our approval goes, theirs stays.
    if (!(err instanceof CsCommissionRefusedError && err.code === "NOT_FINANCES")) {
      throw err instanceof CsCommissionRefusedError ? new AppError("CONFLICT", err.message) : new AppError("UNAVAILABLE", (err as Error).message);
    }
  }
  const r = await CsCommissionPayout.deleteMany({ key: { $in: keys }, state: "approved", payrollRunId: null });
  if (!r.deletedCount) throw new AppError("CONFLICT", "It is not waiting to be paid — paid already, or not approved");
  return { revoked: true };
}

/* ── Stop counting, and additions and deductions (the user, 2026-11-13) — see cs-commission.schema.ts ────────────── */

const mustBeManager = async (orgId: string, userId: string, isSuperAdmin: boolean, what: string) => {
  if (!isSuperAdmin && !(await isManager(orgId, userId))) throw new AppError("FORBIDDEN", `Only somebody tagged Manager ${what}`);
};

/** A CS's commission stops being counted from now: the CS Portal credits them nothing more until it is resumed. */
export async function stopCsCommission(orgId: string, userId: string, isSuperAdmin: boolean, input: StopCsCommissionInput) {
  await mustBeManager(orgId, userId, isSuperAdmin, "stops a CS's commission");
  const done = await fromPortal(async () => stopPortalCsCommission(input.recipientId, (await userName(userId)) || "Finance", input.reason));
  return { stopped: done.stopped, already: done.already === true };
}

/** …and counted again from now. What was not credited in between stays uncredited. */
export async function resumeCsCommission(orgId: string, userId: string, isSuperAdmin: boolean, input: ResumeCsCommissionInput) {
  await mustBeManager(orgId, userId, isSuperAdmin, "resumes a CS's commission");
  return fromPortal(async () => resumePortalCsCommission(input.recipientId, (await userName(userId)) || "Finance"));
}

/**
 * An addition or a deduction on a CS's period, in their own currency — only before the period is approved here, and a
 * deduction never past what there is: the commission and its additions, less the deductions already on it.
 */
export async function addCsCommissionAdjustment(orgId: string, userId: string, isSuperAdmin: boolean, input: AddCsCommissionAdjustmentInput) {
  await mustBeManager(orgId, userId, isSuperAdmin, "adds to or deducts from a commission");
  const key = keyOf(input.kind, input.period, input.recipientId);
  if (await CsCommissionPayout.exists({ key: { $in: [key, inrKeyOf(key)] } })) throw new AppError("CONFLICT", "It is approved already — take the approval back first");
  const portal = await fromPortal(() => portalCsCommission(input.kind, input.period));
  const person = portal.people.find((p) => p.recipient_id === input.recipientId);
  if (!person) throw new AppError("NOT_FOUND", `They have no commission for ${periodLabel(input.kind, input.period)}`);
  const currency = currencyOf(person.location);
  if (input.type === "deduction") {
    // Of what is paid in their own currency: a rupee part is apart, and no deduction comes off it.
    const left = splitOf(person.total_usd, person.total_inr, person.total_inr_usd, currency).minor + csAdjustmentNetMinor(adjustmentsOf(person.adjustments), currency);
    if (input.amountMinor > left) {
      throw new AppError("VALIDATION_ERROR", `A deduction can't be more than what there is to pay — ${moneyOf(Math.max(0, left), currency)} for ${periodLabel(input.kind, input.period)}.`);
    }
  }
  const done = await fromPortal(async () => addPortalCsAdjustment({
    kind: input.kind, period: input.period, recipientId: input.recipientId, type: input.type, amountMinor: input.amountMinor, currency,
    reason: input.reason, by: (await userName(userId)) || "Finance",
  }));
  return { adjustment: adjustmentsOf([done.adjustment])[0] };
}

/** One taken off again — before the period is approved; never one that would leave the deductions past what there is. */
export async function removeCsCommissionAdjustment(orgId: string, userId: string, isSuperAdmin: boolean, input: RemoveCsCommissionAdjustmentInput) {
  await mustBeManager(orgId, userId, isSuperAdmin, "adds to or deducts from a commission");
  const key = keyOf(input.kind, input.period, input.recipientId);
  if (await CsCommissionPayout.exists({ key: { $in: [key, inrKeyOf(key)] } })) throw new AppError("CONFLICT", "It is approved already — take the approval back first");
  const portal = await fromPortal(() => portalCsCommission(input.kind, input.period));
  const person = portal.people.find((p) => p.recipient_id === input.recipientId);
  const mine = adjustmentsOf(person?.adjustments);
  const target = mine.find((a) => a.id === input.id);
  if (!person || !target) throw new AppError("NOT_FOUND", "That addition or deduction is not on this period");
  const currency = currencyOf(person.location);
  if (target.type === "addition") {
    const left = splitOf(person.total_usd, person.total_inr, person.total_inr_usd, currency).minor + csAdjustmentNetMinor(mine.filter((a) => a.id !== input.id), currency);
    if (left < 0) throw new AppError("VALIDATION_ERROR", "Take the deductions off first — without this addition they would come to more than the commission.");
  }
  return fromPortal(async () => removePortalCsAdjustment(input.id, (await userName(userId)) || "Finance"));
}

/**
 * Record payment (the user, 2026-11-06: "add a record payment option for this commission, as the CRM commission has"):
 * a manager approves a CS's period and pays it in one step — the receipt, a paid expense in its method's bank or cash
 * book — including one still waiting in the CS Portal for its broker admin or academic head: then only with a reason,
 * which the CS Portal keeps on the release (and shows), since this pays it before them. Its credits are released there
 * all the same, so it can't be paid twice. If paying fails, the approval is taken back: nothing is left half done.
 */
export async function recordCsCommissionPayment(orgId: string, userId: string, isSuperAdmin: boolean, input: RecordCsCommissionPaymentInput) {
  if (!isSuperAdmin && !(await isManager(orgId, userId))) {
    throw new AppError("FORBIDDEN", "Only somebody tagged Manager records a payment here — it approves the commission too. Ask a manager to approve it, then mark it paid.");
  }
  const key = keyOf(input.kind, input.period, input.recipientId);
  const both = await CsCommissionPayout.find({ key: { $in: [key, inrKeyOf(key)] } }).select("key state payrollRunNumber").lean<any[]>();
  const existing = both.find((p) => p.key === keyOfPart(key, input.part)) ?? null;
  if (existing?.state === "paid") throw new AppError("CONFLICT", "It is paid already");
  const { reason, ...pay } = input;
  let approvedHere = false;
  // Not approved at all yet: approved here, both their amounts — the one asked for is then paid, the other waits.
  if (!both.length) {
    await approveCsCommission(orgId, userId, isSuperAdmin, { kind: input.kind, period: input.period, recipientId: input.recipientId, note: reason, reason: "" },
      { reason: reason || "" });
    approvedHere = true;
  }
  try {
    return { ...(await payCsCommission(orgId, userId, pay)), approved: approvedHere };
  } catch (err) {
    if (approvedHere) await revokeCsCommission(orgId, userId, isSuperAdmin, { kind: input.kind, period: input.period, recipientId: input.recipientId }).catch(() => undefined);
    throw err;
  }
}

/** The receipt, stored before the payment is recorded with it. */
export async function uploadReceipt(orgId: string, file: ParsedFile) {
  return uploadFormFile(orgId, file);
}

/**
 * Accounts pay an approved period: a paid expense for the approved amount, in its method's bank or cash book, the
 * receipt attached — by an organization in the CS's currency. Claimed first, so two people paying at once make one.
 */
export async function payCsCommission(orgId: string, userId: string, input: PayCsCommissionInput) {
  const key = keyOfPart(keyOf(input.kind, input.period, input.recipientId), input.part);
  const existing = await CsCommissionPayout.findOne({ key }).select("state currency payrollRunId payrollRunNumber").lean<any>();
  if (existing?.payrollRunId) throw new AppError("CONFLICT", `It is paid through payroll ${existing.payrollRunNumber} — not here`);
  if (existing) {
    const org = await Organization.findById(orgId).select("name baseCurrency").lean<any>();
    const orgCurrency = String(org?.baseCurrency ?? "AED").toUpperCase();
    if (orgCurrency !== String(existing.currency ?? "AED").toUpperCase()) {
      throw new AppError("CONFLICT", `This commission is in ${existing.currency} — pay it from an organization that keeps its books in ${existing.currency}${existing.currency === "INR" ? " (Bangalore)" : ""}.`);
    }
  }
  if (!input.receipt.key.startsWith(`expenses/${orgId}/uploads/`) || input.receipt.key.includes("..")) {
    throw new AppError("VALIDATION_ERROR", "Upload the receipt here first");
  }
  const cat = await resolveExpenseCategory(orgId, input.category, input.subcategory, { fallbackSub: EXPENSE_DEFAULTS.csCommission.subcategory });
  if (input.departmentId && !(await Department.exists({ _id: input.departmentId, organizationId: orgId }))) {
    throw new AppError("VALIDATION_ERROR", "That department is not in this organization.");
  }
  const name = await userName(userId);
  const claimed = await CsCommissionPayout.findOneAndUpdate(
    { key, state: "approved", payrollRunId: null },
    { $set: { state: "paid", organizationId: new Types.ObjectId(orgId), paidById: new Types.ObjectId(userId), paidByName: name, paidAt: new Date(),
      paidOn: new Date(`${input.paidOn}T00:00:00.000Z`), paymentMethod: input.paymentMethod, reference: input.reference ?? "" } },
    { new: true },
  );
  if (!claimed) throw new AppError("CONFLICT", existing?.state === "paid" ? "It is paid already" : "A manager has to approve it first");
  try {
    const { publicUrlFor } = await import("../../lib/storage");
    const receipt = { name: input.receipt.name, key: input.receipt.key, url: publicUrlFor(input.receipt.key), size: input.receipt.size, mimeType: input.receipt.mimeType };
    const { netMinor, taxMinor, totalMinor } = computeExpenseTax(claimed.amountMinor, 0, false);
    const label = periodLabel(claimed.kind, claimed.period);
    const expense = await Expense.create({
      organizationId: new Types.ObjectId(orgId),
      expenseNumber: await nextNumber(orgId, "expense", "EXP-"),
      category: cat.category,
      categoryName: resolveCategoryName(cat.category, cat.categoryName, ""),
      subcategory: cat.subcategory,
      subcategoryName: cat.subcategoryName,
      description: `CS commission — ${claimed.personName} (${label})${claimed.part === "inr" ? " — rupee payments" : ""}`,
      expenseDate: new Date(`${input.paidOn}T00:00:00.000Z`),
      amountMinor: netMinor, taxPct: 0, taxInclusive: false, taxMinor, totalMinor,
      currency: claimed.currency || "AED",
      submittedById: new Types.ObjectId(userId), submittedByName: name,
      status: "approved",
      approvedById: claimed.approvedById, approvedByName: claimed.approvedByName, approvedAt: claimed.approvedAt,
      paidOn: new Date(`${input.paidOn}T00:00:00.000Z`),
      paymentMethod: input.paymentMethod,
      reference: input.reference ?? "",
      departmentId: input.departmentId ? new Types.ObjectId(input.departmentId) : undefined,
      attachments: [{ ...receipt, uploadedAt: new Date() }],
      notes: [
        `CS Portal commission, ${label}: ${claimed.personName}, ${claimed.creditIds.length} credit${claimed.creditIds.length === 1 ? "" : "s"} — USD ${claimed.amountUsd.toFixed(2)} at the CS Portal's rate.`,
        // Additions and deductions approved with it (2026-11-13): the commission, each of them, and what is paid.
        ...((claimed.adjustments ?? []).length ? [
          `Commission ${moneyOf(claimed.baseMinor ?? claimed.amountMinor, claimed.currency || "AED")}.`,
          ...(claimed.adjustments ?? []).map((a: any) => `${a.type === "deduction" ? "Deduction" : "Addition"} ${moneyOf(a.amountMinor ?? 0, a.currency || claimed.currency || "AED")} — ${a.reason} (${a.by}).`),
          `Paid ${moneyOf(claimed.amountMinor, claimed.currency || "AED")}.`,
        ] : []),
        `Approved by ${claimed.approvedByName}${claimed.approvalNote ? ` — ${claimed.approvalNote}` : ""}.`,
      ].join("\n"),
    });
    await placeExpenseInBank(orgId, expense._id);
    await CsCommissionPayout.updateOne({ _id: claimed._id }, { $set: { expenseId: expense._id, expenseNumber: expense.expenseNumber, receipt } });
    return { expense: { id: String(expense._id), expenseNumber: expense.expenseNumber } };
  } catch (err) {
    // Nothing recorded: back to approved, so it can be paid again.
    await CsCommissionPayout.updateOne({ _id: claimed._id, expenseId: { $exists: false } }, {
      $set: { state: "approved" }, $unset: { paidById: 1, paidByName: 1, paidAt: 1, paidOn: 1, paymentMethod: 1, reference: 1 },
    });
    throw err;
  }
}
