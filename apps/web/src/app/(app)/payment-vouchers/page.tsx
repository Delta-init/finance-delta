"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Plus, Search, Stamp, Loader2 } from "lucide-react";
import { type PaymentVoucher, PAYMENT_VOUCHER_STATUS_LABELS, expensePaymentMethodSchema, paymentMethodLabel } from "@delta/shared";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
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
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { PaymentMethodFilter } from "@/features/banking/PaymentFilters";
import { useBankAccounts } from "@/features/banking/api";
import { usePaymentVouchers, usePaymentVoucherSummary } from "@/features/payment-vouchers/api";

/**
 * Payment vouchers (the user, 2026-12-10): each is one payment out of a bank account — for one expense or several,
 * in full or in part. The list, its cards and its export all follow the same filters.
 */
const EXPORT_COLUMNS: ExportColumn<PaymentVoucher>[] = [
  { header: "Voucher #", value: (v) => v.voucherNumber },
  { header: "Paid to", value: (v) => v.payeeName },
  { header: "Paid on", value: (v) => v.paidOn },
  { header: "Status", value: (v) => PAYMENT_VOUCHER_STATUS_LABELS[v.status] ?? v.status },
  { header: "Expenses", value: (v) => v.lines.map((l) => l.expenseNumber).join(", ") },
  { header: "Paid by", value: (v) => paymentMethodLabel(v.paymentMethod) },
  { header: "Bank", value: (v) => v.bankAccountName },
  { header: "Reference", value: (v) => v.reference },
  { header: "Statement date", value: (v) => v.bankLine?.statementDate ?? "" },
  { header: "Currency", value: (v) => v.currency },
  { header: "Total", value: (v) => v.totalMinor / 100 },
  { header: "Made by", value: (v) => v.createdByName },
  { header: "Void reason", value: (v) => v.voided?.reason ?? "" },
];

