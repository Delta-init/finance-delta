"use client";

import { GraduationCap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useLmsHandover, useSendLmsHandover } from "./api";

const TONE: Record<string, string> = {
  sent: "text-success",
  pending: "text-foreground-muted",
  missing: "text-danger",
  failed: "text-danger",
  unmapped: "text-danger",
};
const LABEL: Record<string, string> = {
  sent: "Done",
  pending: "Waiting",
  missing: "Not sent",
  failed: "Stopped",
  unmapped: "Not linked",
};

/**
 * Where an approved enrolment's LMS account stands (2026-12-19), under the approval: created, on its way, stopped
 * — or never sent at all, which used to show nowhere. Whoever may approve can send a missing or stopped one now.
 * Nothing for an invoice the LMS is never sent (not an enrolment from a sales CRM, or not approved yet).
 */
export function LmsHandoverCard({ invoiceId, canManage }: { invoiceId: string; canManage: boolean }) {
  const handover = useLmsHandover(invoiceId);
  const send = useSendLmsHandover(invoiceId);
  const h = handover.data;
  if (!h || !h.applies) return null; // also an older server, or somebody who may not read it

  const label = h.action === "create" ? "Create LMS account" : h.state === "pending" ? "Try now" : "Send again";
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface px-5 py-3">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <GraduationCap className="h-4 w-4 shrink-0" />
        <span className="font-semibold">LMS account</span>
        <span className={`shrink-0 text-xs font-medium ${TONE[h.state] ?? ""}`}>{LABEL[h.state] ?? h.state}</span>
        <span className="min-w-0 truncate text-foreground-muted" title={h.detail}>{h.detail}</span>
      </div>
      {canManage && h.action && (
        <Button
          size="sm"
          variant={h.state === "pending" ? "secondary" : "primary"}
          loading={send.isPending}
          onClick={() =>
            send.mutate(undefined, {
              onSuccess: () => toast.success("Sent to the LMS — the account is made within a minute"),
              onError: (e) => toast.error(e instanceof ApiError ? e.message : "Could not send it to the LMS"),
            })
          }
        >
          {label}
        </Button>
      )}
    </div>
  );
}
