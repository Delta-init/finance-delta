"use client";

import { useState } from "react";
import Link from "next/link";
import { CircleHelp, FileText, Loader2, Paperclip, Plus, Search, Undo2 } from "lucide-react";
import {
  UNIDENTIFIED_AGE_BANDS, UNIDENTIFIED_RECEIPT_STATUS_LABELS, formatMoney,
  type UnidentifiedReceipt, type UnidentifiedReceiptStatus, type User,
} from "@delta/shared";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { DataTable, type Column } from "@/components/ui/data-table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DateField } from "@/components/ui/date-field";
import { MoneyDisplay } from "@/components/ui/money";
import { SearchPicker } from "@/components/ui/search-picker";
import { FilterToggle } from "@/components/ui/filter-toggle";
import { DateRangeQuick, useUrlDateRange } from "@/components/ui/date-range-quick";
import { ExportButton } from "@/components/ui/export-button";
import type { ExportColumn } from "@/lib/export";
import { useTableQuery } from "@/lib/use-table-query";
import { countFilters, useUrlParam } from "@/lib/url-state";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { useBankAccounts } from "@/features/banking/api";
import { useAllDepartments } from "@/features/departments/api";
import { CustomerPicker } from "@/features/customers/CustomerPicker";
import {
  uploadReceiptDocument, useAllocateUnidentifiedReceipt, useCreateUnidentifiedReceipt, useReceiptCandidates, useReturnUnidentifiedReceipt,
  useUnallocateUnidentifiedReceipt, useUnidentifiedReceipt, useUnidentifiedReceiptSummary, useUnidentifiedReceipts, useUnmatchedMoneyIn,
  useUpdateUnidentifiedReceipt, useVoidUnidentifiedReceipt,
} from "@/features/unidentified-receipts/api";

/**
 * Unidentified receipts (the user, 2026-12-12): money in a bank account or PSP before anybody said whose it is — held as
 * a liability (no revenue, VAT or commission) until it is allocated to the payments Sales or CS send, sent back, or
 * held for a customer as an advance. The list, its cards and its export follow the same filters.
 */
const TONE: Record<UnidentifiedReceiptStatus, "warning" | "primary" | "success" | "neutral" | "danger"> = {
  open: "warning", part_allocated: "primary", allocated: "success", returned: "neutral", voided: "neutral",
};
const pending = (r: UnidentifiedReceipt) => r.status === "open" || r.status === "part_allocated";
const fail = (e: unknown, what: string) => toast.error(e instanceof ApiError ? e.message : what);

const EXPORT_COLUMNS: ExportColumn<UnidentifiedReceipt>[] = [
  { header: "Receipt #", value: (r) => r.receiptNumber },
  { header: "Received on", value: (r) => r.receivedOn },
  { header: "Bank / PSP", value: (r) => r.accountName },
  { header: "Bank reference", value: (r) => r.reference },
  { header: "PSP reference", value: (r) => r.pspReference },
  { header: "Description", value: (r) => r.description },
  { header: "Currency", value: (r) => r.currency },
  { header: "Amount", value: (r) => r.amountMinor / 100 },
  { header: "Allocated", value: (r) => r.allocatedMinor / 100 },
  { header: "Still open", value: (r) => r.leftMinor / 100 },
  { header: "Days pending", value: (r) => r.pendingDays },
  { header: "Department", value: (r) => r.department?.name ?? "" },
  { header: "Person", value: (r) => r.assignedTo?.name ?? "" },
  { header: "Held for customer", value: (r) => r.customer?.name ?? "" },
  { header: "Status", value: (r) => UNIDENTIFIED_RECEIPT_STATUS_LABELS[r.status] },
  { header: "Allocated to", value: (r) => r.allocations.filter((a) => !a.reversed).map((a) => `${a.invoiceNumber} (${formatMoney(a.amountMinor, r.currency)})`).join(", ") },
  { header: "Documents", value: (r) => r.attachments.length },
  { header: "Reconciled", value: (r) => (r.bankLine?.reconciled ? r.bankLine.statementDate ?? "yes" : "") },
  { header: "Notes", value: (r) => r.notes },
];