export default function PaymentVouchersPage() {
  const router = useRouter();
  const t = useTableQuery({ initialSort: { key: "date", dir: "desc" }, initialPageSize: 25 });
  // Every filter in the address bar; the day range stays beside the search, the rest folds under Filters.
  const paid = useUrlDateRange({ fromKey: "from", toKey: "to" });
  const [status, setStatus] = useUrlParam("status", "all");
  const [paymentMethod, setPaymentMethod] = useUrlParam("paidBy", "");
  const [bankAccountId, setBankAccountId] = useUrlParam("bank", "all");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const canMake = useCan().can("expense:update");
  // Closed accounts too: older vouchers were paid from them.
  const { data: accountList } = useBankAccounts({ pageSize: 100, sort: "name", dir: "asc" });

  // One set of filters for the table, its cards and its export.
  const listParams = {
    ...t.baseParams,
    status: status === "all" ? undefined : status,
    paymentMethod: paymentMethod || undefined,
    bankAccountId: bankAccountId === "all" ? undefined : bankAccountId,
    dateFrom: paid.from || undefined,
    dateTo: paid.to || undefined,
  };
  const { data, isLoading, isPlaceholderData, isError } = usePaymentVouchers(listParams);
  const summary = usePaymentVoucherSummary(listParams);
  const filterCount = countFilters(status, paymentMethod, bankAccountId);

  const columns: Column<PaymentVoucher>[] = [
    { key: "number", header: "Voucher #", sortable: true, cell: (v) => <span className="font-medium text-primary">{v.voucherNumber}</span> },
    { key: "payee", header: "Paid to", sortable: true, cell: (v) => <span className="max-w-56 truncate">{v.payeeName}</span> },
    { key: "date", header: "Paid on", sortable: true, cell: (v) => <span className="whitespace-nowrap text-foreground-muted">{v.paidOn}</span> },
    {
      key: "expenses",
      header: "Expenses",
      cell: (v) => (
        <span className="text-foreground-muted">
          {v.lines.length === 1 ? v.lines[0]!.expenseNumber : `${v.lines.length} expenses`}
          {v.lines.length > 1 && <span className="block max-w-56 truncate text-xs">{v.lines.map((l) => l.expenseNumber).join(", ")}</span>}
        </span>
      ),
    },
    { key: "paidBy", header: "Paid by", cell: (v) => <span className="text-foreground-muted">{paymentMethodLabel(v.paymentMethod) || "—"}</span> },
    { key: "bank", header: "Bank", cell: (v) => <span className="text-foreground-muted">{v.bankAccountName || "—"}</span> },
    { key: "reference", header: "Reference", cell: (v) => <span className="text-foreground-muted">{v.reference || "—"}</span> },
    {
      key: "status",
      header: "Status",
      cell: (v) => (
        <div className="flex flex-col gap-0.5">
          <Badge tone={v.status === "voided" ? "neutral" : "success"} className="w-fit">{PAYMENT_VOUCHER_STATUS_LABELS[v.status] ?? v.status}</Badge>
          {v.status !== "voided" && v.bankLine?.reconciled && <span className="text-xs text-foreground-muted">reconciled{v.bankLine.statementDate ? ` ${v.bankLine.statementDate}` : ""}</span>}
        </div>
      ),
    },
    {
      key: "total",
      header: "Total",
      align: "right",
      sortable: true,
      cell: (v) => <MoneyDisplay minor={v.totalMinor} currency={v.currency} className={cn("font-medium", v.status === "voided" && "text-foreground-muted line-through")} />,
    },
  ];

  const s = summary.data;
  return (
    <div className="space-y-4 p-6">
      <PageHeader
        icon={Stamp}
        title="Payment vouchers"
        description="One payment out of a bank account — for one expense or several, in full or in part."
        action={
          <div className="flex items-center gap-2">
            <FilterToggle open={filtersOpen} onToggle={() => setFiltersOpen((o) => !o)} count={filterCount} />
            <ExportButton resource="payment-vouchers" params={listParams} columns={EXPORT_COLUMNS} filename="payment-vouchers" title="Payment vouchers" size="md" />
            {canMake && (
              <Button onClick={() => router.push("/payment-vouchers/new")}>
                <Plus className="h-4 w-4" /> New voucher
              </Button>
            )}
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-3">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-subtle" />
          <Input value={t.q} onChange={(e) => t.setQ(e.target.value)} placeholder="Search voucher, who was paid, reference or expense…" className="pl-8" />
        </div>
        <DateRangeQuick value={paid} />
        {filtersOpen && (<>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-[150px]" aria-label="Status"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Paid & voided</SelectItem>
              {Object.entries(PAYMENT_VOUCHER_STATUS_LABELS).map(([k, label]) => <SelectItem key={k} value={k}>{label}</SelectItem>)}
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

      {/* What the filters match: vouchers still standing and their money per currency; voided ones counted apart. */}
      {!summary.isError && (
        <div className={cn("grid grid-cols-2 gap-3 transition-opacity duration-150 md:grid-cols-3", summary.isPlaceholderData && "opacity-60")} aria-busy={summary.isPlaceholderData}>
          <Card className="space-y-1.5 p-4">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-foreground-muted">Vouchers{summary.isPlaceholderData && <Loader2 className="h-3 w-3 animate-spin" aria-label="Loading" />}</p>
            {summary.isLoading && !s ? <div className="h-6 w-12 animate-pulse rounded bg-surface-muted" /> : <p className="text-lg font-semibold tabular-nums">{(s?.count ?? 0).toLocaleString("en-US")}</p>}
          </Card>
          <Card className="space-y-1.5 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-foreground-muted">Paid out</p>
            {summary.isLoading && !s ? <div className="h-6 w-28 animate-pulse rounded bg-surface-muted" />
              : !s?.byCurrency.length ? <p className="text-lg font-semibold text-foreground-subtle">—</p>
              : s.byCurrency.map((g) => (
                <div key={g.currency} className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <MoneyDisplay minor={g.totalMinor} currency={g.currency} className="whitespace-nowrap text-lg font-semibold tabular-nums" />
                  <span className="shrink-0 text-xs text-foreground-muted">{g.count.toLocaleString("en-US")} {g.count === 1 ? "voucher" : "vouchers"}</span>
                </div>
              ))}
          </Card>
          <Card className="space-y-1.5 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-foreground-muted">Voided</p>
            {summary.isLoading && !s ? <div className="h-6 w-12 animate-pulse rounded bg-surface-muted" /> : <p className="text-lg font-semibold tabular-nums text-foreground-muted">{(s?.voided ?? 0).toLocaleString("en-US")}</p>}
            {!!s?.voided && <p className="text-xs text-foreground-muted">not in the amount paid out</p>}
          </Card>
        </div>
      )}

      <DataTable
        columns={columns}
        data={data?.data}
        getRowId={(v) => v.id}
        rowHref={(v) => `/payment-vouchers/${v.id}`}
        total={data?.meta.total ?? 0}
        page={t.page}
        pageSize={t.pageSize}
        sort={t.sort}
        onPageChange={t.setPage}
        onPageSizeChange={t.setPageSize}
        onSortChange={t.handleSort}
        onRowClick={(v) => router.push(`/payment-vouchers/${v.id}`)}
        isLoading={isLoading} isFetching={isPlaceholderData}
        emptyMessage={isError ? "Payment vouchers could not be loaded — the finance server may still be updating." : "No payment vouchers yet."}
        detailTitle={(v) => v.voucherNumber}
      />
      {!canMake && <p className="text-xs text-foreground-muted">Making a voucher needs the right to mark expenses paid. <Link href="/expenses" className="text-primary hover:underline">Expenses</Link></p>}
    </div>
  );
}
