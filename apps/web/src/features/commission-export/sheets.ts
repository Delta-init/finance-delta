import { MENTORS_CRM, type CrmCommissionCrm, type CrmCommissionMonth, type CrmCommissionOtherMoney, type CrmCommissionPerson, type CsCommissionMeeting, type CsCommissionPeriod, type CsCommissionPerson } from "@delta/shared";

/*
 * The CRM and CS commission pages as an Excel file (the user, 2026-12-03: "export as Excel, by salesperson by sub
 * sheet, with the records"): an Overview sheet, a row per person and a total per currency, then a sheet per person
 * with every record on the page. Amounts are numbers; currencies are never added together.
 */

type Cell = string | number;
export interface Sheet { title: string; rows: Cell[][] }

const ROLE: Record<string, string> = { sales: "Salesperson", tl: "Team leader", sm: "Sales manager", mentor: "Mentor" };
const METHOD: Record<string, string> = { bonus_with: "Bonus with MT5", bonus_without: "Bonus without MT5", deposit: "Deposit" };
const major = (minor: number | null | undefined) => (minor == null ? "" : Math.round(minor) / 100);
const cents = (n: number) => Math.round(n * 100) / 100;
const day = (d: string | null | undefined) => (d ?? "").slice(0, 10);
const other = (list: CrmCommissionOtherMoney[] | undefined) => (list ?? []).map((o) => `${o.currency} ${cents(o.amountMinor / 100)}`).join(", ");
/** A sheet's name that still tells people with the same name apart after Excel's 31 characters. */
const sheetName = (name: string, suffix: string) => (suffix ? `${name.slice(0, 31 - suffix.length - 3)} (${suffix})` : name.slice(0, 31));
/** A total row per currency: the label first, then each summed column. */
function totalsByCurrency(rows: Cell[][], currencyCol: number, sumCols: number[]): Cell[][] {
  const currencies = [...new Set(rows.map((r) => String(r[currencyCol])))];
  return currencies.map((c) => {
    const mine = rows.filter((r) => r[currencyCol] === c);
    const out: Cell[] = (rows[0] ?? []).map(() => "");
    out[0] = `Total ${c}`;
    out[currencyCol] = c;
    for (const i of sumCols) out[i] = cents(mine.reduce((t, r) => t + (typeof r[i] === "number" ? (r[i] as number) : 0), 0));
    return out;
  });
}

/* ── CRM commission ─────────────────────────────────────────────────────── */

const CRM_STATE: Record<string, string> = { earned: "Earned", approved: "Approved, to be paid", paid: "Paid" };
const mentorsIn = (c: CrmCommissionCrm) => c.code === MENTORS_CRM;

