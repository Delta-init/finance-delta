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
 *   - Close with deduction (2026-12-10): the vendor kept part of it — a cancellation charge — and confirmed so in
 *     writing. What is still owed back becomes a charge expense on that day, and nothing more is owed. Reopened, the
 *     charge goes and the money is owed back again.
 *   - A part-paid purchase is cancelled the same way: the vendor owes back what was paid, and the unpaid rest is no
 *     longer owed to them.
 *
 * A refund is never revenue: it is the same money back.
 */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, "Not a valid id");
const day = (message: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, message);

/** How far a cancelled purchase's money has come back. */
export const expenseRefundStatusSchema = z.enum(["refund_pending", "partially_refunded", "fully_refunded", "closed_with_deduction"]);
export type ExpenseRefundStatus = z.infer<typeof expenseRefundStatusSchema>;

export const EXPENSE_REFUND_STATUS_LABELS: Record<ExpenseRefundStatus, string> = {
  refund_pending: "Refund pending",
  partially_refunded: "Partly refunded",
  fully_refunded: "Refunded",
  closed_with_deduction: "Closed with deduction",
};

export const cancelPurchaseSchema = z.object({
  cancelledOn: day("Pick the day it was cancelled"),
  reason: z.string().trim().min(3, "Say why it was cancelled").max(500),
});
export type CancelPurchaseInput = z.infer<typeof cancelPurchaseSchema>;

/**
 * Closing a cancelled purchase with what the vendor kept (2026-12-10). The amount is never typed: it is what is still
 * owed back on that day. The vendor's own confirmation is attached — without it the money stays owed.
 */
export const closeWithDeductionSchema = z.object({
  closedOn: day("Pick the day the vendor confirmed the deduction"),
  reason: z.string().trim().min(3, "Say what the vendor kept it for").max(500),
  /** Where the charge is filed; left out, the purchase's own category. */
  category: z.string().trim().min(1).max(80).optional(),
  subcategory: z.string().trim().max(80).optional(),
  /** VAT inside the charge, only when the vendor billed it with VAT. */
  taxPct: z.number().min(0).max(100).optional(),
  attachments: z.array(expenseAttachmentInputSchema).min(1, "Attach the vendor's confirmation of the deduction").max(10),
});
export type CloseWithDeductionInput = z.infer<typeof closeWithDeductionSchema>;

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
  /** Cancelled purchases whose money has not all come back — whatever the filters. Not those closed with a deduction. */
  due: { currency: string; count: number; leftMinor: number }[];
  /** What vendors kept on purchases closed with a deduction — whatever the filters. */
  deducted: { currency: string; count: number; deductedMinor: number }[];
}
