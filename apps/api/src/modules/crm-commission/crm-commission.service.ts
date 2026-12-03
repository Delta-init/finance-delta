import { Types } from "mongoose";
import {
  EXPENSE_DEFAULTS, MENTORS_CRM, computeExpenseTax, hasPermission, resolveCategoryName,
  type ApproveCrmCommissionInput, type CrmCommissionCrm, type CrmCommissionLine, type CrmCommissionMonth,
  type CrmCommissionPayoutView, type PayCrmCommissionInput, type RevokeCrmCommissionInput,
} from "@delta/shared";
import { env } from "../../config/env";
import { AppError } from "../../lib/http";
import { User } from "../user/user.model";
import { Organization } from "../organization/organization.model";
import { Department } from "../department/department.model";
import { Expense } from "../expense/expense.model";
import { placeExpenseInBank, uploadFormFile } from "../expense/expense.service";
import { debitAccount } from "../banking/money-out";
import { resolveExpenseCategory } from "../expense-category/expense-category.service";
import { nextNumber } from "../sequence/sequence.service";
import { isManager } from "../late-entry/late-entry.service";
import type { ParsedFile } from "../../middleware/upload";
import { CrmCommissionPayout } from "./crm-commission-payout.model";
import { Invoice } from "../invoice/invoice.model";
import { enrolmentCrm } from "@delta/shared";

/*
 * The sales CRMs' commission in finance (the user, 2026-10-21) — see crm-commission.schema.ts. The CRMs' counted
 * commission is read live from the Root portal (GET /api/v1/service/crm-commission, finance's own secret); approvals
 * and payments are kept here. A manager approves a person's month (its amount frozen), accounts pay it with the
 * receipt — a paid expense, in its method's bank or cash book, the receipt on it.
 */

/** A sale's line as Root gives it: since 2026-10-31 with its student (finance's invoice external id). */
type RootLine = CrmCommissionLine & { studentId?: string };

/**
 * A person as Root gives them: `amount` the commission earned (every line added up); `payable` what the CRM's My Pay
 * pays of it — the slab level's percent (2026-10-21: "finance pays My Pay's commission payable"), null when the CRM
 * couldn't say.
 */
interface RootPerson {
  userId: string; name: string; roles: string[]; amount: number; sales: number; lines: RootLine[];
  /** Commission waiting for clients to pay in full (2026-10-31); absent from an older Root. */
  waiting?: number;
  payable?: number | null; percent?: number | null; level?: string | null;
  /** Their login's email in the CRM (2026-11-01) — how payroll finds their payslip; absent from an older Root. */
  email?: string;
  /** Earned in INR this month and what the level pays of it (2026-11-13); absent from an older Root, null like `payable`. */
  amountInr?: number; payableInr?: number | null;
}
interface RootCrm {
  code: string; name: string; currency: string; error: string | null; people: RootPerson[]; total: number; pending: { progress: number; waiting: number };
  /** Why the CRM's My Pay figures are missing, when they are. */
  payError?: string | null; payableTotal?: number | null;
  waitingTotal?: number;
  /** 1 AED = this many rupees, the CRM's own rate (2026-10-31); absent from a Root not yet updated. */
  inrPerAed?: number | null;
  /** Earned and payable in INR this month, everyone (2026-11-13); absent from an older Root. */
  totalInr?: number; payableInrTotal?: number | null;
}

/** The mentors' meeting fees as Root gives them (2026-12-03); absent from an older Root. */
interface RootMentor { email: string; name: string; amount: number; waiting: number; sales: number; lines: RootLine[] }
interface RootMentors { error: string | null; people: RootMentor[]; total: number; waitingTotal: number }
interface RootMonth { crms: RootCrm[]; mentors: RootMentors | null }

/**
 * Paid in rupees, earned in rupees (the user, 2026-11-13: "INR payment only gets commission in INR"): the part of a
 * person's month earned on what clients paid in rupees is its own payout beside the main one — its key ends ":INR",
 * it is in INR, and it is paid from an account in INR. Both are approved together; each is paid on its own.
 */
export type CommissionPart = "main" | "inr";
export const keyOf = (crm: string, month: string, userId: string, part?: CommissionPart) => `${crm}:${month}:${userId}${part === "inr" ? ":INR" : ""}`;
const minor = (major: number) => Math.round((Number(major) || 0) * 100);

/** The month's counted commission of every sales CRM, from Root. */
export async function fromRoot(month: string): Promise<RootCrm[]> {
  return (await monthFromRoot(month)).crms;
}

