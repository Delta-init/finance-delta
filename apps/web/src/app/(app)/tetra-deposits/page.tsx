"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Coins, Info, Search, Trash2, X } from "lucide-react";
import type { TetraDeposit, TetraDepositListStatus } from "@delta/shared";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DataTable, type Column } from "@/components/ui/data-table";
import { MoneyDisplay } from "@/components/ui/money";
import { ExportButton } from "@/components/ui/export-button";
import type { ExportColumn } from "@/lib/export";
import { useTableQuery } from "@/lib/use-table-query";
import { countFilters, useUrlParam } from "@/lib/url-state";
import { FilterToggle } from "@/components/ui/filter-toggle";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { useTetraDepositList } from "@/features/tetra-deposits/api";
import { TetraDepositDetailsDialog } from "@/features/tetra-deposits/details-dialog";
import { DeleteTetraDepositDialog, canDelete } from "@/features/tetra-deposits/delete-dialog";
import { TetraTypeTag, mt5BonusOf, paidBy, receiptsOf, typedApproved, typedPaid } from "@/features/tetra-deposits/review-dialog";
import { STATUS_LABELS, TetraDepositStatusBadge, deliveryText, formatWhen } from "@/features/tetra-deposits/status";

/**
 * Every deposit request CS Portal has sent for approval — waiting,
 * approved, rejected — for the accounts team to look back through, search and
 * export. Deciding is done on the Approvals page; this is the record.
 *
 * Behind the permission that decides them, so the accountants, administrators
 * and super admins see it, and nobody else.
 */

const TABS: { status: TetraDepositListStatus; label: string }[] = [
  { status: "all", label: "All" },
  { status: "pending", label: "Pending" },
  { status: "approved", label: "Approved" },
  { status: "rejected", label: "Rejected" },
  { status: "closed", label: "Closed" },
  // Taken off the list by hand (2026-10-28) — shown when there are some.
  { status: "deleted", label: "Deleted" },
];

const LEVELS: Record<string, string> = { LEVEL_1: "Level 1", LEVEL_2: "Level 2" };

const approvedAmount = (d: TetraDeposit) => {
  const status = d.status === "deleted" ? d.deleted?.previousStatus : d.status;
  return status === "approved" || (status === "closed" && d.decision?.transactionId) ? d.decision?.approvedAmountMinor : undefined;
};
/** How it was paid: the method an accountant set on approving it, else every payment's ("CARD PAYMENT + Cash deposit"). */
const methodOf = (d: TetraDeposit) =>
  d.decision?.paymentMethod && d.decision.paymentMethod !== d.paymentMethod ? d.decision.paymentMethod : paidBy(d);

const EXPORT_COLUMNS: ExportColumn<TetraDeposit>[] = [
  { header: "Requested", value: (d) => formatWhen(d.requestedAt) },
  { header: "Type", value: (d) => (d.type === "BONUS" ? "Bonus" : d.type === "COURSE_UPGRADE" ? "Course payment" : d.type === "ENROLMENT_PAYMENT" ? "Balance payment" : "Deposit") },
  { header: "Student", value: (d) => d.student.name },
  { header: "Student code", value: (d) => d.student.code },
  { header: "Student email", value: (d) => d.student.email },
  { header: "Level at request", value: (d) => LEVELS[d.student.level] ?? d.student.level },
  { header: "Team", value: (d) => d.team },
  { header: "Raised by", value: (d) => d.requestedBy },
  { header: "Mentor", value: (d) => d.initiatingMentor },
  { header: "Primary mentor", value: (d) => d.primaryMentor },
  { header: "Payment method", value: (d) => methodOf(d) },
  { header: "MT5 login", value: (d) => d.decision?.mt5Login || d.mt5Login },
  // As the CS typed them — AED for most — never converted (2026-10-29).
  { header: "Currency", value: (d) => typedPaid(d).currency },
  { header: "Paid / requested amount", value: (d) => typedPaid(d).minor / 100 },
  { header: "MT5 bonus (USD)", value: (d) => mt5BonusOf(d) ?? "" },
  { header: "Approved amount", value: (d) => { const a = approvedAmount(d); return a === undefined ? "" : typedApproved(d, a).minor / 100; } },
  { header: "Approved currency", value: (d) => { const a = approvedAmount(d); return a === undefined ? "" : typedApproved(d, a).currency; } },
  { header: "Transaction ID", value: (d) => d.decision?.transactionId ?? "" },
  { header: "Status", value: (d) => STATUS_LABELS[d.status] ?? d.status },
  { header: "Decided by", value: (d) => d.decision?.decidedByName ?? "" },
  { header: "Decided", value: (d) => formatWhen(d.decision?.decidedAt) },
  { header: "Reason / note", value: (d) => d.decision?.reason || d.decision?.note || "" },
  { header: "CS Portal", value: (d) => deliveryText(d) },
  { header: "Proof of payment", value: (d) => receiptsOf(d).join(" ") },
  { header: "CS Portal id", value: (d) => d.externalId },
];

