import { enrolmentCrm, type EnrolmentCrm } from "@delta/shared";
import { Invoice } from "../invoice/invoice.model";

/**
 * The enrolments a sales CRM handed over that finance has since cancelled — refunded, or closed with a fee kept
 * (customer-refund.service.ts) — for GET /integrations/enrolments/cancellations (2026-12-25).
 *
 * The CRMs poll it every 2 minutes and mark each close listed here "Don't count in sales", so a refunded sale
 * stops counting for commission, the leaderboard and the wallet. When finance undoes the cancellation the row
 * is no longer here, and the CRM clears its mark. Read-only: it writes nothing.
 *
 * Every row, not a page: there are few. Oldest cancellation first, at most 2,000. A deleted invoice is gone from
 * the database, so it is never listed.
 */

export interface EnrolmentCancellation {
  invoiceId: string;
  invoiceNumber: string;
  /** The CRM's own id for the close (its Student id). */
  externalId: string;
  /** The sales CRM that sold it ("delta", "remote", "draw", "banglore"); null when it cannot be told. */
  crm: EnrolmentCrm | null;
  cancelledOn: string;
  reason: string;
  byName: string;
  /** Closed with a fee kept: nothing more goes back. */
  closed: boolean;
  /** What was paid on it, owed back at the cancellation. */
  refundableMinor: number;
  /** Of that, gone back on approved refund vouchers. */
  refundedMinor: number;
  currency: string;
}

const LIMIT = 2_000;

type Row = {
  _id: unknown;
  invoiceNumber?: string;
  currency?: string;
  refundedMinor?: number;
  external?: { source?: string; externalId?: string };
  enrolment?: { crm?: string };
  cancellation?: { cancelledOn?: Date; reason?: string; byName?: string; refundableMinor?: number; closed?: unknown } | null;
};

export async function enrolmentCancellationsFor(orgId: string, source: string): Promise<{ items: EnrolmentCancellation[] }> {
  const rows = (await Invoice.find({
    organizationId: orgId,
    "external.source": source,
    "external.externalId": { $nin: [null, ""] },
    cancellation: { $ne: null },
  })
    .select("invoiceNumber currency refundedMinor external enrolment.crm cancellation.cancelledOn cancellation.reason cancellation.byName cancellation.refundableMinor cancellation.closed")
    .sort({ "cancellation.cancelledOn": 1, _id: 1 })
    .limit(LIMIT)
    .lean()) as unknown as Row[];

  return {
    items: rows.map((r) => ({
      invoiceId: String(r._id),
      invoiceNumber: r.invoiceNumber ?? "",
      externalId: r.external?.externalId ?? "",
      crm: enrolmentCrm(r.enrolment?.crm, r.external?.source),
      cancelledOn: r.cancellation?.cancelledOn ? new Date(r.cancellation.cancelledOn).toISOString() : "",
      reason: r.cancellation?.reason ?? "",
      byName: r.cancellation?.byName ?? "",
      closed: !!r.cancellation?.closed,
      refundableMinor: r.cancellation?.refundableMinor ?? 0,
      refundedMinor: r.refundedMinor ?? 0,
      currency: r.currency ?? "AED",
    })),
  };
}
