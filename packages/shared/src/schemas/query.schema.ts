import { z } from "zod";
import { quoteStatusSchema } from "./quotation.schema";
import { salesOrderStatusSchema } from "./sales-order.schema";

const toArray = (v: string | string[] | undefined): string[] | undefined =>
  v === undefined ? undefined : Array.isArray(v) ? v : [v];

/** Query-string boolean — z.coerce.boolean() treats the string "false" as true. */
const queryBool = z
  .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
  .transform((v) => v === true || v === "true" || v === "1")
  .optional();

/** Base list query — query-string params (all strings) coerced to typed values. */
export const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
  sort: z.string().optional(),
  dir: z.enum(["asc", "desc"]).default("desc"),
  q: z.string().trim().optional(),
  tagIds: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform(toArray),
});
export type ListQuery = z.infer<typeof listQuerySchema>;

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
  pageCount: number;
}
export interface Paginated<T> {
  data: T[];
  meta: PageMeta;
}

// ── Per-resource query schemas ──
export const customerQuerySchema = listQuerySchema.extend({
  status: z.enum(["active", "archived"]).optional(),
  /** "on" / "off": whether finance emails them (2026-11-16). */
  emails: z.enum(["on", "off"]).optional(),
});
export type CustomerQuery = z.infer<typeof customerQuerySchema>;

export const userQuerySchema = listQuerySchema.extend({
  /**
   * Up to 1,000 (2026-10-22): the salesperson pickers load everybody — at 100 a payroll of more than a hundred
   * lost everyone past the hundredth name (Vandana, Yamini …) from every picker.
   */
  pageSize: z.coerce.number().int().min(1).max(1000).default(10),
  status: z.enum(["active", "suspended"]).optional(),
  /**
   * Leave out accounts that exist only so a payroll employee can be named as a
   * salesperson.
   *
   * Opt-in, and used by the Users admin screen alone. Every other caller — the
   * salesperson pickers on invoices, quotations and commission structures, and
   * the mapping screen — needs those accounts and would break without them,
   * which is why this is not the default.
   */
  excludePayrollOnly: queryBool,
});
export type UserQuery = z.infer<typeof userQuerySchema>;

export const roleQuerySchema = listQuerySchema;
export type RoleQuery = z.infer<typeof roleQuerySchema>;

export const tagQuerySchema = listQuerySchema;
export type TagQuery = z.infer<typeof tagQuerySchema>;

export const departmentQuerySchema = listQuerySchema;
export type DepartmentQuery = z.infer<typeof departmentQuerySchema>;

export const quotationQuerySchema = listQuerySchema.extend({
  status: quoteStatusSchema.optional(),
  issueFrom: z.string().optional(),
  issueTo: z.string().optional(),
  expiryFrom: z.string().optional(),
  expiryTo: z.string().optional(),
});
export type QuotationQuery = z.infer<typeof quotationQuerySchema>;

export const salesOrderQuerySchema = listQuerySchema.extend({
  status: salesOrderStatusSchema.optional(),
});
export type SalesOrderQuery = z.infer<typeof salesOrderQuerySchema>;

import { invoiceStatusSchema, PAYMENT_METHODS } from "./invoice.schema";

/**
 * The account a list is narrowed to (2026-10-22): a Banking account's id, or "none" for the ones with no account.
 */
const bankAccountFilterSchema = z.union([z.literal("none"), z.string().regex(/^[a-f\d]{24}$/i, "Invalid bank account")]).optional();

export const invoiceQuerySchema = listQuerySchema.extend({
  status: invoiceStatusSchema.optional(),
  /** Filter by where the invoice has got to in approval, for the queue. */
  approval: z.enum(["not_required", "pending", "approved", "returned"]).optional(),
  salespersonId: z.string().optional(),
  issueFrom: z.string().optional(),
  issueTo: z.string().optional(),
  dueFrom: z.string().optional(),
  dueTo: z.string().optional(),
  /** Invoices with a payment by this method, or into this account ("none": one with no account) — 2026-10-22. */
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  bankAccountId: bankAccountFilterSchema,
  /** Only the pro-formas ("yes") or everything but them ("no") — VAT on payments received (2026-11-12). */
  proforma: z.enum(["yes", "no"]).optional(),
});
export type InvoiceQuery = z.infer<typeof invoiceQuerySchema>;

/**
 * Sales → Pro-formas & tax invoices → All tax documents (2026-11-12: "all in one place"): every tax document in one
 * list — an invoice by its date, a pro-forma's payments each by their tax invoice (TI-) and the day paid.
 */
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const taxDocumentQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  from: isoDay.optional(),
  to: isoDay.optional(),
  q: z.string().trim().max(100).optional(),
  /** Only the invoices, or only the payment tax invoices. */
  type: z.enum(["invoice", "ti"]).optional(),
  /** Only those whose invoice — for a TI, its pro-forma — still has something owed. */
  pending: z.enum(["yes"]).optional(),
  /**
   * Only what was paid in the invoice's own currency ("own"), in any other ("other"), or in one — its code
   * (2026-11-13). "aed" and "inr" as the filter was first sent.
   */
  paidIn: z.string().trim().regex(/^(own|other|[A-Za-z]{3})$/).optional(),
  /** Only those paid by one method (2026-11-18): a TI by its own payment's, an invoice by any of its payments'. */
  method: z.string().trim().regex(/^[a-z_]{2,40}$/, "Invalid payment method").optional(),
  /** Only one salesperson's (2026-11-25): the invoice's — for a TI, its pro-forma's. */
  salespersonId: z.string().trim().regex(/^[a-f\d]{24}$/i, "Invalid salesperson").optional(),
});
export type TaxDocumentQuery = z.infer<typeof taxDocumentQuerySchema>;

