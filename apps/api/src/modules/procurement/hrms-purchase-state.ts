import { hrmsClient } from "../../lib/hrms-client";
import { logger } from "../../lib/logger";
import { Expense } from "../expense/expense.model";

/*
 * Telling HRMS how an approved purchase request stands in finance (2026-12-10).
 *
 * HRMS kept showing "Approved" after finance voided the request's expense, or cancelled its purchase after it was
 * paid. Now, whenever one of those changes — voided, purchase cancelled, cancellation undone, a refund recorded or
 * voided, closed with the vendor's deduction or reopened — finance sends the whole state as it stands: cancelled or
 * not, why, and how far the refund has come. The same call every time, so one that was lost is made good by the next.
 *
 * Never in the way of finance's own work: it is sent after the change is saved, not waited for, and a failure is
 * logged (an HRMS not deployed yet answers 404 — the request simply keeps showing Approved there, as before).
 */

type RefundState = "none" | "refund_pending" | "partially_refunded" | "fully_refunded" | "closed_with_deduction";

export interface HrmsPurchaseState {
  cancelled: boolean;
  reason: string;
  cancelledOn: string;
  expenseNumber: string;
  refundStatus: RefundState;
  /** Which round of the request the expense was approved on — HRMS ignores an older round's. */
  round: number;
}

const dayOf = (d: unknown) => (d ? new Date(d as Date).toISOString().slice(0, 10) : "");

/** The state to send for this expense — null when it is not an HRMS purchase request's. */
export function purchaseStateOf(e: any): { hrmsOrgId: string; requestId: string; state: HrmsPurchaseState } | null {
  const src = e?.source ?? {};
  if (src.kind !== "hrms_procurement" || !src.hrmsOrgId || !src.requestId) return null;
  const c = e.cancellation ?? null;
  const voided = e.status === "voided";
  const refundable = Number(c?.refundableMinor) || 0;
  const refunded = Number(e.refundedMinor) || 0;
  const refundStatus: RefundState = !c ? "none"
    : c.closed ? "closed_with_deduction"
    : refunded <= 0 ? "refund_pending"
    : refunded >= refundable ? "fully_refunded" : "partially_refunded";
  return {
    hrmsOrgId: String(src.hrmsOrgId), requestId: String(src.requestId),
    state: {
      cancelled: voided || Boolean(c),
      reason: c ? String(c.reason ?? "") : voided ? "Voided in finance before it was paid" : "",
      cancelledOn: c ? dayOf(c.cancelledOn) : voided ? dayOf(e.updatedAt ?? new Date()) : "",
      expenseNumber: String(e.expenseNumber ?? ""),
      refundStatus,
      round: Number(src.round) || 0,
    },
  };
}

/** Sends it and says how it went. Never throws. */
export async function syncPurchaseStateToHrms(orgId: string, expenseId: unknown): Promise<"sent" | "skipped" | "failed"> {
  try {
    const e = await Expense.findOne({ _id: expenseId, organizationId: orgId })
      .select("expenseNumber status source cancellation refundedMinor updatedAt").lean<any>();
    const what = purchaseStateOf(e);
    if (!what) return "skipped";
    await hrmsClient.procurementFinanceState(what.hrmsOrgId, what.requestId, what.state);
    return "sent";
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), expenseId: String(expenseId) }, "procurement: HRMS was not told how the purchase stands");
    return "failed";
  }
}

/** After a change is saved: sent, not waited for. */
export function tellHrmsPurchaseState(orgId: string, expenseId: unknown): void {
  void syncPurchaseStateToHrms(orgId, expenseId);
}