/** The same with the mentors' meeting fees; null from a Root that doesn't give them yet. */
async function monthFromRoot(month: string): Promise<RootMonth> {
  const base = env.ROOT_ERP_API_URL.replace(/\/+$/, "");
  if (!base || !env.ROOT_ERP_SECRET) throw new AppError("UNAVAILABLE", "The Root portal is not configured on this server (ROOT_ERP_API_URL, ROOT_ERP_SECRET).");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(`${base}/api/v1/service/crm-commission?month=${encodeURIComponent(month)}`, {
      headers: { "x-portal-secret": env.ROOT_ERP_SECRET }, signal: controller.signal,
    });
    if (res.status === 404) throw new AppError("UNAVAILABLE", "The Root portal needs updating before it can give the CRMs' commission.");
    const body = (await res.json().catch(() => ({}))) as { data?: { crms?: RootCrm[]; mentors?: RootMentors }; message?: string };
    if (!res.ok || !body.data?.crms) throw new AppError("UNAVAILABLE", `The Root portal could not give the CRMs' commission${body.message ? `: ${body.message}` : ` (${res.status})`}.`);
    return { crms: body.data.crms, mentors: body.data.mentors ?? null };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("UNAVAILABLE", `The Root portal could not be reached: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** One salesperson on a CRM's salary slab in a month, as Root works it out. */
export interface RootSlabPerson {
  crm: string; crmName: string; userId: string; name: string; email: string; role: string; level: string;
  salary: number; currency?: string; percent: number; earned: number; payable: number;
}

/** Everyone on the CRMs' salary slabs in a month, from Root, for payroll (2026-11-01); a CRM Root couldn't read says why. */
export async function slabsFromRoot(month: string): Promise<{ people: RootSlabPerson[]; failures: Array<{ crm: string; error: string }> }> {
  const base = env.ROOT_ERP_API_URL.replace(/\/+$/, "");
  if (!base || !env.ROOT_ERP_SECRET) throw new AppError("UNAVAILABLE", "The Root portal is not configured on this server (ROOT_ERP_API_URL, ROOT_ERP_SECRET).");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(`${base}/api/v1/service/finance/slab-pay?month=${encodeURIComponent(month)}`, {
      headers: { "x-portal-secret": env.ROOT_ERP_SECRET }, signal: controller.signal,
    });
    if (res.status === 404) throw new AppError("UNAVAILABLE", "The Root portal needs updating before it can give the CRMs' salary slabs.");
    const body = (await res.json().catch(() => ({}))) as { data?: { people?: RootSlabPerson[]; failures?: Array<{ crm: string; error: string }> }; message?: string };
    if (!res.ok || !body.data?.people) throw new AppError("UNAVAILABLE", `The Root portal could not give the CRMs' salary slabs${body.message ? `: ${body.message}` : ` (${res.status})`}.`);
    return { people: body.data.people, failures: body.data.failures ?? [] };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("UNAVAILABLE", `The Root portal could not be reached: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

async function canApprove(orgId: string, userId: string): Promise<boolean> {
  return isManager(orgId, userId);
}

async function userName(userId: string): Promise<string> {
  return (await User.findById(userId).select("name").lean<{ name?: string } | null>())?.name ?? "";
}

/** The month, per CRM and person, with where each stands. */
export async function crmCommissionMonth(orgId: string, userId: string, permissions: string[], isSuperAdmin: boolean, month: string): Promise<CrmCommissionMonth> {
  const [{ crms, mentors }, payouts] = await Promise.all([monthFromRoot(month), CrmCommissionPayout.find({ month }).lean<any[]>()]);
  const byKey = new Map(payouts.map((p) => [String(p.key), p]));
  const orgIds = [...new Set(payouts.map((p) => String(p.organizationId)))];
  const expenseIds = payouts.map((p) => p.expenseId).filter(Boolean);
  const [orgs, expenses] = await Promise.all([
    orgIds.length ? Organization.find({ _id: { $in: orgIds } }).select("name").lean<any[]>() : [],
    expenseIds.length ? Expense.find({ _id: { $in: expenseIds } }).select("expenseNumber status").lean<any[]>() : [],
  ]);
  const orgName = new Map(orgs.map((o) => [String(o._id), String(o.name ?? "")]));
  const expenseOf = new Map(expenses.map((e) => [String(e._id), e]));

  const view = (p: any): CrmCommissionPayoutView => {
    const e = p.expenseId ? expenseOf.get(String(p.expenseId)) : null;
    return {
      state: p.state, amountMinor: p.amountMinor, approvedByName: p.approvedByName ?? "", approvedAt: new Date(p.approvedAt).toISOString(),
      approvalNote: p.approvalNote ?? "",
      ...(p.state === "paid" ? {
        paidByName: p.paidByName ?? "", paidOn: p.paidOn ? new Date(p.paidOn).toISOString().slice(0, 10) : "", paymentMethod: p.paymentMethod ?? "",
        reference: p.reference ?? "",
        expense: e ? { id: String(e._id), expenseNumber: String(e.expenseNumber), status: String(e.status) } : p.expenseNumber ? { id: String(p.expenseId ?? ""), expenseNumber: p.expenseNumber, status: "gone" } : null,
        receipt: p.receipt?.url ? { name: p.receipt.name ?? "Receipt", url: p.receipt.url } : null,
      } : {}),
      orgId: String(p.organizationId), orgName: orgName.get(String(p.organizationId)) ?? "",
      payrollRunNumber: p.payrollRunNumber ?? "",
    };
  };

  // What each sale collected (the user, 2026-10-26: "show the collected amount also"): its invoice here — by its
  // student (the invoice's external id) when Root gives it, else by its number, the one this CRM sold when several
  // organizations have that number — paid so far, and its total.
  const allLines = [...crms, ...(mentors ? [mentors] : [])].flatMap((c) => (c.people ?? []).flatMap((p: { lines?: RootLine[] }) => p.lines ?? []));
  const numbers = [...new Set(allLines.map((l) => l.invoiceNumber).filter(Boolean))];
  const studentIds = [...new Set(allLines.map((l) => l.studentId ?? "").filter(Boolean))];
  const invoices = numbers.length || studentIds.length
    // Finance's cancelled invoices are "void" (a moved enrolment's old invoice among them): they collect nothing.
    ? await Invoice.find({ status: { $ne: "void" }, $or: [{ invoiceNumber: { $in: numbers } }, { "external.externalId": { $in: studentIds } }] })
      .select("organizationId invoiceNumber salespersonName amountPaidMinor totalMinor currency enrolment.crm external.source external.externalId payments.amountMinor payments.paidOn").lean<any[]>()
    : [];
  const crmOf = (i: any) => enrolmentCrm(i.enrolment?.crm, i.external?.source);
  const invoiceOf = (crm: string, l: RootLine) => {
    const code = crm.toLowerCase();
    // Invoice numbers repeat across finance's organizations (2026-10-31: two IN-00023s, Dubai's and Bangalore's).
    const byStudent = l.studentId ? invoices.find((i) => i.external?.externalId === l.studentId && (crmOf(i) ?? code) === code) : null;
    if (byStudent) return byStudent;
    const same = invoices.filter((i) => l.invoiceNumber && i.invoiceNumber === l.invoiceNumber);
    if (same.length <= 1) return same[0] ?? null;
    return same.find((i) => crmOf(i) === code) ?? null;
  };
  // In the CRM's currency (2026-10-31: a Bangalore sale's INR 57,375 was added up as AED 57,375): rupees at the CRM's
  // own rate, the one its revenue and the TV count them at; null when there is no rate for it.
  const toCrmCurrency = (c: RootCrm, inv: any): ((minorUnits: number) => number) | null => {
    const from = String(inv.currency || "AED").toUpperCase(), to = String(c.currency || "AED").toUpperCase();
    if (from === to) return (m) => m;
    const rate = Number(c.inrPerAed) > 0 ? Number(c.inrPerAed) : null;
    if (rate && from === "INR" && to === "AED") return (m) => Math.round(m / rate);
    if (rate && from === "AED" && to === "INR") return (m) => Math.round(m * rate);
    return null;
  };
  // This month's money on an invoice (the user, 2026-10-31: "show this month's collected amount, and the full
  // amount also"): its payments dated in the month, UAE days.
  const [my, mm] = month.split("-").map(Number);
  const monthFrom = new Date(`${month}-01T00:00:00+04:00`);
  const monthTo = new Date(`${mm === 12 ? my! + 1 : my}-${String(mm === 12 ? 1 : mm! + 1).padStart(2, "0")}-01T00:00:00+04:00`);
  const inMonth = (inv: any) => (inv.payments ?? [])
    .filter((p: any) => p.paidOn && new Date(p.paidOn) >= monthFrom && new Date(p.paidOn) < monthTo)
    .reduce((t: number, p: any) => t + (Number(p.amountMinor) || 0), 0);
  const moneyOf = (c: RootCrm, l: RootLine) => {
    const inv = l.invoiceNumber || l.studentId ? invoiceOf(c.code, l) : null;
    if (!inv) return null;
    const paid = Number(inv.amountPaidMinor) || 0, fee = Number(inv.totalMinor) || 0, monthPaid = inMonth(inv);
    const convert = toCrmCurrency(c, inv);
    const currency = String(inv.currency || "AED").toUpperCase();
    const foreign = currency !== String(c.currency || "AED").toUpperCase();
    return {
      invoiceId: String(inv._id), invoiceOrgId: String(inv.organizationId), raisedByName: String(inv.salespersonName ?? ""),
      collectedMinor: convert ? convert(paid) : null, feeMinor: convert ? convert(fee) : null, monthCollectedMinor: convert ? convert(monthPaid) : null,
      ...(foreign ? { invoiceCurrency: currency, invoiceCollectedMinor: paid, invoiceFeeMinor: fee, invoiceMonthCollectedMinor: monthPaid } : {}),
    };
  };
  /**
   * Each sale once: what it collected in the CRM's currency — this month and in all — its fees, and any it couldn't
   * be converted from, per currency.
   */
  const collectedOf = (c: RootCrm, lines: RootLine[]) => {
    const seen = new Set<string>();
    let sum = 0, monthSum = 0, fees = 0;
    const other = new Map<string, number>(), monthOther = new Map<string, number>();
    for (const l of lines) {
      if (seen.has(l.saleId)) continue;
      seen.add(l.saleId);
      const m = moneyOf(c, l);
      if (!m) continue;
      if (m.collectedMinor !== null) {
        sum += m.collectedMinor;
        monthSum += m.monthCollectedMinor ?? 0;
        fees += m.feeMinor ?? 0;
      } else if (m.invoiceCurrency) {
        other.set(m.invoiceCurrency, (other.get(m.invoiceCurrency) ?? 0) + (m.invoiceCollectedMinor ?? 0));
        monthOther.set(m.invoiceCurrency, (monthOther.get(m.invoiceCurrency) ?? 0) + (m.invoiceMonthCollectedMinor ?? 0));
      }
    }
    const list = (map: Map<string, number>) => [...map].filter(([, a]) => a > 0).map(([currency, amountMinor]) => ({ currency, amountMinor }));
    return { collectedMinor: sum, collectedOther: list(other), monthCollectedMinor: monthSum, monthCollectedOther: list(monthOther), feesMinor: fees };
  };
  const withMoney = (c: RootCrm, lines: RootLine[]) => lines.map((l) => ({ ...l, ...(moneyOf(c, l) ?? { collectedMinor: null, feeMinor: null }) }));

  const out: CrmCommissionCrm[] = crms.map((c) => ({
    code: c.code, name: c.name, currency: c.currency || "AED", error: c.error, totalMinor: minor(c.payableTotal ?? 0),
    earnedTotalMinor: minor(c.total), waitingTotalMinor: minor(c.waitingTotal ?? 0), payError: c.payError ?? (c.payableTotal === undefined ? "The Root portal needs updating to give My Pay's figures." : null),
    pending: c.pending ?? { progress: 0, waiting: 0 },
    ...(() => {
      const t = collectedOf(c, (c.people ?? []).flatMap((p) => p.lines ?? []));
      return {
        collectedTotalMinor: t.collectedMinor, collectedOther: t.collectedOther,
        monthCollectedTotalMinor: t.monthCollectedMinor, monthCollectedOther: t.monthCollectedOther, feesTotalMinor: t.feesMinor,
      };
    })(),
    // The rupee part (2026-11-13), paise — apart from the totals above.
    inrTotalMinor: minor(c.payableInrTotal ?? 0),
    inrEarnedTotalMinor: minor(c.totalInr ?? 0),
    people: (c.people ?? []).map((p) => {
      const payout = byKey.get(keyOf(c.code, month, p.userId));
      const payable = typeof p.payable === "number" ? minor(p.payable) : null;
      // The part earned in rupees: its own payout, approved with the main one and paid on its own.
      const inrPayout = byKey.get(keyOf(c.code, month, p.userId, "inr"));
      const payableInr = typeof p.payableInr === "number" ? minor(p.payableInr) : null;
      const earnedInr = minor(p.amountInr ?? 0);
      return {
        userId: p.userId, name: p.name, roles: p.roles ?? [], amountMinor: payable ?? 0, payableKnown: payable !== null,
        earnedMinor: minor(p.amount), waitingMinor: minor(p.waiting ?? 0), percent: p.percent ?? null, level: p.level ?? null, sales: p.sales ?? 0,
        ...collectedOf(c, p.lines ?? []), lines: withMoney(c, p.lines ?? []),
        state: payout ? payout.state : "earned",
        payout: payout ? view(payout) : null,
        changed: !!payout && payable !== null && payout.amountMinor !== payable,
        ...((payableInr ?? 0) > 0 || earnedInr > 0 || inrPayout ? {
          inr: {
            amountMinor: payableInr ?? 0, earnedMinor: earnedInr, state: inrPayout ? inrPayout.state : "earned" as const,
            payout: inrPayout ? view(inrPayout) : null,
            changed: !!inrPayout && payableInr !== null && inrPayout.amountMinor !== payableInr,
          },
        } : {}),
      };
    }),
  }));
  // The mentors' meeting fees (2026-12-03), as a CRM of their own: each sale's money from its own CRM's invoice.
  const crmByCode = new Map(crms.map((c) => [c.code, c]));
  const asAed = (code: string): RootCrm => ({ ...(crmByCode.get(code) ?? { code, name: code, error: null, people: [], total: 0, pending: { progress: 0, waiting: 0 } }), currency: "AED" });
  const collectedOfMentor = (lines: RootLine[]) => {
    const sum = { collectedMinor: 0, collectedOther: [], monthCollectedMinor: 0, monthCollectedOther: [], feesMinor: 0 } as ReturnType<typeof collectedOf>;
    for (const code of new Set(lines.map((l) => l.crm ?? ""))) {
      const t = collectedOf(asAed(code), lines.filter((l) => (l.crm ?? "") === code));
      sum.collectedMinor += t.collectedMinor; sum.monthCollectedMinor += t.monthCollectedMinor; sum.feesMinor += t.feesMinor;
      sum.collectedOther.push(...t.collectedOther); sum.monthCollectedOther.push(...t.monthCollectedOther);
    }
    return sum;
  };
  const mentorTotals = collectedOfMentor((mentors?.people ?? []).flatMap((p) => p.lines));
  const mentorsOut: CrmCommissionCrm = {
    code: MENTORS_CRM, name: "Mentors", currency: "AED", error: mentors ? null : "The Root portal needs updating before it can give the mentors' fees.",
    totalMinor: minor(mentors?.total ?? 0), earnedTotalMinor: minor(mentors?.total ?? 0), waitingTotalMinor: minor(mentors?.waitingTotal ?? 0),
    payError: mentors?.error ?? null, pending: { progress: 0, waiting: 0 },
    collectedTotalMinor: mentorTotals.collectedMinor, collectedOther: mentorTotals.collectedOther,
    monthCollectedTotalMinor: mentorTotals.monthCollectedMinor, monthCollectedOther: mentorTotals.monthCollectedOther, feesTotalMinor: mentorTotals.feesMinor,
    people: (mentors?.people ?? []).map((p) => {
      const payout = byKey.get(keyOf(MENTORS_CRM, month, p.email));
      return {
        userId: p.email, name: p.name, roles: ["mentor"], amountMinor: minor(p.amount), payableKnown: !mentors?.error,
        earnedMinor: minor(p.amount), waitingMinor: minor(p.waiting), percent: null, level: null, sales: p.sales,
        ...collectedOfMentor(p.lines), lines: p.lines.map((l) => withMoney(asAed(l.crm ?? ""), [l])[0]!),
        state: payout ? payout.state : "earned", payout: payout ? view(payout) : null,
        changed: !!payout && !mentors?.error && payout.amountMinor !== minor(p.amount),
      };
    }),
  };

  // Approved or paid, yet no longer in the CRM's month (every sale reversed): still shown, so nothing paid goes missing.
  for (const p of payouts) {
    const crm = p.crm === MENTORS_CRM ? mentorsOut : out.find((c) => c.code === p.crm);
    if (!crm) continue;
    const rupees = p.part === "inr";
    const there = crm.people.find((x) => x.userId === p.userId);
    // In the month still: its payouts are on the person already — unless only its rupee part's person was added here.
    if (there && !(rupees && !there.inr)) continue;
    const gone = { amountMinor: 0, earnedMinor: 0, state: p.state, payout: view(p), changed: true };
    if (there) { there.inr = gone; continue; }
    crm.people.push({
      userId: p.userId, name: p.personName, roles: p.roles ?? [], amountMinor: 0, payableKnown: true, earnedMinor: 0, waitingMinor: 0, percent: null, level: null,
      sales: 0, collectedMinor: 0, collectedOther: [], monthCollectedMinor: 0, monthCollectedOther: [], feesMinor: 0, lines: [],
      ...(rupees ? { state: "earned" as const, payout: null, changed: false, inr: gone } : { state: p.state, payout: view(p), changed: true }),
    });
  }

  return {
    month,
    crms: out,
    mentors: mentorsOut,
    me: { canApprove: isSuperAdmin || (await canApprove(orgId, userId)), canPay: isSuperAdmin || hasPermission(permissions, "commission:write") },
  };
}

/** A mentor's month as Root counts it now, every CRM together — refused while a CRM can't be read, so none is approved short. */
async function mentorNow(input: { month: string; userId: string }) {
  const { mentors } = await monthFromRoot(input.month);
  if (!mentors) throw new AppError("UNAVAILABLE", "The Root portal needs updating before it can give the mentors' fees.");
  if (mentors.error) throw new AppError("UNAVAILABLE", mentors.error);
  const m = mentors.people.find((p) => p.email === input.userId);
  if (!m) throw new AppError("NOT_FOUND", "Nothing is counted for this mentor in this month.");
  if (!(m.amount > 0)) throw new AppError("CONFLICT", `Nothing is payable to ${m.name} yet — their clients are still paying.`);
  const person: RootPerson = { userId: m.email, name: m.name, roles: ["mentor"], amount: m.amount, sales: m.sales, lines: m.lines, percent: null, level: null };
  return { crm: { code: MENTORS_CRM, name: "Mentors", currency: "AED" }, person, payable: m.amount, payableInr: 0 };
}

/** The person's month as the CRM counts it now — what is approved. */
async function personNow(input: { crm: string; month: string; userId: string }) {
  if (input.crm === MENTORS_CRM) return mentorNow(input);
  const crm = (await fromRoot(input.month)).find((c) => c.code === input.crm);
  if (!crm) throw new AppError("NOT_FOUND", "That CRM is not in the Root portal.");
  if (crm.error) throw new AppError("UNAVAILABLE", `${crm.name} can't be read right now: ${crm.error}`);
  const person = crm.people.find((p) => p.userId === input.userId);
  if (!person) throw new AppError("NOT_FOUND", "Nothing is counted for this person in this month.");
  if (typeof person.payable !== "number") {
    throw new AppError("UNAVAILABLE", `${crm.name}'s My Pay figures aren't available${crm.payError ? ` (${crm.payError})` : ""} — what is payable can't be known yet.`);
  }
  // The part earned in rupees (2026-11-13): payable in INR, apart from `payable`.
  const payableInr = typeof person.payableInr === "number" && person.payableInr > 0 ? person.payableInr : 0;
  if (!(person.payable > 0) && !(payableInr > 0)) throw new AppError("CONFLICT", `Nothing is payable to ${person.name} for this month — their slab level pays ${person.percent ?? 0}% of the commission.`);
  return { crm, person, payable: person.payable, payableInr };
}

/**
 * A manager approves a person's month: its amount is frozen as the CRM counts it now — the main part and, where
 * clients paid in rupees, the rupee part, each as its own payout. A part approved already is left as it is.
 */
export async function approveCrmCommission(orgId: string, userId: string, isSuperAdmin: boolean, input: ApproveCrmCommissionInput) {
  if (!isSuperAdmin && !(await canApprove(orgId, userId))) throw new AppError("FORBIDDEN", "Only somebody tagged Manager approves commission");
  const { crm, person, payable, payableInr } = await personNow(input);
  const parts: Array<{ part: CommissionPart; amount: number; earned: number; currency: string }> = [
    { part: "main", amount: payable, earned: person.amount, currency: crm.currency || "AED" },
    { part: "inr", amount: payableInr, earned: person.amountInr ?? 0, currency: "INR" },
  ];
  const approvedByName = await userName(userId);
  let made = 0;
  for (const p of parts) {
    if (!(p.amount > 0)) continue;
    const key = keyOf(input.crm, input.month, input.userId, p.part);
    if (await CrmCommissionPayout.exists({ key })) continue;
    try {
      await CrmCommissionPayout.create({
        key, organizationId: new Types.ObjectId(orgId), crm: crm.code, crmName: crm.name, month: input.month, userId: input.userId,
        personName: person.name, roles: person.roles, currency: p.currency, amountMinor: minor(p.amount), earnedMinor: minor(p.earned),
        ...(p.part === "inr" ? { part: "inr" } : {}),
        percent: person.percent ?? null, level: person.level ?? null, sales: person.sales,
        saleIds: [...new Set(person.lines.map((l) => l.saleId))], state: "approved",
        approvedById: new Types.ObjectId(userId), approvedByName, approvedAt: new Date(), approvalNote: input.note ?? "",
      });
      made++;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;   // somebody approved it at the same moment
    }
  }
  if (!made) throw new AppError("CONFLICT", `${person.name}'s ${input.month} commission is already approved`);
  return { approved: true };
}

/** A manager takes an approval back — only before it is paid. Both parts unless one is named; what is paid or on payroll stays. */
export async function revokeCrmCommission(orgId: string, userId: string, isSuperAdmin: boolean, input: RevokeCrmCommissionInput) {
  if (!isSuperAdmin && !(await canApprove(orgId, userId))) throw new AppError("FORBIDDEN", "Only somebody tagged Manager approves commission");
  const parts: CommissionPart[] = input.part ? [input.part] : ["main", "inr"];
  const keys = parts.map((p) => keyOf(input.crm, input.month, input.userId, p));
  // On a payroll run: off the run first — also when only one of the two is on it, unless the other is named.
  const inPayroll = await CrmCommissionPayout.findOne({ key: { $in: keys }, payrollRunId: { $ne: null } }).select("payrollRunNumber").lean<any>();
  if (inPayroll) throw new AppError("CONFLICT", `It is on payroll ${inPayroll.payrollRunNumber} — take it off the run first`);
  const r = await CrmCommissionPayout.deleteMany({ key: { $in: keys }, state: "approved" });
  if (!r.deletedCount) throw new AppError("CONFLICT", "It is not waiting to be paid — paid already, or not approved");
  return { revoked: true };
}

/** The receipt, stored before the payment is recorded with it. */
export async function uploadReceipt(orgId: string, file: ParsedFile) {
  return uploadFormFile(orgId, file);
}

/**
 * Accounts pay an approved month: a paid expense for the approved amount, in its method's bank or cash book, the
 * receipt attached. Claimed first, so two people paying at once make one expense.
 */
export async function payCrmCommission(orgId: string, userId: string, input: PayCrmCommissionInput) {
  const mentor = input.crm === MENTORS_CRM;
  // The rupee part (2026-11-13) is its own payout, in INR — out of an account in INR, never the method's AED one.
  const rupees = input.part === "inr";
  const key = keyOf(input.crm, input.month, input.userId, rupees ? "inr" : "main");
  let account: { id: string; name: string } | null = null;
  if (input.bankAccountId || rupees) {
    if (!input.bankAccountId) throw new AppError("VALIDATION_ERROR", "Pick the INR account the rupees were paid from");
    const waiting = await CrmCommissionPayout.findOne({ key }).select("currency").lean<{ currency?: string } | null>();
    const acc = await debitAccount(orgId, input.bankAccountId, rupees ? "INR" : waiting?.currency || "AED");
    if ("note" in acc) throw new AppError("VALIDATION_ERROR", acc.note);
    account = acc;
  }
  // Commission through payroll (2026-11-01): one on a run is paid with it, never here.
  const inPayroll = await CrmCommissionPayout.findOne({ key, payrollRunId: { $ne: null } }).select("payrollRunNumber").lean<any>();
  if (inPayroll) throw new AppError("CONFLICT", `It is paid through payroll ${inPayroll.payrollRunNumber} — not here`);
  if (!input.receipt.key.startsWith(`expenses/${orgId}/uploads/`) || input.receipt.key.includes("..")) {
    throw new AppError("VALIDATION_ERROR", "Upload the receipt here first");
  }
  const cat = await resolveExpenseCategory(orgId, input.category, input.subcategory, { fallbackSub: (mentor ? EXPENSE_DEFAULTS.csCommission : EXPENSE_DEFAULTS.crmCommission).subcategory });
  if (input.departmentId && !(await Department.exists({ _id: input.departmentId, organizationId: orgId }))) {
    throw new AppError("VALIDATION_ERROR", "That department is not in this organization.");
  }
  const name = await userName(userId);
  const claimed = await CrmCommissionPayout.findOneAndUpdate(
    { key, state: "approved", payrollRunId: null },
    { $set: { state: "paid", organizationId: new Types.ObjectId(orgId), paidById: new Types.ObjectId(userId), paidByName: name, paidAt: new Date(),
      paidOn: new Date(`${input.paidOn}T00:00:00.000Z`), paymentMethod: input.paymentMethod, reference: input.reference ?? "" } },
    { new: true },
  );
  if (!claimed) {
    const p = await CrmCommissionPayout.findOne({ key }).select("state").lean<{ state?: string } | null>();
    throw new AppError("CONFLICT", p?.state === "paid" ? "It is paid already" : "A manager has to approve it first");
  }
  try {
    const { publicUrlFor } = await import("../../lib/storage");
    const receipt = { name: input.receipt.name, key: input.receipt.key, url: publicUrlFor(input.receipt.key), size: input.receipt.size, mimeType: input.receipt.mimeType };
    const { netMinor, taxMinor, totalMinor } = computeExpenseTax(claimed.amountMinor, 0, false);
    const now = new Date();
    const roles = (claimed.roles ?? []).map((r) => (r === "mentor" ? "mentor" : r === "tl" ? "team leader" : r === "sm" ? "sales manager" : "salesperson")).join(", ");
    const expense = await Expense.create({
      organizationId: new Types.ObjectId(orgId),
      expenseNumber: await nextNumber(orgId, "expense", "EXP-"),
      category: cat.category,
      categoryName: resolveCategoryName(cat.category, cat.categoryName, ""),
      subcategory: cat.subcategory,
      subcategoryName: cat.subcategoryName,
      description: `${mentor ? "Mentor meeting commission" : "Sales commission"} — ${claimed.personName} (${mentor ? claimed.month : `${claimed.crmName}, ${claimed.month}`})${rupees ? " — the part earned in rupees" : ""}`,
      ...(account ? { bankAccountId: new Types.ObjectId(account.id), paymentAccount: account.name } : {}),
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
      attachments: [{ ...receipt, uploadedAt: now }],
      notes: [
        `${claimed.crmName} commission for ${claimed.month}: ${claimed.personName} (${roles || "salesperson"}), ${claimed.sales} sale${claimed.sales === 1 ? "" : "s"}.`,
        ...(rupees ? ["The part earned on what clients paid in rupees, at the courses' rupee amounts — paid in INR."] : []),
        `Approved by ${claimed.approvedByName}${claimed.approvalNote ? ` — ${claimed.approvalNote}` : ""}.`,
      ].join("\n"),
    });
    await placeExpenseInBank(orgId, expense._id);
    await CrmCommissionPayout.updateOne({ _id: claimed._id }, { $set: { expenseId: expense._id, expenseNumber: expense.expenseNumber, receipt } });
    return { expense: { id: String(expense._id), expenseNumber: expense.expenseNumber } };
  } catch (err) {
    // Nothing recorded: back to approved, so it can be paid again.
    await CrmCommissionPayout.updateOne({ _id: claimed._id, expenseId: { $exists: false } }, {
      $set: { state: "approved" }, $unset: { paidById: 1, paidByName: 1, paidAt: 1, paidOn: 1, paymentMethod: 1, reference: 1 },
    });
    throw err;
  }
}

/**
 * A sale's invoice, whole, for the CRM commission page's pop-up (the user, 2026-10-31: "click the invoice and see it as
 * the invoice page shows it") — from any organization, as the page reads every CRM's sales; only an invoice a sales
 * CRM raised (an enrolment), nothing else. Read-only.
 */
export async function commissionInvoice(id: string) {
  if (!Types.ObjectId.isValid(id)) throw new AppError("NOT_FOUND", "Invoice not found");
  const inv = await Invoice.findById(id).select("organizationId enrolment.crm external.source").lean<any>();
  if (!inv || !enrolmentCrm(inv.enrolment?.crm, inv.external?.source)) throw new AppError("NOT_FOUND", "Invoice not found");
  const { getInvoice } = await import("../invoice/invoice.service");
  const org = await Organization.findById(inv.organizationId).select("name").lean<{ name?: string } | null>();
  return { invoice: await getInvoice(String(inv.organizationId), id, { all: true }), orgId: String(inv.organizationId), orgName: org?.name ?? "" };
}

/** A CRM's payouts for a month — what its My Pay shows (GET /integrations/crm-commission/payouts, 2026-10-21). */
export async function payoutsForCrm(crm: string, month: string) {
  const rows = await CrmCommissionPayout.find({ crm, month }).lean<any[]>();
  // One row a person, as before — the main part: a CRM from before the rupee part keeps reading it as their month.
  // The rupee part (2026-11-13) rides on it as `inr`. Somebody whose month is only rupees (a close paid wholly in
  // rupees) has no main part: since 2026-11-20 they get a row too — `amount` 0, `inrOnly`, its approval from the rupee
  // part — so My Pay shows where their rupees stand.
  const inrOf = new Map(rows.filter((p) => p.part === "inr").map((p) => [String(p.userId), p]));
  const day = (d: unknown) => (d ? new Date(d as string).toISOString().slice(0, 10) : null);
  const inrView = (inr: any) => ({ state: inr.state as "approved" | "paid", amount: (inr.amountMinor ?? 0) / 100, paidOn: day(inr.paidOn) });
  const main = rows.filter((p) => p.part !== "inr");
  const withMain = new Set(main.map((p) => String(p.userId)));
  return [
    ...main.map((p) => {
      const inr = inrOf.get(String(p.userId));
      return {
        userId: String(p.userId),
        state: p.state as "approved" | "paid",
        amount: (p.amountMinor ?? 0) / 100,
        currency: p.currency ?? "AED",
        approvedByName: p.approvedByName ?? "",
        approvedAt: new Date(p.approvedAt).toISOString(),
        paidOn: day(p.paidOn),
        paymentMethod: p.paymentMethod ?? null,
        reference: p.reference ?? null,
        ...(inr ? { inr: inrView(inr) } : {}),
      };
    }),
    ...[...inrOf.values()].filter((inr) => !withMain.has(String(inr.userId))).map((inr) => ({
      userId: String(inr.userId),
      state: inr.state as "approved" | "paid",
      amount: 0,
      currency: "AED", // the main part's currency (none here): the sales CRMs keep commission in AED
      approvedByName: inr.approvedByName ?? "",
      approvedAt: new Date(inr.approvedAt).toISOString(),
      paidOn: day(inr.paidOn),
      paymentMethod: inr.paymentMethod ?? null,
      reference: inr.reference ?? null,
      inrOnly: true as const,
      inr: inrView(inr),
    })),
  ];
}

