"use client";

import { Fragment, use, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft, Wallet, PauseCircle, TrendingUp, Plus, X, Info, Layers,
  CheckCircle2, Banknote, Undo2, RefreshCw, AlertTriangle, Headset, GraduationCap, Pencil, Trash2, Upload, UserPlus, Receipt,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/lib/toast";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { MoneyDisplay } from "@/components/ui/money";
import {
  usePayrollRun, useAddAdjustments, usePullCommissions, usePullCsCommission, usePullMentorCommission, usePullSlabSalaries, useRemoveAdjustment,
  useApproveRun, useUnapproveRun, useReturnRun, usePayRun, useRetrySync, useReversePayment, useSetPaymentCharges, useHoldLine,
  useRemoveManualLine, useDeleteManualRun, useUndoPull, useRefreshLines, useCorrectSlabs, type PullKind,
} from "@/features/payroll/api";
import { ConfirmDialog, ImportPayrollDialog, LineDialog, manualParts } from "@/features/payroll/manual-payroll";
import { useCan } from "@/lib/use-can";
import { AdjustDialog } from "@/features/payroll/adjust-dialog";
import { PayDialog } from "@/features/payroll/pay-dialog";
import { ReasonDialog } from "@/features/payroll/reason-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { runStatusLabel, type LineStatus, type RunLine, type RunStatus, type SlabCheck } from "@/features/payroll/types";
import { Button } from "@/components/ui/button";
import { ApproxTotal } from "@/features/payroll/currency-amounts";
import { ExportButton } from "@/components/ui/export-button";
import type { ExportColumn } from "@/lib/export";

const RUN_TONE: Record<RunStatus, "success" | "warning" | "neutral" | "danger" | "primary"> = {
  imported: "primary", additions: "primary", approved: "warning",
  partially_paid: "warning", paid: "success", returned: "danger", voided: "neutral",
};

const LINE_TONE: Record<LineStatus, "success" | "warning" | "neutral" | "danger"> = {
  pending: "neutral", on_hold: "danger", partially_paid: "warning", paid: "success",
};

const LINE_LABEL: Record<LineStatus, string> = {
  pending: "To pay", on_hold: "Held", partially_paid: "Part paid", paid: "Paid",
};

/*
 * A payslip's lines split the way HRMS's own Payroll page shows them (the user,
 * 2026-10-30: "show the basic salary of every employee, deductions, every
 * expense and the amount with details, same as HRMS"). HRMS sends the lines,
 * not the split, so it is read from HRMS's fixed labels: "Basic"; "Loss of Pay
 * (…)", "Late Penalty (…)", "Early-Out Penalty (…)"; "Loan repayment…" and
 * "Salary advance…" (the salary sheet's too). Any other earning is an add-on
 * (one-time payments, reimbursements, overtime) and any other deduction is
 * "other".
 */
/** Where the people paid in each currency are: dirhams Dubai, rupees India. */
const PLACE: Record<string, string> = { AED: "Dubai", INR: "India" };
const ATTENDANCE_DEDUCTION = /^(Loss of Pay|Late Penalty|Early-Out Penalty)\b/;
const LOAN_DEDUCTION = /^(Loan repayment|Salary advance)\b/;
/**
 * What a payslip's lines leave unexplained: its earnings less its deductions should be the net pay HRMS gave. Not zero
 * when HRMS changed the payslip after the import and the lines here are a step behind (2026-12-04) — more than zero is
 * a deduction that is not listed, less is an earning.
 */
const hrmsGap = (l: RunLine) => l.grossMinor - l.deductionsMinor - l.netFromHrmsMinor;
function splitLines(l: RunLine) {
  const sum = (items: RunLine["earnings"], keep: (label: string) => boolean) =>
    items.filter((i) => keep(i.label)).reduce((a, i) => a + i.amountMinor, 0);
  return {
    basic: sum(l.earnings, (x) => x.trim().toLowerCase() === "basic"),
    addOns: sum(l.earnings, (x) => x.trim().toLowerCase() !== "basic"),
    attendance: sum(l.deductions, (x) => ATTENDANCE_DEDUCTION.test(x)),
    loan: sum(l.deductions, (x) => LOAN_DEDUCTION.test(x)),
    other: sum(l.deductions, (x) => !ATTENDANCE_DEDUCTION.test(x) && !LOAN_DEDUCTION.test(x)),
  };
}

/**
 * One row per person for the export (2026-10-30: "add export to excel") — the
 * page's own columns, amounts as numbers in the person's currency so they sum
 * in Excel. No bank details: the page masks them, and a file travels further.
 */
const money = (minor: number) => Math.round(minor) / 100;
const RUN_EXPORT_COLUMNS: ExportColumn<RunLine & { runCurrency: string }>[] = [
  { header: "Code", value: (l) => l.employeeCode },
  { header: "Name", value: (l) => l.name },
  { header: "Designation", value: (l) => l.designation || "" },
  { header: "Department", value: (l) => l.departmentName || "" },
  { header: "Currency", value: (l) => l.currency || l.runCurrency },
  { header: "Basic", value: (l) => money(splitLines(l).basic) },
  { header: "Add-ons", value: (l) => money(splitLines(l).addOns) },
  { header: "Gross", value: (l) => money(l.grossMinor) },
  { header: "LOP & penalties", value: (l) => money(splitLines(l).attendance) },
  { header: "Loan & advance", value: (l) => money(splitLines(l).loan) },
  { header: "Other deductions", value: (l) => money(splitLines(l).other) },
  { header: "By accounts", value: (l) => money(l.adjustmentsMinor) },
  { header: "Payable", value: (l) => money(l.payableMinor) },
  { header: "Paid", value: (l) => money(l.amountPaidMinor) },
  { header: "Status", value: (l) => LINE_LABEL[l.status] },
  { header: "Hold reason", value: (l) => l.holdReason || "" },
  { header: "Left the company", value: (l) => (l.left ? "Yes" : "") },
];

/** A month entered in finance (2026-11-11): its own columns — gross, the named deductions, net. No bank details, as above. */
const MANUAL_EXPORT_COLUMNS: ExportColumn<RunLine & { runCurrency: string }>[] = [
  { header: "Code", value: (l) => l.employeeCode },
  { header: "Name", value: (l) => l.name },
  { header: "Designation", value: (l) => l.designation || "" },
  { header: "Department", value: (l) => l.departmentName || "" },
  { header: "Currency", value: (l) => l.currency || l.runCurrency },
  { header: "Gross pay", value: (l) => money(l.grossMinor) },
  { header: "PF", value: (l) => money(manualParts(l).pf) },
  { header: "ESI", value: (l) => money(manualParts(l).esi) },
  { header: "Professional tax", value: (l) => money(manualParts(l).professionalTax) },
  { header: "TDS (income tax)", value: (l) => money(manualParts(l).tds) },
  { header: "Other deductions", value: (l) => money(manualParts(l).other) },
  { header: "Net pay", value: (l) => money(l.payableMinor) },
  { header: "Paid", value: (l) => money(l.amountPaidMinor) },
  { header: "Status", value: (l) => LINE_LABEL[l.status] },
  { header: "Hold reason", value: (l) => l.holdReason || "" },
];

export default function PayrollRunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: run, isLoading } = usePayrollRun(id);
  // A link to one payment — from its expense's page, /payroll/runs/<id>#payment-<paymentId> (2026-11-05) — brings it
  // into view and marks it a while.
  const [linkedPayment, setLinkedPayment] = useState<string | null>(null);
  const hasPayments = (run?.payments.length ?? 0) > 0;
  useEffect(() => {
    if (!hasPayments) return;
    const hash = decodeURIComponent(window.location.hash.slice(1));
    if (!hash.startsWith("payment-")) return;
    const paymentId = hash.slice("payment-".length);
    setLinkedPayment(paymentId);
    const frame = requestAnimationFrame(() => document.getElementById(`payment-${paymentId}`)?.scrollIntoView({ behavior: "smooth", block: "center" }));
    const done = setTimeout(() => setLinkedPayment(null), 6000);
    return () => { cancelAnimationFrame(frame); clearTimeout(done); };
  }, [hasPayments]);
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  // Every row's lines at once, rather than one row at a time.
  const [allOpen, setAllOpen] = useState(false);
  // Dubai or India: who is paid in dirhams, who in rupees (the user, 2026-10-30). "" is everybody.
  const [currency, setCurrency] = useState("");
  // Only the people who have left (2026-10-30: they were on the month as "To pay").
  const [onlyLeft, setOnlyLeft] = useState(false);
  // Who the hold dialog is about.
  const [holding, setHolding] = useState<RunLine | null>(null);
  const holdLine = useHoldLine(id);
  const [releasing, setReleasing] = useState(false);
  // Who the adjust dialog is about. One line is the per-person case; several
  // is a bulk apply. Empty means closed.
  const [adjusting, setAdjusting] = useState<RunLine[]>([]);
  const [paying, setPaying] = useState(false);
  const [sendingBack, setSendingBack] = useState(false);
  const [reversing, setReversing] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const addAdjustments = useAddAdjustments(id);
  const pullCommissions = usePullCommissions(id);
  const pullSlabs = usePullSlabSalaries(id);
  const pullCs = usePullCsCommission(id);
  const pullMentors = usePullMentorCommission(id);
  // Undo a pull (2026-12-04): which one is being asked about, after a "sure?".
  const undoPull = useUndoPull(id);
  const refreshLines = useRefreshLines(id);
  // Correct slab (2026-12-04): whose salary slab is being put right for the payslip as HR has it now, after a "sure?".
  const correctSlabs = useCorrectSlabs(id);
  const [correcting, setCorrecting] = useState<SlabCheck[] | null>(null);
  const [undoingPull, setUndoingPull] = useState<PullKind | null>(null);
  const removeAdjustment = useRemoveAdjustment(id);
  const approve = useApproveRun(id);
  const returnRun = useReturnRun(id);
  const unapprove = useUnapproveRun(id);
  const [undoing, setUndoing] = useState(false);
  const pay = usePayRun(id);
  const retrySync = useRetrySync(id);
  const reverse = useReversePayment(id);
  // The bank's charges on a recorded payment (2026-12-12): into its one line and expense.
  const setCharges = useSetPaymentCharges(id);
  const [charging, setCharging] = useState<{ paymentId: string; currency: string; amountMinor: number; charges: string } | null>(null);
  // A month entered in finance (2026-11-11): its people typed, imported, changed and removed here before approval.
  const router = useRouter();
  const { can } = useCan();
  const [editingLine, setEditingLine] = useState<RunLine | "new" | null>(null);
  const [importingLines, setImportingLines] = useState(false);
  const [removingLine, setRemovingLine] = useState<RunLine | null>(null);
  const [deletingRun, setDeletingRun] = useState(false);
  const removeLine = useRemoveManualLine(id);
  const deleteRun = useDeleteManualRun(id);
  /** The employee codes on the month, so a sheet or a typed person can't bring one in twice. */
  const manualCodes = useMemo(() => (run?.lines ?? []).map((l) => l.employeeCode).filter(Boolean), [run]);
  const importInto = useMemo(
    () => (run ? { id: run.id, runNumber: run.runNumber, period: run.period, currency: run.currency, codes: manualCodes } : undefined),
    [run, manualCodes],
  );

  // What HRMS actually did, once it has told us. Adding money can move net pay
  // by a different amount, so this is shown rather than assumed.
  const notes = addAdjustments.data?.notes ?? pullCommissions.data?.notes ?? pullCs.data?.notes ?? pullMentors.data?.notes ?? pullSlabs.data?.notes ?? [];

  const lines = useMemo(() => {
    if (!run) return [];
    const q = search.trim().toLowerCase();
    return run.lines.filter(
      (l) => (!currency || (l.currency || run.currency) === currency) && (!onlyLeft || l.left)
        && (!q || l.name.toLowerCase().includes(q) || l.employeeCode.toLowerCase().includes(q)),
    );
  }, [run, search, currency, onlyLeft]);
  // How many are paid in each currency, for the Dubai / India buttons.
  const perCurrency = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of run?.lines ?? []) m.set(l.currency || run!.currency, (m.get(l.currency || run!.currency) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  }, [run]);

  if (isLoading) return <p className="text-sm text-foreground-muted">Loading…</p>;
  if (!run) return <p className="text-sm text-danger">Payroll run not found.</p>;

  // Only while accounts still own the figures. Once a run is approved or paid,
  // changing a payslip underneath it would put the payslip and the transfer out
  // of step — which is the whole thing this handover exists to prevent.
  const openForAdjustment = run.status === "imported" || run.status === "additions";
  /** Entered in finance, not from HRMS (2026-11-11): nothing on it goes to HRMS — no additions, pulls or sending back. */
  const manual = run.source === "manual";
  const behind = manual ? 0 : run.lines.filter((l) => hrmsGap(l) !== 0).length;
  /** Its people can be added, changed and removed: before approval, by somebody who may write payroll. */
  const editablePeople = manual && run.status === "imported" && can("payroll:write");
  // Somebody can be held or released until the run is paid.
  const holdable = openForAdjustment || run.status === "approved" || run.status === "partially_paid";
  const canApprove = openForAdjustment && run.lines.length > 0;
  const canPay = run.status === "approved" || run.status === "partially_paid";
  // After approval — paid in part or in full too: one person's additions and deductions can still change (the user,
  // 2026-11-04 and 2026-11-06). Somebody already paid is never taken below what they have been paid; their status
  // follows on its own. Pulling slabs or commission stays before approval.
  const adjustAfterApproval = canPay || run.status === "paid";
  // Every addition and deduction is written to the HRMS payslip, so none on a month entered in finance.
  const lineAdjustable = (_l: RunLine) => !manual && (openForAdjustment || adjustAfterApproval);
  // Approved by mistake: one step back, while nothing of it is paid (2026-11-01).
  const canUndoApproval = run.status === "approved" && run.payments.length === 0 && !(run.totals.amountPaidMinor > 0);
  // Rows are tickable in both stages, for two different jobs: choosing who to
  // pay, and choosing who an addition or deduction applies to. Which one the
  // selection means is decided by the stage, so it is cleared when that changes.
  const selectable = canPay || (openForAdjustment && !manual);
  /** More than one currency among the people on this run. */
  const mixed = (run.byCurrency?.length ?? 0) > 1;
  /** Salary slabs worked out on a payslip HR has since changed (2026-12-04), and who of them Correct slab can put right. */
  const slabChecks = manual ? [] : (run.slabChecks ?? []);
  const slabCheckOf = new Map(slabChecks.map((c) => [c.lineId, c]));
  const canCorrectSlab = (c: SlabCheck) => !c.heldMinor && can("payroll:write") && (openForAdjustment || adjustAfterApproval);
  const correctable = slabChecks.filter(canCorrectSlab);
  /**
   * What everybody is paid in when that is one currency: theirs, which is not
   * always the run's. An all-rupee month handed over as a dirham batch would
   * otherwise print its rupees as dirhams.
   */
  const soleCurrency = !mixed && run.byCurrency?.length === 1 ? run.byCurrency[0]!.currency : run.currency;
  /**
   * Whether this row can be ticked.
   *
   * Paying excludes anybody held or already paid — there is nothing to send.
   * Adjusting excludes nobody: an addition goes on the payslip whether or not
   * there is an account to send the money to, and somebody held for a missing
   * IBAN still needs their bonus recorded.
   */
  const isTickable = (l: RunLine) =>
    canPay ? l.status !== "on_hold" && l.status !== "paid" : true;
  /** The rows on screen that can actually be ticked — what "all" means. */
  const tickable = lines.filter(isTickable);
  // A payment the money left the bank for but HRMS never acknowledged. The one
  // disagreement between the two systems that must never be quiet.
  const unsynced = manual ? [] : run.payments.filter((p) => !p.syncedToHrms);
  /** The table's columns: a month from HR splits its payslips as HRMS does; a manual one shows its named deductions. */
  const columnCount = (selectable ? 1 : 0) + 3 + (manual ? 7 : 8);
  /** Held on import only for having no bank details in HRMS — nothing to hold them for since 2026-11-05. */
  const heldNoBank = run.lines.filter((l) => l.status === "on_hold" && /bank details/i.test(l.holdReason ?? ""));
  async function releaseNoBank() {
    setReleasing(true);
    try {
      for (const l of heldNoBank) await holdLine.mutateAsync({ lineId: l.id, hold: false });
    } catch {
      // The failed one's reason is toasted; the ones released before it stay released.
    } finally {
      setReleasing(false);
    }
  }
  /** Of the people ticked, those an addition or deduction can go to now. */
  const adjustSelected = run.lines.filter((l) => selected.has(l.id) && lineAdjustable(l));
  const adjustmentsByLine = new Map<string, typeof run.adjustments>();
  for (const a of run.adjustments) {
    if (!adjustmentsByLine.has(a.lineId)) adjustmentsByLine.set(a.lineId, []);
    adjustmentsByLine.get(a.lineId)!.push(a);
  }

  /** What each pull has on the run now: how many lines and how much, for its Undo button and the question it asks. */
  const pulled = (sources: string[]) => {
    const items = run.adjustments.filter((a) => sources.includes(a.source));
    return { count: items.length, minor: items.reduce((t, a) => t + (a.kind === "deduction" ? -a.amountMinor : a.amountMinor), 0) };
  };
  const UNDO: Record<PullKind, { name: string; count: number; minor: number }> = {
    slabs: { name: "salary slabs", ...pulled(["crm_slab"]) },
    commission: { name: "earned commission", ...pulled(["commission", "crm_commission"]) },
    cs_commission: { name: "CS commission", ...pulled(["cs_commission"]) },
    mentor_commission: { name: "mentor meeting commission", ...pulled(["mentor_commission"]) },
  };
  const canUndo = openForAdjustment || adjustAfterApproval;
  const undoButton = (what: PullKind) => canUndo && UNDO[what].count > 0 && (
    <Button
      variant="ghost"
      size="sm"
      className="text-danger"
      loading={undoPull.isPending && undoPull.variables === what}
      disabled={undoPull.isPending}
      onClick={() => setUndoingPull(what)}
      title={`Takes the ${UNDO[what].count} ${UNDO[what].name} line(s) off this run and off the payslips in HRMS`}
    >
      <Undo2 className="mr-1.5 h-3.5 w-3.5" />Undo {UNDO[what].name}
    </Button>
  );

  return (
    <div className="space-y-6 p-6">
      <Link href="/payroll/runs" className="inline-flex items-center gap-1.5 text-sm text-foreground-muted hover:text-foreground">
        <ArrowLeft className="h-4 w-4" />All payroll runs
      </Link>

      <PageHeader
        icon={Wallet}
        title={`${run.runNumber} · ${run.period}`}
        description={manual
          ? `Entered in finance, ${run.currency}. Made ${run.importedAt ? new Date(run.importedAt).toLocaleDateString() : ""}${run.importedByName ? ` by ${run.importedByName}` : ""}.`
          : `From ${run.hrmsOrgName}. Imported ${run.importedAt ? new Date(run.importedAt).toLocaleDateString() : ""}${run.importedByName ? ` by ${run.importedByName}` : ""}.`}
        action={<Badge tone={RUN_TONE[run.status]}>{runStatusLabel(run.status, run.source)}</Badge>}
      />

      {/* A month can hold salaries in more than one currency. Adding those
          together gives a figure that is not an amount of anything, so where
          that happens the headline tiles are replaced by one row per currency
          rather than quietly summing them. */}
      {mixed ? (
        <div className="space-y-3">
          <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
            <p className="font-medium">This month is paid in {run.byCurrency.length} currencies</p>
            <p className="mt-0.5 text-foreground-muted">
              Totalled separately, because {run.byCurrency.map((c) => c.currency).join(" and ")} cannot be
              added together. Each person&rsquo;s own currency is shown against their row, and each currency
              is paid from a bank account in that currency.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {run.byCurrency.map((c) => (
              <Card key={c.currency} className="space-y-2 p-4">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-sm font-semibold">{c.currency}</span>
                  <span className="text-xs text-foreground-muted">
                    {c.employeeCount} {c.employeeCount === 1 ? "person" : "people"}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2 text-sm">
                  <Figure label="Gross" minor={c.grossMinor} currency={c.currency} />
                  <Figure label="Deductions" minor={c.deductionsMinor} currency={c.currency} />
                  <Figure label="Payable" minor={c.payableMinor} currency={c.currency} strong />
                </div>
                {c.amountPaidMinor > 0 && (
                  <div className="grid grid-cols-3 gap-2 border-t border-border pt-2 text-sm">
                    <Figure label="Paid" minor={c.amountPaidMinor} currency={c.currency} />
                    <Figure
                      label="Outstanding"
                      minor={c.balanceMinor ?? c.payableMinor - c.amountPaidMinor}
                      currency={c.currency}
                      strong
                    />
                  </div>
                )}
              </Card>
            ))}
          </div>
          <p className="text-sm text-foreground-muted">
            Payable, all together:{" "}
            <ApproxTotal
              rows={run.byCurrency.map((c) => ({ currency: c.currency, amountMinor: c.payableMinor }))}
              className="font-medium text-foreground"
              fallback="waiting for today's rate…"
            />
            {run.totals.amountPaidMinor > 0 && (
              <>
                {" · "}still owed{" "}
                <ApproxTotal
                  rows={run.byCurrency.map((c) => ({
                    currency: c.currency,
                    amountMinor: c.balanceMinor ?? c.payableMinor - c.amountPaidMinor,
                  }))}
                  className="font-medium text-foreground"
                  fallback="…"
                />
              </>
            )}
          </p>
        </div>
      ) : (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Stat label="People" value={String(run.totals.employeeCount)} />
        <Stat label="Gross" value={<MoneyDisplay minor={run.totals.hrmsGrossMinor} currency={soleCurrency} showConverted />} />
        <Stat label="Deductions" value={<MoneyDisplay minor={run.totals.hrmsDeductionsMinor} currency={soleCurrency} showConverted />} />
        {run.totals.adjustmentsMinor !== 0 && (
          <Stat label="Adjustments" value={<MoneyDisplay minor={run.totals.adjustmentsMinor} currency={soleCurrency} showConverted />} />
        )}
        <Stat label="Payable" value={<MoneyDisplay minor={run.totals.payableMinor} currency={soleCurrency} showConverted />} strong />
        {run.totals.amountPaidMinor > 0 && (
          <Stat label="Outstanding" value={<MoneyDisplay minor={run.totals.balanceMinor} currency={soleCurrency} showConverted />} />
        )}
      </div>
      )}

      {unsynced.length > 0 && (
        <Card className="space-y-2 border-danger/20 bg-danger/5 p-4 text-sm">
          <p className="flex items-center gap-2 font-medium text-danger">
            <AlertTriangle className="h-4 w-4" />Paid here, but HRMS was not told
          </p>
          {unsynced.map((p) => (
            <div key={p.paymentId} className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1">
                {p.paymentId} · <MoneyDisplay minor={p.amountMinor} currency={p.currency ?? run.currency} /> ·{" "}
                <span className="text-foreground-muted">{p.syncError}</span>
              </span>
              <Button
                size="sm"
                variant="secondary"
                loading={retrySync.isPending}
                onClick={() => retrySync.mutate(p.paymentId)}
              >
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />Retry
              </Button>
            </div>
          ))}
          <p className="text-xs text-foreground-muted">
            The transfer happened and is recorded here. Employees still see their payslips as issued
            until this succeeds. Retrying is safe — nothing will be paid twice.
          </p>
        </Card>
      )}

      {(canApprove || canPay) && (
        <Card className="flex flex-wrap items-center gap-3 p-4">
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-medium">{canPay ? "Ready to pay" : "Sign off"}</p>
            <p className="text-foreground-muted">
              {canPay
                ? selected.size > 0
                  ? `${selected.size} selected — they start in the payment; pick others or split it there.`
                  : "Pick who is paid, and how, in the next step — split it into several payments (bank, cash) if needed. Held people are always excluded."
                : manual
                  ? "Approving locks who is on it and their pay. Then record the payment."
                  : "Approving locks the figures and tells HR the month is final."}
            </p>
          </div>
          {canApprove && (
            <>
              {!manual && (
                <Button variant="ghost" size="sm" onClick={() => setSendingBack(true)}>
                  <Undo2 className="mr-1.5 h-3.5 w-3.5" />Send back to HR
                </Button>
              )}
              <Button size="sm" loading={approve.isPending} onClick={() => approve.mutate()}>
                <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />Approve
              </Button>
            </>
          )}
          {canUndoApproval && (
            <Button variant="ghost" size="sm" onClick={() => setUndoing(true)}>
              <Undo2 className="mr-1.5 h-3.5 w-3.5" />Undo approval
            </Button>
          )}
          {canPay && (
            <Button size="sm" onClick={() => setPaying(true)}>
              <Banknote className="mr-1.5 h-3.5 w-3.5" />Record payment
            </Button>
          )}
        </Card>
      )}

      {pay.data && (
        <Card className="space-y-1 border-success/20 bg-success/5 p-4 text-sm">
          <p className="font-medium text-success">
            {pay.data.paymentId} · {pay.data.amountFormatted} to {pay.data.paidCount} people.
          </p>
          {pay.data.commissionsSettled > 0 && (
            <p>{pay.data.commissionsSettled} commission record(s) settled through this payroll.</p>
          )}
          {pay.data.warning && <p className="text-danger">{pay.data.warning}</p>}
        </Card>
      )}

      {(approve.isError || pay.isError || returnRun.isError || unapprove.isError) && (
        <Card className="border-danger/20 bg-danger/5 p-4 text-sm text-danger">
          {((approve.error ?? pay.error ?? returnRun.error ?? unapprove.error) as Error).message}
        </Card>
      )}

      {editablePeople && (
        <Card className="flex flex-wrap items-center gap-3 p-4">
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-medium">People on this month</p>
            <p className="text-foreground-muted">
              {run.lines.length === 0
                ? "Nobody yet — add people one at a time, or import a sheet (Excel or CSV)."
                : "Add, change or remove people until the month is approved — open a row to change or remove somebody."}
            </p>
          </div>
          {run.lines.length === 0 && run.payments.length === 0 && (
            <Button variant="ghost" size="sm" className="text-danger" onClick={() => setDeletingRun(true)}>
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />Delete month
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={() => setImportingLines(true)}>
            <Upload className="mr-1.5 h-3.5 w-3.5" />Import from Excel/CSV
          </Button>
          <Button size="sm" onClick={() => setEditingLine("new")}>
            <UserPlus className="mr-1.5 h-3.5 w-3.5" />Add person
          </Button>
        </Card>
      )}
      {(removeLine.isError || deleteRun.isError) && (
        <Card className="border-danger/20 bg-danger/5 p-4 text-sm text-danger">
          {((removeLine.error ?? deleteRun.error) as Error).message}
        </Card>
      )}

      {!manual && (openForAdjustment || adjustAfterApproval) && (
        <Card className="flex flex-wrap items-center gap-3 p-4">
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-medium">Additions and deductions{adjustAfterApproval ? " — after approval" : ""}</p>
            <p className="text-foreground-muted">
              {adjustSelected.length > 0
                ? `${adjustSelected.length} selected — the same item will go on each of their payslips.${
                    adjustSelected.length < selected.size ? ` ${selected.size - adjustSelected.length} left out.` : ""}`
                : adjustAfterApproval
                  ? "For anybody: open their row, or tick several. It is written to their payslip in HRMS. Somebody already paid can get an addition (they become part paid, owed it) or a deduction up to what is still owed to them (all of it marks them paid) — their status changes on its own."
                  : "Everything added here is written to the payslip in HRMS, so the employee sees the same figure that is paid. Tick people below to apply one item to several at once."}
            </p>
          </div>
          {/* Only once somebody is ticked. An always-present button that needs
              a selection first is a button that mostly does nothing. */}
          {adjustSelected.length > 0 && (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSelected(new Set())}
              >
                Clear
              </Button>
              <Button
                size="sm"
                onClick={() => setAdjusting(adjustSelected)}
              >
                <Plus className="mr-1.5 h-3.5 w-3.5" />
                Add or deduct for {adjustSelected.length}
              </Button>
            </>
          )}
          {openForAdjustment && <>
          <Button
            variant="secondary"
            size="sm"
            loading={pullSlabs.isPending}
            onClick={() => pullSlabs.mutate()}
            title="Puts each salesperson on their CRM salary slab: the difference from the salary HR sent, loss of pay priced off the slab"
          >
            <Layers className="mr-1.5 h-3.5 w-3.5" />Pull salary slabs
          </Button>
          {undoButton("slabs")}
          <Button
            variant="secondary"
            size="sm"
            loading={pullCommissions.isPending}
            onClick={() => pullCommissions.mutate()}
          >
            <TrendingUp className="mr-1.5 h-3.5 w-3.5" />Pull earned commission
          </Button>
          {undoButton("commission")}
          </>}
          {/* After approval the pulls are gone but what they added can still come off, as each line's own ✕ does. */}
          {!openForAdjustment && undoButton("slabs")}
          {!openForAdjustment && undoButton("commission")}
          {/* Its own button (2026-11-06), before approval and after: it only adds — somebody paid becomes part paid. */}
          {(openForAdjustment || adjustAfterApproval) && (
            <Button
              variant="secondary"
              size="sm"
              loading={pullCs.isPending}
              onClick={() => pullCs.mutate()}
              title="Adds every CS commission approved on the CS commission page, not yet paid, to the CS's pay — matched by their CS Portal email"
            >
              <Headset className="mr-1.5 h-3.5 w-3.5" />Pull CS commission
            </Button>
          )}
          {undoButton("cs_commission")}
          {/* The mentors' meeting commission (2026-12-07), its own button like the CS one: before approval and after. */}
          {(openForAdjustment || adjustAfterApproval) && (
            <Button
              variant="secondary"
              size="sm"
              loading={pullMentors.isPending}
              onClick={() => pullMentors.mutate()}
              title="Adds every mentor meeting commission approved on the CRM commission page, not yet paid, to the mentor's pay — matched by their email"
            >
              <GraduationCap className="mr-1.5 h-3.5 w-3.5" />Pull mentor meeting commission
            </Button>
          )}
          {undoButton("mentor_commission")}
        </Card>
      )}

      {pullSlabs.data && (
        <p className="text-sm text-foreground-muted">{pullSlabs.data.message}</p>
      )}
      {pullCommissions.data && (
        <p className="text-sm text-foreground-muted">{pullCommissions.data.message}</p>
      )}
      {pullCs.data && (
        <p className="text-sm text-foreground-muted">{pullCs.data.message}</p>
      )}
      {pullMentors.data && (
        <p className="text-sm text-foreground-muted">{pullMentors.data.message}</p>
      )}
      {undoPull.data && (
        <p className="text-sm text-foreground-muted">{undoPull.data.message}</p>
      )}
      <ConfirmDialog
        open={Boolean(undoingPull)}
        onOpenChange={(o) => { if (!o) setUndoingPull(null); }}
        title={undoingPull ? `Undo ${UNDO[undoingPull].name}?` : "Undo?"}
        description={undoingPull
          ? `${UNDO[undoingPull].count} line(s) come off this run and off the payslips in HRMS. ${undoingPull === "slabs" ? "They" : "The commission"} can be pulled again. Somebody already paid theirs keeps it.`
          : ""}
        confirmLabel="Undo"
        pending={undoPull.isPending}
        onConfirm={() => undoingPull && undoPull.mutate(undoingPull, { onSettled: () => setUndoingPull(null) })}
      />
      {(addAdjustments.isError || pullCommissions.isError || pullCs.isError || pullMentors.isError || pullSlabs.isError || removeAdjustment.isError || undoPull.isError) && (
        <Card className="border-danger/20 bg-danger/5 p-4 text-sm text-danger">
          {((addAdjustments.error ?? pullCommissions.error ?? pullCs.error ?? pullMentors.error ?? pullSlabs.error ?? removeAdjustment.error ?? undoPull.error) as Error).message}
        </Card>
      )}

      {slabChecks.length > 0 && (
        <Card className="space-y-2 border-warning/20 bg-warning/5 p-4 text-sm">
          <div className="flex flex-wrap items-center gap-3">
            <p className="flex min-w-0 flex-1 items-center gap-2 font-medium text-warning">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {slabChecks.length} salary slab(s) no longer match the payslip — HR changed it after the slab was worked out
            </p>
            {correctable.length > 1 && (
              <Button size="sm" variant="secondary" onClick={() => setCorrecting(correctable)}>
                Correct all {correctable.length}
              </Button>
            )}
          </div>
          {slabChecks.map((c) => (
            <div key={c.lineId} className="flex flex-wrap items-center gap-2 border-t border-warning/10 pt-2">
              <span className="min-w-0 flex-1">
                <span className="font-medium">{c.name}</span>
                {c.employeeCode && <span className="text-foreground-muted"> · {c.employeeCode}</span>}
                <span className="text-foreground-muted">
                  {" — "}worked out on a payslip of{" "}
                  {c.paidThenMinor !== null ? <MoneyDisplay minor={c.paidThenMinor} currency={c.currency} /> : "an earlier figure"}, HR has it at{" "}
                  <MoneyDisplay minor={c.paidNowMinor} currency={c.currency} /> now (contract <MoneyDisplay minor={c.monthlyMinor} currency={c.currency} />,
                  slab <MoneyDisplay minor={c.slabMinor} currency={c.currency} />). Slab{" "}
                  <SignedMoney minor={c.onRunMinor} currency={c.currency} /> on the run, should be <SignedMoney minor={c.shouldBeMinor} currency={c.currency} />.
                </span>
              </span>
              <span className={`whitespace-nowrap font-medium ${c.gapMinor < 0 ? "text-danger" : "text-success"}`}>
                <SignedMoney minor={c.gapMinor} currency={c.currency} />
              </span>
              {c.heldMinor > 0 ? (
                <span className="text-xs text-danger" title="Taking it off now would leave them below what they have been paid.">
                  Already paid — take <MoneyDisplay minor={c.heldMinor} currency={c.currency} /> off next month&apos;s payroll
                </span>
              ) : canCorrectSlab(c) && (
                <Button
                  size="sm" variant="secondary"
                  loading={correctSlabs.isPending && (correctSlabs.variables ?? []).includes(c.lineId)}
                  onClick={() => setCorrecting([c])}
                >
                  Correct slab
                </Button>
              )}
            </div>
          ))}
          <p className="text-xs text-foreground-muted">
            {openForAdjustment
              ? "Before approval, Correct slab (or Refresh from HRMS) works their slab out again on the payslip as it is now."
              : "After approval, Correct slab adds the difference to their payslip in HRMS as an after-approval line; somebody already paid in full is then owed it."}
          </p>
        </Card>
      )}
      {(correctSlabs.data || correctSlabs.isError) && (
        <p className={`text-sm ${correctSlabs.isError ? "text-danger" : "text-foreground-muted"}`}>
          {correctSlabs.isError ? (correctSlabs.error as Error).message : correctSlabs.data!.message}
        </p>
      )}
      <ConfirmDialog
        open={Boolean(correcting)}
        onOpenChange={(o) => { if (!o) setCorrecting(null); }}
        title={correcting?.length === 1 ? `Correct ${correcting[0]!.name}'s salary slab?` : `Correct ${correcting?.length ?? 0} salary slabs?`}
        description={correcting
          ? `${correcting.map((c) => `${c.name}: ${c.gapMinor < 0 ? "−" : "+"}${c.currency} ${(Math.abs(c.gapMinor) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`).join(", ")}. `
            + (openForAdjustment
              ? "Their slab line is worked out again on the payslip as HR has it now, here and in HRMS."
              : "The difference goes on their payslip in HRMS as an after-approval line.")
          : ""}
        confirmLabel="Correct"
        pending={correctSlabs.isPending}
        onConfirm={() => correcting && correctSlabs.mutate(correcting.map((c) => c.lineId), { onSettled: () => setCorrecting(null) })}
      />

      {notes.length > 0 && (
        <Card className="space-y-1.5 border-warning/20 bg-warning/5 p-4 text-sm">
          <p className="flex items-center gap-2 font-medium text-warning">
            <Info className="h-4 w-4" />What actually happened
          </p>
          {notes.map((n) => <p key={n} className="text-foreground">{n}</p>)}
        </Card>
      )}

      {run.totals.heldCount > 0 && (
        <Card className="flex flex-wrap items-start gap-3 border-danger/20 bg-danger/5 p-4 text-sm">
          <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
          <p className="min-w-0 flex-1">
            <span className="font-medium text-danger">{run.totals.heldCount} person(s) are held</span> — they are
            left out of every payment until released. Open a row to release somebody.
            {heldNoBank.length > 0 && (
              <> {heldNoBank.length} of them only for missing bank details: they can be paid now, by cash or by
                transfer once you have their details.</>
            )}
          </p>
          {/* Held on import for having no bank details in HRMS — no longer a reason to hold anybody (2026-11-05). */}
          {holdable && heldNoBank.length > 0 && (
            <Button size="sm" variant="secondary" loading={releasing} onClick={releaseNoBank}>
              <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />Release the {heldNoBank.length} without bank details
            </Button>
          )}
        </Card>
      )}

      {run.payments.length > 0 && (
        <Card>
          <div className="border-b border-border px-5 py-3 text-sm font-medium">Payments</div>
          <div className="divide-y divide-border">
            {run.payments.map((p) => (
              <div
                key={p.paymentId}
                id={`payment-${p.paymentId}`}
                className={`flex flex-wrap items-center gap-3 px-5 py-3 text-sm scroll-mt-24 transition-colors duration-700 ${linkedPayment === p.paymentId ? "bg-primary-50 ring-2 ring-inset ring-primary" : ""}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium">
                    {p.paymentId} · <MoneyDisplay minor={p.amountMinor} currency={p.currency ?? run.currency} />
                  </div>
                  <div className="text-xs text-foreground-muted">
                    {new Date(p.paidOn).toLocaleDateString()} · {p.bankAccountName || p.method} ·{" "}
                    {p.payslipCount} people
                    {p.finishedCount !== undefined && p.finishedCount < p.payslipCount
                      ? ` (${p.payslipCount - p.finishedCount} part paid)`
                      : ""}
                    {p.reference ? ` · ${p.reference}` : ""}
                    {(p.chargesMinor ?? 0) > 0 && (
                      <>
                        {" · charges "}
                        <MoneyDisplay minor={p.chargesMinor ?? 0} currency={p.currency ?? run.currency} />
                      </>
                    )}
                    {p.reversalReason ? ` · reversed: ${p.reversalReason}` : ""}
                  </div>
                </div>
                {p.reversedAt ? (
                  <Badge tone="neutral">Reversed</Badge>
                ) : manual ? (
                  // Entered in finance: no HRMS to confirm anything.
                  null
                ) : p.finishedCount === 0 ? (
                  // Paid part of everybody in it: HRMS marks their payslips paid with the payment that pays the rest.
                  <Badge tone="warning">Part pay — HRMS waits for the rest</Badge>
                ) : p.syncedToHrms ? (
                  <Badge tone="success">Confirmed by HRMS</Badge>
                ) : (
                  <Badge tone="danger">Not in HRMS</Badge>
                )}
                {!p.reversedAt && can("payroll:pay") && (
                  <Button size="sm" variant="ghost" onClick={() => setCharging({
                    paymentId: p.paymentId, currency: p.currency ?? run.currency, amountMinor: p.amountMinor,
                    charges: p.chargesMinor ? (p.chargesMinor / 100).toFixed(2) : "",
                  })}>
                    <Receipt className="mr-1.5 h-3.5 w-3.5" />Charges
                  </Button>
                )}
                {!p.reversedAt && (
                  <Button size="sm" variant="ghost" onClick={() => setReversing(p.paymentId)}>
                    <Undo2 className="mr-1.5 h-3.5 w-3.5" />Reverse
                  </Button>
                )}
              </div>
            ))}
          </div>
          {reverse.data && (
            <p className="border-t border-border px-5 py-3 text-sm text-foreground-muted">
              {reverse.data.message}
              {reverse.data.commissionsReopened > 0 &&
                ` · ${reverse.data.commissionsReopened} commission record(s) returned to unpaid.`}
            </p>
          )}
          {reverse.isError && (
            <p className="border-t border-border px-5 py-3 text-sm text-danger">
              {(reverse.error as Error).message}
            </p>
          )}
        </Card>
      )}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3">
          <Input
            placeholder="Search name or code"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full sm:w-64"
          />
          {perCurrency.length > 1 && (
            <div className="flex flex-wrap gap-1" role="group" aria-label="Where they are paid">
              {[["", "All", run.lines.length] as const, ...perCurrency.map(([c, n]) => [c, PLACE[c] ? `${PLACE[c]} (${c})` : c, n] as const)].map(([c, label, n]) => (
                <Button key={c || "all"} size="sm" variant={currency === c ? "secondary" : "ghost"} onClick={() => { setCurrency(c); setSelected(new Set()); }}>
                  {label} <span className="ml-1 tabular-nums text-foreground-muted">{n}</span>
                </Button>
              ))}
            </div>
          )}
          {run.lines.some((l) => l.left) && (
            <Button size="sm" variant={onlyLeft ? "secondary" : "ghost"} className="text-danger" onClick={() => { setOnlyLeft(!onlyLeft); setSelected(new Set()); }}>
              Left the company <span className="ml-1 tabular-nums">{run.lines.filter((l) => l.left).length}</span>
            </Button>
          )}
          {/* What is on screen: the search and the Dubai / India / Left filters, every row. */}
          <ExportButton
            resource="payroll/runs"
            columns={manual ? MANUAL_EXPORT_COLUMNS : RUN_EXPORT_COLUMNS}
            filename={`${run.runNumber}-${run.period}`}
            title={`${run.runNumber} · ${run.period}`}
            formats={["excel", "csv", "pdf"]}
            fetchRows={async () => lines.map((l) => ({ ...l, runCurrency: run.currency }))}
            // A sheet per currency — Dubai (AED), India (INR) — each with its total, and All when there are two.
            excelSheets={(rows) => {
              const groups = new Map<string, typeof rows>();
              for (const r of rows) {
                const c = r.currency || r.runCurrency;
                groups.set(c, [...(groups.get(c) ?? []), r]);
              }
              const sheets = [...groups].sort((a, b) => b[1].length - a[1].length)
                .map(([c, rs]) => ({ title: PLACE[c] ? `${PLACE[c]} (${c})` : c, rows: rs, total: true }));
              return sheets.length > 1 ? [...sheets, { title: "All", rows }] : sheets;
            }}
            // Every line (2026-12-04: "every line detail"): what "Show every line" shows — each earning, each
            // deduction and each thing accounts added, by name, a row each. Deductions are minus, so a person's rows
            // add up to what they are paid.
            excelExtraSheets={(rows) => {
              const SOURCE: Record<string, string> = {
                commission: "Commission", crm_commission: "CRM commission", cs_commission: "CS commission",
                mentor_commission: "Mentor meeting commission", crm_slab: "Salary slab", manual: "By accounts",
              };
              const out: Array<Array<string | number>> = [
                ["Code", "Name", "Department", "Currency", "Type", "Line", "Amount", "Note"],
              ];
              for (const l of rows) {
                const cur = l.currency || l.runCurrency;
                const head = [l.employeeCode, l.name, l.departmentName || "", cur];
                for (const e of l.earnings) out.push([...head, "Earning", e.label, money(e.amountMinor), ""]);
                for (const d of l.deductions) out.push([...head, "Deduction", d.label, -money(d.amountMinor), ""]);
                for (const a of adjustmentsByLine.get(l.id) ?? []) {
                  const note = [
                    a.notes,
                    a.afterApproval ? `Added after approval${a.createdByName ? ` by ${a.createdByName}` : ""}` : "",
                    a.outstandingMinor > 0 ? `Only ${money(a.recoveredMinor)} recovered, ${money(a.outstandingMinor)} carried forward` : "",
                  ].filter(Boolean).join(" · ");
                  out.push([
                    ...head, `${SOURCE[a.source] ?? "By accounts"}: ${a.kind === "deduction" ? "deduction" : "addition"}`,
                    a.label, a.kind === "deduction" ? -money(a.amountMinor) : money(a.amountMinor), note,
                  ]);
                }
              }
              return [{ title: "Every line", rows: out }];
            }}
          />
          <Button variant="ghost" size="sm" onClick={() => setAllOpen(!allOpen)}>
            {allOpen ? "Hide the lines" : "Show every line"}
          </Button>
          {!manual && can("payroll:write") && (
            <Button
              variant="ghost"
              size="sm"
              loading={refreshLines.isPending}
              onClick={() => refreshLines.mutate()}
              title={openForAdjustment
                ? "Each payslip's earnings and deductions as HRMS has them now. Nobody's pay changes — except a salary slab worked out on a payslip HR has since changed, which is worked out again."
                : "Each payslip's earnings and deductions as HRMS has them now. Nobody's pay changes; a salary slab out of step with its payslip is named, for Correct slab."}
            >
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />Refresh from HRMS
            </Button>
          )}
          {behind > 0 && (
            <span className="text-xs text-warning" title="Their payslip changed in HRMS after this month was imported. Refresh from HRMS shows what changed.">
              {behind} payslip(s) changed in HRMS
            </span>
          )}
          <span className="ml-auto text-xs text-foreground-muted">{lines.length} of {run.lines.length}</span>
        </div>
        {(refreshLines.data || refreshLines.isError) && (
          <p className={`border-b border-border px-5 py-2 text-sm ${refreshLines.isError ? "text-danger" : "text-foreground-muted"}`}>
            {refreshLines.isError ? (refreshLines.error as Error).message : refreshLines.data!.message}
          </p>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-border text-left text-xs uppercase tracking-wide text-foreground-muted">
              <tr>
                {selectable && (
                  <th className="w-10 px-5 py-3">
                    {/* Over the filtered rows, not the whole run: ticking
                        "all" while a search is active should mean what is on
                        screen, not the ninety people hidden by it. */}
                    <Checkbox
                      checked={tickable.length > 0 && tickable.every((l) => selected.has(l.id))}
                      onChange={() =>
                        setSelected((prev) => {
                          const all = tickable.every((l) => prev.has(l.id));
                          const next = new Set(prev);
                          for (const l of tickable) {
                            if (all) next.delete(l.id);
                            else next.add(l.id);
                          }
                          return next;
                        })
                      }
                      aria-label={
                        tickable.length > 0 && tickable.every((l) => selected.has(l.id))
                          ? "Clear selection"
                          : `Select all ${tickable.length} shown`
                      }
                    />
                  </th>
                )}
                <th className="px-5 py-3 font-medium">Employee</th>
                <th className="px-5 py-3 font-medium">Department</th>
                {manual ? (
                  <>
                    <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Gross</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right font-medium">PF</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right font-medium">ESI</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Prof. tax</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right font-medium">TDS</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Other</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Net pay</th>
                  </>
                ) : (
                  <>
                <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Basic</th>
                <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Add-ons</th>
                <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Gross</th>
                <th className="whitespace-nowrap px-5 py-3 text-right font-medium">LOP &amp; penalties</th>
                <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Loan &amp; advance</th>
                <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Other deductions</th>
                {/* Commission and anything else accounts added or took off here — so the row adds up to Payable. */}
                <th className="whitespace-nowrap px-5 py-3 text-right font-medium">By accounts</th>
                <th className="whitespace-nowrap px-5 py-3 text-right font-medium">Payable</th>
                  </>
                )}
                <th className="px-5 py-3 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => {
                const cur = l.currency || run.currency;
                const parts = splitLines(l);
                // A nought is a dash, so the figures that are there stand out.
                const part = (minor: number, tone = "") => (
                  <td className={`whitespace-nowrap px-5 py-3 text-right ${tone}`}>
                    {minor ? <MoneyDisplay minor={minor} currency={cur} /> : <span className="text-foreground-muted">—</span>}
                  </td>
                );
                return (
                // Fragment, not <>, because the key has to live on the element
                // that is actually the list child — the shorthand cannot take one.
                <Fragment key={l.id}>
                  <tr
                    className="cursor-pointer border-b border-border last:border-0 hover:bg-surface-muted"
                    onClick={() => setExpanded(expanded === l.id ? null : l.id)}
                  >
                    {selectable && (
                      <td className="px-5 py-3" onClick={(e) => e.stopPropagation()}>
                        {/* Nothing to tick for somebody who cannot be paid.
                            A disabled box invites clicking it and wondering. */}
                        {!isTickable(l) ? (
                          <span className="block h-4 w-4" aria-hidden />
                        ) : (
                          <Checkbox
                            checked={selected.has(l.id)}
                            onChange={() =>
                              setSelected((prev) => {
                                const next = new Set(prev);
                                if (next.has(l.id)) next.delete(l.id); else next.add(l.id);
                                return next;
                              })
                            }
                            aria-label={`Select ${l.name}`}
                          />
                        )}
                      </td>
                    )}
                    <td className="px-5 py-3">
                      <div className="font-medium">
                        {l.name}
                        {l.left && <Badge tone="danger" className="ml-2">Left the company</Badge>}
                      </div>
                      <div className="text-xs text-foreground-muted">
                        {l.employeeCode}{l.designation ? ` · ${l.designation}` : ""}
                      </div>
                    </td>
                    <td className="px-5 py-3 text-foreground-muted">{l.departmentName || "—"}</td>
                    {manual ? (
                      <>
                        <td className="whitespace-nowrap px-5 py-3 text-right"><MoneyDisplay minor={l.grossMinor} currency={cur} /></td>
                        {part(manualParts(l).pf, "text-danger")}
                        {part(manualParts(l).esi, "text-danger")}
                        {part(manualParts(l).professionalTax, "text-danger")}
                        {part(manualParts(l).tds, "text-danger")}
                        {part(manualParts(l).other, "text-danger")}
                        <td className="whitespace-nowrap px-5 py-3 text-right font-medium"><MoneyDisplay minor={l.payableMinor} currency={cur} showConverted /></td>
                      </>
                    ) : (
                      <>
                    {part(parts.basic)}
                    {part(parts.addOns, "text-success")}
                    <td className="whitespace-nowrap px-5 py-3 text-right"><MoneyDisplay minor={l.grossMinor} currency={cur} /></td>
                    {part(parts.attendance, "text-danger")}
                    {part(parts.loan, "text-danger")}
                    {part(parts.other, "text-danger")}
                    <td className={`whitespace-nowrap px-5 py-3 text-right ${l.adjustmentsMinor < 0 ? "text-danger" : "text-success"}`}>
                      {l.adjustmentsMinor
                        ? <>{l.adjustmentsMinor > 0 ? "+" : "−"}<MoneyDisplay minor={Math.abs(l.adjustmentsMinor)} currency={cur} /></>
                        : <span className="text-foreground-muted">—</span>}
                    </td>
                    <td className="whitespace-nowrap px-5 py-3 text-right font-medium"><MoneyDisplay minor={l.payableMinor} currency={cur} showConverted /></td>
                      </>
                    )}
                    <td className="px-5 py-3">
                      <Badge tone={LINE_TONE[l.status]}>{LINE_LABEL[l.status]}</Badge>
                      {l.status === "partially_paid" && (
                        <div className="mt-1 whitespace-nowrap text-xs text-foreground-muted">
                          <MoneyDisplay minor={l.amountPaidMinor} currency={cur} /> paid ·{" "}
                          <MoneyDisplay minor={l.payableMinor - l.amountPaidMinor} currency={cur} /> owed
                        </div>
                      )}
                      {l.holdReason && <div className="mt-1 text-xs text-danger">{l.holdReason}</div>}
                      {/* Paid like anybody else since 2026-11-05 — by cash, or by transfer once accounts have the details. */}
                      {!l.payable && l.status !== "paid" && !/bank details/i.test(l.holdReason ?? "") && (
                        <div className="mt-1 whitespace-nowrap text-xs text-warning">No bank details in HRMS</div>
                      )}
                    </td>
                  </tr>
                  {(allOpen || expanded === l.id) && (
                    <tr className="border-b border-border bg-surface-muted/50">
                      <td colSpan={columnCount} className="px-5 py-4">
                        <div className="grid gap-6 sm:grid-cols-2">
                          <Breakdown title="Earnings" items={l.earnings} currency={l.currency || run.currency} />
                          <Breakdown title="Deductions" items={l.deductions} currency={l.currency || run.currency} />
                        </div>
                        {!manual && hrmsGap(l) !== 0 && (
                          <p className="mt-3 flex items-center justify-between gap-3 rounded-md border border-warning/20 bg-warning/5 px-3 py-2 text-sm text-warning">
                            <span>
                              Changed in HRMS since the import — {hrmsGap(l) > 0 ? "a deduction" : "an earning"} not listed above.
                              Refresh from HRMS shows what it is.
                            </span>
                            <span className="whitespace-nowrap font-medium">
                              {hrmsGap(l) > 0 ? "−" : "+"} <MoneyDisplay minor={Math.abs(hrmsGap(l))} currency={l.currency || run.currency} />
                            </span>
                          </p>
                        )}

                        {(adjustmentsByLine.get(l.id) ?? []).length > 0 && (
                          <div className="mt-4">
                            <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-foreground-muted">
                              Added by accounts
                            </p>
                            <ul className="space-y-1">
                              {(adjustmentsByLine.get(l.id) ?? []).map((a) => (
                                <li key={a.externalId} className="flex items-center justify-between gap-2 text-sm">
                                  <span>
                                    {a.kind === "deduction" ? "−" : "+"} {a.label}
                                    {a.source === "commission" && (
                                      <Badge tone="primary" className="ml-2">Commission</Badge>
                                    )}
                                    {a.source === "crm_commission" && (
                                      <Badge tone="primary" className="ml-2">CRM commission</Badge>
                                    )}
                                    {a.source === "crm_slab" && (
                                      <Badge tone="primary" className="ml-2">Salary slab</Badge>
                                    )}
                                    {a.source === "cs_commission" && (
                                      <Badge tone="primary" className="ml-2">CS commission</Badge>
                                    )}
                                    {a.source === "mentor_commission" && (
                                      <Badge tone="primary" className="ml-2">Mentor commission</Badge>
                                    )}
                                    {a.afterApproval && (
                                      <Badge tone="warning" className="ml-2" title={`Added after approval${a.createdByName ? ` by ${a.createdByName}` : ""}${a.createdAt ? `, ${new Date(a.createdAt).toLocaleString()}` : ""}`}>
                                        After approval{a.createdByName ? ` · ${a.createdByName}` : ""}
                                      </Badge>
                                    )}
                                    {a.source === "crm_slab" && a.notes && (
                                      <span className="ml-2 text-xs text-foreground-muted">{a.notes}</span>
                                    )}
                                    {a.outstandingMinor > 0 && (
                                      <span className="ml-2 text-xs text-warning">
                                        only <MoneyDisplay minor={a.recoveredMinor} currency={a.currency ?? (l.currency || run.currency)} /> recovered,{" "}
                                        <MoneyDisplay minor={a.outstandingMinor} currency={a.currency ?? (l.currency || run.currency)} /> carried forward
                                      </span>
                                    )}
                                  </span>
                                  <span className="flex items-center gap-2">
                                    <MoneyDisplay minor={a.amountMinor} currency={a.currency ?? (l.currency || run.currency)} />
                                    {lineAdjustable(l) && (
                                      <button
                                        type="button"
                                        aria-label={`Remove ${a.label}`}
                                        className="text-foreground-muted hover:text-danger"
                                        onClick={(e) => { e.stopPropagation(); removeAdjustment.mutate(a.externalId); }}
                                      >
                                        <X className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                  </span>
                                </li>
                              ))}
                            </ul>
                            {slabCheckOf.get(l.id) && (() => {
                              const c = slabCheckOf.get(l.id)!;
                              return (
                                <p className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-warning/20 bg-warning/5 px-3 py-2 text-sm text-warning">
                                  <span className="min-w-0 flex-1">
                                    Salary slab worked out on a payslip of{" "}
                                    {c.paidThenMinor !== null ? <MoneyDisplay minor={c.paidThenMinor} currency={c.currency} /> : "an earlier figure"}; HR has it at{" "}
                                    <MoneyDisplay minor={c.paidNowMinor} currency={c.currency} /> now — should be <SignedMoney minor={c.shouldBeMinor} currency={c.currency} />,{" "}
                                    <SignedMoney minor={c.gapMinor} currency={c.currency} /> from what is on the run.
                                    {c.heldMinor > 0 && <> Already paid: take it off next month&apos;s payroll.</>}
                                  </span>
                                  {canCorrectSlab(c) && (
                                    <Button size="sm" variant="secondary" onClick={(e) => { e.stopPropagation(); setCorrecting([c]); }}>
                                      Correct slab
                                    </Button>
                                  )}
                                </p>
                              );
                            })()}
                          </div>
                        )}

                        {/* Hold back, or let through, somebody not paid yet — before their money goes. */}
                        {holdable && l.status === "pending" && (
                          <Button variant="ghost" size="sm" className="mr-2 mt-4 text-danger" onClick={(e) => { e.stopPropagation(); setHolding(l); }}>
                            <PauseCircle className="mr-1.5 h-3.5 w-3.5" />Hold
                          </Button>
                        )}
                        {holdable && l.status === "on_hold" && (
                          <Button
                            variant="ghost" size="sm" className="mr-2 mt-4" loading={holdLine.isPending}
                            onClick={(e) => { e.stopPropagation(); holdLine.mutate({ lineId: l.id, hold: false }); }}
                          >
                            <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />Release — they are owed this
                          </Button>
                        )}
                        {lineAdjustable(l) && (
                          <Button
                            variant="secondary"
                            size="sm"
                            className="mt-4"
                            onClick={(e) => { e.stopPropagation(); setAdjusting([l]); }}
                          >
                            <Plus className="mr-1.5 h-3.5 w-3.5" />Add or deduct
                          </Button>
                        )}
                        {editablePeople && (
                          <>
                            <Button variant="secondary" size="sm" className="mr-2 mt-4" onClick={(e) => { e.stopPropagation(); setEditingLine(l); }}>
                              <Pencil className="mr-1.5 h-3.5 w-3.5" />Change
                            </Button>
                            <Button variant="ghost" size="sm" className="mt-4 text-danger" onClick={(e) => { e.stopPropagation(); setRemovingLine(l); }}>
                              <Trash2 className="mr-1.5 h-3.5 w-3.5" />Remove
                            </Button>
                          </>
                        )}
                        <p className="mt-3 text-xs text-foreground-muted">
                          {/* Enough to tell one account from another without
                              putting a full IBAN on screen for a passer-by. */}
                          {l.bank.bankName || "No bank"}
                          {l.bank.iban ? ` · ${l.bank.iban.slice(0, 4)}…${l.bank.iban.slice(-4)}` : ""}
                          {l.bank.nameInBank ? ` · ${l.bank.nameInBank}` : ""}
                          {/* A manual line's account, masked the same way, and its IFSC (2026-11-11). */}
                          {manual && l.bank.accountNumber ? ` · …${l.bank.accountNumber.slice(-4)}` : ""}
                          {manual && l.bank.ifsc ? ` · IFSC ${l.bank.ifsc}` : ""}
                        </p>
                      </td>
                    </tr>
                  )}
                </Fragment>
                );
              })}
              {lines.length === 0 && (
                <tr><td colSpan={columnCount} className="px-5 py-10 text-center text-foreground-muted">
                  {run.lines.length === 0 ? "Nobody on this month yet." : "Nothing matches that search."}
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>

      <ReasonDialog
        open={Boolean(holding)}
        onOpenChange={(o) => { if (!o) setHolding(null); }}
        title={holding ? `Hold ${holding.name}?` : "Hold?"}
        description="They are left out of payment — a bulk transfer skips them — until somebody releases the hold. Their payslip in HRMS is not changed."
        label="Why?"
        placeholder="Left the company — not owed for October"
        confirmLabel="Hold"
        destructive
        pending={holdLine.isPending}
        onConfirm={(reason) =>
          holding && holdLine.mutate({ lineId: holding.id, hold: true, reason }, { onSuccess: () => setHolding(null) })
        }
      />

      <ReasonDialog
        open={undoing}
        onOpenChange={setUndoing}
        title={`Undo the approval of ${run.runNumber}?`}
        description={manual
          ? "It goes back to before it was approved — nothing is paid — so its people can be changed, and it can be approved again."
          : "It goes back to before it was approved — nothing is paid, nothing changes in HR — and can be approved again."}
        label="Why?"
        placeholder="Approved by mistake"
        confirmLabel="Undo approval"
        pending={unapprove.isPending}
        onConfirm={(reason) => unapprove.mutate(reason, { onSuccess: () => setUndoing(false) })}
      />

      <ReasonDialog
        open={sendingBack}
        onOpenChange={setSendingBack}
        title={`Send ${run.runNumber} back to HR?`}
        description="The month unlocks on their side so they can correct it, and comes back to you when they resubmit."
        label="What needs fixing?"
        placeholder="Nadia Okafor has no bank details"
        confirmLabel="Send back"
        pending={returnRun.isPending}
        onConfirm={(reason) => returnRun.mutate(reason, { onSuccess: () => setSendingBack(false) })}
      />

      <Dialog open={Boolean(charging)} onOpenChange={(o) => { if (!o) setCharging(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Bank charges on {charging?.paymentId}</DialogTitle>
            <DialogDescription>
              What the bank took on top of the transfer. Added to this payment&apos;s line in the account and its expense — nobody&apos;s pay changes. 0 takes them off.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <label htmlFor="payment-charges" className="text-sm font-medium">Charges ({charging?.currency})</label>
            <Input id="payment-charges" type="number" min="0" step="0.01" placeholder="0.00" value={charging?.charges ?? ""}
              onChange={(e) => setCharging((c) => (c ? { ...c, charges: e.target.value } : c))} />
            {charging && (
              <p className="text-xs text-foreground-muted">
                Out of the account: <MoneyDisplay minor={charging.amountMinor + Math.round((Number(charging.charges) || 0) * 100)} currency={charging.currency} />
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCharging(null)}>Cancel</Button>
            <Button
              loading={setCharges.isPending}
              disabled={!charging || Number(charging.charges) < 0}
              onClick={() => charging && setCharges.mutate(
                { paymentId: charging.paymentId, chargesMinor: Math.max(0, Math.round((Number(charging.charges) || 0) * 100)) },
                {
                  onSuccess: () => { toast.success(`Charges saved on ${charging.paymentId}`); setCharging(null); },
                  onError: (e) => toast.error((e as Error).message || "Could not save the charges"),
                },
              )}
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ReasonDialog
        open={Boolean(reversing)}
        onOpenChange={(o) => { if (!o) setReversing(null); }}
        title="Reverse this payment?"
        description={manual
          ? "The money goes back on the bank account, the people it paid are owed again, and the expense is voided."
          : "The money goes back on the bank account, the payslips return to issued, any commission it settled is owed again, and the expense is voided."}
        label="Why is it being reversed?"
        placeholder="Bank returned the transfer — closed account"
        confirmLabel="Reverse payment"
        destructive
        pending={reverse.isPending}
        onConfirm={(reason) =>
          reversing && reverse.mutate({ paymentId: reversing, reason }, { onSuccess: () => setReversing(null) })
        }
      />

      <PayDialog
        open={paying}
        onOpenChange={setPaying}
        lines={run.lines}
        selectedIds={Array.from(selected)}
        runCurrency={run.currency}
        parts={!!run.payInParts}
        hrms={!manual}
        payOne={(input) => pay.mutateAsync(input)}
        onDone={() => { setPaying(false); setSelected(new Set()); }}
      />

      {manual && (
        <>
          <LineDialog
            open={editingLine !== null}
            onOpenChange={(o) => { if (!o) setEditingLine(null); }}
            runId={run.id}
            currency={run.currency}
            line={editingLine === "new" ? null : editingLine}
            codes={manualCodes}
          />
          <ImportPayrollDialog
            open={importingLines}
            onOpenChange={setImportingLines}
            baseCurrency={run.currency}
            into={importInto}
          />
          <ConfirmDialog
            open={Boolean(removingLine)}
            onOpenChange={(o) => { if (!o) setRemovingLine(null); }}
            title={removingLine ? `Remove ${removingLine.name}?` : "Remove?"}
            description="They come off this month and its totals. They can be added again until the month is approved."
            confirmLabel="Remove"
            pending={removeLine.isPending}
            onConfirm={() => removingLine && removeLine.mutate(removingLine.id, { onSuccess: () => { setRemovingLine(null); setExpanded(null); } })}
          />
          <ConfirmDialog
            open={deletingRun}
            onOpenChange={setDeletingRun}
            title={`Delete ${run.runNumber}?`}
            description={`The ${run.period} ${run.currency} month goes — it has nobody on it and nothing paid. This can't be undone; a new month can be made again.`}
            confirmLabel="Delete month"
            pending={deleteRun.isPending}
            onConfirm={() => deleteRun.mutate(undefined, { onSuccess: () => router.push("/payroll/runs") })}
          />
        </>
      )}

      <AdjustDialog
        lines={adjusting}
        runCurrency={run.currency}
        open={adjusting.length > 0}
        onOpenChange={(o) => { if (!o) setAdjusting([]); }}
        pending={addAdjustments.isPending}
        onSubmit={(items) =>
          addAdjustments.mutate(items, {
            onSuccess: () => {
              setAdjusting([]);
              // The selection has been acted on. Leaving it ticked invites
              // applying a second adjustment to the same people by accident.
              setSelected(new Set());
            },
          })
        }
      />
    </div>
  );
}

/** An amount with its sign: + for money to them, − for money off. */
function SignedMoney({ minor, currency }: { minor: number; currency: string }) {
  return <>{minor < 0 ? "−" : "+"}<MoneyDisplay minor={Math.abs(minor)} currency={currency} /></>;
}

/** One labelled amount inside a per-currency card. */
function Figure({
  label, minor, currency, strong,
}: { label: string; minor: number; currency: string; strong?: boolean }) {
  return (
    <div>
      <p className="text-xs text-foreground-muted">{label}</p>
      <p className={strong ? "font-semibold" : ""}>
        <MoneyDisplay minor={minor} currency={currency} showConverted={strong} />
      </p>
    </div>
  );
}

function Stat({ label, value, strong }: { label: string; value: React.ReactNode; strong?: boolean }) {
  return (
    <Card className="p-4">
      <div className={strong ? "text-lg font-semibold" : "text-lg"}>{value}</div>
      <div className="mt-0.5 text-xs text-foreground-muted">{label}</div>
    </Card>
  );
}

function Breakdown({
  title, items, currency,
}: { title: string; items: Array<{ label: string; amountMinor: number }>; currency: string }) {
  return (
    <div>
      <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-foreground-muted">{title}</p>
      {items.length === 0 ? (
        <p className="text-sm text-foreground-muted">None</p>
      ) : (
        <ul className="space-y-1">
          {items.map((i, idx) => (
            <li key={`${i.label}-${idx}`} className="flex justify-between text-sm">
              <span>{i.label}</span>
              <MoneyDisplay minor={i.amountMinor} currency={currency} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
