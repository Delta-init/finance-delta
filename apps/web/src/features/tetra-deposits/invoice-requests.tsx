"use client";

import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { TetraDeposit } from "@delta/shared";
import { useCan } from "@/lib/use-can";
import { MoneyDisplay } from "@/components/ui/money";
import { useTetraDepositsOnInvoice } from "./api";
import { DeleteTetraDepositDialog } from "./delete-dialog";
import { TetraDepositActions, TetraDepositDetailsBody } from "./details-dialog";
import { TetraTypeTag, typedPaid } from "./review-dialog";
import { TetraDepositStatusBadge, formatWhen } from "./status";

/**
 * On an invoice's page: the CS Portal requests behind it (the user, 2026-12-11: clicking a request on the CS Portal
 * deposits page opens its invoice "with this details also") — each with what the pop-up shows: what was paid and
 * asked, the decision, whether CS Portal has it, its history, and its buttons. Several can be on one invoice (each
 * payment towards a course); the one clicked (?request=) opens unfolded, as does the only one. Nothing for an
 * invoice no request touched, or for whoever may not see CS Portal's requests.
 */
export function InvoiceCsPortalRequests({ invoiceId }: { invoiceId: string }) {
  const { can } = useCan();
  const allowed = can("tetra_deposit:approve") || can("tetra_deposit:delete");
  const { data, isError } = useTetraDepositsOnInvoice(invoiceId, allowed);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [deleting, setDeleting] = useState<TetraDeposit | null>(null);
  // The one clicked on the deposits page, read once from the address.
  const [asked, setAsked] = useState("");
  useEffect(() => { setAsked(new URLSearchParams(window.location.search).get("request") ?? ""); }, []);

  if (!allowed) return null;
  if (isError) return <p className="rounded-lg border border-border bg-surface p-4 text-sm text-foreground-muted">The CS Portal request behind this invoice could not be loaded — the finance server may still be updating.</p>;
  const list = data ?? [];
  if (!list.length) return null;
  const isOpen = (d: TetraDeposit) => open[d.id] ?? (list.length === 1 || d.id === asked);

  return (
    <div className="rounded-lg border border-border bg-surface" id="cs-portal-requests">
      <div className="border-b border-border px-4 py-3">
        <p className="font-semibold">{list.length === 1 ? "CS Portal request" : `CS Portal requests (${list.length})`}</p>
        <p className="text-xs text-foreground-muted">What CS Portal sent for this invoice and what was decided.</p>
      </div>
      <ul className="divide-y divide-border">
        {list.map((d) => {
          const paid = typedPaid(d);
          const unfolded = isOpen(d);
          return (
            <li key={d.id} className={d.id === asked ? "bg-primary/5" : undefined}>
              <button
                type="button"
                className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left text-sm hover:bg-surface-muted"
                aria-expanded={unfolded}
                onClick={() => setOpen((o) => ({ ...o, [d.id]: !unfolded }))}
              >
                {unfolded ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
                <span className="font-medium">{d.student.name}</span>
                <TetraDepositStatusBadge status={d.status} sentBack={d.decision?.sentBack} />
                <TetraTypeTag deposit={d} />
                <span className="text-foreground-muted">{d.courseInvoice?.receiptNumber || ""}</span>
                <span className="text-foreground-muted">{formatWhen(d.requestedAt)}</span>
                <MoneyDisplay minor={paid.minor} currency={paid.currency} className="ml-auto font-medium" />
              </button>
              {unfolded && (
                <div className="space-y-3 px-4 pb-4">
                  <TetraDepositDetailsBody deposit={d} />
                  <div className="flex flex-wrap items-center gap-2">
                    <TetraDepositActions deposit={d} onDelete={() => setDeleting(d)} />
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <DeleteTetraDepositDialog deposit={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} />
    </div>
  );
}
