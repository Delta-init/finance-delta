"use client";

import { useState } from "react";
import { ScrollText } from "lucide-react";
import {
  ACTIVITY_ACTIONS, ACTIVITY_ACTION_LABEL, ACTIVITY_TYPES, ACTIVITY_TYPE_LABEL, type ActivityLogRow,
} from "@delta/shared";
import { PageHeader } from "@/components/page-header";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ExportButton } from "@/components/ui/export-button";
import { FilterToggle } from "@/components/ui/filter-toggle";
import type { ExportColumn } from "@/lib/export";
import { useTableQuery } from "@/lib/use-table-query";
import { countFilters, useUrlParam } from "@/lib/url-state";
import { useActivityLogPeople, useActivityLogs } from "@/features/activity-log/api";

/**
 * Logs (the user, 2026-12-10): every change made in finance — who, what, when, and whether it went through — with a
 * filter for each. Starts the day the server was updated; what was done before that was never kept. Kept forever.
 */
const when = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dubai", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(new Date(iso));

/** "invoices/:id/payments" → "invoices › payments": where it was done, without the ids. */
const where = (path: string) => path.split("/").filter((s) => s !== ":id").join(" › ");

const EXPORT_COLUMNS: ExportColumn<ActivityLogRow>[] = [
  { header: "When", value: (r) => when(r.at) },
  { header: "By", value: (r) => r.actorName },
  { header: "Type", value: (r) => ACTIVITY_TYPE_LABEL[r.type] ?? r.type },
  { header: "Action", value: (r) => ACTIVITY_ACTION_LABEL[r.action] ?? r.action },
  { header: "Record", value: (r) => r.ref },
  { header: "About", value: (r) => r.about },
  { header: "Where", value: (r) => where(r.path) },
  { header: "Result", value: (r) => (r.ok ? "Done" : "Refused") },
  { header: "Why refused", value: (r) => r.error },
];

export default function LogsPage() {
  const t = useTableQuery({ initialPageSize: 25 });
  const [type, setType] = useUrlParam("type", "all");
  const [action, setAction] = useUrlParam("action", "all");
  const [actor, setActor] = useUrlParam("by", "all");
  const [result, setResult] = useUrlParam("result", "all");
  const [from, setFrom] = useUrlParam("from", "");
  const [to, setTo] = useUrlParam("to", "");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const people = useActivityLogPeople();

  // One set of filters for the table and its export.
  const filters = {
    ...(t.baseParams.q ? { search: String(t.baseParams.q) } : {}),
    ...(type !== "all" ? { type } : {}),
    ...(action !== "all" ? { action } : {}),
    ...(actor !== "all" ? { actor } : {}),
    ...(result !== "all" ? { result } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
  const logs = useActivityLogs({ page: t.page, pageSize: t.pageSize, ...filters });

  const columns: Column<ActivityLogRow>[] = [
    { key: "at", header: "When", cell: (r) => <span className="whitespace-nowrap">{when(r.at)}</span> },
    {
      key: "actor",
      header: "By",
      cell: (r) => (
        <div>
          <span>{r.actorName}</span>
          {r.actorKind === "portal" && <p className="text-xs text-foreground-muted">another portal</p>}
        </div>
      ),
    },
    { key: "type", header: "Type", cell: (r) => ACTIVITY_TYPE_LABEL[r.type] ?? r.type },
    { key: "action", header: "Action", cell: (r) => ACTIVITY_ACTION_LABEL[r.action] ?? r.action },
    {
      key: "ref",
      header: "Record",
      cell: (r) => (
        <div>
          {r.ref ? <span className="font-medium">{r.ref}</span> : <span className="text-foreground-muted">—</span>}
          {r.about && r.about !== r.ref && <p className="max-w-60 truncate text-xs text-foreground-muted">{r.about}</p>}
        </div>
      ),
    },
    { key: "path", header: "Where", cell: (r) => <span className="text-xs text-foreground-muted">{where(r.path)}</span> },
    {
      key: "result",
      header: "Result",
      cell: (r) => (
        <div>
          <Badge tone={r.ok ? "success" : "danger"}>{r.ok ? "Done" : "Refused"}</Badge>
          {!r.ok && r.error && <p className="mt-0.5 max-w-72 text-xs text-foreground-muted">{r.error}</p>}
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        icon={ScrollText}
        title="Logs"
        description="Every change made in finance — who made it, when, and whether it went through. Looking at a page is not a change."
        action={
          <div className="flex items-center gap-2">
            <FilterToggle open={filtersOpen} onToggle={() => setFiltersOpen((o) => !o)} count={countFilters(type, action, actor, result, from, to)} />
            <ExportButton resource="activity-logs" params={filters} columns={EXPORT_COLUMNS} filename="logs" title="Logs" size="md" />
          </div>
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <Input value={t.q} onChange={(e) => t.setQ(e.target.value)} placeholder="Search a number, a name or a person" className="w-full sm:w-72" />
        {filtersOpen && (<>
          <Select value={type} onValueChange={setType}>
            <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Every type</SelectItem>
              {ACTIVITY_TYPES.map((k) => <SelectItem key={k} value={k}>{ACTIVITY_TYPE_LABEL[k]}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={action} onValueChange={setAction}>
            <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Every action</SelectItem>
              {ACTIVITY_ACTIONS.map((k) => <SelectItem key={k} value={k}>{ACTIVITY_ACTION_LABEL[k]}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={actor} onValueChange={setActor}>
            <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Everyone</SelectItem>
              <SelectItem value="portal">The other portals</SelectItem>
              {(people.data ?? []).map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={result} onValueChange={setResult}>
            <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Every result</SelectItem>
              <SelectItem value="ok">Done</SelectItem>
              <SelectItem value="refused">Refused</SelectItem>
            </SelectContent>
          </Select>
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-40" aria-label="From" />
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-40" aria-label="To" />
        </>)}
      </div>
      <DataTable
        columns={columns}
        data={logs.data?.data ?? []}
        getRowId={(r) => r.id}
        total={logs.data?.meta.total ?? 0}
        page={t.page}
        pageSize={t.pageSize}
        onPageChange={t.setPage}
        onPageSizeChange={t.setPageSize}
        isLoading={logs.isLoading} isFetching={logs.isPlaceholderData}
        emptyMessage={logs.isError ? "The logs could not be loaded — the finance server may still be updating." : "No changes match."}
        detailTitle={(r) => `${ACTIVITY_ACTION_LABEL[r.action] ?? r.action} · ${r.ref || ACTIVITY_TYPE_LABEL[r.type]}`}
      />
    </div>
  );
}
