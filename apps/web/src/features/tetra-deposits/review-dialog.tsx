"use client";

import { useEffect, useMemo, useState } from "react";
import { ExternalLink } from "lucide-react";
import { PAYMENT_METHODS as FINANCE_METHODS, PAYMENT_METHOD_LABELS, type TetraDeposit } from "@delta/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MoneyDisplay } from "@/components/ui/money";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useDecideTetraDeposit } from "./api";

/**
 * Approving or rejecting a deposit CS Portal sent.
 *
 * Approving takes what CS Portal's own approval dialog took: the amount
 * that actually arrived (the requested one to start with), the transaction ID
 * it arrived under — which CS Portal holds to one request each — and
 * the payment method and MT5 login, which may be corrected. The decision goes
 * back at once, and the answer says whether CS Portal took it.
 */

/** CS Portal's own list of deposit payment methods — Pay by link and the sales CRMs' too (2026-10-06). */
const PAYMENT_METHODS = [
  "AED TRANSFER", "UPI", "CARD PAYMENT", "USDT", "INR TRANSFER", "Cash deposit", "Pay by link",
  // POS and Razorpay added, Other no longer offered (the user, 2026-11-13) — a deposit sent as "Other" keeps it below.
  "Cash", "Bank Transfer", "Cheque", "Card", "POS", "Easebuzz EMI", "Tabby", "Tabby DGO", "Tamara", "Tamara KSA", "Miles Wallet", "BillExPro", "Razorpay",
];