export const vendorQuerySchema = listQuerySchema.extend({
  status: z.enum(["active", "archived"]).optional(),
});
export type VendorQuery = z.infer<typeof vendorQuerySchema>;

export const poQuerySchema = listQuerySchema.extend({
  status: z.enum(["draft", "sent", "received", "billed", "cancelled"]).optional(),
  vendorId: z.string().optional(),
});
export type POQuery = z.infer<typeof poQuerySchema>;

export const billQuerySchema = listQuerySchema.extend({
  status: z.enum(["draft", "pending_approval", "approved", "partially_paid", "paid", "overdue", "voided"]).optional(),
  vendorId: z.string().optional(),
  overdue: queryBool,
  dueFrom: z.string().optional(),
  dueTo: z.string().optional(),
});
export type BillQuery = z.infer<typeof billQuerySchema>;

export const vendorCreditQuerySchema = listQuerySchema.extend({
  status: z.enum(["draft", "issued", "applied", "voided"]).optional(),
  vendorId: z.string().optional(),
});
export type VendorCreditQuery = z.infer<typeof vendorCreditQuerySchema>;

import {
  expenseStatusSchema,
  expensePaymentStatusSchema,
  expensePaymentMethodSchema,
} from "./expense.schema";

export const expenseQuerySchema = listQuerySchema.extend({
  status: expenseStatusSchema.optional(),
  paymentStatus: expensePaymentStatusSchema.optional(),
  /** Paid in part on a payment voucher, the rest still owed (2026-12-10). */
  partPaid: queryBool,
  /** Cancelled after payment (2026-12-10): "due" — money still owed back; "any" — every cancelled purchase. */
  refund: z.enum(["due", "any"]).optional(),
  /** Any category slug (a managed one, not only the old seven), and one of its subcategories (2026-10-21). */
  category: z.string().max(60).optional(),
  subcategory: z.string().max(60).optional(),
  submittedById: z.string().optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  projectName: z.string().optional(),
  costCentre: z.string().optional(),
  departmentId: z.string().optional(),
  /** Expenses for one salesperson (2026-10-21). */
  salespersonId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  isRecurring: queryBool,
  /** Paid by this method, or from this account ("none": no account) — 2026-10-22. */
  paymentMethod: expensePaymentMethodSchema.optional(),
  /** Where it came from (2026-10-23): typed here, a bill, HRMS, or the old books. */
  source: z.enum(["typed", "bill", "hrms", "import"]).optional(),
  bankAccountId: bankAccountFilterSchema,
  /** Its bank statement date: entered at reconciliation, or still pending (2026-10-23). */
  statement: z.enum(["pending", "entered"]).optional(),
  /** Its bank statement date between these days (YYYY-MM-DD, both included) — only expenses that have one. */
  statementFrom: z.string().optional(),
  statementTo: z.string().optional(),
  /* A category budget's breakdown in the split pane (2026-11-09), to match its Spent: one currency; with
     `subcategory` = NO_SUBCATEGORY, the expenses filed with none; `pnl`, only what counts in the profit and loss. */
  currency: z.string().length(3).optional(),
  pnl: queryBool,
});
export type ExpenseQuery = z.infer<typeof expenseQuerySchema>;
/** The `subcategory` filter for an expense filed with no subcategory — no slug starts with "_". */
export const NO_SUBCATEGORY = "_none";

import { bankAccountTypeSchema, bankTransactionStatusSchema } from "./banking.schema";

export const bankAccountQuerySchema = listQuerySchema.extend({
  accountType: bankAccountTypeSchema.optional(),
  isActive: queryBool,
  currency: z.string().optional(),
});
export type BankAccountQuery = z.infer<typeof bankAccountQuerySchema>;

export const bankTransactionQuerySchema = listQuerySchema.extend({
  status: bankTransactionStatusSchema.optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  isReconciled: queryBool,
  source: z.enum(["manual", "import"]).optional(),
  /** What it was for (2026-10-22): an expense category's slug — its own or its expense's — or "none" for money out with none. */
  category: z.string().max(60).optional(),
  subcategory: z.string().max(60).optional(),
  /**
   * How it was paid (2026-12-09): the method of the invoice payment or the expense that made the line. `tagIds`
   * (listQuerySchema) are its invoice's tags. Each kept, or — `methodsNot` / `tagsNot` — left out. A line nothing
   * recorded made (typed by hand, a transfer, an unmatched statement line) has neither: gone when kept, there when left out.
   */
  methods: z.union([z.string(), z.array(z.string())]).optional().transform(toArray),
  methodsNot: queryBool,
  tagsNot: queryBool,
});
export type BankTransactionQuery = z.infer<typeof bankTransactionQuerySchema>;

import { itemTypeSchema, movementTypeSchema } from "./inventory.schema";

export const itemQuerySchema = listQuerySchema.extend({
  type: itemTypeSchema.optional(),
  trackStock: queryBool,
  isActive: queryBool,
  lowStock: queryBool,
  warehouseId: z.string().optional(),
});
export type ItemQuery = z.infer<typeof itemQuerySchema>;

export const warehouseQuerySchema = listQuerySchema.extend({
  isActive: queryBool,
});
export type WarehouseQuery = z.infer<typeof warehouseQuerySchema>;

export const priceListQuerySchema = listQuerySchema;
export type PriceListQuery = z.infer<typeof priceListQuerySchema>;

export const stockMovementQuerySchema = listQuerySchema.extend({
  movementType: movementTypeSchema.optional(),
  warehouseId: z.string().optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
});
export type StockMovementQuery = z.infer<typeof stockMovementQuerySchema>;
