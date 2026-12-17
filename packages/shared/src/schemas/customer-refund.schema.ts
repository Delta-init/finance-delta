import { z } from "zod";
import { expenseAttachmentInputSchema, expensePaymentMethodSchema } from "./expense.schema";
import { listQuerySchema } from "./query.schema";
import type { InvoiceRefundStatus } from "./invoice.schema";

/*
 * Money going back to a customer on an invoice cancelled after it was paid — the income side of the refund vouchers
 * on cancelled purchases (the user, 2026-12-17: "income returning system … same as the expense refund style").
 *
 *   - Cancel enrolment: the invoice and its payments stay as they are — the money did come in. A credit note for the
 *     invoice, issued on the day of the cancellation, takes it out of income and of output VAT from that day (never out
 *     of a month already counted). Whatever was still unpaid is no longer owed; what was paid is owed back.
 *   - Customer refund voucher (CRV-): money paid back, one line out of a Banking account, tied to the invoice. It is
 *     raised, then approved by somebody else before the line is written — money leaving needs two people. Several are
 *     allowed; the invoice is "refund due", "partly refunded", then "refunded".
 *   - A voucher is never edited: one waiting is rejected, one paid is voided — its line leaves the account and the
 *     customer is owed it again.
 *   - Close, keep a fee: the academy keeps what is still owed back (a cancellation or admin fee) and has told the
 *     customer in writing. It is income again — "Cancellation fees kept" — on that day, and nothing more is owed.
 *     Reopened, the fee goes and the money is owed back again.
 *
 * A refund is never an expense: it is the customer's own money going back.
 */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, "Not a valid id");
const day = (message: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, message);

export const INVOICE_REFUND_STATUS_LABELS: Record<InvoiceRefundStatus, string> = {
  refund_due: "Refund due",
  partially_refunded: "Partly refunded",
  fully_refunded: "Refunded",
  closed_with_fee: "Closed, fee kept",
};

export const cancelEnrolmentSchema = z.object({
  cancelledOn: day("Pick the day it was cancelled"),
  reason: z.string().trim().min(3, "Say why it was cancelled").max(500),
});
export type CancelEnrolmentInput = z.infer<typeof cancelEnrolmentSchema>;

/** Closing with what the academy keeps. The amount is never typed: it is what is still owed back on that day. */
export const closeWithFeeSchema = z.object({
  closedOn: day("Pick the day the fee was confirmed"),
  reason: z.string().trim().min(3, "Say what the fee is for").max(500),
  /** What the customer was told — the fee is kept only with it on record. */
  attachments: z.array(expenseAttachmentInputSchema).min(1, "Attach what the customer was told about the fee").max(10),
});
export type CloseWithFeeInput = z.infer<typeof closeWithFeeSchema>;

export const CUSTOMER_REFUND_STATUSES = ["pending", "paid", "rejected", "voided"] as const;
export const customerRefundStatusSchema = z.enum(CUSTOMER_REFUND_STATUSES);
export type CustomerRefundStatus = z.infer<typeof customerRefundStatusSchema>;

export const CUSTOMER_REFUND_STATUS_LABELS: Record<CustomerRefundStatus, string> = {
  pending: "Awaiting approval",
  paid: "Paid",
  rejected: "Rejected",
  voided: "Voided",
};

export const createCustomerRefundSchema = z.object({
  invoiceId: objectId,
  payeeName: z.string().trim().min(1, "Say who the money goes to").max(160),
  amountMinor: z.number().int().positive("Enter what goes back"),
  /** The day it is to be paid — the day its line is dated once approved. */
  paidOn: day("Pick the day it is paid"),
  paymentMethod: expensePaymentMethodSchema,
  /** The account it leaves; left out, the method's account (Settings → Where payments go). */
  bankAccountId: objectId.optional(),
  reference: z.string().trim().max(120).optional(),
  notes: z.string().max(1000).optional(),
  attachments: z.array(expenseAttachmentInputSchema).max(10).default([]),
});
export type CreateCustomerRefundInput = z.input<typeof createCustomerRefundSchema>;

/** Approving pays it: the reference can be given now, when the transfer was made after the voucher was raised. */
export const approveCustomerRefundSchema = z.object({
  reference: z.string().trim().max(120).optional(),
});
export type ApproveCustomerRefundInput = z.infer<typeof approveCustomerRefundSchema>;

export const reasonedCustomerRefundSchema = z.object({
  reason: z.string().trim().min(3, "Say why").max(500),
});
export type ReasonedCustomerRefundInput = z.infer<typeof reasonedCustomerRefundSchema>;

export interface CustomerRefund {
  id: string;
  voucherNumber: string;
  status: CustomerRefundStatus;
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  /** Who the money goes to — the customer, as the invoice names them, unless somebody else paid for them. */
  payeeName: string;
  paidOn: string;
  paymentMethod: z.infer<typeof expensePaymentMethodSchema>;
  bankAccountId: string;
  bankAccountName: string;
  reference: string;
  currency: string;
  amountMinor: number;
  attachments: { name: string; url: string; key?: string; size?: number; mimeType?: string }[];
  notes: string;
  bankLine?: { id: string; accountId: string; accountName: string; amountMinor: number; reconciled: boolean; statementDate?: string };
  requestedByName: string;
  requestedById: string;
  approved?: { at: string; byName: string };
  rejected?: { at: string; byName: string; reason: string };
  voided?: { at: string; byName: string; reason: string };
  createdAt: string;
}

export const customerRefundQuerySchema = listQuerySchema.extend({
  status: customerRefundStatusSchema.optional(),
  paymentMethod: expensePaymentMethodSchema.optional(),
  bankAccountId: objectId.optional(),
  invoiceId: objectId.optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
});
export type CustomerRefundQuery = z.infer<typeof customerRefundQuerySchema>;

/** The cards over the list: what went back, what waits for approval, and what customers are still owed. */
export interface CustomerRefundSummary {
  /** Paid vouchers the filters match. */
  count: number;
  voided: number;
  byCurrency: { currency: string; count: number; totalMinor: number }[];
  /** Waiting for approval — whatever the filters. */
  pending: { currency: string; count: number; totalMinor: number }[];
  /** Cancelled invoices whose money has not all gone back, nor been kept as a fee — whatever the filters. */
  due: { currency: string; count: number; leftMinor: number }[];
  /** Fees kept on invoices closed that way — whatever the filters. */
  feesKept: { currency: string; count: number; feeMinor: number }[];
}