const levelLabel = (level: string) => (level === "LEVEL_1" ? "Level 1" : level === "LEVEL_2" ? "Level 2" : level);
const amount = (v: number | null | undefined, currency: string) =>
  v === null || v === undefined ? "" : `${currency} ${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** The same, under a name the form's own `amount` (what was typed) does not hide. */
const amountOf = amount;

/**
 * Paid more than one way (the user, 2026-10-06): part by card and part in cash,
 * each payment with its own receipt — `payments`, the first one's method and
 * receipt also in `paymentMethod` and `screenshotUrl`. Its methods, "CARD
 * PAYMENT + Cash deposit", or its one; and every receipt.
 */
export const paidBy = (d: TetraDeposit) => (d.payments?.length ? [...new Set(d.payments.map((p) => p.method))].join(" + ") : d.paymentMethod);
export const receiptsOf = (d: TetraDeposit) => (d.payments?.length ? d.payments.map((p) => p.receiptUrl) : [d.screenshotUrl]).filter(Boolean);

/** A bonus is a course payment: approving it here confirms the payment, and a broker admin then credits it in CS Portal. */
export const isBonus = (d: TetraDeposit | null | undefined) => d?.type === "BONUS";
/**
 * A course payment CS Portal sent without the student's email (the user, 2026-10-31): finance invoices the student by
 * their email, so approving it is refused. Said before anybody tries, with the way out — send it back to the CS.
 */
export const missingStudentEmail = (d: TetraDeposit | null | undefined) =>
  !!d && (d.type === "COURSE_UPGRADE" || (d.type === "BONUS" && Number(d.coursePayment?.paidTodayAed) > 0)) && !String(d.student?.email ?? "").trim();
const NO_EMAIL_REASON = "The student has no email in CS Portal — add it on their profile, then send this again.";
/** One payment towards a student's CSE course upgrade, in AED: approving it confirms the money; CS Portal counts it. */
export const isCourseUpgrade = (d: TetraDeposit | null | undefined) => d?.type === "COURSE_UPGRADE";
/**
 * The next payment of a partial enrolment's balance, recorded by the student's
 * CS in CS Portal (2026-10-11): approving it records it on the invoice.
 */
export const isBalancePayment = (d: TetraDeposit | null | undefined) => d?.type === "ENROLMENT_PAYMENT";
/** "deposit", "bonus", "course payment" or "balance payment" — what the request is, in a sentence. */
export const kindWord = (d: TetraDeposit | null | undefined) =>
  (isBalancePayment(d) ? "balance payment" : isCourseUpgrade(d) ? "course payment" : isBonus(d) ? "bonus" : "deposit");

/** Finance's own method for what CS Portal called it — the server's financeMethodFor, for the form's first choice. */
function financeMethodFor(raw: string): string {
  const v = raw.trim().toLowerCase();
  const slug = v.replace(/[\s/-]+/g, "_");
  if ((FINANCE_METHODS as readonly string[]).includes(slug) && slug !== "easebuzz_emi") return slug;
  // "Tabby DGO" — the DGO account (2026-11-18) — before plain Tabby, however it is spelt.
  if (/tabby/.test(v) && /\bdgo\b/.test(v)) return "tabby_dgo";
  if (/tabby/.test(v)) return "tabby";
  // "Tamara KSA" — the Saudi account (2026-11-17) — before plain Tamara, however it is spelt.
  if (/tamara/.test(v) && /\bksa\b|saudi/.test(v)) return "tamara_ksa";
  if (/tamara/.test(v)) return "tamara";
  // USDT, as CS Portal calls it — crypto (2026-12-08) — before "transfer" can take it for a bank's.
  if (/usdt|crypto|tether|bitcoin/.test(v)) return "crypto";
  // "Miles Wallet" (2026-12-08), however it is spelt.
  if (/miles/.test(v)) return "miles_wallet";
  if (/billex|smart invoice/.test(v)) return "billexpro";
  if (/cheque|check/.test(v)) return "cheque";
  if (/\binr\b|upi|rupee/.test(v)) return "inr_bank_account";
  if (/cash/.test(v)) return "cash";
  if (/card/.test(v)) return "card";
  if (/bank|transfer|wire|neft|imps|rtgs/.test(v)) return "bank_transfer";
  return "other";
}
const FINANCE_METHOD_CHOICES = FINANCE_METHODS.filter((m) => m !== "easebuzz_emi" && m !== "other");

/**
 * A bonus's MT5 bonus, in dollars — what the broker admin credits in CS Portal, never the amount here, which is
 * the payment (the user, 2026-10-15: "USD 1,500" was read as the bonus when the bonus was $1,000). null when none.
 */
export const mt5BonusOf = (d: TetraDeposit | null | undefined): number | null =>
  isBonus(d) && d?.coursePayment?.withBonus && Number(d.coursePayment.bonusUsd) > 0 ? Number(d.coursePayment.bonusUsd) : null;
/**
 * What was paid, as the CS typed it — AED for most — never converted (the user, 2026-10-29: "show the actual AED amount,
 * not USD"). The stored amount when nothing else was typed: a request in dollars, or one from before CS Portal sent it.
 */
export const typedPaid = (d: TetraDeposit): { minor: number; currency: string } =>
  d.amountOriginal && d.amountCurrency ? { minor: Math.round(d.amountOriginal * 100), currency: d.amountCurrency } : { minor: d.amountMinor, currency: d.currency };
/** An approved amount as typed: the typed figure when approved as asked; one changed at approval as it was entered (`changed`). */
export const typedApproved = (d: TetraDeposit, approvedMinor: number | undefined): { minor: number; currency: string; changed: boolean } =>
  approvedMinor === undefined || approvedMinor === d.amountMinor ? { ...typedPaid(d), changed: false } : { minor: approvedMinor, currency: d.currency, changed: true };
/** What the amount is: a bonus's is the payment the student made. */
export const amountWord = (d: TetraDeposit | null | undefined) => (isBonus(d) || isCourseUpgrade(d) || isBalancePayment(d) ? "paid" : "requested");

/**
 * One of a course payment's AED figures as the accountant reads it: a Bangalore team's bonus is in rupees (the user,
 * 2026-10-15), so in rupees at CS Portal's rate, the AED beside it; anything else in AED.
 */
export function courseFigure(d: TetraDeposit, aed: number | null | undefined): string {
  if (aed === null || aed === undefined) return "";
  const rate = Number(d.coursePayment?.inrPerAed) || 0;
  if (d.currency !== "INR" || !(rate > 0)) return amount(aed, "AED");
  return `${amount(Math.round(aed * rate * 100) / 100, "INR")} (${amount(aed, "AED")})`;
}

/** "Bonus" or "Course payment" beside a request that is one. */
export function TetraTypeTag({ deposit }: { deposit: TetraDeposit }) {
  if (isBalancePayment(deposit)) {
    return <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-800" title="The next payment of a partial enrolment's balance, recorded by the CS — approving it records it on the invoice">Balance payment</span>;
  }
  if (isCourseUpgrade(deposit)) {
    return <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-800" title="A payment towards the student's course upgrade — approving it confirms the money; CS Portal counts it and raises the MT5 bonus it earns">Course payment</span>;
  }
  if (!isBonus(deposit)) return null;
  return <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-800" title="A course payment — approving it confirms the payment; a broker admin in CS Portal then credits the bonus">Bonus</span>;
}

/* ── Sent back here to recheck (2026-11-19) ─────────────────────────────────── */

const RECHECK_FIELD: Record<string, string> = {
  email: "the student's email", mt5: "the MT5 login", amount: "the amount", receipt: "the receipt", other: "something else",
};
const whenText = (iso?: string) => (iso ? new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "");

/** A bonus approved here and sent back to recheck: from CS Portal's broker admin, or corrected by the CS after them. */
export const recheckLabel = (d: TetraDeposit | null | undefined) =>
  !d?.recheck ? "" : d.recheck.from === "cs" ? "Corrected after broker admin" : "Sent back by broker admin";

/** Said above the amount, so it is checked against the receipt before it is approved again. */
export function RecheckNote({ deposit }: { deposit: TetraDeposit }) {
  const r = deposit.recheck;
  if (!r) return null;
  const p = r.previous;
  const what = r.fields.map((f) => RECHECK_FIELD[f] ?? f).join(", ");
  return (
    <div className="mb-2 rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-xs text-warning">
      <p className="font-medium">
        {r.from === "cs"
          ? `Corrected in CS Portal by ${r.byName || "the CS"} after the broker admin sent it back`
          : `Sent back to recheck by ${r.byName || "a broker admin"} (broker admin, CS Portal)`}
        {r.at ? ` · ${whenText(r.at)}` : ""}
      </p>
      {what && <p>{r.from === "cs" ? "Changed or checked" : "What looks wrong"}: {what}</p>}
      {r.note && <p className="whitespace-pre-wrap">“{r.note}”</p>}
      {p && (
        <p className="text-foreground-muted">
          Approved before: <MoneyDisplay minor={p.amountMinor} currency={p.currency} />
          {p.decidedByName ? ` by ${p.decidedByName}` : ""}{p.decidedAt ? `, ${whenText(p.decidedAt)}` : ""}
          {p.receiptNumber ? ` — receipt ${p.receiptNumber} taken back off ${p.invoiceNumber || "the invoice"}` : ""}
        </p>
      )}
      {deposit.status === "pending" && <p>Check the amount against the receipt, then approve it again (at the right amount) or send it back to the CS.</p>}
    </div>
  );
}

export function TetraDepositFacts({ deposit }: { deposit: TetraDeposit }) {
  const cp = deposit.coursePayment;
  const ep = deposit.enrolmentPayment;
  const rows: [string, string][] = [
    ["Type", isBalancePayment(deposit) ? "Balance payment of an enrolment" : isCourseUpgrade(deposit) ? "Course upgrade payment" : isBonus(deposit) ? "Bonus — a course payment" : ""],
    ...(ep
      ? ([
          ["Invoice", ep.invoiceNumber],
          ["Course", ep.invoice?.course ?? ""],
          ["Fee", ep.invoice ? amount(ep.invoice.totalMinor / 100, ep.invoice.currency) : ""],
          ["Paid before", ep.invoice ? amount(ep.invoice.paidMinor / 100, ep.invoice.currency) : ""],
          ["Balance before", ep.invoice ? amount(ep.invoice.balanceMinor / 100, ep.invoice.currency) : ""],
          ["Was due", ep.invoice?.dueDate ?? ""],
          ["Paid on", ep.paidOn],
          ["Recorded by (CS)", [ep.cs.name, ep.cs.email].filter(Boolean).join(" · ")],
          ["On the invoice", ep.recorded ? `Recorded ${new Date(ep.recorded.at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}` : ""],
        ] as [string, string][])
      : []),
    ["As typed", deposit.amountOriginal && deposit.amountCurrency && deposit.amountCurrency !== deposit.currency ? amount(deposit.amountOriginal, deposit.amountCurrency) : ""],
    ...((isBonus(deposit) || isCourseUpgrade(deposit)) && cp
      ? ([
          ["Course", cp.product],
          ["Payment", cp.kind === "full" ? "Full payment" : cp.kind === "partial" ? "Partial payment (instalment)" : ""],
          ["Paid today", courseFigure(deposit, cp.paidTodayAed)],
          ["Paid before", cp.paidBeforeAed ? courseFigure(deposit, cp.paidBeforeAed) : ""],
          ["MT5 bonus to credit", cp.withBonus ? `${amount(cp.bonusUsd ?? 0, "USD")} — credited in CS Portal` : "No bonus on this course"],
          ["On hold", cp.holdAed ? courseFigure(deposit, cp.holdAed) : ""],
          ["Balance", courseFigure(deposit, cp.balanceAed)],
        ] as [string, string][])
      : []),
    ...(deposit.courseInvoice
      ? ([
          ["Invoice", `${deposit.courseInvoice.invoiceNumber}${deposit.courseInvoice.created ? " (made for it)" : ""}`],
          ["Receipt", `${deposit.courseInvoice.receiptNumber} · ${amount(deposit.courseInvoice.amountMinor / 100, deposit.courseInvoice.currency)}`],
        ] as [string, string][])
      : []),
    ["Sent again", deposit.resubmit ? `Corrected after it was sent back${deposit.resubmit.reason ? `: ${deposit.resubmit.reason}` : ""}` : ""],
    ["Student", [deposit.student.name, deposit.student.code].filter(Boolean).join(" · ")],
    ["Email", deposit.student.email],
    ["Level", levelLabel(deposit.student.level)],
    ["Team", deposit.team],
    ["Organization", deposit.academy === "bangalore" ? "Bangalore — a Bangalore team's bonus, in rupees" : ""],
    ["Payment method", paidBy(deposit)],
    ["MT5 login", deposit.mt5Login],
    ["Raised by", deposit.requestedBy],
    ["For mentor", deposit.initiatingMentor && deposit.initiatingMentor !== deposit.requestedBy ? deposit.initiatingMentor : ""],
    ["Primary mentor", deposit.primaryMentor],
    ["Meeting by", deposit.meetingMentor],
    ["Requested", deposit.requestedAt ? new Date(deposit.requestedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : ""],
  ];
  return (
    <div className="rounded-lg bg-surface-muted p-3 text-sm">
      <RecheckNote deposit={deposit} />
      <p className="text-lg font-semibold"><MoneyDisplay minor={deposit.amountMinor} currency={deposit.currency} /> <span className="text-xs font-normal text-foreground-muted">{isBonus(deposit) ? "paid by the student" : amountWord(deposit)}</span></p>
      {mt5BonusOf(deposit) !== null && (
        <p className="text-xs text-foreground-muted">
          The MT5 bonus is <span className="font-medium text-foreground">{amount(mt5BonusOf(deposit), "USD")}</span> — a broker admin credits it in CS Portal. Approve the payment above, not the bonus.
        </p>
      )}
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        {rows.filter(([, v]) => v).map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-foreground-muted">{k}</dt>
            <dd className="min-w-0 break-words font-medium">{v}</dd>
          </div>
        ))}
      </dl>
      {deposit.notes && <p className="mt-2 whitespace-pre-wrap text-xs text-foreground-muted">{deposit.notes}</p>}
      {deposit.payments?.length ? (
        // Paid more than one way: each payment, and its own receipt.
        <div className="mt-2">
          <p className="text-xs font-medium">Paid in {deposit.payments.length} payments</p>
          <ol className="mt-1 space-y-1 text-xs">
            {deposit.payments.map((p, i) => (
              <li key={i} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="text-foreground-muted">{i + 1}.</span>
                <span className="font-medium">{p.method}</span>
                <span>{amount(p.amountMinor / 100, p.currency)}</span>
                {p.receiptUrl ? (
                  <a href={p.receiptUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
                    Open its receipt <ExternalLink className="h-3 w-3" />
                  </a>
                ) : (
                  <span className="text-foreground-muted">no receipt</span>
                )}
              </li>
            ))}
          </ol>
        </div>
      ) : deposit.screenshotUrl ? (
        <a href={deposit.screenshotUrl} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
          Open the proof of payment <ExternalLink className="h-3 w-3" />
        </a>
      ) : (
        <p className="mt-2 text-xs text-foreground-muted">No proof of payment was attached.</p>
      )}
    </div>
  );
}

/**
 * `start`: what the dialog opens on — "sentBack" from the row's Send back button
 * (the user, 2026-10-13: a bonus sent back to its CS to correct, like an invoice).
 */
export function TetraDepositReviewDialog({ deposit, onClose, start = "approved" }: { deposit: TetraDeposit | null; onClose: () => void; start?: "approved" | "sentBack" }) {
  const decide = useDecideTetraDeposit(deposit?.id ?? "");
  const [decision, setDecision] = useState<"approved" | "rejected" | "sentBack">("approved");
  const [amount, setAmount] = useState("");
  const [transactionId, setTransactionId] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("");
  const [mt5Login, setMt5Login] = useState("");
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  // A course payment made in several payments (2026-12-08): approved payment by payment — each its own method and
  // reference, as an enrolment's are — so it is recorded as that many payments, never as one.
  const [parts, setParts] = useState<{ method: string; reference: string }[]>([]);
  useEffect(() => {
    if (!deposit) return;
    const noEmail = missingStudentEmail(deposit);
    setDecision((start === "sentBack" || noEmail) && isBonus(deposit) ? "sentBack" : noEmail ? "rejected" : "approved");
    setAmount((deposit.amountMinor / 100).toFixed(2));
    setTransactionId("");
    setParts((deposit.payments ?? []).map((x) => ({ method: financeMethodFor(x.method), reference: "" })));
    setPaymentMethod(deposit.type === "ENROLMENT_PAYMENT" ? financeMethodFor(deposit.enrolmentPayment?.method || deposit.paymentMethod) : deposit.paymentMethod);
    setMt5Login(deposit.mt5Login);
    setNote("");
    setReason(noEmail ? NO_EMAIL_REASON : "");
  }, [deposit?.id, start]);
  const noEmail = missingStudentEmail(deposit);

  const balancePayment = isBalancePayment(deposit);
  const methods = useMemo(
    () => (balancePayment
      // Recorded on the invoice: finance's own methods.
      ? FINANCE_METHOD_CHOICES.map((m) => m as string)
      : [...new Set([deposit?.paymentMethod ?? "", ...PAYMENT_METHODS])].filter(Boolean)),
    [deposit?.paymentMethod, balancePayment],
  );
  const methodLabel = (m: string) => (balancePayment ? PAYMENT_METHOD_LABELS[m as keyof typeof PAYMENT_METHOD_LABELS] ?? m : m);
  // Money that goes on an invoice — a balance payment, a course (upgrade) payment — takes its transaction ID as the
  // payment's reference (2026-11-18): required unless cash; the API refuses one already on another payment.
  const recordsMoney = balancePayment || isCourseUpgrade(deposit) || (isBonus(deposit) && Number(deposit?.coursePayment?.paidTodayAed) > 0);
  const several = isBonus(deposit) && Number(deposit?.coursePayment?.paidTodayAed) > 0 && (deposit?.payments?.length ?? 0) > 1 && parts.length === deposit!.payments!.length;
  const txnNeeded = recordsMoney && !several && !/cash/i.test(paymentMethod);
  const setPart = (i: number, patch: Partial<{ method: string; reference: string }>) => setParts((list) => list.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const amountMinor = Math.round(Number(amount) * 100);
  const amountValid = Number.isFinite(amountMinor) && amountMinor > 0;
  const corrected = !!deposit && amountValid && amountMinor !== deposit.amountMinor;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!deposit) return;
    if (decision === "approved") {
      if (noEmail) { toast.error(`${deposit.student.name} has no email in CS Portal — send it back to add it`); return; }
      if (!amountValid) { toast.error("Enter the amount that arrived"); return; }
      if (txnNeeded && !transactionId.trim()) { toast.error("Enter the transaction ID — it becomes the payment's reference"); return; }
      if (several) {
        const missing = parts.findIndex((x) => x.method !== "cash" && !x.reference.trim());
        if (missing >= 0) { toast.error(`Payment ${missing + 1}: enter its transaction ID — it becomes that payment's reference`); return; }
        const refs = parts.map((x) => x.reference.trim().toLowerCase()).filter(Boolean);
        if (new Set(refs).size !== refs.length) { toast.error("Two of these payments have the same reference — each payment's is its own"); return; }
      }
    } else if (reason.trim().length < 5) {
      toast.error(decision === "sentBack" ? "Say what to correct before sending it back" : "Add a short reason before rejecting");
      return;
    }
    try {
      const result = await decide.mutateAsync(decision === "approved"
        ? several
          ? { decision, amountMinor: deposit.amountMinor, transactionId: "", paymentMethod, payments: parts.map((x) => ({ reference: x.reference.trim(), method: x.method })), mt5Login: mt5Login.trim(), note: note.trim() }
          : { decision, amountMinor, transactionId: transactionId.trim(), paymentMethod, mt5Login: mt5Login.trim(), note: note.trim() }
        : decision === "sentBack"
        ? { decision: "rejected", reason: reason.trim(), sentBack: true }
        : { decision, reason: reason.trim() });
      if (result.delivered) toast.success(result.message);
      else toast.warning(result.message);
      onClose();
    } catch (e) {
      // Refused by CS Portal (a transaction ID it already has): still
      // pending, and this dialog stays open to correct it.
      toast.error(e instanceof ApiError ? e.message : "Could not record the decision");
    }
  };

  return (
    <Dialog open={!!deposit} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Review {kindWord(deposit)}</DialogTitle>
          <DialogDescription>
            {balancePayment
              ? "From CS Portal — the next payment of this student's course fee, recorded by their CS. Approving it records the payment on the invoice (paid on the date the CS gave), which sets the next due date and updates CS Portal. More than the balance is refused."
              : isCourseUpgrade(deposit)
              ? "From CS Portal — a payment towards the student's course upgrade. Approving it records the money on the upgrade's invoice (made with its first payment) and emails the client a receipt; CS Portal then counts it and raises the MT5 bonus it earns."
              : isBonus(deposit)
              ? "From CS Portal — a course payment. Approving it records the money on the student's invoice for the course (made when there is none) and emails the client a receipt; a broker admin there then credits the bonus in MT5 and approves it."
              : <>From CS Portal — approving it records it there and credits the mentors&apos; commission.</>}
          </DialogDescription>
        </DialogHeader>
        {deposit && <TetraDepositFacts deposit={deposit} />}
        <form onSubmit={submit} className="space-y-4">
          {noEmail && deposit && (
            <div className="rounded-lg border border-warning/30 bg-warning/5 px-4 py-3 text-sm text-warning">
              {deposit.student.name} has no email in CS Portal, so there is no client to invoice and it can&apos;t be approved.{" "}
              {isBonus(deposit)
                ? "Send it back: their CS adds the email on the student's profile and sends it again."
                : "Reject it with that reason: their CS adds the email on the student's profile and records the payment again."}
            </div>
          )}
          <div className="space-y-1.5">
            <Label>Decision</Label>
            <Select value={decision} onValueChange={(v) => setDecision(v as "approved" | "rejected" | "sentBack")}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="approved" disabled={noEmail}>Approve</SelectItem>
                {/* A bonus can go back to its CS to correct and send again; a refusal is a Reject. */}
                {isBonus(deposit) && <SelectItem value="sentBack">Send back to correct</SelectItem>}
                <SelectItem value="rejected">Reject</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {decision === "approved" ? (
            <>
              {several && (
                // Each payment as its own row — method, amount, receipt, reference — the way an enrolment's are approved.
                <div className="space-y-2 rounded-lg border border-border p-3">
                  <div>
                    <p className="text-sm font-medium">Payments ({parts.length})</p>
                    <p className="text-xs text-foreground-muted">Each is recorded on the invoice as its own payment, with its own method and reference.</p>
                  </div>
                  {deposit!.payments!.map((x, i) => (
                    <div key={i} className="grid gap-2 border-t border-border pt-2 sm:grid-cols-[auto_1fr_1fr]">
                      <div className="min-w-[8rem] text-xs">
                        <p className="font-medium">{i + 1}. {amountOf(x.amountMinor / 100, x.currency)}</p>
                        <p className="text-foreground-muted">{x.method} in CS Portal</p>
                        {x.receiptUrl ? (
                          <a href={x.receiptUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
                            Open its receipt <ExternalLink className="h-3 w-3" />
                          </a>
                        ) : <span className="text-foreground-muted">no receipt</span>}
                      </div>
                      <div className="space-y-1">
                        <Label>Payment method</Label>
                        <Select value={parts[i]!.method} onValueChange={(v) => setPart(i, { method: v })}>
                          <SelectTrigger><SelectValue placeholder="Choose" /></SelectTrigger>
                          <SelectContent>
                            {FINANCE_METHOD_CHOICES.map((m) => <SelectItem key={m} value={m}>{PAYMENT_METHOD_LABELS[m as keyof typeof PAYMENT_METHOD_LABELS] ?? m}</SelectItem>)}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`tetra-part-ref-${i}`}>
                          Transaction ID / reference{" "}
                          {parts[i]!.method === "cash" ? <span className="font-normal text-foreground-muted">(not needed for cash)</span> : <span className="text-danger">*</span>}
                        </Label>
                        <Input id={`tetra-part-ref-${i}`} value={parts[i]!.reference} onChange={(e) => setPart(i, { reference: e.target.value })} maxLength={100} placeholder="As on the statement" />
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="tetra-amount">Amount that arrived ({deposit?.currency ?? "USD"})</Label>
                  <Input id="tetra-amount" type="number" inputMode="decimal" step="0.01" min="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={several} />
                  {several && <p className="text-xs text-foreground-muted">Paid in several payments: the amount is theirs together. If one is wrong, send it back to correct.</p>}
                  {corrected && (
                    <p className="text-xs text-warning">
                      Requested <MoneyDisplay minor={deposit!.amountMinor} currency={deposit!.currency} /> — CS Portal records this amount instead.
                    </p>
                  )}
                </div>
                {!several && <div className="space-y-1.5">
                  <Label htmlFor="tetra-txn">
                    {recordsMoney ? "Transaction ID / reference" : "Transaction ID"}{" "}
                    {txnNeeded
                      ? <span className="text-danger">*</span>
                      : <span className="font-normal text-foreground-muted">{recordsMoney ? "(not needed for cash)" : "(optional)"}</span>}
                  </Label>
                  <Input id="tetra-txn" value={transactionId} onChange={(e) => setTransactionId(e.target.value)} maxLength={100} placeholder="As on the statement" />
                  {txnNeeded && <p className="text-xs text-foreground-muted">The payment&rsquo;s reference on the invoice — each payment&rsquo;s is its own.</p>}
                </div>}
                {!several && <div className="space-y-1.5">
                  <Label>Payment method</Label>
                  <Select value={paymentMethod} onValueChange={setPaymentMethod}>
                    <SelectTrigger><SelectValue placeholder="Choose" /></SelectTrigger>
                    <SelectContent>
                      {methods.map((m) => <SelectItem key={m} value={m}>{methodLabel(m)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>}
                {!balancePayment && (
                  <div className="space-y-1.5">
                    <Label htmlFor="tetra-mt5">MT5 login</Label>
                    <Input id="tetra-mt5" value={mt5Login} onChange={(e) => setMt5Login(e.target.value)} maxLength={60} list="tetra-mt5-accounts" />
                    <datalist id="tetra-mt5-accounts">
                      {(deposit?.mt5Accounts ?? []).map((a) => <option key={a.login} value={a.login}>{a.platform}</option>)}
                    </datalist>
                  </div>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tetra-note">Note (optional)</Label>
                <Textarea id="tetra-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={2} />
              </div>
            </>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="tetra-reason">{decision === "sentBack" ? "What to correct (required)" : "Reason (required)"}</Label>
              <Textarea
                id="tetra-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} rows={3}
                placeholder={decision === "sentBack" ? "The CS sees this in CS Portal, corrects the request and sends it again" : "The mentor sees this in CS Portal"}
              />
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant={decision === "rejected" ? "destructive" : decision === "sentBack" ? "outline" : "primary"} loading={decide.isPending}>
              {decision === "approved" ? `Approve ${kindWord(deposit)}` : decision === "sentBack" ? "Send back" : `Reject ${kindWord(deposit)}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
