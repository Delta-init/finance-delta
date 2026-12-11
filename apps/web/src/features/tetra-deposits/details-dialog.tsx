"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, RotateCcw, Trash2 } from "lucide-react";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useCan } from "@/lib/use-can";
import { Button } from "@/components/ui/button";
import { MoneyDisplay } from "@/components/ui/money";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { TetraDeposit } from "@delta/shared";
import { useRestoreTetraDeposit, useTetraDeposit } from "./api";
import { DeleteTetraDepositDialog, canDelete } from "./delete-dialog";
import { TetraDepositFacts, TetraTypeTag, typedApproved } from "./review-dialog";
import { TetraDepositStatusBadge, deliveryText, formatWhen } from "./status";

/**
 * Everything about one CS Portal deposit: what was asked, what was
 * decided and by whom, whether CS Portal has it, and each step of it
 * here. Read-only — deciding is done on the Approvals page, and the link to it
 * is offered while there is something to do there.
 */

const EVENT_LABELS: Record<string, string> = {
  received: "Received",
  approved: "Approved",
  rejected: "Rejected",
  delivered: "CS Portal updated",
  returned: "Back to pending",
  failed: "Not accepted",
  reopened: "Reopened",
  closed: "Closed",
  deleted: "Deleted",
  restored: "Restored",
};

export function TetraDepositDetailsDialog({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { data: deposit, isLoading } = useTetraDeposit(id);
  const [deleting, setDeleting] = useState(false);

  return (
    <Dialog open={!!id} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {deposit ? deposit.student.name : "Deposit"}
            {deposit && <TetraDepositStatusBadge status={deposit.status} sentBack={deposit.decision?.sentBack} />}
            {deposit && <TetraTypeTag deposit={deposit} />}
          </DialogTitle>
          <DialogDescription>{deposit?.type === "BONUS" ? "A bonus request (course payment) from CS Portal." : deposit?.type === "COURSE_UPGRADE" ? "A course upgrade payment from CS Portal." : deposit?.type === "ENROLMENT_PAYMENT" ? "A balance payment a CS recorded in CS Portal." : "A deposit request from CS Portal."}</DialogDescription>
        </DialogHeader>

        {isLoading || !deposit ? (
          <p className="py-6 text-sm text-foreground-muted">Loading…</p>
        ) : (
          <div className="space-y-4">
            <TetraDepositDetailsBody deposit={deposit} />
          </div>
        )}

        <DialogFooter>
          {deposit && <TetraDepositActions deposit={deposit} onDelete={() => setDeleting(true)} />}
          <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
        </DialogFooter>
        <DeleteTetraDepositDialog deposit={deleting ? deposit ?? null : null} onClose={() => setDeleting(false)} onDeleted={onClose} />
      </DialogContent>
    </Dialog>
  );
}

/**
 * What a request was and what became of it — the pop-up's contents, and the invoice page's CS Portal card (2026-12-11).
 */
export function TetraDepositDetailsBody({ deposit }: { deposit: TetraDeposit }) {
  const decision = deposit.decision;
  const delivery = deliveryText(deposit);
  return (
    <div className="space-y-4">
      <TetraDepositFacts deposit={deposit} />

      {decision && (
        <div className="rounded-lg border border-border p-3 text-sm">
          {deposit.status === "rejected" || (decision.reason && !decision.transactionId) ? (
            <p className="font-medium">{decision.sentBack ? "Sent back to correct" : "Rejected"}{decision.reason ? `: ${decision.reason}` : ""}</p>
          ) : (
            <p className="font-medium">
              Approved at <MoneyDisplay minor={typedApproved(deposit, decision.approvedAmountMinor).minor} currency={typedApproved(deposit, decision.approvedAmountMinor).currency} />
              {decision.approvedAmountMinor !== undefined && decision.approvedAmountMinor !== deposit.amountMinor && (
                <span className="ml-1 text-xs font-normal text-warning">(corrected from the requested amount)</span>
              )}
            </p>
          )}
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            {[
              ["Transaction ID", decision.transactionId],
              ["Payment method", decision.paymentMethod],
              ["MT5 login", decision.mt5Login],
              ["Note", decision.note],
              ["Decided by", decision.decidedByName],
              ["Decided", formatWhen(decision.decidedAt)],
            ].filter(([, v]) => v).map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-foreground-muted">{k}</dt>
                <dd className="min-w-0 break-words font-medium">{v}</dd>
              </div>
            ))}
          </dl>
          {delivery && <p className="mt-2 text-xs text-foreground-muted">{delivery}</p>}
        </div>
      )}
      {!decision && delivery && <p className="text-xs text-foreground-muted">{delivery}</p>}

      {(deposit.events?.length ?? 0) > 0 && (
        <div>
          <p className="mb-2 text-sm font-semibold">History</p>
          <ol className="space-y-2 border-l border-border pl-4">
            {deposit.events!.map((e, i) => (
              <li key={i} className="text-xs">
                <p className="font-medium">
                  {EVENT_LABELS[e.kind] ?? e.kind}
                  <span className="font-normal text-foreground-muted"> · {formatWhen(e.at)}{e.byName ? ` · ${e.byName}` : ""}</span>
                </p>
                {e.text && <p className="text-foreground-muted">{e.text}</p>}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

/** Its buttons: delete, restore, or decide it on Approvals — each for whoever may. */
export function TetraDepositActions({ deposit, onDelete }: { deposit: TetraDeposit; onDelete: () => void }) {
  const router = useRouter();
  const { can } = useCan();
  const mayDelete = can("tetra_deposit:delete");
  const mayDecide = can("tetra_deposit:approve");
  const toDo = deposit.status === "pending" || deposit.delivery?.state === "failed";
  // Deleted in CS Portal, or deleted there too: raised again there, not restored here (2026-11-12).
  const restorable = deposit.status === "deleted" && deposit.deleted?.from !== "cs_portal"
    && !["queued", "sending", "done"].includes(deposit.deleted?.csPortal?.state ?? "");
  const restore = useRestoreTetraDeposit();
  return (
    <>
      {mayDelete && canDelete(deposit) && (
        <Button type="button" variant="outline" className="mr-auto text-danger" onClick={onDelete}>
          <Trash2 className="h-3.5 w-3.5" /> Delete
        </Button>
      )}
      {mayDelete && restorable && (
        <Button type="button" variant="outline" className="mr-auto" disabled={restore.isPending} onClick={async () => {
          try { await restore.mutateAsync(deposit.id); toast.success("Restored"); }
          catch (e) { toast.error(e instanceof ApiError ? e.message : "Could not restore it"); }
        }}>
          <RotateCcw className="h-3.5 w-3.5" /> Restore
        </Button>
      )}
      {mayDecide && toDo && deposit.status !== "deleted" && (
        <Button type="button" variant="outline" onClick={() => router.push("/approvals")}>
          {deposit.status === "pending" ? "Decide it on Approvals" : "Reopen it on Approvals"} <ArrowRight className="h-3.5 w-3.5" />
        </Button>
      )}
    </>
  );
}
