"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Loader2, RotateCcw, Search } from "lucide-react";
import { type RefundVoucher, REFUND_VOUCHER_STATUS_LABELS, expensePaymentMethodSchema, paymentMethodLabel } from "@delta/shared";
import { PageHeader } from "@/components/page-header";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { DataTable, type Column } from "@/components/ui/data-table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MoneyDisplay } from "@/components/ui/money";
import { useTableQuery } from "@/lib/use-table-query";
import { countFilters, useUrlParam } from "@/lib/url-state";
import { FilterToggle } from "@/components/ui/filter-toggle";
import { DateRangeQuick, useUrlDateRange } from "@/components/ui/date-range-quick";
import { ExportButton } from "@/components/ui/export-button";
import type { ExportColumn } from "@/lib/export";
import { cn } from "@/lib/utils";
import { PaymentMethodFilter } from "@/features/banking/PaymentFilters";
import { useBankAccounts } from "@/features/banking/api";
import { useRefundSummary, useRefundVouchers } from "@/features/refund-vouchers/api";

/**
 * Refund vouchers (the user, 2026-12-10): money that came back on a purchase cancelled after it was paid — each one
 * a line into a bank account, tied to its expense. One is recorded, and voided, on its expense; this is the list,
 * with what vendors still owe back. The list, its cards and its export follow the same filters.
 */
const EXPORT_COLUMNS: ExportColumn<RefundVoucher>[] = [
  { header: "Voucher #", value: (v) => v.voucherNumber },
  { header: "Refund from", value: (v) => v.payerName },
  { header: "Received on", value: (v) => v.receivedOn },
  { header: "Status", value: (v) => REFUND_VOUCHER_STATUS_LABELS[v.status] ?? v.status },
  { header: "Expense", value: (v) => v.expenseNumber },
  { header: "Received by", value: (v) => paymentMethodLabel(v.paymentMethod) },
  { header: "Bank", value: (v) => v.bankAccountName },
  { header: "Reference", value: (v) => v.reference },
  { header: "Statement date", value: (v) => v.bankLine?.statementDate ?? "" },
  { header: "Currency", value: (v) => v.currency },
  { header: "Amount", value: (v) => v.amountMinor / 100 },
  { header: "Recorded by", value: (v) => v.createdByName },
  { header: "Void reason", value: (v) => v.voided?.reason ?? "" },
];