function crmPersonSheet(crm: CrmCommissionCrm, p: CrmCommissionPerson, title: string): Sheet {
  const cur = crm.currency;
  const mentor = mentorsIn(crm);
  const header: Cell[] = ["Sale date", "Student", "Course", "Invoice", "Raised by", "As", ...(mentor ? ["CRM", "Fee came from"] : []),
    "Salesperson", "Team leader", ...(mentor ? [] : ["Meeting done by", `Mentor fee taken off (${cur})`]),
    `Collected this month (${cur})`, `Collected in all (${cur})`, `Fee (${cur})`, "Collected in another currency",
    `Commission (${cur})`, `Waiting for full payment (${cur})`, "Commission (INR)", "Paid in full on"];
  // A sale counted under two roles is one invoice: its money on its first line only, so the column adds up.
  const seen = new Set<string>();
  const rows = p.lines.map((l): Cell[] => {
    const first = !seen.has(l.saleId);
    seen.add(l.saleId);
    const money = (minor: number | null | undefined) => (first ? major(minor) : "");
    return [day(l.saleDate), l.student, l.course, l.invoiceNumber, l.raisedByName ?? "", ROLE[l.role] ?? l.role,
      ...(mentor ? [l.crmName ?? "", (l.cuts ?? []).map((c) => `${c.name} ${c.amount}`).join(", ")] : []),
      l.salesName ?? "", l.tlName ?? "", ...(mentor ? [] : [l.mentorName ?? "", l.mentorCut ?? ""]),
      money(l.monthCollectedMinor), money(l.collectedMinor), money(l.feeMinor),
      first && l.invoiceCurrency ? `${l.invoiceCurrency} ${major(l.invoiceCollectedMinor ?? 0)} of ${major(l.invoiceFeeMinor ?? 0)}` : "",
      cents(l.amount), cents(l.waiting ?? 0), cents(l.amountInr ?? 0),
      (l.waiting ?? 0) === 0 ? day(l.paidInFullAt) : ""];
  });
  const col = (label: string) => header.indexOf(label);
  const total: Cell[] = header.map(() => "");
  total[0] = `Total, ${seen.size} sale${seen.size === 1 ? "" : "s"}`;
  for (const label of [`Mentor fee taken off (${cur})`, `Collected this month (${cur})`, `Collected in all (${cur})`, `Fee (${cur})`, `Commission (${cur})`, `Waiting for full payment (${cur})`, "Commission (INR)"]) {
    const i = col(label);
    if (i >= 0) total[i] = cents(rows.reduce((t, r) => t + (typeof r[i] === "number" ? (r[i] as number) : 0), 0));
  }
  const out: Cell[][] = [header, ...rows, total, []];
  const level = p.percent === null ? "" : `${p.percent}%${p.level ? ` (${p.level})` : ""}`;
  if (level) out.push(["Level", level]);
  out.push([`Payable (${cur})`, p.payableKnown ? major(p.amountMinor) : "not known"], ["Status", CRM_STATE[p.state] ?? p.state]);
  if (p.inr) out.push(["Payable (INR)", major(p.inr.amountMinor)], ["Status (INR)", CRM_STATE[p.inr.state] ?? p.inr.state]);
  return { title, rows: out };
}

export function crmCommissionSheets(data: CrmCommissionMonth): Sheet[] {
  const all = [...data.crms, ...(data.mentors ? [data.mentors] : [])];
  const header: Cell[] = ["Name", "CRM", "Role", "Currency", "Sales", "Collected this month", "Fees", "Collected in another currency", "Earned", "Level %", "Level", "Payable",
    "Waiting for full payment", "Status", "Approved", "Paid", "Paid on", "Reference", "Changed since approval"];
  const rows: Cell[][] = [];
  const row = (p: CrmCommissionPerson, c: CrmCommissionCrm, rupees: boolean): Cell[] => {
    const part = rupees ? p.inr! : p;
    const payout = part.payout;
    const earned = rupees ? p.inr!.earnedMinor : p.earnedMinor;
    return [p.name, mentorsIn(c) ? "Mentors" : c.name, p.roles.map((r) => ROLE[r] ?? r).join(", "), rupees ? "INR" : c.currency,
      // The rupee part is the same sales: counted, and their money shown, on the main row.
      rupees ? "" : p.sales, rupees ? "" : major(p.monthCollectedMinor), rupees ? "" : major(p.feesMinor), rupees ? "" : other(p.monthCollectedOther),
      major(earned), p.percent ?? "", p.level ?? "", rupees || p.payableKnown ? major(part.amountMinor) : "not known", rupees ? "" : major(p.waitingMinor),
      CRM_STATE[part.state] ?? part.state, major(payout?.amountMinor), payout?.state === "paid" ? major(payout.amountMinor) : "",
      payout?.paidOn ?? "", payout?.reference ?? "", part.changed ? "Yes" : ""];
  };
  for (const c of all) for (const p of c.people) {
    rows.push(row(p, c, false));
    if (p.inr) rows.push(row(p, c, true));
  }
  // Sales, collected and fees have no total: one sale is under its salesperson, team leader and manager alike.
  const overview: Cell[][] = [header, ...rows, ...totalsByCurrency(rows, 3, [8, 11, 12, 14, 15])];
  const notes = all.flatMap((c) => [c.error, c.payError].filter((m): m is string => !!m).map((m): Cell[] => [`${mentorsIn(c) ? "Mentors" : c.name}: ${m}`]));
  if (notes.length) overview.push([], ["NOT COMPLETE"], ...notes);

  const people = all.flatMap((c) => c.people.map((p) => ({ c, p })));
  const same = (n: string) => people.filter((x) => x.p.name.trim().toLowerCase() === n.trim().toLowerCase()).length > 1;
  return [{ title: "Overview", rows: overview },
    ...people.map(({ c, p }) => crmPersonSheet(c, p, sheetName(p.name || "No name", same(p.name) ? (mentorsIn(c) ? "Mentor" : c.name) : "")))];
}