export default function UnidentifiedReceiptsPage() {
  const t = useTableQuery({ initialSort: { key: "date", dir: "desc" }, initialPageSize: 25 });
  const received = useUrlDateRange({ fromKey: "from", toKey: "to" });
  const [status, setStatus] = useUrlParam("status", "pending");
  const [age, setAge] = useUrlParam("age", "");
  const [bankAccountId, setBankAccountId] = useUrlParam("bank", "all");
  const [departmentId, setDepartmentId] = useUrlParam("department", "all");
  const [openId, setOpenId] = useUrlParam("open", "");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [making, setMaking] = useState(false);
  const canWrite = useCan().can("banking:reconcile");
  const { data: accountList } = useBankAccounts({ pageSize: 100, sort: "name", dir: "asc" });
  const { data: departments } = useAllDepartments();

  const listParams = {
    ...t.baseParams,
    status: status === "all" ? undefined : status,
    age: age || undefined,
    bankAccountId: bankAccountId === "all" ? undefined : bankAccountId,
    departmentId: departmentId === "all" ? undefined : departmentId,
    dateFrom: received.from || undefined,
    dateTo: received.to || undefined,
  };
  const { data, isLoading, isPlaceholderData, isError } = useUnidentifiedReceipts(listParams);
  const summary = useUnidentifiedReceiptSummary(listParams);
  const filterCount = countFilters(status === "pending" ? "" : status, bankAccountId, departmentId);

  const columns: Column<UnidentifiedReceipt>[] = [
    { key: "number", header: "Receipt #", sortable: true, cell: (r) => <span className="font-medium text-primary">{r.receiptNumber}</span> },
    { key: "date", header: "Received", sortable: true, cell: (r) => <span className="whitespace-nowrap text-foreground-muted">{r.receivedOn}</span> },
    {
      key: "reference", header: "Bank / PSP reference",
      cell: (r) => (
        <span className="block max-w-64">
          <span className="block truncate">{r.reference || r.pspReference || "—"}</span>
          <span className="block truncate text-xs text-foreground-muted">{[r.accountName, r.pspReference && r.reference ? `PSP ${r.pspReference}` : "", r.description].filter(Boolean).join(" · ")}</span>
        </span>
      ),
    },
    { key: "age", header: "Days pending", sortable: true, align: "right", cell: (r) => <span className={cn("tabular-nums", pending(r) && r.pendingDays > 15 && "font-medium text-danger", pending(r) && r.pendingDays > 7 && r.pendingDays <= 15 && "text-warning")}>{pending(r) ? r.pendingDays : "—"}</span> },
    { key: "department", header: "Department", cell: (r) => <span className="text-foreground-muted">{r.department?.name ?? "—"}</span> },
    {
      key: "person", header: "Person",
      cell: (r) => (
        <span className="text-foreground-muted">
          {r.assignedTo?.name ?? "—"}
          {r.customer && <span className="block text-xs">for {r.customer.name}</span>}
        </span>
      ),
    },
    {
      key: "status", header: "Status",
      cell: (r) => (
        <div className="flex flex-col gap-0.5">
          <Badge tone={TONE[r.status]} className="w-fit">{UNIDENTIFIED_RECEIPT_STATUS_LABELS[r.status]}</Badge>
          {r.allocations.some((a) => !a.reversed) && <span className="max-w-40 truncate text-xs text-foreground-muted">{r.allocations.filter((a) => !a.reversed).map((a) => a.invoiceNumber).join(", ")}</span>}
        </div>
      ),
    },
    { key: "docs", header: "Docs", align: "center", cell: (r) => (r.attachments.length ? <span className="inline-flex items-center gap-1 text-foreground-muted"><Paperclip className="h-3.5 w-3.5" />{r.attachments.length}</span> : <span className="text-foreground-subtle">—</span>) },
    {
      key: "amount", header: "Amount", align: "right", sortable: true,
      cell: (r) => (
        <div className="text-right">
          <MoneyDisplay minor={r.amountMinor} currency={r.currency} className={cn("font-medium", r.status === "voided" && "text-foreground-muted line-through")} />
          {r.status === "part_allocated" && <span className="block text-xs text-warning"><MoneyDisplay minor={r.leftMinor} currency={r.currency} /> open</span>}
        </div>
      ),
    },
  ];

  const s = summary.data;
  return (
    <div className="space-y-4 p-6">
      <PageHeader
        icon={CircleHelp}
        title="Unidentified receipts"
        description="Money in before anybody said whose it is — held as a liability until it is allocated to a payment, sent back or held for a customer."
        action={
          <div className="flex items-center gap-2">
            <FilterToggle open={filtersOpen} onToggle={() => setFiltersOpen((o) => !o)} count={filterCount} />
            <ExportButton resource="unidentified-receipts" params={listParams} columns={EXPORT_COLUMNS} filename="unidentified-receipts" title="Unidentified receipts" size="md" />
            {canWrite && <Button onClick={() => setMaking(true)}><Plus className="h-4 w-4" /> New receipt</Button>}
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-3">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-subtle" />
          <Input value={t.q} onChange={(e) => t.setQ(e.target.value)} placeholder="Search receipt, reference, PSP reference, customer or invoice…" className="pl-8" />
        </div>
        <DateRangeQuick value={received} />
        {filtersOpen && (<>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-[170px]" aria-label="Status"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="pending">Still open</SelectItem>
              <SelectItem value="all">Every status</SelectItem>
              {Object.entries(UNIDENTIFIED_RECEIPT_STATUS_LABELS).map(([k, label]) => <SelectItem key={k} value={k}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={bankAccountId} onValueChange={setBankAccountId}>
            <SelectTrigger className="w-[190px]" aria-label="Bank account"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All banks & PSPs</SelectItem>
              {(accountList?.data ?? []).map((a) => <SelectItem key={a.id} value={a.id}>{a.accountName}{a.isActive ? "" : " (closed)"}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={departmentId} onValueChange={setDepartmentId}>
            <SelectTrigger className="w-[180px]" aria-label="Department"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All departments</SelectItem>
              {(departments ?? []).map((d) => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </>)}
        {age && (
          <Button variant="ghost" size="sm" onClick={() => setAge("")}>
            {UNIDENTIFIED_AGE_BANDS.find((b) => b.key === age)?.label ?? age} ✕
          </Button>
        )}
      </div>

      {/* What is still open, per currency, and how old — a band picks those receipts. */}
      {!summary.isError && (
        <div className={cn("grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]", summary.isPlaceholderData && "opacity-60")} aria-busy={summary.isPlaceholderData}>
          <Card className="space-y-1.5 p-4">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-foreground-muted">Still unidentified{summary.isPlaceholderData && <Loader2 className="h-3 w-3 animate-spin" aria-label="Loading" />}</p>
            {summary.isLoading && !s ? <div className="h-6 w-28 animate-pulse rounded bg-surface-muted" />
              : !s?.byCurrency.length ? <p className="text-lg font-semibold text-foreground-subtle">Nothing open</p>
              : s.byCurrency.map((g) => (
                <div key={g.currency} className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <MoneyDisplay minor={g.leftMinor} currency={g.currency} className="whitespace-nowrap text-lg font-semibold tabular-nums" />
                  <span className="shrink-0 text-xs text-foreground-muted">{g.count} {g.count === 1 ? "receipt" : "receipts"}</span>
                </div>
              ))}
            <p className="text-xs text-foreground-muted">a current liability — no revenue, VAT or commission yet</p>
          </Card>
          <Card className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-4">
            {UNIDENTIFIED_AGE_BANDS.map((b, i) => {
              const rows = (s?.byCurrency ?? []).map((g) => ({ currency: g.currency, band: g.bands.find((x) => x.key === b.key) })).filter((x) => x.band?.count);
              return (
                <button key={b.key} type="button" onClick={() => { setAge(age === b.key ? "" : b.key); setStatus("pending"); }}
                  className={cn("space-y-1 rounded-md border p-2 text-left transition-colors hover:bg-surface-muted", age === b.key ? "border-primary" : "border-transparent")}>
                  <p className={cn("text-xs font-medium uppercase tracking-wide", i === 3 ? "text-danger" : i === 2 ? "text-warning" : "text-foreground-muted")}>{b.label}</p>
                  {!rows.length ? <p className="text-sm text-foreground-subtle">—</p> : rows.map((x) => (
                    <div key={x.currency}>
                      <MoneyDisplay minor={x.band!.leftMinor} currency={x.currency} className="text-sm font-semibold tabular-nums" />
                      <span className="block text-xs text-foreground-muted">{x.band!.count} {x.band!.count === 1 ? "receipt" : "receipts"}</span>
                    </div>
                  ))}
                </button>
              );
            })}
          </Card>
        </div>
      )}

      <DataTable
        columns={columns}
        data={data?.data}
        getRowId={(r) => r.id}
        total={data?.meta.total ?? 0}
        page={t.page}
        pageSize={t.pageSize}
        sort={t.sort}
        onPageChange={t.setPage}
        onPageSizeChange={t.setPageSize}
        onSortChange={t.handleSort}
        onRowClick={(r) => setOpenId(r.id)}
        isLoading={isLoading} isFetching={isPlaceholderData}
        emptyMessage={isError ? "Unidentified receipts could not be loaded — the finance server may still be updating." : status === "pending" ? "Nothing is waiting to be identified." : "No unidentified receipts match."}
      />

      {openId && <ReceiptDialog id={openId} canWrite={canWrite} onClose={() => setOpenId("")} />}
      <NewReceiptDialog open={making} onClose={() => setMaking(false)} onMade={(id) => { setMaking(false); setOpenId(id); }} />
    </div>
  );
}

// ── One receipt ─────────────────────────────────────────────────────────────────────────────────────────────────

function ReceiptDialog({ id, canWrite, onClose }: { id: string; canWrite: boolean; onClose: () => void }) {
  const { data: r, isLoading } = useUnidentifiedReceipt(id);
  const canAllocate = useCan().can("invoice:write") && canWrite;
  const [returning, setReturning] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [takingBack, setTakingBack] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        {isLoading || !r ? <div className="flex h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin" /></div> : (<>
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              {r.receiptNumber} <Badge tone={TONE[r.status]}>{UNIDENTIFIED_RECEIPT_STATUS_LABELS[r.status]}</Badge>
            </DialogTitle>
            <DialogDescription>
              <MoneyDisplay minor={r.amountMinor} currency={r.currency} /> into {r.accountName} on {r.receivedOn}
              {pending(r) ? ` · ${r.pendingDays} day${r.pendingDays === 1 ? "" : "s"} pending` : ""}
              {r.bankLine?.reconciled ? ` · reconciled${r.bankLine.statementDate ? ` ${r.bankLine.statementDate}` : ""}` : ""}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 rounded-md border border-border p-3 text-sm sm:grid-cols-3">
            <div><p className="text-xs text-foreground-muted">Bank reference</p><p className="break-words">{r.reference || "—"}</p></div>
            <div><p className="text-xs text-foreground-muted">Description</p><p className="break-words">{r.description || "—"}</p></div>
            <div>
              <p className="text-xs text-foreground-muted">Allocated / still open</p>
              <p><MoneyDisplay minor={r.allocatedMinor} currency={r.currency} /> / <MoneyDisplay minor={r.leftMinor} currency={r.currency} className={cn(r.leftMinor > 0 && pending(r) && "font-semibold text-warning")} /></p>
            </div>
          </div>

          {r.returned && <p className="rounded-md bg-surface-muted p-3 text-sm">Sent back on {r.returned.on}{r.returned.reference ? ` (${r.returned.reference})` : ""} by {r.returned.byName} — {r.returned.reason}</p>}
          {r.voided && <p className="rounded-md bg-surface-muted p-3 text-sm">Voided by {r.voided.byName} — {r.voided.reason}</p>}

          {r.status !== "voided" && <AssignSection r={r} canWrite={canWrite} />}

          {r.allocations.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-sm font-semibold">Allocated to</h3>
              <div className="divide-y divide-border rounded-md border border-border">
                {r.allocations.map((a) => (
                  <div key={a.id} className={cn("flex flex-wrap items-center justify-between gap-2 p-2.5 text-sm", a.reversed && "text-foreground-muted")}>
                    <div className="min-w-0">
                      <Link href={`/invoices/${a.invoiceId}`} className={cn("font-medium text-primary hover:underline", a.reversed && "line-through")}>{a.invoiceNumber}</Link>
                      <span className="text-foreground-muted"> · {a.customerName}</span>
                      <span className="block text-xs text-foreground-muted">
                        {a.reversed ? `taken back by ${a.reversed.byName} — ${a.reversed.reason}` : `by ${a.allocatedByName}${a.allocatedAt ? ` on ${a.allocatedAt.slice(0, 10)}` : ""}`}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <MoneyDisplay minor={a.amountMinor} currency={r.currency} className={cn("font-medium", a.reversed && "line-through")} />
                      {!a.reversed && canAllocate && r.status !== "returned" && (
                        <Button size="sm" variant="ghost" onClick={() => setTakingBack(a.id)}><Undo2 className="h-3.5 w-3.5" /> Take back</Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {pending(r) && canAllocate && <AllocateSection r={r} />}

          {canWrite && pending(r) && (
            <DialogFooter className="gap-2 sm:justify-between">
              <Button variant="ghost" className="text-danger" disabled={r.allocations.some((a) => !a.reversed)} title={r.allocations.some((a) => !a.reversed) ? "Take its allocations back first" : undefined} onClick={() => setVoiding(true)}>Void</Button>
              <Button variant="secondary" onClick={() => setReturning(true)}>Returned to sender…</Button>
            </DialogFooter>
          )}
          <ReturnDialog r={r} open={returning} onClose={() => setReturning(false)} />
          <ReasonDialog
            open={voiding} onClose={() => setVoiding(false)} title={`Void ${r.receiptNumber}?`}
            description={r.bankLine ? "A line this receipt made in the account goes; a line it took on stays, matched to nothing." : "It is closed."}
            placeholder="Typed by mistake, it was the owner's own money…" confirm="Void" id={r.id} kind="void"
          />
          <ReasonDialog
            open={!!takingBack} onClose={() => setTakingBack(null)} title="Take this allocation back?"
            description="The payment gets a line of its own in its account again, and this receipt has the money open again."
            placeholder="Wrong student, the payment was a different transfer…" confirm="Take back" id={r.id} kind="unallocate" allocationId={takingBack ?? undefined}
          />
        </>)}
      </DialogContent>
    </Dialog>
  );
}

function AssignSection({ r, canWrite }: { r: UnidentifiedReceipt; canWrite: boolean }) {
  const { data: departments } = useAllDepartments();
  const update = useUpdateUnidentifiedReceipt();
  const [notes, setNotes] = useState(r.notes);
  const [psp, setPsp] = useState(r.pspReference);
  const [uploading, setUploading] = useState(false);
  const save = async (input: Parameters<typeof update.mutateAsync>[0]["input"], done = "Saved") => {
    try { await update.mutateAsync({ id: r.id, input }); toast.success(done); } catch (e) { fail(e, "Could not save it"); }
  };
  async function addFiles(files: FileList | null) {
    if (!files?.length) return;
    setUploading(true);
    try {
      const up = await Promise.all([...files].map(uploadReceiptDocument));
      await save({ attachments: [...r.attachments, ...up].map((a) => ({ name: a.name, url: a.url, key: a.key, size: a.size, mimeType: a.mimeType })) }, "Document added");
    } catch (e) { fail(e, "Could not upload it"); } finally { setUploading(false); }
  }
  const disabled = !canWrite || update.isPending;
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold">Who is finding out</h3>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <Label>Department</Label>
          <Select value={r.department?.id ?? "none"} disabled={disabled} onValueChange={(v) => void save({ departmentId: v === "none" ? null : v })}>
            <SelectTrigger aria-label="Department"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="none">No department</SelectItem>
              {(departments ?? []).map((d) => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label>Person</Label>
          <SearchPicker<User>
            value={r.assignedTo?.id ?? ""} selectedLabel={r.assignedTo?.name} disabled={disabled}
            onChange={(uid) => void save({ assignedToId: uid })} clearLabel="Nobody" onClear={() => void save({ assignedToId: null })}
            path="users" queryKey={["users", "picker"]} toRow={(u) => ({ id: u.id, label: u.name, detail: u.email, item: u })}
            placeholder="Assign somebody…" searchPlaceholder="Search name or email…" noun="person"
          />
        </div>
        <div className="space-y-1">
          <Label>Held for customer (advance)</Label>
          {canWrite
            ? <div className="flex gap-1"><div className="min-w-0 flex-1"><CustomerPicker value={r.customer?.id ?? ""} onChange={(cid) => void save({ customerId: cid }, "Held for that customer")} placeholder="Not known yet" /></div>
              {r.customer && <Button size="sm" variant="ghost" onClick={() => void save({ customerId: null })} aria-label="Clear customer">✕</Button>}</div>
            : <p className="text-sm">{r.customer?.name ?? "—"}</p>}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="space-y-1">
          <Label htmlFor="ur-psp">PSP reference</Label>
          <Input id="ur-psp" value={psp} disabled={disabled} maxLength={200} onChange={(e) => setPsp(e.target.value)} onBlur={() => psp !== r.pspReference && void save({ pspReference: psp })} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ur-notes">Notes</Label>
          <Textarea id="ur-notes" rows={2} value={notes} disabled={disabled} maxLength={2000} placeholder="Asked Sales in the group, waiting for CS…" onChange={(e) => setNotes(e.target.value)} onBlur={() => notes !== r.notes && void save({ notes })} />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {r.attachments.map((a, i) => (
          <span key={a.key ?? a.url ?? i} className="inline-flex items-center gap-1 rounded border border-border px-2 py-1">
            <a href={a.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline"><FileText className="h-3.5 w-3.5" />{a.name}</a>
            {canWrite && <button type="button" className="text-foreground-subtle hover:text-danger" aria-label={`Remove ${a.name}`} onClick={() => void save({ attachments: r.attachments.filter((_, j) => j !== i) }, "Document removed")}>✕</button>}
          </span>
        ))}
        {canWrite && (
          <label className={cn("inline-flex cursor-pointer items-center gap-1 rounded border border-dashed border-border px-2 py-1 text-foreground-muted hover:bg-surface-muted", uploading && "opacity-60")}>
            {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />} Add document
            <input type="file" multiple className="hidden" accept="image/*,.pdf,.heic" disabled={uploading} onChange={(e) => { void addFiles(e.target.files); e.target.value = ""; }} />
          </label>
        )}
      </div>
    </section>
  );
}

function AllocateSection({ r }: { r: UnidentifiedReceipt }) {
  const [q, setQ] = useState("");
  const { data: candidates, isFetching } = useReceiptCandidates(r.id, q.trim());
  const allocate = useAllocateUnidentifiedReceipt();
  async function take(invoiceId: string, paymentId: string, number: string) {
    try {
      await allocate.mutateAsync({ id: r.id, input: { invoiceId, paymentId } });
      toast.success(`Allocated to ${number} — the payment uses this receipt's line now`);
    } catch (e) { fail(e, "Could not allocate it"); }
  }
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Allocate to a payment</h3>
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-subtle" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Invoice, customer or reference…" className="pl-8" />
        </div>
      </div>
      <p className="text-xs text-foreground-muted">
        Payments recorded on invoices (approved enrolments, CS Portal and balance payments). The payment drops its own bank line and uses this receipt&rsquo;s,
        so the money is in the account once. Same amount, account and within 5 days comes first.
      </p>
      <div className={cn("max-h-72 divide-y divide-border overflow-y-auto rounded-md border border-border", isFetching && "opacity-70")}>
        {!candidates?.length ? <p className="p-3 text-sm text-foreground-muted">{isFetching ? "Looking…" : q ? "No payment matches." : "No payments within 30 days of it — search for one."}</p>
          : candidates.map((c) => (
            <div key={c.paymentId} className={cn("flex flex-wrap items-center justify-between gap-2 p-2.5 text-sm", c.strong && "bg-success/5")}>
              <div className="min-w-0">
                <span className="font-medium">{c.invoiceNumber}</span><span className="text-foreground-muted"> · {c.customerName}</span>
                {c.strong && <Badge tone="success" className="ml-2">Likely</Badge>}
                <span className="block text-xs text-foreground-muted">{[c.paidOn, c.method, c.reference, c.accountName].filter(Boolean).join(" · ")}{c.blocked ? ` — ${c.blocked}` : ""}</span>
              </div>
              <div className="flex items-center gap-2">
                <MoneyDisplay minor={c.amountMinor} currency={c.currency} className="font-medium" />
                <Button size="sm" variant={c.strong ? "primary" : "secondary"} disabled={!!c.blocked} loading={allocate.isPending && allocate.variables?.input.paymentId === c.paymentId}
                  onClick={() => void take(c.invoiceId, c.paymentId, c.invoiceNumber)}>Allocate</Button>
              </div>
            </div>
          ))}
      </div>
    </section>
  );
}

function ReasonDialog({ open, onClose, title, description, placeholder, confirm, id, kind, allocationId }: {
  open: boolean; onClose: () => void; title: string; description: string; placeholder: string; confirm: string;
  id: string; kind: "void" | "unallocate"; allocationId?: string;
}) {
  const [reason, setReason] = useState("");
  const voidIt = useVoidUnidentifiedReceipt();
  const unallocate = useUnallocateUnidentifiedReceipt();
  const busy = voidIt.isPending || unallocate.isPending;
  async function go() {
    try {
      if (kind === "void") await voidIt.mutateAsync({ id, reason: reason.trim() });
      else await unallocate.mutateAsync({ id, allocationId: allocationId!, reason: reason.trim() });
      toast.success(kind === "void" ? "Voided" : "Taken back — the payment has its own line again");
      setReason("");
      onClose();
    } catch (e) { fail(e, "Could not do it"); }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { onClose(); setReason(""); } }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
        <div className="space-y-1">
          <Label htmlFor="ur-reason">Reason</Label>
          <Textarea id="ur-reason" rows={3} value={reason} maxLength={500} placeholder={placeholder} onChange={(e) => setReason(e.target.value)} />
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant={kind === "void" ? "destructive" : "primary"} disabled={reason.trim().length < 3} loading={busy} onClick={() => void go()}>{confirm}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReturnDialog({ r, open, onClose }: { r: UnidentifiedReceipt; open: boolean; onClose: () => void }) {
  const [on, setOn] = useState(new Date().toISOString().slice(0, 10));
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState("");
  const send = useReturnUnidentifiedReceipt();
  async function go() {
    try {
      await send.mutateAsync({ id: r.id, input: { returnedOn: on, reference: reference.trim(), reason: reason.trim() } });
      toast.success(`${formatMoney(r.leftMinor, r.currency)} recorded as sent back`);
      onClose();
    } catch (e) { fail(e, "Could not record it"); }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Returned to sender</DialogTitle>
          <DialogDescription>
            What is still open — <MoneyDisplay minor={r.leftMinor} currency={r.currency} /> — leaves {r.accountName} on that day, and {r.receiptNumber} is closed.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="space-y-1"><Label>Sent back on</Label><DateField value={on} onChange={setOn} min={r.receivedOn} /></div>
          <div className="space-y-1"><Label htmlFor="ur-ret-ref">Bank reference</Label><Input id="ur-ret-ref" value={reference} maxLength={200} onChange={(e) => setReference(e.target.value)} /></div>
          <div className="space-y-1"><Label htmlFor="ur-ret-reason">Reason</Label><Textarea id="ur-ret-reason" rows={2} value={reason} maxLength={500} placeholder="Not ours — the bank reversed it, the sender asked for it back…" onChange={(e) => setReason(e.target.value)} /></div>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button disabled={reason.trim().length < 3 || !on} loading={send.isPending} onClick={() => void go()}>Record as sent back</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Making one ──────────────────────────────────────────────────────────────────────────────────────────────────

function NewReceiptDialog({ open, onClose, onMade }: { open: boolean; onClose: () => void; onMade: (id: string) => void }) {
  const [mode, setMode] = useState<"line" | "typed">("line");
  const [bank, setBank] = useState("");
  const [q, setQ] = useState("");
  const [on, setOn] = useState(new Date().toISOString().slice(0, 10));
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [description, setDescription] = useState("");
  const { data: accountList } = useBankAccounts({ pageSize: 100, sort: "name", dir: "asc" });
  const active = (accountList?.data ?? []).filter((a) => a.isActive);
  const { data: lines, isFetching } = useUnmatchedMoneyIn(bank, q.trim(), open && mode === "line");
  const create = useCreateUnidentifiedReceipt();
  async function make(input: Parameters<typeof create.mutateAsync>[0]) {
    try {
      const r = await create.mutateAsync(input);
      toast.success(`${r.receiptNumber} made — held as a liability until it is allocated`);
      onMade(r.id);
    } catch (e) { fail(e, "Could not make it"); }
  }
  const amountMinor = Math.round(Number(amount) * 100);
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New unidentified receipt</DialogTitle>
          <DialogDescription>Money in that nobody has named yet. Pick its line in the account, or type it when the account doesn&rsquo;t have it yet.</DialogDescription>
        </DialogHeader>
        <div className="flex gap-1 rounded-md bg-surface-muted p-1 text-sm">
          {(["line", "typed"] as const).map((m) => (
            <button key={m} type="button" onClick={() => setMode(m)} className={cn("flex-1 rounded px-3 py-1.5", mode === m ? "bg-surface font-medium shadow-sm" : "text-foreground-muted")}>
              {m === "line" ? "From a line in the account" : "Type it"}
            </button>
          ))}
        </div>
        {mode === "line" ? (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              <Select value={bank || "all"} onValueChange={(v) => setBank(v === "all" ? "" : v)}>
                <SelectTrigger className="w-[200px]" aria-label="Bank account"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All banks & PSPs</SelectItem>
                  {(accountList?.data ?? []).map((a) => <SelectItem key={a.id} value={a.id}>{a.accountName}</SelectItem>)}
                </SelectContent>
              </Select>
              <Input className="min-w-40 flex-1" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Description or reference…" />
            </div>
            <p className="text-xs text-foreground-muted">Money-in lines matched to nothing, newest first.</p>
            <div className={cn("max-h-80 divide-y divide-border overflow-y-auto rounded-md border border-border", isFetching && "opacity-70")}>
              {!lines?.length ? <p className="p-3 text-sm text-foreground-muted">{isFetching ? "Looking…" : "No unmatched money in."}</p> : lines.map((l) => (
                <div key={l.id} className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-sm">
                  <div className="min-w-0">
                    <span className="block truncate">{l.description || "—"}</span>
                    <span className="block text-xs text-foreground-muted">{[l.date, l.accountName, l.reference, l.reconciled ? "reconciled" : ""].filter(Boolean).join(" · ")}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <MoneyDisplay minor={l.amountMinor} currency={l.currency} className="font-medium" />
                    <Button size="sm" variant="secondary" loading={create.isPending && create.variables?.bankTransactionId === l.id} onClick={() => void make({ bankTransactionId: l.id })}>Make receipt</Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Bank / PSP</Label>
              <Select value={bank} onValueChange={setBank}>
                <SelectTrigger aria-label="Bank account"><SelectValue placeholder="Pick the account…" /></SelectTrigger>
                <SelectContent>{active.map((a) => <SelectItem key={a.id} value={a.id}>{a.accountName} ({a.currency})</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1"><Label>Came in on</Label><DateField value={on} onChange={setOn} /></div>
            <div className="space-y-1"><Label htmlFor="ur-amount">Amount</Label><Input id="ur-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" /></div>
            <div className="space-y-1"><Label htmlFor="ur-ref">Bank / PSP reference</Label><Input id="ur-ref" value={reference} maxLength={200} onChange={(e) => setReference(e.target.value)} /></div>
            <div className="space-y-1 sm:col-span-2"><Label htmlFor="ur-desc">Description</Label><Input id="ur-desc" value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} placeholder="As the statement shows it" /></div>
            <p className="text-xs text-foreground-muted sm:col-span-2">A line of its own is added to the account. If the account has the line already, pick it instead — or the money counts twice.</p>
          </div>
        )}
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Close</Button>
          {mode === "typed" && (
            <Button disabled={!bank || !on || !(amountMinor > 0)} loading={create.isPending}
              onClick={() => void make({ bankAccountId: bank, receivedOn: on, amountMinor, reference: reference.trim(), description: description.trim() })}>Make receipt</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
