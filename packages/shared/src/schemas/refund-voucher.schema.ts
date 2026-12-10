import { z } from "zod";
import { expenseAttachmentInputSchema, expensePaymentMethodSchema } from "./expense.schema";
import { listQuerySchema } from "./query.schema";

/*
 * A purchase cancelled after it was paid, and the vendor's money coming back (the user, 2026-12-10).
 *
 *   - Cancel purchase: a paid expense stays as it is — its payment, its voucher, its line in Banking: the money did
 *     leave. A reversal expense of the same amount, minus, on the day of the cancellation takes it out of spending
 *     and of input VAT from that day (never out of a month already counted), and the vendor owes the money back.
 *   - Refund voucher (RV-): money received back on a cancelled purchase — one line into a Banking account, tied to
 *     the expense. Several are allowed; the purchase is "refund pending", "partly refunded", then "refunded".
 *   - A refund voucher is not edited: voided, with a reason, its line leaves the account and the vendor owes again.
 *
 * A refund is never revenue: it is the same money back.
 */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, "Not a valid id");
const day = (message: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, message);

/** How far a cancelled purchase's money has come back. */
export const expenseRefundStatusSchema = z.enum(["refund_pending", "partially_refunded", "fully_refunded"]);
export type ExpenseRefundStatus = z.infer<typeof expenseRefundStatusSchema>;

export const EXPENSE_REFUND_STATUS_LABELS: Record<ExpenseRefundStatus, string> = {
  refund_pending: "Refund pending",
  partially_refunded: "Partly refunded",
  fully_refunded: "Refunded",
};

export const cancelPurchaseSchema = z.object({
  cancelledOn: day("Pick the day it was cancelled"),
  reason: z.string().trim().min(3, "Say why it was cancelled").max(500),
});
export type CancelPurchaseInput = z.infer<typeof cancelPurchaseSchema>;

export const refundVoucherStatusSchema = z.enum(["received", "voided"]);
export type RefundVoucherStatus = z.infer<typeof refundVoucherStatusSchema>;

export const REFUND_VOUCHER_STATUS_LABELS: Record<RefundVoucherStatus, string> = {
  received: "Received",
  voided: "Voided",
};

export const createRefundVoucherSchema = z.object({
  expenseId: objectId,
  payerName: z.string().trim().min(1, "Say who sent the money back").max(160),
  amountMinor: z.number().int().positive("Enter what came back"),
  receivedOn: day("Pick the day it came back"),
  paymentMethod: expensePaymentMethodSchema,
  /** The account it came into; left out, the method's account (Settings → Where payments go). */
  bankAccountId: objectId.optional(),
  reference: z.string().trim().max(120).optional(),
  notes: z.string().max(1000).optional(),
  attachments: z.array(expenseAttachmentInputSchema).max(10).default([]),
});
export type CreateRefundVoucherInput = z.input<typeof createRefundVoucherSchema>;

export const voidRefundVoucherSchema = z.object({
  reason: z.string().trim().min(3, "Say why it is voided").max(500),
});
export type VoidRefundVoucherInput = z.infer<typeof voidRefundVoucherSchema>;

export interface RefundVoucher {
  id: string;
  voucherNumber: string;
  status: RefundVoucherStatus;
  expenseId: string;
  expenseNumber: string;
  /** Who sent the money back — the vendor, as the expense names it. */
  payerName: string;
  receivedOn: string;
  paymentMethod: z.infer<typeof expensePaymentMethodSchema>;
  bankAccountId: string;
  bankAccountName: string;
  reference: string;
  currency: string;
  amountMinor: number;
  attachments: { name: string; url: string; key?: string; size?: number; mimeType?: string }[];
  notes: string;
  bankLine?: { id: string; accountId: string; accountName: string; amountMinor: number; reconciled: boolean; statementDate?: string };
  voided?: { at: string; byName: string; reason: string };
  createdByName: string;
  createdAt: string;
}

export const refundVoucherQuerySchema = listQuerySchema.extend({
  status: refundVoucherStatusSchema.optional(),
  paymentMethod: expensePaymentMethodSchema.optional(),
  bankAccountId: objectId.optional(),
  expenseId: objectId.optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
});
export type RefundVoucherQuery = z.infer<typeof refundVoucherQuerySchema>;

/** The cards over the two lists: what came back, and what vendors still owe back. */
export interface RefundSummary {
  /** Refund vouchers the filters match. */
  count: number;
  voided: number;
  byCurrency: { currency: string; count: number; totalMinor: number }[];
  /** Cancelled purchases whose money has not all come back — whatever the filters. */
  due: { currency: string; count: number; leftMinor: number }[];
}