/* ── CS commission ──────────────────────────────────────────────────────── */

const CS_STATE: Record<string, string> = { waiting: "In the CS Portal", ready: "Ready to approve", approved: "Approved, to be paid", paid: "Paid", rejected: "Rejected" };
const meetingCells = (m: CsCommissionMeeting | null | undefined): Cell[] => {
  if (!m) return ["", "", ""];
  if (m.none || !m.name) return ["No meeting", "", ""];
  const name = `${m.name}${m.chief ? " (Chief)" : ""}${m.stopped ? " (stopped, not paid)" : ""}`;
  return [name, m.amountMinor > 0 ? m.percentage : "", major(m.amountMinor)];
};

function csPersonSheet(p: CsCommissionPerson, title: string): Sheet {
  const cur = p.currency;
  const header: Cell[] = ["Date", "Student", "Transaction", "Invoice", "For", "Raised by", "Meeting done by", "Mentor %", `Mentor amount (${cur})`, "Level",
    `On (${cur})`, "%", `Commission (${cur})`, "Commission (USD)", "Paid in rupees (INR)", "Commission in rupees (INR)"];
  const rows = p.credits.map((c): Cell[] => [day(c.date), c.student, c.txnId, c.invoice?.number ?? "", METHOD[c.method] ?? c.method, c.initiator,
    ...meetingCells(c.fromPool ? null : c.meeting), c.fromPool ? "Pool share" : `${c.level}${c.position ? ` · ${c.position}` : ""}`,
    c.fromPool ? "" : major(c.baseMinor), c.fromPool ? "" : c.percentage, major(c.amountMinor), cents(c.amountUsd),
    c.baseInrMinor ? major(c.baseInrMinor) : "", c.inrMinor ? major(c.inrMinor) : ""]);
  const sum = (list: Cell[][], i: number) => cents(list.reduce((t, r) => t + (typeof r[i] === "number" ? (r[i] as number) : 0), 0));
  const total = (label: string, amount: number, usd: number, inr: number | "" = ""): Cell[] => header.map((_, i) => (i === 0 ? label : i === 12 ? amount : i === 13 ? usd : i === 15 ? inr : ""));
  const out: Cell[][] = [header, ...rows, total(`Total, ${rows.length} credit${rows.length === 1 ? "" : "s"}`, sum(rows, 12), sum(rows, 13), sum(rows, 15) || "")];
  for (const g of p.pool ?? []) {
    const own = g.credits.filter((c) => c.heldBy === p.name);
    out.push([], [`Pool, not split yet: ${g.groupName || "Pool"} · ${METHOD[g.method] ?? g.method}`],
      ...own.map((c): Cell[] => [day(c.date), c.student, c.txnId ?? "", c.invoice?.number ?? "", METHOD[c.method] ?? c.method, c.initiator ?? "", ...meetingCells(c.meeting),
        c.position || `L${c.level}`, major(c.baseMinor), c.percentage, major(c.amountMinor), cents(c.amountUsd),
        c.baseInrMinor ? major(c.baseInrMinor) : "", c.inrMinor ? major(c.inrMinor) : ""]),
      total("Their share of this pool", Number(major(g.shareMinor)), cents(g.shareUsd)));
  }
  const adjustments = p.payout?.adjustments ?? (p.payout ? [] : p.adjustments ?? []);
  if (adjustments.length) {
    out.push([], ["Additions and deductions"],
      ...adjustments.map((a): Cell[] => [day(a.at), a.reason, "", "", a.type === "deduction" ? "Deduction" : "Addition", a.by, "", "", "", a.currency, "", "", (a.type === "deduction" ? -1 : 1) * Number(major(a.amountMinor)), ""]));
  }
  const payCur = p.payout?.currency ?? cur;
  out.push([], [`To pay (${payCur})`, csRow(p)[9]!], ["Status", CS_STATE[p.state] ?? p.state]);
  const rupee = csRupeeCells(p);
  if (rupee[0] !== "") out.push(["From rupee payments, paid apart (INR)", rupee[0]!], ["Rupee part", rupee[1]!]);
  return { title, rows: out };
}

