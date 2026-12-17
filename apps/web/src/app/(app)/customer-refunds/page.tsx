"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Loader2, ReceiptText, Search } from "lucide-react";
import { type CustomerRefund, CUSTOMER_REFUND_STATUS_LABELS, expensePaymentMethodSchema, paymentMethodLabel } from "@delta/shared";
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
import { useCustomerRefundSummary, useCustomerRefunds } from "@/features/customer-refunds/api";

/**
 * Customer refunds (the user, 2026-12-17): money going back to customers on invoices cancelled after they were paid —
 * each voucher raised, then approved by somebody else, then a line out of a bank account. One is raised, approved and
 * voided on its invoice; this is the list, with what waits and what customers are still owed. The list, its cards and
 * its export follow the same filters.
 */
const TONE = { pending: "warning", paid: "success", rejected: "neutral", voided: "neutral" } as const;

const EXPORT_COLUMNS: ExportColumn<CustomerRefund>[] = [
  { header: "Voucher #", value: (v) => v.voucherNumber },
  { header: "Refund to", value: (v) => v.payeeName },
  { header: "Customer", value: (v) => v.customerName },
  { header: "Paid on", value: (v) => v.paidOn },
  { header: "Status", value: (v) => CUSTOMER_REFUND_STATUS_LABELS[v.status] ?? v.status },
  { header: "Invoice", value: (v) => v.invoiceNumber },
  { header: "Paid by", value: (v) => paymentMethodLabel(v.paymentMethod) },
  { header: "Bank", value: (v) => v.bankAccountName },
  { header: "Reference", value: (v) => v.reference },
  { header: "Statement date", value: (v) => v.bankLine?.statementDate ?? "" },
  { header: "Currency", value: (v) => v.currency },
  { header: "Amount", value: (v) => v.amountMinor / 100 },
  { header: "Raised by", value: (v) => v.requestedByName },
  { header: "Approved by", value: (v) => v.approved?.byName ?? "" },
  { header: "Reason", value: (v) => v.voided?.reason ?? v.rejected?.reason ?? "" },
];

function MoneyRows({ rows, unit }: { rows: { currency: string; count: number; minor: number }[]; unit: [string, string] }) {
  if (!rows.length) return <p className="text-lg font-semibold text-foreground-subtle">—</p>;
  return (
    <>
      {rows.map((g) => (
        <div key={g.currency} className="flex flex-wrap items-baseline justify-between gap-x-2">
          <MoneyDisplay minor={g.minor} currency={g.currency} className="whitespace-nowrap text-lg font-semibold tabular-nums" />
          <span className="shrink-0 text-xs text-foreground-muted">{g.count.toLocaleString("en-US")} {g.count === 1 ? unit[0] : unit[1]}</span>
        </div>
      ))}
    </>
  );
}

