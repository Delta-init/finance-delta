import { z } from "zod";
import { expenseAttachmentInputSchema } from "./expense.schema";
import { listQuerySchema } from "./query.schema";

/*
 * Unidentified receipts (the user, 2026-12-12): money that came into a bank account before anybody said whose it is.
 * It is held as a current liability — never revenue — so the bank line is reconciled at once. When Sales or CS send
 * the payment and finance records it, the payment is allocated from the receipt: it takes the receipt's bank line
 * instead of a line of its own, so the money is in the account once. Part identified, the rest stays open; allocated
 * wrongly, it is taken back with a reason; sent back to the sender, the money out is recorded and it closes.
 */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, "Not a valid id");
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the date");

export const unidentifiedReceiptStatusSchema = z.enum(["open", "part_allocated", "allocated", "returned", "voided"]);
export type UnidentifiedReceiptStatus = z.infer<typeof unidentifiedReceiptStatusSchema>;

export const UNIDENTIFIED_RECEIPT_STATUS_LABELS: Record<UnidentifiedReceiptStatus, string> = {
  open: "Open",
  part_allocated: "Part allocated",
  allocated: "Allocated",
  returned: "Returned",
  voided: "Voided",
};

/** Ageing of what is still open, by days since it came in. */
export const UNIDENTIFIED_AGE_BANDS = [
  { key: "d0_3", label: "0–3 days", min: 0, max: 3 },
  { key: "d4_7", label: "4–7 days", min: 4, max: 7 },
  { key: "d8_15", label: "8–15 days", min: 8, max: 15 },
  { key: "d16", label: "Above 15 days", min: 16, max: Infinity },
] as const;

/**
 * Made from a money-in line already in the account (`bankTransactionId`) — a statement line imported, or one typed —
 * or with its own line, from the account, day and amount (as from a reconciliation's statement line).
 */
export const createUnidentifiedReceiptSchema = z.object({
  bankTransactionId: objectId.optional(),
  bankAccountId: objectId.optional(),
  receivedOn: isoDay.optional(),
  amountMinor: z.number().int().positive("Enter the amount").optional(),
  reference: z.string().trim().max(200).optional(),
  pspReference: z.string().trim().max(200).optional(),
  description: z.string().trim().max(300).optional(),
  notes: z.string().max(1000).optional(),
  attachments: z.array(expenseAttachmentInputSchema).max(10).optional(),
}).refine((v) => !!v.bankTransactionId || (!!v.bankAccountId && !!v.receivedOn && !!v.amountMinor), {
  message: "Pick the bank line, or give the account, the day and the amount",
});
export type CreateUnidentifiedReceiptInput = z.infer<typeof createUnidentifiedReceiptSchema>;

/** Who is finding out whose it is, and what is known so far. `customerId`: held for that customer (an advance). */
export const updateUnidentifiedReceiptSchema = z.object({
  departmentId: objectId.nullable().optional(),
  assignedToId: objectId.nullable().optional(),
  customerId: objectId.nullable().optional(),
  pspReference: z.string().trim().max(200).optional(),
  description: z.string().trim().max(300).optional(),
  notes: z.string().max(1000).optional(),
  attachments: z.array(expenseAttachmentInputSchema).max(10).optional(),
});
export type UpdateUnidentifiedReceiptInput = z.infer<typeof updateUnidentifiedReceiptSchema>;

/** A payment recorded on an invoice, allocated from the receipt: it takes the receipt's line. */
export const allocateUnidentifiedReceiptSchema = z.object({
  invoiceId: objectId,
  paymentId: objectId,
});
export type AllocateUnidentifiedReceiptInput = z.infer<typeof allocateUnidentifiedReceiptSchema>;

export const unallocateUnidentifiedReceiptSchema = z.object({
  reason: z.string().trim().min(3, "Say why it is taken back").max(500),
});
export type UnallocateUnidentifiedReceiptInput = z.infer<typeof unallocateUnidentifiedReceiptSchema>;

/** Sent back to whoever sent it: what is still open leaves the account on that day. */
export const returnUnidentifiedReceiptSchema = z.object({
  returnedOn: isoDay,
  reference: z.string().trim().max(200).optional(),
  reason: z.string().trim().min(3, "Say why it went back").max(500),
});
export type ReturnUnidentifiedReceiptInput = z.infer<typeof returnUnidentifiedReceiptSchema>;

export const voidUnidentifiedReceiptSchema = z.object({
  reason: z.string().trim().min(3, "Say why it is voided").max(500),
});
export type VoidUnidentifiedReceiptInput = z.infer<typeof voidUnidentifiedReceiptSchema>;

export const unidentifiedReceiptQuerySchema = listQuerySchema.extend({
  status: z.enum(["open", "part_allocated", "allocated", "returned", "voided", "pending"]).optional(),
  bankAccountId: objectId.optional(),
  departmentId: objectId.optional(),
  assignedToId: objectId.optional(),
  age: z.enum(["d0_3", "d4_7", "d8_15", "d16"]).optional(),
  dateFrom: isoDay.optional(),
  dateTo: isoDay.optional(),
  sort: z.enum(["number", "date", "amount", "left", "age"]).optional(),
});
export type UnidentifiedReceiptQuery = z.infer<typeof unidentifiedReceiptQuerySchema>;

export interface UnidentifiedReceiptAllocation {
  id: string;
  invoiceId: string;
  invoiceNumber: string;
  paymentId: string;
  customerName: string;
  amountMinor: number;
  allocatedAt: string;
  allocatedByName: string;
  /** Taken back: when, by whom, why. */
  reversed?: { at: string; byName: string; reason: string };
}

export interface UnidentifiedReceipt {
  id: string;
  receiptNumber: string;
  status: UnidentifiedReceiptStatus;
  receivedOn: string;
  bankAccountId: string;
  accountName: string;
  currency: string;
  amountMinor: number;
  allocatedMinor: number;
  /** Still unidentified: the liability. */
  leftMinor: number;
  /** Days since it came in (for one still pending, to today). */
  pendingDays: number;
  reference: string;
  pspReference: string;
  description: string;
  notes: string;
  department?: { id: string; name: string };
  assignedTo?: { id: string; name: string };
  /** Held for this customer — an advance until it is allocated to their payment. */
  customer?: { id: string; name: string };
  bankLine?: { id: string; reconciled: boolean; statementDate?: string };
  allocations: UnidentifiedReceiptAllocation[];
  attachments: { name: string; url: string; key?: string; size?: number; mimeType?: string }[];
  returned?: { on: string; reference: string; reason: string; byName: string };
  voided?: { at: string; byName: string; reason: string };
  createdByName: string;
  createdAt: string;
}

export interface UnidentifiedReceiptSummary {
  /** Per currency: what is still unidentified, how many, and by age. */
  byCurrency: { currency: string; count: number; leftMinor: number; bands: { key: string; label: string; count: number; leftMinor: number }[] }[];
}

/** An invoice payment that could be the money of a receipt (or a receipt that could be a payment's). */
export interface UnidentifiedReceiptCandidate {
  invoiceId: string;
  invoiceNumber: string;
  paymentId: string;
  customerName: string;
  paidOn: string;
  method: string;
  reference: string;
  accountName: string;
  /** What landed in the account, in its currency — what the receipt gives it. */
  amountMinor: number;
  currency: string;
  /** Same amount, account and within 5 days of the receipt. */
  strong: boolean;
  /** Why it can't be allocated (its own line reconciled, allocated already, another currency…) — none when it can. */
  blocked?: string;
}