/** Their rupee part (2026-12-04): the rupees, where it has got, and when it was paid — blank for somebody with none. */
function csRupeeCells(p: CsCommissionPerson): Cell[] {
  const o = p.inrPayout;
  const rupees = o ? o.amountMinor : (p.inrMinor ?? 0) + (p.poolInrMinor ?? 0);
  if (!o && !rupees) return ["", "", ""];
  return [major(rupees), o ? (o.state === "paid" ? "Paid" : o.payrollRunNumber ? `In payroll ${o.payrollRunNumber}` : "Approved, to be paid") : "Not approved yet", o?.paidOn ?? ""];
}

/** A person's Overview row — what was approved once it is, in the currency it was approved in. */
function csRow(p: CsCommissionPerson): Cell[] {
  const due = p.amountMinor + (p.poolMinor ?? 0);
  const payout = p.payout;
  const commission = payout ? payout.baseMinor ?? payout.amountMinor : due;
  const adjusted = payout ? payout.amountMinor - (payout.baseMinor ?? payout.amountMinor) : p.adjustmentMinor ?? 0;
  return [p.name, p.email, p.location === "bangalore" ? "Bangalore" : "Dubai", payout?.currency ?? p.currency, p.credits.length, major(commission), payout ? "" : major(p.poolMinor ?? 0),
    cents(payout ? payout.amountUsd : p.totalUsd + (p.poolUsd ?? 0)), major(adjusted), major(payout ? payout.amountMinor : Math.max(0, due + (p.adjustmentMinor ?? 0))),
    CS_STATE[p.state] ?? p.state, major(payout?.amountMinor), payout?.state === "paid" ? major(payout.amountMinor) : "", payout?.paidOn ?? "", payout?.reference ?? "", p.stopped ? `Yes: ${p.stopped.reason}` : "",
    ...csRupeeCells(p)];
}

export function csCommissionSheets(data: CsCommissionPeriod): Sheet[] {
  // The last three (2026-12-04): what came from rupee payments, kept in rupees for somebody paid in AED — never added to the rest.
  const header: Cell[] = ["Name", "Email", "Location", "Currency", "Credits", "Commission", "Of it, pool share not split yet", "USD", "Additions and deductions", "To pay",
    "Status", "Approved", "Paid", "Paid on", "Reference", "Counting stopped", "Rupee payments (INR)", "Rupee part", "Rupee part paid on"];
  const rows = data.people.map(csRow);
  const same = (n: string) => data.people.filter((x) => x.name.trim().toLowerCase() === n.trim().toLowerCase()).length > 1;
  return [{ title: "Overview", rows: [header, ...rows, ...totalsByCurrency(rows, 3, [4, 5, 6, 7, 8, 9, 11, 12])] },
    ...data.people.map((p) => csPersonSheet(p, sheetName(p.name || "No name", same(p.name) ? (p.email.split("@")[0] ?? "").slice(0, 14) : "")))];
}