export default function CustomerRefundsPage() {
  const router = useRouter();
  const t = useTableQuery({ initialSort: { key: "date", dir: "desc" }, initialPageSize: 25 });
  const paidOn = useUrlDateRange({ fromKey: "from", toKey: "to" });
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
    dateFrom: paidOn.from || undefined,
    dateTo: paidOn.to || undefined,
  };
  const { data, isLoading, isPlaceholderData, isError } = useCustomerRefunds(listParams);
  const summary = useCustomerRefundSummary(listParams);

  const columns: Column<CustomerRefund>[] = [
    { key: "number", header: "Voucher #", sortable: true, cell: (v) => <span className="font-medium text-primary">{v.voucherNumber}</span> },
    { key: "payee", header: "Refund to", sortable: true, cell: (v) => <span className="max-w-56 truncate">{v.payeeName}</span> },
    { key: "date", header: "Paid on", sortable: true, cell: (v) => <span className="whitespace-nowrap text-foreground-muted">{v.paidOn}</span> },
    { key: "invoice", header: "Invoice", cell: (v) => <span className="text-foreground-muted">{v.invoiceNumber}</span> },
    { key: "paidBy", header: "Paid by", cell: (v) => <span className="text-foreground-muted">{paymentMethodLabel(v.paymentMethod) || "—"}</span> },
    { key: "bank", header: "Bank", cell: (v) => <span className="text-foreground-muted">{v.bankAccountName || "—"}</span> },
    {
      key: "status",
      header: "Status",
      cell: (v) => (
        <div className="flex flex-col gap-0.5">
          <Badge tone={TONE[v.status]} className="w-fit">{CUSTOMER_REFUND_STATUS_LABELS[v.status] ?? v.status}</Badge>
          {v.status === "paid" && v.bankLine?.reconciled && <span className="text-xs text-foreground-muted">reconciled{v.bankLine.statementDate ? ` ${v.bankLine.statementDate}` : ""}</span>}
          {(v.voided?.reason || v.rejected?.reason) && <span className="max-w-48 truncate text-xs text-foreground-muted">{v.voided?.reason || v.rejected?.reason}</span>}
        </div>
      ),
    },
    {
      key: "amount",
      header: "Amount",
      align: "right",
      sortable: true,
      cell: (v) => <MoneyDisplay minor={v.amountMinor} currency={v.currency} className={cn("font-medium", (v.status === "voided" || v.status === "rejected") && "text-foreground-muted line-through")} />,
    },
  ];

  const s = summary.data;
  const busy = summary.isLoading && !s;
  const skeleton = <div className="h-6 w-28 animate-pulse rounded bg-surface-muted" />;
  return (
    <div className="space-y-4 p-6">
      <PageHeader
        icon={ReceiptText}
        title="Customer refunds"
        description="Money paid back to customers on enrolments cancelled after they were paid. A refund is raised and approved on its invoice."
        action={
          <div className="flex items-center gap-2">
            <FilterToggle open={filtersOpen} onToggle={() => setFiltersOpen((o) => !o)} count={countFilters(status, paymentMethod, bankAccountId)} />
            <ExportButton resource="customer-refunds" params={listParams} columns={EXPORT_COLUMNS} filename="customer-refunds" title="Customer refunds" size="md" />
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-3">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-subtle" />
          <Input value={t.q} onChange={(e) => t.setQ(e.target.value)} placeholder="Search voucher, customer, reference or invoice…" className="pl-8" />
        </div>
        <DateRangeQuick value={paidOn} />
        {filtersOpen && (<>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-[170px]" aria-label="Status"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Every status</SelectItem>
              {Object.entries(CUSTOMER_REFUND_STATUS_LABELS).map(([k, label]) => <SelectItem key={k} value={k}>{label}</SelectItem>)}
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

      {/* What the filters match — and, whatever the filters, what waits, what is owed and what was kept. */}
      {!summary.isError && (
        <div className={cn("grid grid-cols-2 gap-3 transition-opacity duration-150 md:grid-cols-4", summary.isPlaceholderData && "opacity-60")} aria-busy={summary.isPlaceholderData}>
          <Card className="space-y-1.5 p-4">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-foreground-muted">Paid back{summary.isPlaceholderData && <Loader2 className="h-3 w-3 animate-spin" aria-label="Updating" />}</p>
            {busy ? skeleton : <MoneyRows rows={(s?.byCurrency ?? []).map((g) => ({ currency: g.currency, count: g.count, minor: g.totalMinor }))} unit={["voucher", "vouchers"]} />}
            {!!s?.voided && <p className="text-xs text-foreground-muted">{s.voided} voided, not in the amount</p>}
          </Card>
          <Card className="space-y-1.5 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-foreground-muted">Waiting approval</p>
            {busy ? skeleton : <MoneyRows rows={(s?.pending ?? []).map((g) => ({ currency: g.currency, count: g.count, minor: g.totalMinor }))} unit={["voucher", "vouchers"]} />}
            {!!s?.pending.length && <button type="button" className="text-xs text-primary hover:underline" onClick={() => setStatus("pending")}>Show them</button>}
          </Card>
          <Card className="space-y-1.5 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-foreground-muted">Still owed to customers</p>
            {busy ? skeleton : <MoneyRows rows={(s?.due ?? []).map((g) => ({ currency: g.currency, count: g.count, minor: g.leftMinor }))} unit={["invoice", "invoices"]} />}
          </Card>
          <Card className="space-y-1.5 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-foreground-muted">Cancellation fees kept</p>
            {busy ? skeleton : <MoneyRows rows={(s?.feesKept ?? []).map((g) => ({ currency: g.currency, count: g.count, minor: g.feeMinor }))} unit={["invoice", "invoices"]} />}
            <Link href="/reports" className="text-xs text-primary hover:underline">In the Profit &amp; Loss as income</Link>
          </Card>
        </div>
      )}

      <DataTable
        columns={columns}
        data={data?.data}
        getRowId={(v) => v.id}
        rowHref={(v) => `/invoices/${v.invoiceId}`}
        total={data?.meta.total ?? 0}
        page={t.page}
        pageSize={t.pageSize}
        sort={t.sort}
        onPageChange={t.setPage}
        onPageSizeChange={t.setPageSize}
        onSortChange={t.handleSort}
        onRowClick={(v) => router.push(`/invoices/${v.invoiceId}`)}
        isLoading={isLoading} isFetching={isPlaceholderData}
        emptyMessage={isError ? "Customer refunds could not be loaded — the finance server may still be updating." : "No refunds yet. Cancel a paid enrolment on its invoice, then raise the refund there."}
        detailTitle={(v) => v.voucherNumber}
      />
    </div>
  );
}
