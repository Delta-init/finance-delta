"use client";

import { LateBadge } from "@/features/late-entries/LateReason";
import { use, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Plus,
  Upload,
  BarChart3,
  Search,
  X,
  TrendingUp,
  TrendingDown,
  CheckCircle2,
  CircleDot,
  Link2,
  Ban,
  Copy,
  Pencil,
  Trash2,
  AlertTriangle,
  RotateCcw,
  ArrowLeftRight,
  Scale,
} from "lucide-react";
import {
  type BankTransaction,
  type BankTransactionStatus,
  BANK_ACCOUNT_TYPE_LABELS,
  type BankAccountType,
} from "@delta/shared";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DataTable, type Column } from "@/components/ui/data-table";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MoneyDisplay } from "@/components/ui/money";
import { Tooltip } from "@/components/ui/tooltip";
import { useTableQuery } from "@/lib/use-table-query";
import { countFilters, useUrlFlag, useUrlListParam, useUrlParam, writeQuery } from "@/lib/url-state";
import { MultiSelect } from "@/components/ui/multi-select";
import { useAllTags } from "@/features/tags/api";
import { TAG_HEX } from "@/features/tags/tag-colors";
import { PAYMENT_METHODS, paymentMethodLabel } from "@delta/shared";
import { FilterToggle } from "@/components/ui/filter-toggle";
import { toast } from "@/lib/toast";
import { ApiError } from "@/lib/api";
import {
  useBankAccount,
  useBankTransactions,
  useBankTransactionSummary,
  useReconciliations,
  useExcludeTransaction,
  useMarkDuplicate,
  useRestoreTransaction,
  useUnmatchTransaction,
  useDeactivateBankAccount,
  useUpdateBankTransaction,
  useDeleteBankTransaction,
  useBulkDeleteBankTransactions,
  useRemoveSetBalance,
} from "@/features/banking/api";
import type { BulkDeleteTransactionsResult } from "@delta/shared";
import { EditTransactionDialog } from "@/features/banking/edit-transaction-dialog";
import { PspPanel } from "@/features/banking/psp";
import { TransferDialog } from "@/features/banking/TransferDialog";
import { PaymentDetailsCard } from "@/features/banking/payment-details-card";
import { CashBook } from "@/features/banking/CashBook";
import { CashCounts } from "@/features/banking/CashCounts";
import { ReconciliationsTab } from "@/features/banking/ReconciliationsTab";
import { OpeningBalanceDialog } from "@/features/banking/OpeningBalanceDialog";
import { SetBalanceDialog } from "@/features/banking/SetBalanceDialog";
import { useCan } from "@/lib/use-can";
import { DateField } from "@/components/ui/date-field";
import { MatchExpenseDialog } from "@/features/banking/MatchExpenseDialog";
import { toDmy } from "@/lib/dates";
import { ExportButton } from "@/components/ui/export-button";
import { fetchAllRows, type ExportColumn } from "@/lib/export";

const STATUS_TONE: Record<BankTransactionStatus, NonNullable<BadgeProps["tone"]>> = {
  unmatched: "warning",
  matched: "success",
  excluded: "neutral",
  duplicate: "danger",
};

/** One exported line — a transaction, or the Total under them (2026-11-16). */
type ExportRow = { tx: BankTransaction; total?: never } | { tx?: never; total: { count: number; inMinor: number; outMinor: number } };

const EXPORT_COLUMNS = (currency: string): ExportColumn<ExportRow>[] => [
  { header: "Date", value: (r) => (r.tx ? toDmy(r.tx.date) : "") },
  { header: "Description", value: (r) => (r.tx ? r.tx.description : `Total — ${r.total.count} line${r.total.count === 1 ? "" : "s"}`) },
  { header: "Reference", value: (r) => r.tx?.reference ?? "" },
  { header: "Paid by", value: (r) => (r.tx?.paymentMethod ? paymentMethodLabel(r.tx.paymentMethod) : "") },
  { header: "Status", value: (r) => (r.tx ? STATUS_LABELS[r.tx.status] : "") },
  { header: "Source", value: (r) => (r.tx ? (r.tx.source === "import" ? "Imported" : "Manual") : "") },
  { header: `In (${currency})`, value: (r) => (r.tx ? (r.tx.amountMinor > 0 ? r.tx.amountMinor / 100 : "") : r.total.inMinor / 100) },
  { header: `Out (${currency})`, value: (r) => (r.tx ? (r.tx.amountMinor < 0 ? -r.tx.amountMinor / 100 : "") : r.total.outMinor / 100) },
  { header: `Balance (${currency})`, value: (r) => (r.tx ? r.tx.runningBalanceMinor / 100 : "") },
  { header: "Category", value: (r) => r.tx?.category?.name ?? "" },
  { header: "Subcategory", value: (r) => r.tx?.category?.subcategoryName ?? "" },
  { header: "Linked to", value: (r) => (r.tx ? r.tx.matches.map((m) => m.referenceNumber).filter(Boolean).join(" ") : "") },
  { header: "Reconciled", value: (r) => (r.tx?.isReconciled ? "yes" : "") },
  { header: "Notes", value: (r) => r.tx?.notes ?? "" },
];

