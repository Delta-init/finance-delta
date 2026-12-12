import { z } from "zod";
import { expenseAttachmentInputSchema, expensePaymentMethodSchema } from "./expense.schema";
import { listQuerySchema } from "./query.schema";

/*
 * Payment vouchers (the user, 2026-12-10): one payment out of a bank account that settles one or more approved
 * expenses, each in full or in part — one transfer to a shop for three purchases is one line to reconcile, not three.
 * An expense paid less than it owes stays "part paid" until a later voucher pays the rest. A voucher is never edited:
 * it is voided, with a reason, and its expenses owe again.
 */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, "Not a valid id");

export const paymentVoucherStatusSchema = z.enum(["paid", "voided"]);
export type PaymentVoucherStatus = z.infer<typeof paymentVoucherStatusSchema>;

export const PAYMENT_VOUCHER_STATUS_LABELS: Record<PaymentVoucherStatus, string> = {
  paid: "Paid",
  voided: "Voided",
};

/** One expense on a voucher, and how much of it this payment covers. */
export const paymentVoucherLineInputSchema = z.object({
  expenseId: objectId,
  amountMinor: z.number().int().positive("Enter what is paid on each expense"),
  /** What an approved purchase actually cost, when that is not what was approved — only before its first payment. */
  costMinor: z.number().int().positive("Enter what it cost").optional(),
});
export type PaymentVoucherLineInput = z.infer<typeof paymentVoucherLineInputSchema>;

export const createPaymentVoucherSchema = z.object({
  payeeName: z.string().trim().min(1, "Say who was paid").max(160),
  /** The vendor, when the payee is one of the organization's; the name is kept either way. */
  vendorId: objectId.optional(),
  paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the payment date"),
  paymentMethod: expensePaymentMethodSchema,
  /** The Banking account it was paid from; left out, the method's account (Settings → Where payments go). */
  bankAccountId: objectId.optional(),
  /** The bank's reference — required unless it was cash, as for any money out. */
  reference: z.string().trim().max(120).optional(),
  notes: z.string().max(1000).optional(),
  /** The payment's receipt, uploaded through POST /expenses/uploads. At least one. */
  attachments: z.array(expenseAttachmentInputSchema).min(1, "Attach the receipt").max(10),
  lines: z.array(paymentVoucherLineInputSchema).min(1, "Pick at least one expense").max(100),
});
export type CreatePaymentVoucherInput = z.infer<typeof createPaymentVoucherSchema>;

export const voidPaymentVoucherSchema = z.object({
  reason: z.string().trim().min(3, "Say why it is voided").max(500),
});
export type VoidPaymentVoucherInput = z.infer<typeof voidPaymentVoucherSchema>;

export interface PaymentVoucherLine {
  expenseId: string;
  expenseNumber: string;
  description: string;
  categoryName: string;
  /** The expense's total when the voucher was made. */
  expenseTotalMinor: number;
  /** What this voucher paid on it. */
  amountMinor: number;
  /** What it still owed once this voucher was made. */
  leftMinor: number;
  /** Paid already, on its own line, and joined into this transfer (2026-12-12): how it had been paid. Voided, it is paid so again. */
  joined?: { paidOn: string; paymentMethod: string; accountName: string; reference: string };
}

export interface PaymentVoucher {
  id: string;
  voucherNumber: string;
  status: PaymentVoucherStatus;
  payeeName: string;
  vendor?: { id: string; name: string };
  paidOn: string;
  paymentMethod: z.infer<typeof expensePaymentMethodSchema>;
  bankAccountId: string;
  bankAccountName: string;
  reference: string;
  currency: string;
  totalMinor: number;
  lines: PaymentVoucherLine[];
  attachments: { name: string; url: string; key?: string; size?: number; mimeType?: string }[];
  notes: string;
  /** Its one line in Banking — absent on a voided voucher, or when the line could not be written (`bankNote` says why). */
  bankLine?: { id: string; accountId: string; accountName: string; amountMinor: number; reconciled: boolean; statementDate?: string };
  bankNote?: string;
  voided?: { at: string; byName: string; reason: string };
  createdByName: string;
  createdAt: string;
}

export const paymentVoucherQuerySchema = listQuerySchema.extend({
  status: paymentVoucherStatusSchema.optional(),
  paymentMethod: expensePaymentMethodSchema.optional(),
  bankAccountId: objectId.optional(),
  /** Paid between these days (YYYY-MM-DD, both included). */
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
});
export type PaymentVoucherQuery = z.infer<typeof paymentVoucherQuerySchema>;

/** What the list's filters match, for its cards: vouchers still standing and their money, per currency. */
export interface PaymentVoucherSummary {
  count: number;
  voided: number;
  byCurrency: { currency: string; count: number; totalMinor: number }[];
}

/** The expenses a voucher may pay (GET /payment-vouchers/payable): approved or a purchase waiting for payment, still owing. */
export const payableExpenseQuerySchema = z.object({
  /** Only this currency — the account's. */
  currency: z.string().length(3).optional(),
  q: z.string().trim().max(80).optional(),
  /** "1": the expenses paid already on their own line that a voucher may join into its one transfer (2026-12-12). */
  paid: z.enum(["1"]).optional(),
});
export type PayableExpenseQuery = z.infer<typeof payableExpenseQuerySchema>;

export interface PayableExpense {
  id: string;
  expenseNumber: string;
  description: string;
  categoryName: string;
  expenseDate: string;
  currency: string;
  totalMinor: number;
  /** Paid so far, on earlier vouchers. */
  paidMinor: number;
  /** What it still owes. */
  leftMinor: number;
  /** An approved purchase request not paid at all yet: its cost may still be corrected on the voucher. */
  awaitingPayment: boolean;
  submittedByName: string;
  departmentName?: string;
  /** Paid already on its own line (asked with paid=1): how. On a voucher it is joined in, in full. */
  paid?: { paidOn: string; paymentMethod: string; accountName: string; reference: string };
}