/** The picked days as instants in the viewer's own timezone: the start of the first, and of the day after the last. */
const startOf = (day: string) => new Date(`${day}T00:00:00`).toISOString();
const dayAfter = (day: string) => {
  const next = new Date(`${day}T00:00:00`);
  next.setDate(next.getDate() + 1);
  return next.toISOString();
};

/** The invoice a request made or paid (a course payment's, an upgrade's, or the one a balance payment paid) — none while it is undecided. */
const invoiceOf = (d: TetraDeposit): string => d.courseInvoice?.invoiceId || d.enrolmentPayment?.invoiceId || "";

export default function TetraDepositsPage() {
  const { can, ready } = useCan();
  // Read by whoever decides them and whoever deletes them (a Manager, 2026-11-12); Delete only for the second.
  const allowed = can("tetra_deposit:approve") || can("tetra_deposit:delete");
  const mayDelete = can("tetra_deposit:delete");
  const t = useTableQuery({ initialSort: { key: "requestedAt", dir: "desc" }, initialPageSize: 25 });
  // In the address bar (2026-10-22): the tab, and the dates folded away until Filters is pressed.
  const [status, setStatus] = useUrlParam<TetraDepositListStatus>("status", "all", { allowed: TABS.map((tab) => tab.status) });
  const [dateFrom, setDateFrom] = useUrlParam("from", "");
  const [dateTo, setDateTo] = useUrlParam("to", "");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const router = useRouter();
  const [deleting, setDeleting] = useState<TetraDeposit | null>(null);

  const filters = {
    status,
    from: dateFrom ? startOf(dateFrom) : undefined,
    to: dateTo ? dayAfter(dateTo) : undefined,
  };
  const { data, isLoading, isPlaceholderData } = useTetraDepositList({ ...t.baseParams, ...filters }, allowed);
  const counts = data?.meta.counts;
  const hasFilters = !!(dateFrom || dateTo || t.q);

  if (!ready) return null;
  if (!allowed) {
    return <div className="p-6 text-sm text-foreground-muted">CS Portal deposits are for the accounts team.</div>;
  }

  const columns: Column<TetraDeposit>[] = [
    {
      key: "requestedAt",
      header: "Requested",
      sortable: true,
      cell: (d) => <span className="whitespace-nowrap text-sm">{formatWhen(d.requestedAt)}</span>,
    },
    {
      key: "student",
      header: "Student",
      sortable: true,
      cell: (d) => (
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 truncate font-medium">{d.student.name}<TetraTypeTag deposit={d} /></p>
          <p className="truncate text-xs text-foreground-muted">{[d.student.code, d.team, d.coursePayment?.product].filter(Boolean).join(" · ")}</p>
        </div>
      ),
    },
    {
      key: "payment",
      header: "Payment",
      cell: (d) => (
        <div className="min-w-0 text-sm">
          <p className="truncate">{methodOf(d) || "—"}</p>
          {(d.decision?.mt5Login || d.mt5Login) && <p className="truncate text-xs text-foreground-muted">MT5 {d.decision?.mt5Login || d.mt5Login}</p>}
        </div>
      ),
    },
    {
      key: "raisedBy",
      header: "Raised by",
      cell: (d) => <span className="text-sm">{d.requestedBy || d.initiatingMentor || "—"}</span>,
    },
    {
      key: "amount",
      header: "Paid",
      sortable: true,
      align: "right",
      // A bonus's amount is the payment the student made; its MT5 bonus is credited in CS Portal (2026-10-15).
      // As the CS typed it — AED for most — never converted (2026-10-29).
      cell: (d) => { const p = typedPaid(d); return <MoneyDisplay minor={p.minor} currency={p.currency} />; },
    },
    {
      key: "mt5Bonus",
      header: "MT5 bonus",
      align: "right",
      cell: (d) => {
        const b = mt5BonusOf(d);
        return b === null ? <span className="text-foreground-muted">—</span> : <MoneyDisplay minor={Math.round(b * 100)} currency="USD" className="text-amber-800" />;
      },
    },
    {
      key: "approvedAmount",
      header: "Approved",
      align: "right",
      cell: (d) => {
        const a = approvedAmount(d);
        if (a === undefined) return <span className="text-foreground-muted">—</span>;
        const t = typedApproved(d, a);
        return (
          <div>
            <MoneyDisplay minor={t.minor} currency={t.currency} className="font-medium" />
            {t.changed && <p className="text-[11px] text-warning">changed at approval</p>}
          </div>
        );
      },
    },
    {
      key: "transactionId",
      header: "Transaction ID",
      cell: (d) => <span className="font-mono text-xs">{d.decision?.transactionId || "—"}</span>,
    },
    {
      key: "status",
      header: "Status",
      sortable: true,
      cell: (d) => {
        const note = d.status === "pending" ? "" : deliveryText(d);
        return (
          <div className="min-w-0">
            <TetraDepositStatusBadge status={d.status} sentBack={d.decision?.sentBack} />
            {note && note !== "In CS Portal" && (
              <p className={cn("mt-1 max-w-[220px] truncate text-xs", d.delivery?.state === "failed" ? "text-danger" : "text-foreground-muted")} title={note}>
                {note}
              </p>
            )}
          </div>
        );
      },
    },
    {
      key: "decidedAt",
      header: "Decided",
      sortable: true,
      cell: (d) =>
        d.decision ? (
          <div className="min-w-0 text-sm">
            <p className="truncate">{d.decision.decidedByName}</p>
            <p className="whitespace-nowrap text-xs text-foreground-muted">{formatWhen(d.decision.decidedAt)}</p>
          </div>
        ) : (
          <span className="text-foreground-muted">—</span>
        ),
    },
    {
      key: "actions",
      header: "",
      align: "right",
      // Delete (2026-10-28): not one still on its way to CS Portal. A pending deposit or bonus too (2026-11-12) — CS Portal deletes it.
      cell: (d) => (
        <div className="flex items-center justify-end gap-1">
          {/* A row with an invoice opens it (2026-12-11); its details stay a click away here. */}
          {invoiceOf(d) && (
            <Button type="button" size="icon" variant="ghost" className="h-8 w-8 text-foreground-muted" aria-label={`${d.student.name}'s request details`} title="Details here, without opening the invoice"
              onClick={(e) => { e.stopPropagation(); setOpenId(d.id); }}>
              <Info className="h-4 w-4" />
            </Button>
          )}
          {mayDelete && canDelete(d) && (
            <Button type="button" size="icon" variant="ghost" className="h-8 w-8 text-foreground-muted hover:text-danger" aria-label={`Delete ${d.student.name}'s`}
              onClick={(e) => { e.stopPropagation(); setDeleting(d); }}>
              <Trash2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      ),
    },
  ];

  // Closed ones are rare — gone from CS Portal, or decided there — so
  // their tab appears only when there are some to show.
  const tabs = TABS.filter((tab) => !["closed", "deleted"].includes(tab.status) || (counts?.[tab.status] ?? 0) > 0 || status === tab.status);

  return (
    <div className="space-y-4 p-4 md:p-6">
      <PageHeader
        icon={Coins}
        title="CS Portal deposits"
        description="Every deposit and bonus request CS Portal sent for approval — pending, approved and rejected. They are decided on the Approvals page."
        action={
          <div className="flex items-center gap-2">
            <FilterToggle open={filtersOpen} onToggle={() => setFiltersOpen((o) => !o)} count={countFilters(dateFrom, dateTo)} />
            <ExportButton
              resource="tetra-deposits/list"
              params={{ ...t.baseParams, ...filters }}
              columns={EXPORT_COLUMNS}
              filename="tetra-commission-deposits"
              title="CS Portal deposits"
              formats={["csv", "excel", "pdf"]}
              size="md"
            />
          </div>
        }
      />

      <div role="tablist" aria-label="Status" className="flex w-full flex-wrap gap-1 rounded-lg border border-border bg-surface p-1 sm:w-fit">
        {tabs.map((tab) => {
          const active = status === tab.status;
          const n = counts?.[tab.status];
          return (
            <button
              key={tab.status}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setStatus(tab.status)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                active ? "bg-primary text-primary-foreground shadow-xs" : "text-foreground-muted hover:bg-surface-muted hover:text-foreground",
              )}
            >
              {tab.label}
              {n !== undefined && (
                <span className={cn("rounded-full px-1.5 text-xs", active ? "bg-white/20" : "bg-surface-muted")}>{n}</span>
              )}
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-3">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-subtle" />
          <Input
            value={t.q}
            onChange={(e) => t.setQ(e.target.value)}
            placeholder="Search student, code, transaction ID, MT5, mentor…"
            className="pl-8"
          />
        </div>
        {filtersOpen && (<>
        <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="w-[150px]" aria-label="Requested from" />
        <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="w-[150px]" aria-label="Requested to" />
        </>)}
        {hasFilters && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDateFrom("");
              setDateTo("");
              t.setQ("");
            }}
          >
            <X className="h-4 w-4" /> Clear
          </Button>
        )}
      </div>

      <DataTable
        columns={columns}
        data={data?.data}
        getRowId={(d) => d.id}
        total={data?.meta.total ?? 0}
        page={t.page}
        pageSize={t.pageSize}
        sort={t.sort}
        onPageChange={t.setPage}
        onPageSizeChange={t.setPageSize}
        onSortChange={t.handleSort}
        // One that made or paid an invoice opens it, its details on the page (the user, 2026-12-11); the rest the pop-up.
        onRowClick={(d) => { const inv = invoiceOf(d); if (inv) router.push(`/invoices/${inv}?request=${d.id}`); else setOpenId(d.id); }}
        isLoading={isLoading} isFetching={isPlaceholderData}
        emptyMessage={hasFilters ? "No deposits match these filters." : "No deposits here yet."}
      />

      <TetraDepositDetailsDialog id={openId} onClose={() => setOpenId(null)} />
      <DeleteTetraDepositDialog deposit={deleting} onClose={() => setDeleting(null)} />
    </div>
  );
}