export default function RefundVouchersPage() {
  const router = useRouter();
  const t = useTableQuery({ initialSort: { key: "date", dir: "desc" }, initialPageSize: 25 });
  const received = useUrlDateRange({ fromKey: "from", toKey: "to" });
  const [status, setStatus] = useUrlParam("status", "all");
  const [paymentMethod, setPaymentMethod] = useUrlParam("paidBy", "");
  const [bankAccountId, setBankAccountId] = useUrlParam("bank", "all");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const { data: accountList } = useBankAccounts({ pageSize: 100, sort: "name", dir: "asc" });

  const listParams = {
    ...t.baseParams,
    status: status === "all" ? undefined : status,
    paymentMethod: paymentMethod || undefined,
    bankAccountId: bankAccountId === "all" ? undefined : bankAccountId,
    dateFrom: received.from || undefined,
    dateTo: received.to || undefined,
  };
  const { data, isLoading, isPlaceholderData, isError } = useRefundVouchers(listParams);
  const summary = useRefundSummary(listParams);

  const columns: Column<RefundVoucher>[] = [
    { key: "number", header: "Voucher #", sortable: true, cell: (v) => <span className="font-medium text-primary">{v.voucherNumber}</span> },
    { key: "payer", header: "Refund from", sortable: true, cell: (v) => <span className="max-w-56 truncate">{v.payerName}</span> },
    { key: "date", header: "Received on", sortable: true, cell: (v) => <span className="whitespace-nowrap text-foreground-muted">{v.receivedOn}</span> },
    { key: "expense", header: "Expense", cell: (v) => <span className="text-foreground-muted">{v.expenseNumber}</span> },
    { key: "paidBy", header: "Received by", cell: (v) => <span className="text-foreground-muted">{paymentMethodLabel(v.paymentMethod) || "—"}</span> },
    { key: "bank", header: "Bank", cell: (v) => <span className="text-foreground-muted">{v.bankAccountName || "—"}</span> },
    { key: "reference", header: "Reference", cell: (v) => <span className="text-foreground-muted">{v.reference || "—"}</span> },
    {
      key: "status",
      header: "Status",
      cell: (v) => (
        <div className="flex flex-col gap-0.5">
          <Badge tone={v.status === "voided" ? "neutral" : "success"} className="w-fit">{REFUND_VOUCHER_STATUS_LABELS[v.status] ?? v.status}</Badge>
          {v.status !== "voided" && v.bankLine?.reconciled && <span className="text-xs text-foreground-muted">reconciled{v.bankLine.statementDate ? ` ${v.bankLine.statementDate}` : ""}</span>}
          {v.voided?.reason && <span className="max-w-48 truncate text-xs text-foreground-muted">{v.voided.reason}</span>}
        </div>
      ),
    },
    {
      key: "amount",
      header: "Amount",
      align: "right",
      sortable: true,
      cell: (v) => <MoneyDisplay minor={v.amountMinor} currency={v.currency} className={cn("font-medium", v.status === "voided" && "text-foreground-muted line-through")} />,
    },
  ];

  const s = summary.data;
  const busy = summary.isLoading && !s;
  return (
    <div className="space-y-4 p-6">
      <PageHeader
        icon={RotateCcw}
        title="Refund vouchers"
        description="Money back from vendors on purchases cancelled after they were paid. A refund is recorded on its expense."
        action={
          <div className="flex items-center gap-2">
            <FilterToggle open={filtersOpen} onToggle={() => setFiltersOpen((o) => !o)} count={countFilters(status, paymentMethod, bankAccountId)} />
            <ExportButton resource="refund-vouchers" params={listParams} columns={EXPORT_COLUMNS} filename="refund-vouchers" title="Refund vouchers" size="md" />
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-3">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-subtle" />
          <Input value={t.q} onChange={(e) => t.setQ(e.target.value)} placeholder="Search voucher, who sent it, reference or expense…" className="pl-8" />
        </div>
        <DateRangeQuick value={received} />
        {filtersOpen && (<>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-[170px]" aria-label="Status"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Received & voided</SelectItem>
              {Object.entries(REFUND_VOUCHER_STATUS_LABELS).map(([k, label]) => <SelectItem key={k} value={k}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
          <PaymentMethodFilter methods={expensePaymentMethodSchema.options} value={paymentMethod} onChange={setPaymentMethod} anyLabel="All payment methods" />
          <Select value={bankAccountId} onValueChange={setBankAccountId}>
            <SelectTrigger className="w-[190px]" aria-label="Bank account"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All bank accounts</SelectItem>
              {(accountList?.data ?? []).map((a) => <SelectItem key={a.id} value={a.id}>{a.accountName}{a.isActive ? "" : " (closed)"}</SelectItem>)}
            </SelectContent>
          </Select>
        </>)}
      </div>

      {/* What the filters match — and, whatever the filters, what vendors still owe back. */}
      {!summary.isError && (
        <div className={cn("grid grid-cols-2 gap-3 transition-opacity duration-150 md:grid-cols-4", summary.isPlaceholderData && "opacity-60")} aria-busy={summary.isPlaceholderData}>
          <Card className="space-y-1.5 p-4">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-foreground-muted">Refund vouchers{summary.isPlaceholderData && <Loader2 className="h-3 w-3 animate-spin" aria-label="Updating" />}</p>
            {busy ? <div className="h-6 w-12 animate-pulse rounded bg-surface-muted" /> : <p className="text-lg font-semibold tabular-nums">{(s?.count ?? 0).toLocaleString("en-US")}</p>}
          </Card>
          <Card className="space-y-1.5 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-foreground-muted">Received back</p>
            {busy ? <div className="h-6 w-28 animate-pulse rounded bg-surface-muted" />
              : !s?.byCurrency.length ? <p className="text-lg font-semibold text-foreground-subtle">—</p>
              : s.byCurrency.map((g) => (
                <div key={g.currency} className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <MoneyDisplay minor={g.totalMinor} currency={g.currency} className="whitespace-nowrap text-lg font-semibold tabular-nums" />
                  <span className="shrink-0 text-xs text-foreground-muted">{g.count.toLocaleString("en-US")} {g.count === 1 ? "voucher" : "vouchers"}</span>
                </div>
              ))}
          </Card>
          <Card className="space-y-1.5 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-foreground-muted">Still owed back by vendors</p>
            {busy ? <div className="h-6 w-28 animate-pulse rounded bg-surface-muted" />
              : !s?.due.length ? <p className="text-lg font-semibold text-foreground-subtle">—</p>
              : s.due.map((g) => (
                <div key={g.currency} className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <MoneyDisplay minor={g.leftMinor} currency={g.currency} className="whitespace-nowrap text-lg font-semibold tabular-nums" />
                  <span className="shrink-0 text-xs text-foreground-muted">{g.count.toLocaleString("en-US")} {g.count === 1 ? "purchase" : "purchases"}</span>
                </div>
              ))}
            {!!s?.due.length && <Link href="/expenses?payment=refund_due" className="text-xs text-primary hover:underline">See them in Expenses</Link>}
            {/* Closed with a deduction (2026-12-10): what vendors kept — a charge expense now, no longer owed. */}
            {(s?.deducted ?? []).map((g) => (
              <p key={g.currency} className="text-xs text-foreground-muted">
                Kept by vendors: <MoneyDisplay minor={g.deductedMinor} currency={g.currency} className="tabular-nums" /> on {g.count.toLocaleString("en-US")} closed
              </p>
            ))}
          </Card>
          <Card className="space-y-1.5 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-foreground-muted">Voided</p>
            {busy ? <div className="h-6 w-12 animate-pulse rounded bg-surface-muted" /> : <p className="text-lg font-semibold tabular-nums text-foreground-muted">{(s?.voided ?? 0).toLocaleString("en-US")}</p>}
            {!!s?.voided && <p className="text-xs text-foreground-muted">not in the amount received</p>}
          </Card>
        </div>
      )}

      <DataTable
        columns={columns}
        data={data?.data}
        getRowId={(v) => v.id}
        rowHref={(v) => `/expenses/${v.expenseId}`}
        total={data?.meta.total ?? 0}
        page={t.page}
        pageSize={t.pageSize}
        sort={t.sort}
        onPageChange={t.setPage}
        onPageSizeChange={t.setPageSize}
        onSortChange={t.handleSort}
        onRowClick={(v) => router.push(`/expenses/${v.expenseId}`)}
        isLoading={isLoading} isFetching={isPlaceholderData}
        emptyMessage={isError ? "Refund vouchers could not be loaded — the finance server may still be updating." : "No refunds recorded yet. Cancel a paid purchase on its expense, then record the refund there."}
        detailTitle={(v) => v.voucherNumber}
      />
    </div>
  );
}