const STATUS_LABELS: Record<BankTransactionStatus, string> = {
  unmatched: "Unmatched",
  matched: "Matched",
  excluded: "Excluded",
  duplicate: "Duplicate",
};

export default function BankAccountPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const { data: account, isLoading: accountLoading } = useBankAccount(id);
  const { can } = useCan();
  const canWrite = can("banking:write");
  const [openingOpen, setOpeningOpen] = useState(false);
  // Set balance (2026-12-08): the count starts again from a figure somebody set. Newest first from the server.
  const canSetBalance = can("banking:set_balance");
  const [setBalanceOpen, setSetBalanceOpen] = useState(false);
  const removeSetBalance = useRemoveSetBalance(id);
  const balancePoints = account?.balancePoints ?? [];
  const countedFrom = balancePoints[0]?.countsFrom ?? "";
  const t = useTableQuery({ initialSort: { key: "date", dir: "desc" } });
  // The lines' filters in the address bar (2026-10-22), folded away until Filters is pressed.
  const [status, setStatus] = useUrlParam("status", "all");
  const [dateFrom, setDateFrom] = useUrlParam("from", "");
  const [dateTo, setDateTo] = useUrlParam("to", "");
  const [source, setSource] = useUrlParam("source", "all");
  // How a line was paid and its invoice's tags, each kept or left out (the user, 2026-12-09).
  const [methods, setMethods] = useUrlListParam("method");
  const [methodsNot, setMethodsNot] = useUrlFlag("methodNot");
  const [tagIds, setTagIds] = useUrlListParam("tag");
  const [tagsNot, setTagsNot] = useUrlFlag("tagNot");
  const { data: allTags } = useAllTags();
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Transactions or Reconciliations (2026-10-23) — a bank account's; kept in the address bar.
  const [tab, setTab] = useUrlParam("tab", "transactions");
  const { data: reconciliations } = useReconciliations(id, { page: 1, pageSize: 1 });
  // Ticked lines, deleted together (the user, 2026-11-11: "Select and delete option (bulk) action required in Bank").
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [selectionResetKey, setSelectionResetKey] = useState(0);
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [bulkResult, setBulkResult] = useState<BulkDeleteTransactionsResult | null>(null);
  const bulkDelete = useBulkDeleteBankTransactions(id);
  // Matched to an expense, and only an expense (2026-11-11).
  const [matching, setMatching] = useState<BankTransaction | null>(null);
  const [editing, setEditing] = useState<BankTransaction | null>(null);
  const [deleting, setDeleting] = useState<BankTransaction | null>(null);
  // A transfer with another of the organization's accounts (2026-10-22): made here, or a line of one corrected or
  // deleted — both sides together, so its lines do not open the single-line dialogs.
  const [transferLine, setTransferLine] = useState<BankTransaction | null>(null);
  const [transferOpen, setTransferOpen] = useState(false);
  const openTransfer = (tx: BankTransaction | null) => { setTransferLine(tx); setTransferOpen(true); };
  const updateTx = useUpdateBankTransaction(id);
  const deleteTx = useDeleteBankTransaction(id);

  const paidBy = {
    methods: methods.length ? methods : undefined,
    methodsNot: methods.length && methodsNot ? "1" : undefined,
    tagIds: tagIds.length ? tagIds : undefined,
    tagsNot: tagIds.length && tagsNot ? "1" : undefined,
  };
  const { data: txData, isLoading: txLoading, isPlaceholderData: txRefreshing } = useBankTransactions(id, {
    ...t.baseParams,
    status: status === "all" ? undefined : status,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    source: source === "all" ? undefined : source,
    ...paidBy,
  });

  const hasFilters = status !== "all" || !!dateFrom || !!dateTo || source !== "all" || !!t.q || methods.length > 0 || tagIds.length > 0;

  // The table's filters without its paging — what Export and the period's totals read (2026-11-16).
  const filterParams = {
    q: t.baseParams.q,
    status: status === "all" ? undefined : status,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    source: source === "all" ? undefined : source,
    ...paidBy,
  };
  const hasRange = !!dateFrom || !!dateTo;
  // The cards follow any filter, not only dates (2026-12-09); the balance at each end is a date range's alone.
  const narrowed = status !== "all" || source !== "all" || !!t.q || methods.length > 0 || tagIds.length > 0;
  const { data: period, isError: periodMissing } = useBankTransactionSummary(id, filterParams, hasRange || narrowed);
  const rangeLabel = !hasRange ? "All dates" : dateFrom && dateTo ? `${toDmy(dateFrom)} – ${toDmy(dateTo)}` : dateFrom ? `From ${toDmy(dateFrom)}` : `Up to ${toDmy(dateTo)}`;

  async function handleTxAction(
    action: () => Promise<unknown>,
    msg: string,
  ) {
    try {
      await action();
      toast.success(msg);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Action failed");
    }
  }

  const columns: Column<BankTransaction>[] = [
    {
      key: "date",
      header: "Date",
      sortable: true,
      // dd/mm/yyyy, as typed (2026-11-11).
      cell: (tx) => <span className="text-foreground-muted">{toDmy(tx.date)}</span>,
    },
    {
      key: "description",
      header: "Description",
      sortable: true,
      cell: (tx) => (
        <div>
          <p className="font-medium text-foreground max-w-xs truncate">
            {tx.description}
            {tx.transfer && (
              <span className="ml-2 inline-flex items-center gap-1 rounded-full border border-border bg-surface-muted px-2 py-0.5 align-middle text-[11px] font-normal text-foreground-muted" title="A transfer between your own accounts — not income or an expense">
                <ArrowLeftRight className="h-3 w-3" /> transfer
              </span>
            )}
          </p>
          {tx.reference && (
            <p className="text-xs text-foreground-muted">{tx.reference}</p>
          )}
          {tx.lateEntry && <div className="mt-0.5"><LateBadge late={tx.lateEntry} /></div>}
        </div>
      ),
    },
    {
      key: "paymentMethod",
      header: "Paid by",
      cell: (tx) => (tx.paymentMethod ? <span className="whitespace-nowrap">{paymentMethodLabel(tx.paymentMethod)}</span> : <span className="text-foreground-muted">—</span>),
    },
    {
      key: "status",
      header: "Status",
      sortable: true,
      cell: (tx) => (
        <Badge tone={STATUS_TONE[tx.status]}>{STATUS_LABELS[tx.status]}</Badge>
      ),
    },
    {
      key: "amount",
      header: "Amount",
      align: "right",
      sortable: true,
      cell: (tx) => (
        <div className="flex items-center justify-end gap-1">
          {tx.type === "credit" ? (
            <TrendingUp className="h-3.5 w-3.5 text-success" />
          ) : (
            <TrendingDown className="h-3.5 w-3.5 text-danger" />
          )}
          <MoneyDisplay
            minor={Math.abs(tx.amountMinor)}
            currency={tx.currency}
            className={`font-medium ${tx.type === "credit" ? "text-success" : "text-danger"}`}
          />
        </div>
      ),
    },
    {
      key: "balance",
      header: "Balance",
      align: "right",
      sortable: true,
      cell: (tx) => (
        // Before the latest set balance: the line keeps the balance it had, and says it no longer counts.
        countedFrom && tx.date.slice(0, 10) < countedFrom ? (
          <span className="inline-flex flex-col items-end">
            <MoneyDisplay minor={tx.runningBalanceMinor} currency={tx.currency} className="text-foreground-subtle" />
            <span className="text-[10px] uppercase tracking-wide text-foreground-subtle">not counted</span>
          </span>
        ) : (
          <MoneyDisplay
            minor={tx.runningBalanceMinor}
            currency={tx.currency}
            className={tx.runningBalanceMinor < 0 ? "text-danger" : "text-foreground"}
          />
        )
      ),
    },
    {
      key: "actions",
      header: "",
      hideInDetail: true,
      cell: (tx) => (
        <TxActions
          tx={tx}
          accountId={id}
          onAction={handleTxAction}
          onEdit={(t) => (t.transfer ? openTransfer(t) : setEditing(t))}
          onDelete={(t) => (t.transfer ? openTransfer(t) : setDeleting(t))}
          onMatchExpense={canWrite ? setMatching : undefined}
        />
      ),
    },
  ];

  if (accountLoading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div className="text-foreground-muted text-sm">Loading…</div>
      </div>
    );
  }

  if (!account) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div className="text-foreground-muted text-sm">Account not found.</div>
      </div>
    );
  }

  return (
    <div className="space-y-4 p-6">
      {/* Header — on a phone the buttons wrap under the name (2026-11-17). */}
      <div className="flex flex-wrap items-start gap-3 md:flex-nowrap md:gap-4">
        <Link
          href="/banking"
          className="mt-1 inline-flex h-8 w-8 items-center justify-center rounded-md text-foreground-muted hover:bg-surface-muted hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <div className="min-w-0 flex-1 basis-48">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold">{account.accountName}</h1>
            <Badge tone={account.isActive ? "success" : "neutral"}>
              {account.isActive ? "Active" : "Inactive"}
            </Badge>
            <Badge tone="neutral">
              {BANK_ACCOUNT_TYPE_LABELS[account.accountType as BankAccountType]}
            </Badge>
          </div>
          {account.bankName && (
            <p className="text-sm text-foreground-muted mt-0.5">{account.bankName}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canSetBalance && (
            <Button variant="outline" onClick={() => setSetBalanceOpen(true)}>
              <Scale className="h-4 w-4" /> Set balance
            </Button>
          )}
          <Button variant="outline" onClick={() => router.push(`/banking/${id}/import`)}>
            <Upload className="h-4 w-4" /> Import
          </Button>
          <Button variant="outline" onClick={() => router.push(`/banking/${id}/reconcile`)}>
            <BarChart3 className="h-4 w-4" /> Reconcile
          </Button>
        </div>
      </div>

      {/* Balance cards */}
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <div className="rounded-lg border border-border bg-surface p-4">
          <p className="text-xs font-medium text-foreground-muted uppercase tracking-wide">Current Balance</p>
          <MoneyDisplay
            minor={account.currentBalanceMinor}
            currency={account.currency}
            className={`mt-1 text-2xl font-bold ${account.currentBalanceMinor < 0 ? "text-danger" : "text-foreground"}`}
          />
          <p className="text-xs text-foreground-subtle mt-1">
            {countedFrom ? `${account.currency} · counted from the balance set for ${countedFrom}` : account.currency}
          </p>
        </div>
        <div className="rounded-lg border border-border bg-surface p-4">
          <div className="flex items-start justify-between gap-2">
            <p className="text-xs font-medium text-foreground-muted uppercase tracking-wide">Opening Balance</p>
            {/* It could only be set when the account was created, so a tin
                opened with the wrong figure stayed wrong for good. */}
            {canWrite && (
              <button
                type="button"
                onClick={() => setOpeningOpen(true)}
                className="text-foreground-subtle hover:text-primary"
                aria-label="Edit the opening balance"
                title="Edit the opening balance"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <MoneyDisplay
            minor={account.openingBalanceMinor}
            currency={account.currency}
            className="mt-1 text-xl font-semibold text-foreground"
          />
          <p className="text-xs text-foreground-subtle mt-1">as of {account.openingDate}</p>
        </div>
        <div className="rounded-lg border border-border bg-surface p-4">
          <p className="text-xs font-medium text-foreground-muted uppercase tracking-wide">Last Reconciled</p>
          <p className="mt-1 text-xl font-semibold text-foreground">
            {account.lastReconciledAt ? account.lastReconciledAt.slice(0, 10) : "—"}
          </p>
          {account.lastReconciledStatementBalanceMinor !== undefined && (
            <MoneyDisplay
              minor={account.lastReconciledStatementBalanceMinor}
              currency={account.currency}
              className="text-xs text-foreground-subtle mt-1"
            />
          )}
        </div>
        <div className="rounded-lg border border-border bg-surface p-4">
          <p className="text-xs font-medium text-foreground-muted uppercase tracking-wide">Account #</p>
          <p className="mt-1 text-xl font-semibold text-foreground font-mono">
            {account.accountNumber || "—"}
          </p>
          <p className="text-xs text-foreground-subtle mt-1">Opened {account.openingDate}</p>
        </div>
      </div>

      {/* The picked dates' totals (the user, 2026-11-16: "when we select a date range, that range's sum also shows in
          the stats"). In, out and net follow every filter; the balances are the account's own at each end. */}
      {(hasRange || narrowed) && !periodMissing && (account.accountType === "petty_cash" || (tab !== "reconciliations" && tab !== "ledger")) && (
        <div className="space-y-2">
          <p className="text-sm font-semibold text-foreground">
            {rangeLabel}
            <span className="ml-2 font-normal text-foreground-muted">
              · {period ? `${period.count} transaction${period.count === 1 ? "" : "s"}` : "…"}{narrowed ? " matching your filters" : ""}
            </span>
          </p>
          <div className={`grid grid-cols-2 gap-4 ${hasRange ? "sm:grid-cols-4" : "sm:grid-cols-3"}`}>
            <div className="rounded-lg border border-border bg-surface p-4">
              <p className="text-xs font-medium text-foreground-muted uppercase tracking-wide">Money in</p>
              <MoneyDisplay minor={period?.inMinor ?? 0} currency={account.currency} className="mt-1 text-xl font-semibold text-success" />
              <p className="text-xs text-foreground-subtle mt-1">{period ? `${period.inCount} line${period.inCount === 1 ? "" : "s"}` : "…"}</p>
            </div>
            <div className="rounded-lg border border-border bg-surface p-4">
              <p className="text-xs font-medium text-foreground-muted uppercase tracking-wide">Money out</p>
              <MoneyDisplay minor={period?.outMinor ?? 0} currency={account.currency} className="mt-1 text-xl font-semibold text-danger" />
              <p className="text-xs text-foreground-subtle mt-1">{period ? `${period.outCount} line${period.outCount === 1 ? "" : "s"}` : "…"}</p>
            </div>
            <div className="rounded-lg border border-border bg-surface p-4">
              <p className="text-xs font-medium text-foreground-muted uppercase tracking-wide">Net</p>
              <MoneyDisplay minor={period?.netMinor ?? 0} currency={account.currency}
                className={`mt-1 text-xl font-semibold ${(period?.netMinor ?? 0) < 0 ? "text-danger" : "text-foreground"}`} />
              <p className="text-xs text-foreground-subtle mt-1">In − out</p>
            </div>
            {hasRange && <div className="rounded-lg border border-border bg-surface p-4">
              <p className="text-xs font-medium text-foreground-muted uppercase tracking-wide">Balance</p>
              <MoneyDisplay minor={period?.endBalanceMinor ?? 0} currency={account.currency}
                className={`mt-1 text-xl font-semibold ${(period?.endBalanceMinor ?? 0) < 0 ? "text-danger" : "text-foreground"}`} />
              <p className="text-xs text-foreground-subtle mt-1">
                {period ? <>from <MoneyDisplay minor={period.startBalanceMinor} currency={account.currency} /> at the start</> : "…"}
              </p>
            </div>}
          </div>
        </div>
      )}

      {/* A tin is kept as a cash book, not read as a bank statement: oldest
          first, money in and out in their own columns, balance carried down.
          The generic list stays below it for searching and reconciling. */}
      {account.accountType === "petty_cash" && <CashBook account={account} />}

      {/* Set balances (2026-12-08): each one, what the books said then, who set it and why. */}
      {balancePoints.length > 0 && (
        <div className="rounded-lg border border-border bg-surface">
          <div className="border-b border-border px-4 py-2.5">
            <p className="text-sm font-semibold">Balance set</p>
            <p className="text-xs text-foreground-muted">The balance is counted from the latest one. Lines before it stay in the list, not counted.</p>
          </div>
          <ul className="divide-y divide-border">
            {balancePoints.map((p, i) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-6 gap-y-1 px-4 py-2.5 text-sm">
                <div className="min-w-[9rem]">
                  <p className="font-medium">{p.date} <span className="text-xs font-normal text-foreground-muted">· {p.when === "end" ? "end of day" : "start of day"}</span></p>
                  {i === 0 && <p className="text-[11px] uppercase tracking-wide text-primary">in use</p>}
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">Set to</p>
                  <MoneyDisplay minor={p.balanceMinor} currency={account.currency} className="font-semibold" />
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">Books said</p>
                  <MoneyDisplay minor={p.bookMinor} currency={account.currency} />
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">Difference</p>
                  <MoneyDisplay minor={p.balanceMinor - p.bookMinor} currency={account.currency} className={p.balanceMinor - p.bookMinor === 0 ? "" : "text-warning"} />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate" title={p.reason}>{p.reason}</p>
                  <p className="text-xs text-foreground-muted">{p.byName || "—"} · {p.at.slice(0, 10)}</p>
                </div>
                {canSetBalance && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={removeSetBalance.isPending}
                    onClick={async () => {
                      if (!window.confirm(`Take off the balance set for ${p.date}? The balance goes back to how it was counted without it.`)) return;
                      try { await removeSetBalance.mutateAsync(p.id); toast.success("Set balance taken off"); }
                      catch (e) { toast.error(e instanceof ApiError ? e.message : "Could not take it off"); }
                    }}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <SetBalanceDialog account={account} open={setBalanceOpen} onClose={() => setSetBalanceOpen(false)} />

      <OpeningBalanceDialog
        account={account}
        open={openingOpen}
        onClose={() => setOpeningOpen(false)}
      />

      {account.accountType === "petty_cash" && <CashCounts account={account} />}

      {/* A payment provider's account (2026-11-06): what waits to be settled, and its settlements — or, for a bank
          account, setting it up as one. */}
      <PspPanel account={account} canWrite={canWrite} />

      {account.accountType !== "petty_cash" && account.accountType !== "psp" && <PaymentDetailsCard account={account} />}

      {/* Transactions, and — for a bank account — its Reconciliations (2026-10-23), each in its own tab. */}
      {account.accountType !== "petty_cash" && (
        <div className="flex w-fit gap-1 rounded-lg border border-border bg-surface p-1 text-sm" role="tablist">
          {([["transactions", "Transactions"], ["ledger", "Ledger"], ["reconciliations", "Reconciliations"]] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className={`rounded-md px-3 py-1.5 font-medium ${tab === key ? "bg-primary text-primary-foreground" : "text-foreground-muted hover:bg-surface-muted"}`}
            >
              {label}
              {key === "reconciliations" && (reconciliations?.meta.total ?? 0) > 0 && <span className="ml-1.5 tabular-nums">({reconciliations?.meta.total})</span>}
            </button>
          ))}
        </div>
      )}

      {account.accountType !== "petty_cash" && tab === "reconciliations" ? (
        <ReconciliationsTab accountId={id} />
      ) : account.accountType !== "petty_cash" && tab === "ledger" ? (
        // Oldest first, In and Out apart, the balance carried down — as petty cash's book (2026-12-12).
        <CashBook account={account} ledger />
      ) : (<>
      {/* Transactions */}
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-3">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-subtle" />
          <Input
            value={t.q}
            onChange={(e) => t.setQ(e.target.value)}
            placeholder="Search transactions…"
            className="pl-8"
          />
        </div>

        <FilterToggle open={filtersOpen} onToggle={() => setFiltersOpen((o) => !o)} count={countFilters(status, source, dateFrom, dateTo, methods, tagIds)} size="sm" />

        {filtersOpen && (<>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-[150px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            {(Object.keys(STATUS_LABELS) as BankTransactionStatus[]).map((s) => (
              <SelectItem key={s} value={s}>
                {STATUS_LABELS[s]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={source} onValueChange={setSource}>
          <SelectTrigger className="w-[130px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All sources</SelectItem>
            <SelectItem value="manual">Manual</SelectItem>
            <SelectItem value="import">Imported</SelectItem>
          </SelectContent>
        </Select>

        <DateField value={dateFrom} onChange={setDateFrom} className="w-[150px]" aria-label="From" clearable />
        <DateField value={dateTo} onChange={setDateTo} className="w-[150px]" aria-label="To" clearable />

        {/* How it was paid and its invoice's tags: kept ("is") or left out ("is not"). */}
        <div className="flex items-center gap-1">
          <Select value={methodsNot ? "not" : "is"} onValueChange={(v) => setMethodsNot(v === "not")}>
            <SelectTrigger className="w-[150px]" aria-label="Keep or leave out these payment methods"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="is">Paid by</SelectItem>
              <SelectItem value="not">Not paid by</SelectItem>
            </SelectContent>
          </Select>
          <MultiSelect
            className="w-[220px]"
            options={PAYMENT_METHODS.map((m) => ({ value: m, label: paymentMethodLabel(m) }))}
            value={methods}
            onChange={setMethods}
            placeholder="Any payment method"
          />
        </div>
        <div className="flex items-center gap-1">
          <Select value={tagsNot ? "not" : "is"} onValueChange={(v) => setTagsNot(v === "not")}>
            <SelectTrigger className="w-[150px]" aria-label="Keep or leave out these tags"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="is">Tagged</SelectItem>
              <SelectItem value="not">Not tagged</SelectItem>
            </SelectContent>
          </Select>
          <MultiSelect
            className="w-[220px]"
            options={(allTags ?? []).map((tag) => ({ value: tag.id, label: tag.name, color: TAG_HEX[tag.color] }))}
            value={tagIds}
            onChange={setTagIds}
            placeholder="Any tag"
            emptyText="No tags yet."
          />
        </div>
        </>)}

        <Button
          variant="outline"
          size="sm"
          onClick={() => router.push(`/banking/${id}/transaction/new`)}
        >
          <Plus className="h-4 w-4" /> Add
        </Button>
        <Button variant="outline" size="sm" onClick={() => openTransfer(null)}>
          <ArrowLeftRight className="h-4 w-4" /> Transfer
        </Button>
        {/* Every line the filters keep, not just this page, with a Total line under them (2026-11-16). */}
        <ExportButton<ExportRow>
          resource={`bank-accounts/${id}/transactions`}
          formats={["excel", "pdf", "csv"]}
          columns={EXPORT_COLUMNS(account.currency)}
          filename={`bank-${account.accountName.replace(/[^a-zA-Z0-9._-]/g, "-")}${dateFrom ? `-${dateFrom}` : ""}${dateTo ? `-to-${dateTo}` : ""}`}
          title={`${account.accountName} — ${hasRange ? rangeLabel : "all transactions"}`}
          disabled={(txData?.meta.total ?? 0) === 0}
          fetchRows={async () => {
            const lines = await fetchAllRows<BankTransaction>(`bank-accounts/${id}/transactions`, { ...filterParams, sort: t.baseParams.sort, dir: t.baseParams.dir });
            if (!lines.length) return [];
            const total = {
              count: lines.length,
              inMinor: lines.reduce((n, l) => n + (l.amountMinor > 0 ? l.amountMinor : 0), 0),
              outMinor: lines.reduce((n, l) => n + (l.amountMinor < 0 ? -l.amountMinor : 0), 0),
            };
            return [...lines.map((tx): ExportRow => ({ tx })), { total }];
          }}
        />

        {hasFilters && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setStatus("all");
              setDateFrom("");
              setDateTo("");
              setSource("all");
              t.setQ("");
              writeQuery({ method: null, methodNot: null, tag: null, tagNot: null });
            }}
          >
            <X className="h-4 w-4" /> Clear
          </Button>
        )}
      </div>

      {/* Only once something is ticked (2026-11-11). Each line follows the single-delete rules; the server says which
          stayed and why. */}
      {canWrite && selectedIds.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface-muted px-4 py-2.5">
          <span className="text-sm font-medium">{selectedIds.length} selected</span>
          <span className="text-xs text-foreground-muted">Reconciled lines, lines from a payment or expense, transfers and PSP-settled lines are left as they are.</span>
          <div className="ml-auto flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => { setSelectedIds([]); setSelectionResetKey((n) => n + 1); }}>Clear</Button>
            <Button variant="destructive" size="sm" onClick={() => setConfirmBulk(true)}>
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />Delete {selectedIds.length}
            </Button>
          </div>
        </div>
      )}

      <Dialog open={confirmBulk} onOpenChange={(o) => { if (!o && !bulkDelete.isPending) setConfirmBulk(false); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {selectedIds.length} line{selectedIds.length === 1 ? "" : "s"}?</DialogTitle>
            <DialogDescription>
              They come off {account.accountName} and its balance is worked out again. Any that can&apos;t be deleted
              (reconciled, from a payment or expense, a transfer side, part of a PSP settlement) stay, and you&apos;ll see why.
              This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmBulk(false)} disabled={bulkDelete.isPending}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={bulkDelete.isPending}
              onClick={() =>
                bulkDelete.mutate(selectedIds, {
                  onSuccess: (r) => {
                    setConfirmBulk(false);
                    setSelectedIds([]);
                    setSelectionResetKey((n) => n + 1);
                    if (r.skipped.length) setBulkResult(r);
                    else toast.success(`${r.deleted} line${r.deleted === 1 ? "" : "s"} deleted`);
                  },
                  onError: (err) => toast.error((err as Error).message || "Could not delete them"),
                })
              }
            >
              {bulkDelete.isPending ? "Deleting…" : `Delete ${selectedIds.length}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={bulkResult !== null} onOpenChange={(o) => { if (!o) setBulkResult(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{bulkResult?.deleted ?? 0} deleted, {bulkResult?.skipped.length ?? 0} left as they were</DialogTitle>
            <DialogDescription>These couldn&apos;t be deleted:</DialogDescription>
          </DialogHeader>
          <ul className="max-h-72 space-y-2 overflow-y-auto text-sm">
            {bulkResult?.skipped.map((x) => (
              <li key={x.id} className="rounded-md border border-border px-3 py-2">
                <div className="flex justify-between gap-2">
                  <span className="font-medium">{toDmy(x.date)} · {x.description || "—"}</span>
                  <MoneyDisplay minor={x.amountMinor} currency={account.currency} />
                </div>
                <p className="mt-0.5 text-xs text-foreground-muted">{x.reason}</p>
              </li>
            ))}
          </ul>
          <DialogFooter><Button onClick={() => setBulkResult(null)}>OK</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <DataTable
        columns={columns}
        data={txData?.data}
        getRowId={(tx) => tx.id}
        selectable={canWrite}
        onSelectionChange={setSelectedIds}
        selectionResetKey={selectionResetKey}
        total={txData?.meta.total ?? 0}
        page={t.page}
        pageSize={t.pageSize}
        sort={t.sort}
        onPageChange={t.setPage}
        onPageSizeChange={t.setPageSize}
        onSortChange={t.handleSort}
        isLoading={txLoading} isFetching={txRefreshing}
        emptyMessage="No transactions found."
      />
      </>)}

      <TransferDialog account={account} line={transferLine} open={transferOpen} onClose={() => setTransferOpen(false)} />
      {matching && <MatchExpenseDialog accountId={id} tx={matching} onClose={() => setMatching(null)} />}

      <EditTransactionDialog
        tx={editing}
        open={Boolean(editing)}
        onOpenChange={(o) => { if (!o) { setEditing(null); updateTx.reset(); } }}
        pending={updateTx.isPending}
        error={updateTx.error ? (updateTx.error as Error).message : null}
        onSubmit={(input) =>
          editing &&
          updateTx.mutate(
            { txId: editing.id, input },
            { onSuccess: () => { setEditing(null); toast.success("Transaction updated"); } },
          )
        }
      />

      {deleting && (
        <Dialog open onOpenChange={(o) => { if (!o) { setDeleting(null); deleteTx.reset(); } }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>Delete this transaction?</DialogTitle>
              <DialogDescription>
                {deleting.description} · {deleting.date}
              </DialogDescription>
            </DialogHeader>
            <p className="flex items-start gap-2 text-sm">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
              <span>
                {/* Said plainly, because the figure people are looking at while
                    they decide is the one that is about to move. */}
                The running balance is recalculated in date order, so every figure after this entry
                will change, and so will the account balance. This cannot be undone.
              </span>
            </p>
            {deleteTx.error && (
              <p className="text-sm text-danger">{(deleteTx.error as Error).message}</p>
            )}
            <DialogFooter>
              <Button variant="secondary" onClick={() => setDeleting(null)}>Cancel</Button>
              <Button
                variant="destructive"
                loading={deleteTx.isPending}
                onClick={() =>
                  deleteTx.mutate(deleting.id, {
                    onSuccess: () => { setDeleting(null); toast.success("Transaction deleted"); },
                  })
                }
              >
                Delete
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function TxActions({
  tx,
  accountId,
  onAction,
  onEdit,
  onDelete,
  onMatchExpense,
}: {
  tx: BankTransaction;
  accountId: string;
  onAction: (action: () => Promise<unknown>, msg: string) => Promise<void>;
  onEdit: (tx: BankTransaction) => void;
  onDelete: (tx: BankTransaction) => void;
  onMatchExpense?: (tx: BankTransaction) => void;
}) {
  const exclude = useExcludeTransaction(accountId, tx.id);
  const markDup = useMarkDuplicate(accountId, tx.id);
  const restore = useRestoreTransaction(accountId, tx.id);
  const unmatch = useUnmatchTransaction(accountId, tx.id);

  // Reconciled rows are evidence and matched rows belong to the document they
  // were matched to, so neither offers editing at all rather than offering it
  // and being refused.
  const frozen = tx.isReconciled || (tx.matches?.length ?? 0) > 0;

  return (
    // Always visible. These were revealed on row hover, against a `group` class
    // the row never had — so they were invisible on every row, all the time,
    // and unreachable entirely without a mouse.
    <div className="flex items-center gap-1 justify-end">
      {!frozen && (
        <>
          <Tooltip label="Edit this entry">
            <button
              onClick={(e) => { e.stopPropagation(); onEdit(tx); }}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-foreground-muted hover:bg-surface-muted hover:text-foreground"
              aria-label="Edit this entry"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip label="Delete this entry">
            <button
              onClick={(e) => { e.stopPropagation(); onDelete(tx); }}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-foreground-muted hover:bg-surface-muted hover:text-danger"
              aria-label="Delete this entry"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </>
      )}
      {/* The way back from excluded or duplicate. Both were one-way, so a row
          flagged by mistake stayed flagged with nothing offering an undo. */}
      {(tx.status === "excluded" || tx.status === "duplicate") && (
        <Tooltip label={tx.status === "excluded" ? "Include again" : "Not a duplicate"}>

          <button

            onClick={(e) => { e.stopPropagation(); onAction(() => restore.mutateAsync(undefined), "Restored"); }}

            className="inline-flex h-7 w-7 items-center justify-center rounded text-foreground-muted hover:bg-surface-muted hover:text-foreground"

            aria-label={tx.status === "excluded" ? "Include again" : "Not a duplicate"}

          >

            <RotateCcw className="h-3.5 w-3.5" />

          </button>

        </Tooltip>
      )}
      {/* Money out matched to an expense — only an expense (2026-11-11). */}
      {onMatchExpense && tx.status === "unmatched" && tx.amountMinor < 0 && !tx.transfer && (
        <Tooltip label="Match to an expense">
          <button
            onClick={(e) => { e.stopPropagation(); onMatchExpense(tx); }}
            className="inline-flex h-7 w-7 items-center justify-center rounded text-foreground-muted hover:bg-surface-muted hover:text-primary"
            aria-label="Match to an expense"
          >
            <Link2 className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
      {tx.status === "matched" && (
        <Tooltip label="Unmatch">

          <button

            onClick={(e) => { e.stopPropagation(); onAction(() => unmatch.mutateAsync(undefined), "Unmatched"); }}

            className="inline-flex h-7 w-7 items-center justify-center rounded text-foreground-muted hover:bg-surface-muted hover:text-foreground"

            aria-label="Unmatch"

          >

            <CircleDot className="h-3.5 w-3.5" />

          </button>

        </Tooltip>
      )}
      {(tx.status === "unmatched" || tx.status === "matched") && (
        <Tooltip label="Exclude">

          <button

            onClick={(e) => { e.stopPropagation(); onAction(() => exclude.mutateAsync(undefined), "Excluded"); }}

            className="inline-flex h-7 w-7 items-center justify-center rounded text-foreground-muted hover:bg-surface-muted hover:text-foreground"

            aria-label="Exclude"

          >

            <Ban className="h-3.5 w-3.5" />

          </button>

        </Tooltip>
      )}
      {tx.status === "unmatched" && (
        <Tooltip label="Mark duplicate">

          <button

            onClick={(e) => { e.stopPropagation(); onAction(() => markDup.mutateAsync(undefined), "Marked as duplicate"); }}

            className="inline-flex h-7 w-7 items-center justify-center rounded text-foreground-muted hover:bg-surface-muted hover:text-foreground"

            aria-label="Mark duplicate"

          >

            <Copy className="h-3.5 w-3.5" />

          </button>

        </Tooltip>
      )}
    </div>
  );
}
