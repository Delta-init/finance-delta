import { declaredSide } from "../integrations/declared-side";
import { Types, type PipelineStage } from "mongoose";
import {
  computeInvoiceLine,
  sumInvoiceTotals,
  roundingAdjustmentMinor,
  toBaseMinor,
  approvalBlocksSending,
  approvalBlocksEditing,
  enrolmentAcademy,
  enrolmentCrm,
  type CreateInvoiceInput,
  type DeclaredPayment,
  type Invoice as InvoiceDTO,
  type InvoiceQuery,
  type InvoiceSummary,
  type InvoiceListSummary,
  type InvoiceListSummaryCurrency,
  type MoneyByCurrency,
  type InvoiceStatus,
  type Paginated,
  type RecordPaymentInput,
  type UpdateInvoiceInput,
} from "@delta/shared";
import { AppError } from "../../lib/http";
import { assertOwned, scopeFilter, type Scope } from "../../lib/ownership";
import { cancellationView, refuseIfCancelled } from "../customer-refund/customer-refund.service";
import {
  notifyApprovers,
  notifyDecided,
} from "./approval-notify.service";
import { buildSort, pageMeta, searchOr, skipFor } from "../../lib/paginate";
import { throughDay } from "../../lib/day-range";
import { resolveTagIds, toTagRefs } from "../../lib/tags";
import { nextNumber } from "../sequence/sequence.service";
import { invoiceNumberingFor, invoiceComputationDefaults } from "../organization/organization.service";
import { Customer } from "../customer/customer.model";
import { User } from "../user/user.model";
import { Organization } from "../organization/organization.model";
import { Invoice, type InvoiceDoc } from "./invoice.model";
import { assertReferenceFree, repeatedReference, requireReference } from "./payment-reference";
import { sendInvoiceEmail } from "../../lib/email";
import { getExchangeRate } from "../../lib/exchange-rate";
import { scheduleReminders, cancelReminders } from "../../jobs/reminder.worker";
import { applyInstalmentDue } from "./instalments";
import { lateView } from "../late-entry/late-entry.model";
import { lateForDate, openLateEntry, withdrawLateFor, type LateActor } from "../late-entry/late-entry.service";
import { closePaidInOtherCurrency, emailTaxInvoices, foreignPaymentsStage, isVatFreePayment, noteCancelledTaxInvoice, stampTaxInvoices, startsProforma, stripVatForOtherCurrency, vatOnPaymentsFor } from "./payment-tax-invoice";

/**
 * Tell CS Portal the enrolment's money changed, if its student went
 * there (modules/integrations/commission-fee-update.service). Queued, never
 * awaited by the caller's answer, never throws.
 */
function feeUpdate(invoice: Parameters<typeof import("../integrations/commission-fee-update.service").queueFeeUpdate>[0], reason: string, opts: { deleted?: boolean } = {}): void {
  void import("../integrations/commission-fee-update.service")
    .then((m) => m.queueFeeUpdate(invoice, reason, opts))
    .catch(() => undefined);
}
import { bonusCurrency, formatMoney, formatOriginalPayment, normalizeReference, PAYMENT_METHODS, referenceProblem } from "@delta/shared";
import {
  assertLineMovable, paymentAccountsOf, removePaymentLine, resolvePaymentAccount, stampAccount, syncPaymentLine,
} from "./payment-bank";

/** Lazily compute overdue: sent/viewed past due date with unpaid balance. */
function effectiveStatus(doc: InvoiceDoc): InvoiceStatus {
  const stored = doc.status as InvoiceStatus;
  if (
    (stored === "sent" || stored === "viewed" || stored === "partial") &&
    doc.dueDate &&
    doc.dueDate.getTime() < Date.now() &&
    (doc.amountPaidMinor ?? 0) < (doc.totalMinor ?? 0)
  ) {
    return "overdue";
  }
  return stored;
}

const dateOnly = (d: Date) => d.toISOString().slice(0, 10);

/**
 * The bonus and the declared balance, where the enrolment recorded them — absent, not zero, where it did not.
 * The bonus's currency: its own, or USD for a sales CRM's close that sent none (bonusCurrency); absent for
 * one typed here without one, which the screens show in the invoice's currency.
 */
function enrolmentBonusDTO(enrolment: unknown, source?: string): { bonus?: { given: boolean; amountMinor: number; currency?: string }; declaredBalanceMinor?: number } {
  const e = enrolment as { crm?: string; bonus?: { given?: boolean; amountMinor?: number; currency?: string } | null; declaredBalanceMinor?: number | null };
  const currency = e.bonus && (e.bonus.currency || enrolmentCrm(e.crm, source)) ? bonusCurrency(e, undefined, source) : undefined;
  return {
    ...(e.bonus ? { bonus: { given: Boolean(e.bonus.given), amountMinor: e.bonus.amountMinor ?? 0, ...(currency ? { currency } : {}) } } : {}),
    ...(typeof e.declaredBalanceMinor === "number" ? { declaredBalanceMinor: e.declaredBalanceMinor } : {}),
  };
}

/** The sales note and when it last changed, where there is one. */
function salesNoteDTO(enrolment: unknown): { salesNote?: string; salesNoteUpdatedAt?: string } {
  const e = enrolment as { salesNote?: string | null; salesNoteUpdatedAt?: Date | null };
  if (!e.salesNote) return {};
  return {
    salesNote: e.salesNote,
    ...(e.salesNoteUpdatedAt ? { salesNoteUpdatedAt: new Date(e.salesNoteUpdatedAt).toISOString() } : {}),
  };
}

type StoredDeclaredPayment = {
  method: DeclaredPayment["method"];
  amountMinor: number;
  paidOn?: string;
  receipt?: { name?: string; url?: string; key?: string; size?: number; mimeType?: string } | null;
  /** Paid in another currency and converted at the close — see declaredPaymentSchema. */
  original?: { currency: string; amountMinor: number; rate: number } | null;
};

/**
 * The academy an enrolment was sold for: as recorded, else worked out from the
 * CRM that sold it. Nothing for an enrolment typed here — no close chose one.
 */
function enrolmentAcademyDTO(doc: unknown): { academy?: "dubai" | "bangalore" } {
  const d = doc as { enrolment?: { crm?: string; academy?: string } | null; external?: { source?: string } };
  const crm = enrolmentCrm(d.enrolment?.crm, d.external?.source);
  if (!crm && !d.enrolment?.academy) return {};
  return { academy: enrolmentAcademy(d.enrolment?.academy, crm) };
}

/**
 * A pro-forma (VAT on payments received, payment-tax-invoice.ts): when it became one, and the tax invoices of payments
 * since taken off it — kept, a TI number once issued never being reused.
 */
function proformaView(doc: unknown): Pick<InvoiceDTO, "proforma" | "cancelledTaxInvoices"> {
  const d = doc as {
    proforma?: { at?: Date } | null;
    cancelledTaxInvoices?: Array<{ number: string; amountMinor: number; taxMinor: number; paidOn: Date; cancelledAt: Date }> | null;
  };
  const c = d.cancelledTaxInvoices ?? [];
  return {
    proforma: d.proforma?.at ? { at: new Date(d.proforma.at).toISOString() } : null,
    ...(c.length
      ? {
          cancelledTaxInvoices: c.map((x) => ({
            number: x.number, amountMinor: x.amountMinor, taxMinor: x.taxMinor,
            paidOn: dateOnly(new Date(x.paidOn)), cancelledAt: new Date(x.cancelledAt).toISOString(),
          })),
        }
      : {}),
  };
}

/** Each payment declared at the close, and what the approval did with them — absent where the enrolment has none. */
function declaredPaymentsDTO(enrolment: unknown): Pick<NonNullable<InvoiceDTO["enrolment"]>, "declaredPayments" | "declaredPaymentsOnApproval"> {
  const e = enrolment as {
    declaredPayments?: StoredDeclaredPayment[] | null;
    declaredPaymentsOnApproval?: { state?: "recorded" | "skipped"; reason?: string; at?: Date } | null;
  };
  return {
    ...(e.declaredPayments?.length
      ? {
          declaredPayments: e.declaredPayments.map((p) => ({
            method: p.method,
            amountMinor: p.amountMinor,
            ...(p.paidOn ? { paidOn: p.paidOn } : {}),
            ...(p.receipt?.url && p.receipt.key
              ? { receipt: { name: p.receipt.name ?? "Receipt", url: p.receipt.url, key: p.receipt.key, size: p.receipt.size, mimeType: p.receipt.mimeType } }
              : {}),
            ...(p.original?.currency
              ? { original: { currency: p.original.currency, amountMinor: p.original.amountMinor, rate: p.original.rate } }
              : {}),
          })),
        }
      : {}),
    ...(e.declaredPaymentsOnApproval?.state
      ? {
          declaredPaymentsOnApproval: {
            state: e.declaredPaymentsOnApproval.state,
            ...(e.declaredPaymentsOnApproval.reason ? { reason: e.declaredPaymentsOnApproval.reason } : {}),
            ...(e.declaredPaymentsOnApproval.at ? { at: new Date(e.declaredPaymentsOnApproval.at).toISOString() } : {}),
          },
        }
      : {}),
  };
}

export function toDTO(doc: InvoiceDoc): InvoiceDTO {
  const del = (doc as unknown as Record<string, unknown>).emailDelivery as
    | { state?: string; at?: Date; messageId?: string; error?: string }
    | undefined;
  return {
    id: doc._id.toString(),
    emailDelivery: del?.state
      ? {
          state: del.state as NonNullable<InvoiceDTO["emailDelivery"]>["state"],
          at: del.at ? new Date(del.at).toISOString() : "",
          messageId: del.messageId ?? "",
          error: del.error ?? "",
        }
      : undefined,
    invoiceNumber: doc.invoiceNumber,
    customerId: doc.customerId.toString(),
    customerName: doc.customerName,
    salespersonId: doc.salespersonId.toString(),
    salespersonName: doc.salespersonName,
    enrolment: doc.enrolment
      ? {
          course: doc.enrolment.course,
          modeOfStudy: doc.enrolment.modeOfStudy,
          language: doc.enrolment.language,
          meetingById: doc.enrolment.meetingById ? String(doc.enrolment.meetingById) : undefined,
          meetingBy: doc.enrolment.meetingBy ?? "",
          lmsCourseSlug: (doc.enrolment as { lmsCourseSlug?: string }).lmsCourseSlug ?? "",
          declaredPaidMinor: doc.enrolment.declaredPaidMinor ?? 0,
          declaredPaymentMethod: doc.enrolment.declaredPaymentMethod ?? undefined,
          ...declaredPaymentsDTO(doc.enrolment),
          ...enrolmentBonusDTO(doc.enrolment, (doc as { external?: { source?: string } }).external?.source),
          // The CRM that sold it, worked out from the source where it never said.
          crm: enrolmentCrm((doc.enrolment as { crm?: string }).crm, (doc as { external?: { source?: string } }).external?.source) ?? undefined,
          // The academy it was sold for — for a sales CRM's enrolment, or one that recorded it.
          ...enrolmentAcademyDTO(doc),
          // The sales person's note — for the screens here only, never the client's invoice.
          ...salesNoteDTO(doc.enrolment),
        }
      : undefined,
    approval: approvalDTO(doc),
    attachments: ((doc as unknown as { attachments?: unknown[] }).attachments ?? []).map((a) => {
      const r = a as Record<string, unknown>;
      return {
        name: r.name as string,
        url: r.url as string,
        key: r.key as string | undefined,
        size: r.size as number | undefined,
        mimeType: r.mimeType as string | undefined,
        uploadedAt: r.uploadedAt ? new Date(r.uploadedAt as Date).toISOString() : undefined,
      };
    }),
    // What finance flagged when a sales CRM handed it over, for the approval panel.
    flags: [...((doc as unknown as { external?: { flags?: string[] } }).external?.flags ?? [])],
    reference: doc.reference ?? "",
    status: effectiveStatus(doc),
    issueDate: dateOnly(doc.issueDate),
    dueDate: dateOnly(doc.dueDate),
    currency: doc.currency ?? "AED",
    lineItems: doc.lineItems as InvoiceDTO["lineItems"],
    subtotalMinor: doc.subtotalMinor ?? 0,
    discountTotalMinor: doc.discountTotalMinor ?? 0,
    taxBreakdown: (doc.taxBreakdown as { code: string; amountMinor: number }[]) ?? [],
    taxTotalMinor: doc.taxTotalMinor ?? 0,
    roundOffMinor: (doc as unknown as { roundOffMinor?: number }).roundOffMinor ?? 0,
    totalMinor: doc.totalMinor ?? 0,
    amountPaidMinor: doc.amountPaidMinor ?? 0,
    balanceMinor: doc.balanceMinor ?? 0,
    notes: doc.notes ?? "",
    terms: doc.terms ?? "",
    tags: toTagRefs(doc.tagIds),
    branding: doc.branding as InvoiceDTO["branding"],
    progress: doc.progress as InvoiceDTO["progress"] ?? null,
    recurring: doc.recurring
      ? {
          frequency: doc.recurring.frequency as "weekly" | "monthly" | "annually",
          startDate: dateOnly(doc.recurring.startDate),
          endDate: doc.recurring.endDate ? dateOnly(doc.recurring.endDate) : undefined,
          nextRunAt: dateOnly(doc.recurring.nextRunAt),
          isActive: doc.recurring.isActive ?? true,
        }
      : null,
    payments: ((doc.payments as unknown[]) ?? []).map((p) => {
      const pm = p as {
        _id: { toString(): string };
        method: string;
        amountMinor: number;
        paidOn: Date;
        reference: string;
        notes: string;
        accountName?: string;
        chargesMinor?: number;
        emi?: {
          bank?: string;
          tenureMonths?: number;
          monthlyAmountMinor?: number;
          interestPct?: number;
          processingFeeMinor?: number;
          transactionId?: string;
        };
        proofUrl?: string;
        proofKey?: string;
        receiptNumber?: string;
        taxInvoice?: { number?: string; netMinor?: number; taxMinor?: number; issuedAt?: Date } | null;
        original?: { currency?: string; amountMinor?: number; rate?: number } | null;
        vatFree?: boolean | null;
        bankAccountId?: { toString(): string } | null;
        bankTransactionId?: { toString(): string } | null;
        bankAmountMinor?: number | null;
        bankCurrency?: string;
        bankNote?: string;
        lateEntry?: unknown;
        createdAt: Date;
      };
      return {
        id: pm._id.toString(),
        method: pm.method as InvoiceDTO["payments"][0]["method"],
        amountMinor: pm.amountMinor,
        paidOn: dateOnly(pm.paidOn),
        reference: pm.reference ?? "",
        notes: pm.notes ?? "",
        accountName: pm.accountName ?? "",
        chargesMinor: pm.chargesMinor ?? 0,
        emi: pm.emi
          ? {
              bank: pm.emi.bank ?? "",
              tenureMonths: pm.emi.tenureMonths ?? 0,
              monthlyAmountMinor: pm.emi.monthlyAmountMinor ?? 0,
              interestPct: pm.emi.interestPct ?? 0,
              processingFeeMinor: pm.emi.processingFeeMinor ?? 0,
              transactionId: pm.emi.transactionId ?? "",
            }
          : undefined,
        proofUrl: pm.proofUrl || undefined,
        ...(pm.receiptNumber ? { receiptNumber: pm.receiptNumber } : {}),
        ...((pm as unknown as { statementDate?: Date | null }).statementDate ? { statementDate: dateOnly((pm as unknown as { statementDate: Date }).statementDate) } : {}),
        ...(pm.taxInvoice?.number ? {
          taxInvoice: {
            number: pm.taxInvoice.number, netMinor: pm.taxInvoice.netMinor ?? 0, taxMinor: pm.taxInvoice.taxMinor ?? 0,
            issuedAt: new Date(pm.taxInvoice.issuedAt ?? pm.paidOn).toISOString(),
          },
        } : {}),
        ...(pm.original?.currency ? { original: { currency: pm.original.currency, amountMinor: pm.original.amountMinor ?? 0, rate: pm.original.rate ?? 0 } } : {}),
        ...(pm.vatFree ? { vatFree: true } : {}),
        ...(pm.bankAccountId
          ? {
              bankAccountId: pm.bankAccountId.toString(),
              ...(pm.bankAmountMinor ? { bankAmountMinor: pm.bankAmountMinor } : {}),
              ...(pm.bankCurrency ? { bankCurrency: pm.bankCurrency } : {}),
              inBank: Boolean(pm.bankTransactionId),
              ...(pm.bankNote ? { bankNote: pm.bankNote } : {}),
            }
          : {}),
        ...(lateView(pm.lateEntry) ? { lateEntry: lateView(pm.lateEntry) } : {}),
        // An old-books invoice's payment was inserted without timestamps (2026-10-24: the Invoices list sorted by number
        // answered 500): its paid date stands in.
        createdAt: new Date((pm.createdAt as Date | undefined) ?? pm.paidOn).toISOString(),
      };
    }),
    sourceQuoteId: doc.sourceQuoteId?.toString(),
    ...proformaView(doc),
    cancellation: cancellationView(doc),
    locale: (doc as unknown as { locale?: string }).locale ?? "en",
    exchangeRate: (doc as unknown as { exchangeRate?: number }).exchangeRate ?? 1,
    baseTotalMinor: (doc as unknown as { baseTotalMinor?: number }).baseTotalMinor
      ?? (doc.totalMinor ?? 0),
    taxInclusive: (doc as unknown as { taxInclusive?: boolean }).taxInclusive ?? false,
    createdAt: doc.createdAt.toISOString(),
  };
}

/**
 * The approval as the client sees it.
 *
 * Defaulted for invoices raised before approval existed: they went out under
 * the old rules and must not now read as waiting for somebody.
 */
function approvalDTO(doc: unknown): InvoiceDTO["approval"] {
  const a = (doc as { approval?: Record<string, unknown> }).approval;
  return {
    state: (a?.state as InvoiceDTO["approval"]["state"]) ?? "not_required",
    byId: a?.byId ? String(a.byId) : undefined,
    byName: (a?.byName as string) ?? undefined,
    at: a?.at ? new Date(a.at as Date).toISOString() : undefined,
    returnedReason: (a?.returnedReason as string) ?? undefined,
    submittedAt: a?.submittedAt ? new Date(a.submittedAt as Date).toISOString() : undefined,
  };
}

/**
 * The HSN/SAC each of these catalogue items is sold under.
 *
 * One query for the whole invoice rather than one per line. Items that carry
 * no code of their own are simply absent, and the caller falls back.
 */
async function itemHsnSacFor(
  orgId: string,
  lines: { itemId?: string }[],
): Promise<Map<string, string>> {
  const ids = [...new Set(lines.map((l) => l.itemId).filter(Boolean) as string[])];
  if (ids.length === 0) return new Map();
  const { Item } = await import("../inventory/item.model");
  const items = await Item.find({ organizationId: orgId, _id: { $in: ids } })
    .select("hsnSac")
    .lean();
  return new Map(
    items
      .map((i) => [String(i._id), ((i as { hsnSac?: string }).hsnSac ?? "").trim()] as const)
      .filter(([, code]) => code.length > 0),
  );
}

function buildLines(
  raw: CreateInvoiceInput["lineItems"],
  taxInclusive = false,
  opts: { roundTotals?: boolean; defaultHsnSac?: string; itemHsnSac?: Map<string, string> } = {},
) {
  const { roundTotals = false, defaultHsnSac = "", itemHsnSac } = opts;
  const lineItems = raw.map((l) => {
    const b = computeInvoiceLine({ ...l, taxInclusive });
    return {
      description: l.description,
      quantity: l.quantity,
      unitPriceMinor: l.unitPriceMinor,
      discountPct: l.discountPct ?? 0,
      itemId: l.itemId,
      warehouseId: l.warehouseId,
      /*
       * Three places, most specific first.
       *
       * What was typed on the line wins; otherwise the catalogue item's own
       * code, because the code belongs to the thing being sold and two courses
       * on one invoice can differ; otherwise the organization's default, so a
       * single-service business types it once in Settings rather than on every
       * line of every invoice.
       */
      hsnSac:
        l.hsnSac?.trim() ||
        (l.itemId ? itemHsnSac?.get(String(l.itemId))?.trim() : "") ||
        defaultHsnSac,
      taxes: b.taxes,
      lineSubtotalMinor: b.lineSubtotalMinor,
      discountMinor: b.discountMinor,
      taxableMinor: b.taxableMinor,
      taxTotalMinor: b.taxTotalMinor,
      lineTotalMinor: b.lineTotalMinor,
    };
  });
  const summed = sumInvoiceTotals(raw.map((l) => ({ ...l, taxInclusive })));

  // The adjustment is folded into the total rather than shown beside it, so
  // that the figure the client is asked to pay is the one the invoice is worth.
  // Subtotal, tax and round-off still reconcile to it exactly.
  const roundOffMinor = roundTotals ? roundingAdjustmentMinor(summed.totalMinor) : 0;
  const totals = {
    ...summed,
    roundOffMinor,
    totalMinor: summed.totalMinor + roundOffMinor,
  };
  return { lineItems, totals };
}

async function findDoc(orgId: string, id: string) {
  const doc = await Invoice.findOne({ _id: id, organizationId: orgId });
  if (!doc) throw new AppError("NOT_FOUND", "Invoice not found");
  return doc;
}

const SORT = {
  number: "invoiceNumber",
  customer: "customerName",
  salesperson: "salespersonName",
  issue: "issueDate",
  due: "dueDate",
  status: "status",
  total: "totalMinor",
  createdAt: "createdAt",
} as const;

/**
 * What is owed to somebody and what is waiting on them.
 *
 * Aggregated in the database rather than counted from a page of results: a
 * counsellor with two hundred enrolments is exactly the person who needs the
 * figure, and summing one page would quietly under-report for them.
 *
 * Grouped by currency because an organization may bill in more than one, and a
 * single total mixing dirhams with rupees is a wrong number rather than a
 * rounded one.
 */
export async function invoiceSummary(orgId: string, scope: Scope): Promise<InvoiceSummary> {
  const mine = { organizationId: new Types.ObjectId(orgId), ...scopeFilter(scope, "salespersonId") };
  const now = new Date();
  const owing = { status: { $in: ["sent", "viewed", "partial", "overdue"] }, balanceMinor: { $gt: 0 } };

  const byCurrency = (field: string): PipelineStage[] => [
    { $group: { _id: "$currency", minor: { $sum: field }, count: { $sum: 1 } } },
    { $sort: { minor: -1 } },
  ];
  const shape = (rows: { _id: string | null; minor: number; count: number }[]): MoneyByCurrency[] =>
    rows.map((r) => ({ currency: r._id ?? "AED", minor: r.minor, count: r.count }));

  const [outstanding, overdue, collected, awaitingApproval, returned] = await Promise.all([
    Invoice.aggregate([{ $match: { ...mine, ...owing } }, ...byCurrency("$balanceMinor")]),
    Invoice.aggregate([
      { $match: { ...mine, ...owing, dueDate: { $lt: now } } },
      ...byCurrency("$balanceMinor"),
    ]),
    // Money the counsellor says they took that nobody has recorded yet. The
    // difference, not the declared figure — a part-recorded payment still
    // leaves the remainder outstanding with them.
    Invoice.aggregate([
      {
        $match: {
          ...mine,
          "enrolment.declaredPaidMinor": { $gt: 0 },
          $expr: { $gt: ["$enrolment.declaredPaidMinor", { $ifNull: ["$amountPaidMinor", 0] }] },
        },
      },
      {
        $group: {
          _id: "$currency",
          minor: { $sum: { $subtract: ["$enrolment.declaredPaidMinor", { $ifNull: ["$amountPaidMinor", 0] }] } },
          count: { $sum: 1 },
        },
      },
      { $sort: { minor: -1 } } as PipelineStage,
    ]),
    Invoice.countDocuments({ ...mine, "approval.state": "pending" }),
    Invoice.countDocuments({ ...mine, "approval.state": "returned" }),
  ]);

  return {
    outstanding: shape(outstanding),
    overdue: shape(overdue),
    collectedNotRecorded: shape(collected),
    awaitingApproval,
    returned,
  };
}

/**
 * What the Invoices list's filters match — the table, its export and its cards (2026-10-22) all ask with this one,
 * so they cannot disagree.
 */
/**
 * A payment by the method asked for, into the account asked for (2026-10-22: "filter for the payment mode with bank").
 * The account is its link, or — on a payment from before payments were linked to Banking — the account's name as
 * typed; "none" is a payment in no account. Both on the same payment: "by card into Delta Bank".
 */
async function paymentListFilter(orgId: string, query: InvoiceQuery): Promise<Record<string, unknown> | null> {
  const want: Record<string, unknown>[] = [];
  if (query.paymentMethod) want.push({ method: query.paymentMethod });
  if (query.bankAccountId === "none") {
    want.push({ bankAccountId: null }, { $or: [{ accountName: "" }, { accountName: null }] });
  } else if (query.bankAccountId) {
    const { BankAccount } = await import("../banking/bank-account.model");
    const acc = await BankAccount.findOne({ _id: query.bankAccountId, organizationId: orgId }).select("accountName").lean<{ accountName?: string }>();
    const id = new Types.ObjectId(query.bankAccountId);
    want.push(acc?.accountName ? { $or: [{ bankAccountId: id }, { bankAccountId: null, accountName: acc.accountName }] } : { bankAccountId: id });
  }
  return want.length ? { payments: { $elemMatch: { $and: want } } } : null;
}

async function invoiceListFilter(orgId: string, query: InvoiceQuery, scope: Scope): Promise<Record<string, unknown>> {
  const now = new Date();
  const and: Record<string, unknown>[] = [];
  const or = searchOr(query.q, ["invoiceNumber", "customerName", "salespersonName", "reference"]);
  if (or) and.push({ $or: or });

  if (query.status === "overdue") {
    and.push({ status: { $in: ["sent", "viewed", "partial"] }, dueDate: { $lt: now } });
  } else if (query.status) {
    and.push({ status: query.status });
  }

  // An invoice raised before approval existed has no block at all, and reads
  // as needing nobody — so asking for "not_required" must include it.
  if (query.approval === "not_required") {
    and.push({ $or: [{ "approval.state": "not_required" }, { approval: { $exists: false } }] });
  } else if (query.approval) {
    and.push({ "approval.state": query.approval });
  }

  if (query.salespersonId) and.push({ salespersonId: new Types.ObjectId(query.salespersonId) });
  if (query.issueFrom) and.push({ issueDate: { $gte: new Date(query.issueFrom) } });
  if (query.issueTo) and.push({ issueDate: throughDay(query.issueTo) });
  if (query.dueFrom) and.push({ dueDate: { $gte: new Date(query.dueFrom) } });
  if (query.dueTo) and.push({ dueDate: throughDay(query.dueTo) });
  if (query.tagIds?.length) and.push({ tagIds: { $in: query.tagIds } });
  const paid = await paymentListFilter(orgId, query);
  if (paid) and.push(paid);
  // Pro-formas — part-paid enrolments whose VAT goes on each payment's tax invoice — or everything but them
  // (2026-11-12). The same test as Sales → Pro-formas & TIs, so the two lists cannot disagree.
  if (query.proforma) and.push({ "proforma.at": { $exists: query.proforma === "yes" } });

  // Not taken from `query`: asking for another salesperson's invoices must
  // narrow the result to nothing, never widen it.
  const filter: Record<string, unknown> = {
    organizationId: orgId,
    ...scopeFilter(scope, "salespersonId"),
  };
  if (and.length) filter.$and = and;
  return filter;
}

export async function listInvoices(
  orgId: string,
  query: InvoiceQuery,
  scope: Scope,
): Promise<Paginated<InvoiceDTO>> {
  const filter = await invoiceListFilter(orgId, query, scope);
  const sort = buildSort(SORT, query.sort, query.dir);
  const [rows, total] = await Promise.all([
    Invoice.find(filter)
      .populate("tagIds", "name color")
      .sort(sort)
      .skip(skipFor(query.page, query.pageSize))
      .limit(query.pageSize),
    Invoice.countDocuments(filter),
  ]);
  return {
    data: rows.map((r) => toDTO(r as unknown as InvoiceDoc)),
    meta: pageMeta(total, query.page, query.pageSize),
  };
}

/**
 * The Invoices list's cards (the user, 2026-10-22: "stat cards like the expenses, with the filters' effect"): what
 * the table's filters match, a line per currency and never added together — invoiced, paid, still owed and, of that,
 * overdue. Drafts and voided invoices are counted but are not money owed or paid, so they stay out of the amounts
 * (unless filtered for).
 */
export async function invoiceListSummary(orgId: string, query: InvoiceQuery, scope: Scope): Promise<InvoiceListSummary> {
  const filter = Invoice.find().cast(Invoice, await invoiceListFilter(orgId, query, scope));
  const now = new Date();
  const notMoney = query.status === "draft" || query.status === "void" ? [] : ["draft", "void"];
  const owing = { $gt: [{ $ifNull: ["$balanceMinor", 0] }, 0] };
  const late = {
    $and: [owing, { $in: ["$status", ["sent", "viewed", "partial", "overdue"]] }, { $ne: [{ $ifNull: ["$dueDate", null] }, null] }, { $lt: ["$dueDate", now] }],
  };
  const sumIf = (cond: unknown, what: unknown) => ({ $sum: { $cond: [cond, what, 0] } });
  const [all, groups, foreign] = await Promise.all([
    Invoice.countDocuments(filter),
    Invoice.aggregate<{ _id: string | null } & Omit<InvoiceListSummaryCurrency, "currency">>([
      { $match: { ...filter, status: { $nin: notMoney } } },
      {
        $group: {
          _id: "$currency",
          count: { $sum: 1 },
          totalMinor: { $sum: { $ifNull: ["$totalMinor", 0] } },
          paidMinor: { $sum: { $ifNull: ["$amountPaidMinor", 0] } },
          paidCount: sumIf({ $gt: [{ $ifNull: ["$amountPaidMinor", 0] }, 0] }, 1),
          balanceMinor: sumIf(owing, "$balanceMinor"),
          balanceCount: sumIf(owing, 1),
          overdueMinor: sumIf(late, "$balanceMinor"),
          overdueCount: sumIf(late, 1),
        },
      },
      { $sort: { totalMinor: -1 } },
    ]),
    // What was paid in other currencies, for a card of its own (2026-11-13): each as it was paid, never converted.
    Invoice.aggregate<{ _id: { c: string | null; f: string }; amountMinor: number; recordedMinor: number; invoices: unknown[]; unknownCount: number; unknownMinor: number }>([
      { $match: { ...filter, status: { $nin: notMoney } } },
      foreignPaymentsStage,
      { $unwind: "$foreignPayments" },
      {
        $group: {
          _id: { c: "$currency", f: "$foreignPayments.cur" },
          amountMinor: { $sum: "$foreignPayments.amt" },
          recordedMinor: sumIf({ $gt: ["$foreignPayments.amt", 0] }, "$foreignPayments.aed"),
          invoices: { $addToSet: { $cond: [{ $gt: ["$foreignPayments.amt", 0] }, "$_id", "$$REMOVE"] } },
          unknownCount: sumIf({ $lte: ["$foreignPayments.amt", 0] }, 1),
          unknownMinor: sumIf({ $lte: ["$foreignPayments.amt", 0] }, "$foreignPayments.aed"),
        },
      },
      { $sort: { recordedMinor: -1, "_id.f": 1 } },
    ]),
  ]);
  const byCurrency = groups.map(({ _id, ...g }) => {
    const lines = foreign.filter((f) => (f._id.c || "AED") === (_id || "AED"))
      .map((f) => ({ currency: f._id.f, amountMinor: f.amountMinor, recordedMinor: f.recordedMinor, count: f.invoices.length, unknownCount: f.unknownCount, unknownMinor: f.unknownMinor }));
    return { currency: _id || "AED", ...g, ...(lines.length ? { foreign: lines } : {}) };
  });
  return { count: all, leftOut: all - byCurrency.reduce((n, g) => n + g.count, 0), byCurrency };
}

export async function getInvoice(orgId: string, id: string, scope: Scope): Promise<InvoiceDTO> {
  const doc = await Invoice.findOne({ _id: id, organizationId: orgId }).populate(
    "tagIds",
    "name color",
  );
  if (!doc) throw new AppError("NOT_FOUND", "Invoice not found");
  assertOwned(scope, doc.salespersonId, "Invoice");
  return toDTO(doc as unknown as InvoiceDoc);
}

/**
 * The logo an invoice's PDF is drawn with, loaded: the one it was made under,
 * else the organization's now — an invoice made before there was one should
 * not go out bare — else Delta's. Null when none can be loaded, and the PDF is
 * drawn with the name alone.
 */
export async function invoiceLogo(orgId: string, id: string, scope: Scope): Promise<{ dataUrl: string | null }> {
  const doc = await Invoice.findOne({ _id: id, organizationId: orgId }).select("branding salespersonId").lean();
  if (!doc) throw new AppError("NOT_FOUND", "Invoice not found");
  assertOwned(scope, (doc as { salespersonId?: unknown }).salespersonId, "Invoice");
  const org = await Organization.findById(orgId).select("branding").lean();
  const { logoDataUrl, DEFAULT_LOGO_URL } = await import("../../lib/logo");
  const own = (doc as { branding?: { logoUrl?: string } }).branding?.logoUrl;
  const current = (org as { branding?: { logoUrl?: string } } | null)?.branding?.logoUrl;
  return { dataUrl: await logoDataUrl([own, current, DEFAULT_LOGO_URL]) };
}

export async function createInvoice(
  orgId: string,
  input: CreateInvoiceInput,
  scope: Scope,
): Promise<InvoiceDTO> {
  // The salesperson arrives in the body, so somebody raising their own
  // invoices could otherwise put another name on one — and then not even see
  // it afterwards, since it would not be theirs.
  const salespersonId = scope.all ? input.salespersonId : scope.userId;

  const [customer, salesperson, org] = await Promise.all([
    Customer.findOne({ _id: input.customerId, organizationId: orgId }),
    User.findOne({ _id: salespersonId, "memberships.organizationId": orgId }),
    Organization.findById(orgId),
  ]);
  if (!customer) throw new AppError("VALIDATION_ERROR", "Invalid customer selected");
  if (!salesperson) throw new AppError("VALIDATION_ERROR", "Invalid salesperson selected");

  /*
   * The name beside the id, resolved here rather than trusted from the form.
   *
   * A client could send any name it liked next to a real id, and the name is
   * what every screen shows — so the one that gets stored is the one the
   * database holds for that person, and only for somebody actually in this
   * organization.
   */
  let enrolment = input.enrolment;
  if (enrolment?.meetingById) {
    const met = await User.findOne({
      _id: enrolment.meetingById,
      "memberships.organizationId": orgId,
    }).select("name");
    if (!met) throw new AppError("VALIDATION_ERROR", "Invalid person selected for the meeting");
    enrolment = { ...enrolment, meetingBy: met.name };
  }

  /*
   * Who has to check this before it can go out.
   *
   * Two cases need it, for the same reason: somebody raising an invoice who can
   * only see their own records has nobody looking over the work, and an
   * enrolment is checked whoever typed it — the point there is that the figures
   * were verified, not who entered them.
   *
   * Everything else is `not_required`, so nothing an administrator or accountant
   * raises is held up, and turning this on does not put a backlog of existing
   * drafts in front of anybody.
   */
  const needsApproval = !scope.all || Boolean(enrolment);
  const approval = needsApproval
    ? { state: "pending" as const, submittedAt: new Date() }
    : { state: "not_required" as const };

  /*
   * The rate that connects this invoice to the organization's own currency.
   *
   * Taken from the form when it is given — a rate somebody agreed in a contract
   * beats whatever a public feed says today — and looked up only when it is
   * not. A lookup that fails refuses the invoice instead of storing 1.0, which
   * would read afterwards as a rate somebody had checked.
   */
  const baseCurrency = org?.baseCurrency ?? "AED";
  const invoiceCurrency = input.currency ?? customer.currency ?? "AED";
  let exchangeRate = input.exchangeRate;
  if (exchangeRate === undefined) {
    const looked = await getExchangeRate(baseCurrency, invoiceCurrency);
    if (looked === null) {
      throw new AppError(
        "VALIDATION_ERROR",
        `Could not find today's rate for ${invoiceCurrency} against ${baseCurrency}. Enter it on the invoice.`,
      );
    }
    exchangeRate = looked;
  }

  const computation = await invoiceComputationDefaults(orgId);
  const { lineItems, totals } = buildLines(input.lineItems, input.taxInclusive ?? false, {
    roundTotals: computation.roundTotals,
    defaultHsnSac: computation.hsnSac,
    itemHsnSac: await itemHsnSacFor(orgId, input.lineItems),
  });
  const numbering = await invoiceNumberingFor(orgId);
  const invoiceNumber = await nextNumber(orgId, "invoice", numbering.prefix, numbering.pad);
  const tagIds = await resolveTagIds(orgId, input.tagIds);

  const branding = org?.branding
    ? {
        logoUrl: (org.branding as { logoUrl?: string }).logoUrl ?? "",
        primaryColor: (org.branding as { primaryColor?: string }).primaryColor ?? "",
        footerText: (org.branding as { footerText?: string }).footerText ?? "",
      }
    : {};

  const recurring = input.recurring
    ? {
        frequency: input.recurring.frequency,
        startDate: new Date(input.recurring.startDate),
        endDate: input.recurring.endDate ? new Date(input.recurring.endDate) : undefined,
        nextRunAt: new Date(input.recurring.startDate),
        isActive: input.recurring.isActive ?? true,
      }
    : null;

  const doc = await Invoice.create({
    organizationId: new Types.ObjectId(orgId),
    invoiceNumber,
    customerId: customer._id,
    customerName: customer.name,
    salespersonId: salesperson._id,
    salespersonName: salesperson.name,
    ...(enrolment ? { enrolment } : {}),
    approval,
    reference: input.reference ?? "",
    status: "draft",
    issueDate: new Date(input.issueDate),
    dueDate: new Date(input.dueDate),
    currency: input.currency ?? customer.currency ?? "AED",
    lineItems,
    subtotalMinor: totals.subtotalMinor,
    discountTotalMinor: totals.discountTotalMinor,
    taxBreakdown: totals.taxBreakdown,
    taxTotalMinor: totals.taxTotalMinor,
    roundOffMinor: totals.roundOffMinor,
    totalMinor: totals.totalMinor,
    amountPaidMinor: 0,
    balanceMinor: totals.totalMinor,
    notes: input.notes ?? "",
    terms: input.terms ?? "",
    tagIds,
    branding,
    progress: input.progress ?? null,
    recurring,
    locale: input.locale ?? "en",
    exchangeRate,
    // The total in the organization's own currency, stored rather than derived,
    // so a report across mixed currencies is one sum instead of a join against
    // whatever the rate was that day.
    baseTotalMinor: toBaseMinor(totals.totalMinor, exchangeRate),
    taxInclusive: input.taxInclusive ?? false,
  });
  await doc.populate("tagIds", "name color");
  // Straight into the approval queue. Not awaited: the invoice exists either
  // way, and a mail outage must not fail the creation.
  if (needsApproval) void notifyApprovers(doc as unknown as InvoiceDoc);
  return toDTO(doc);
}

/**
 * Whether an invoice is still the person who raised it's to change.
 *
 * Approval is worth nothing if the figures can move afterwards. Once somebody
 * has approved an invoice, what they approved is what it says — so a
 * salesperson may no longer touch it, and a correction goes through accounts,
 * who can see the whole picture the approval was given against.
 *
 * The same holds while it is *waiting*: editing then changes what an approver
 * is part-way through reading.
 *
 * Sent back is the one state that stays open, because correcting it is exactly
 * what should happen next. And somebody who can see the whole organization is
 * never held to this — making the correction is their job.
 */
function assertEditable(doc: unknown, scope: Scope): void {
  if (scope.all) return;
  const state = approvalOf(doc).state;
  if (!approvalBlocksEditing(state as never)) return;
  if (state === "pending") {
    throw new AppError("CONFLICT", "This is with an approver and cannot be changed until it comes back");
  }
  if (state === "approved") {
    throw new AppError(
      "CONFLICT",
      "This has been approved, so it can no longer be changed. Ask accounts to make the correction.",
    );
  }
}

export async function updateInvoice(
  orgId: string,
  id: string,
  input: UpdateInvoiceInput,
  scope: Scope,
): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  refuseIfCancelled(doc, "editing it");
  assertOwned(scope, doc.salespersonId, "Invoice");
  assertEditable(doc, scope);

  /*
   * An invoice that has gone out can still be corrected.
   *
   * It could not be, and the reasoning was that a sent invoice is a document
   * the client is holding. But a wrong invoice in a client's hands is the case
   * that most needs fixing, and the only way to fix it was to void the invoice
   * and raise another — losing the number, the history and any payment already
   * recorded against it. People did it anyway, badly.
   *
   * A voided invoice stays shut. That is a cancelled record rather than a
   * wrong one, and it has its own way back now.
   */
  const before = effectiveStatus(doc);
  if (before === "void") {
    throw new AppError(
      "CONFLICT",
      "This invoice was voided. Restore it first, then make the correction.",
    );
  }

  const paid = (doc.amountPaidMinor as number) ?? 0;
  // What was sold before the edit, kept for the stock reconciliation below:
  // doc.lineItems is about to be replaced in place.
  const linesBefore = JSON.parse(
    JSON.stringify((doc.lineItems as unknown as unknown[]) ?? []),
  ) as { itemId?: string; warehouseId?: string; quantity: number; description: string }[];

  if (input.customerId) {
    const customer = await Customer.findOne({ _id: input.customerId, organizationId: orgId });
    if (!customer) throw new AppError("VALIDATION_ERROR", "Invalid customer selected");
    doc.customerId = customer._id;
    doc.customerName = customer.name;
  }
  if (input.salespersonId) {
    const salesperson = await User.findOne({ _id: input.salespersonId, "memberships.organizationId": orgId });
    if (!salesperson) throw new AppError("VALIDATION_ERROR", "Invalid salesperson selected");
    /*
     * A CRM's close names its own salesperson on the enrolment (meetingBy, meetingByEmail) — what the Enrolment box
     * shows as "Salesperson", and what the Salespeople report, the commission and the LMS / CS Portal "closed by" go
     * by. Changing the salesperson here left that name behind, so the box went on showing the old one beside the new
     * (the user, 2026-11-29: "salesperson is updating, it's not showing"). It follows now: when the person changes,
     * and on a save that keeps a person who was changed before this (the two no longer agree). Not while the close's
     * rep has no account here and it is billed against whoever could approve — there they differ on purpose, and an
     * edit of anything else must not replace the rep. The lead in the CRM is not moved: that is the CRM's.
     */
    const changed = String(doc.salespersonId) !== String(salesperson._id);
    const enrolment = doc.enrolment as { crm?: string; meetingByEmail?: string } | undefined | null;
    const email = String(salesperson.email ?? "").trim().toLowerCase();
    const flags = ((doc.external as { flags?: string[] } | undefined)?.flags ?? []) as string[];
    const billedAgainstApprover = flags.some((f) => /has no account here/.test(f));
    const differs = String(enrolment?.meetingByEmail ?? "").toLowerCase() !== email;
    if (enrolment && (enrolment.crm || enrolment.meetingByEmail) && (changed || (differs && !billedAgainstApprover))) {
      doc.set("enrolment.meetingBy", salesperson.name);
      doc.set("enrolment.meetingByEmail", email);
    }
    doc.salespersonId = salesperson._id;
    doc.salespersonName = salesperson.name;
  }
  if (input.reference !== undefined) doc.reference = input.reference;
  if (input.issueDate) doc.issueDate = new Date(input.issueDate);
  if (input.dueDate) doc.dueDate = new Date(input.dueDate);
  if (input.currency) doc.currency = input.currency;
  if (input.notes !== undefined) doc.notes = input.notes;
  if (input.terms !== undefined) doc.terms = input.terms;
  if (input.progress !== undefined) doc.set("progress", input.progress ?? null);
  if (input.recurring !== undefined) {
    if (!input.recurring) {
      doc.set("recurring", null);
    } else {
      doc.set("recurring", {
        frequency: input.recurring.frequency,
        startDate: input.recurring.startDate ? new Date(input.recurring.startDate) : doc.recurring?.startDate,
        endDate: input.recurring.endDate ? new Date(input.recurring.endDate) : undefined,
        nextRunAt: input.recurring.startDate ? new Date(input.recurring.startDate) : doc.recurring?.nextRunAt,
        isActive: input.recurring.isActive ?? true,
      });
    }
  }
  if (input.taxInclusive !== undefined) doc.set("taxInclusive", input.taxInclusive);
  if (input.lineItems) {
    const effectiveTaxInclusive = input.taxInclusive ?? (doc as unknown as { taxInclusive?: boolean }).taxInclusive ?? false;
    const computation = await invoiceComputationDefaults(orgId);
    const { lineItems, totals } = buildLines(input.lineItems, effectiveTaxInclusive, {
      roundTotals: computation.roundTotals,
      defaultHsnSac: computation.hsnSac,
      itemHsnSac: await itemHsnSacFor(orgId, input.lineItems),
    });
    // Editing below what has already been received would make the balance
    // negative, which an invoice cannot express — the customer would be owed
    // money back, and that is a credit note rather than a smaller invoice.
    if (totals.totalMinor < paid) {
      throw new AppError(
        "CONFLICT",
        `${formatMoney(paid, doc.currency ?? "AED")} has already been received against this invoice, so it cannot be reduced to ${formatMoney(totals.totalMinor, doc.currency ?? "AED")}. Raise a credit note for the difference, or remove the payment first.`,
      );
    }

    doc.set({
      lineItems,
      subtotalMinor: totals.subtotalMinor,
      discountTotalMinor: totals.discountTotalMinor,
      taxBreakdown: totals.taxBreakdown,
      taxTotalMinor: totals.taxTotalMinor,
      roundOffMinor: totals.roundOffMinor,
      totalMinor: totals.totalMinor,
      balanceMinor: totals.totalMinor - paid,
      // The stored total in the organization's currency follows the total, as when the invoice was made (2026-11-27:
      // left behind, an edited invoice — a course change — kept its old figure in the Revenue report).
      baseTotalMinor: toBaseMinor(totals.totalMinor, Number((doc as unknown as { exchangeRate?: number }).exchangeRate) || 1),
    });

    // The status describes what is outstanding, so changing the total changes
    // it: an invoice edited down to what was paid is settled, one edited up is
    // owed again. Drafts keep their status — nothing has been sent, so there
    // is nothing for a balance to mean yet.
    if (before !== "draft") {
      doc.status = doc.balanceMinor <= 0 ? "paid" : paid > 0 ? "partial" : "sent";
    }
  }
  if (input.tagIds !== undefined) {
    doc.set("tagIds", await resolveTagIds(orgId, input.tagIds));
  }
  await doc.save();

  // Stock follows what was sold. Only for an invoice that had already gone
  // out: a draft has taken nothing off the shelf yet.
  if (input.lineItems && before !== "draft") {
    void _reconcileInventory(orgId, doc, linesBefore);
  }
  // A new total or a due date set by hand: CS Portal's figures follow.
  if (input.lineItems || input.dueDate) feeUpdate(doc._id, "edit");

  await doc.populate("tagIds", "name color");
  return toDTO(doc);
}

async function _reconcileInventory(
  orgId: string,
  doc: InvoiceDoc,
  linesBefore: { itemId?: string; warehouseId?: string; quantity: number; description: string }[],
) {
  try {
    const lines = (doc.lineItems as unknown as { itemId?: string; warehouseId?: string; quantity: number; description: string }[]) ?? [];
    // Nothing tracked on either side of the edit: no stock was ever involved.
    if (!lines.some((l) => l.itemId) && !linesBefore.some((l) => l.itemId)) return;
    const { reconcileStockForInvoice } = await import("../inventory/inventory.service");
    await reconcileStockForInvoice(orgId, String(doc._id), doc.invoiceNumber, lines, "system");
  } catch (err) {
    const { logger } = await import("../../lib/logger");
    logger.error({ err }, "Inventory reconciliation failed after an invoice edit");
  }
}

/**
 * Bring a voided invoice back.
 *
 * Voiding is how an invoice raised in error is taken out of the books, and
 * until now it was the end of that invoice: the number, the enrolment attached
 * to it and anything recorded against it were spent. Somebody who voided the
 * wrong one, or voided the right one and then needed it after all, had to
 * raise a new invoice and explain the gap.
 *
 * Where nothing was paid it comes back as a draft, which is the state it can
 * be corrected in and sent from — the same path a new invoice takes.
 *
 * Where money was received it cannot: a draft that has taken payment is not a
 * draft. Those come back to what their payments make them, and can be
 * corrected in place like any other sent invoice.
 */
/**
 * Put an approved enrolment in the queue for the LMS.
 *
 * Deliberately narrow. Only an enrolment a sales CRM raised — Delta's or
 * Draw's — reaches the LMS: an invoice accounts typed here themselves is a
 * billing document, not a sale of a course to a student, and giving somebody
 * access to a course because a bookkeeper raised an invoice would be a
 * surprise of the worst kind. So the test is where it came from, not what it
 * looks like.
 *
 * Every course the invoice sold is opened (lmsCoursesForInvoice): the first
 * exactly as a single-course enrolment always was, the rest after it. Each
 * arrives as a slug from the mapped item, because the enrolment's own `course`
 * is free text and this database holds nine spellings of three courses.
 * Unmapped, nothing is sent and the row says why, so the invoice can be found
 * and the item mapped — rather than guessing at a name and enrolling somebody
 * on the wrong course.
 *
 * Never throws. Approving is the approver's act; it does not fail because
 * another system is unreachable, unmapped or switched off.
 */
/**
 * How much of an enrolment is paid, the way the LMS opens its modules: every
 * module when paid, the first half when partial, none when nothing is paid.
 *
 * The larger of what the salesperson declared at the close and what accounts
 * have recorded — at approval the declared payment is what was checked against
 * the receipt; afterwards recorded payments grow past it. An invoice for
 * nothing counts as paid.
 */
export function lmsPaymentStatus(doc: InvoiceDoc): "paid" | "partial" | "unpaid" {
  const d = doc as unknown as { totalMinor?: number; amountPaidMinor?: number; enrolment?: { declaredPaidMinor?: number } };
  const total = d.totalMinor ?? 0;
  const paid = Math.max(d.amountPaidMinor ?? 0, d.enrolment?.declaredPaidMinor ?? 0);
  if (total <= 0 || paid >= total) return "paid";
  return paid > 0 ? "partial" : "unpaid";
}

/**
 * An enrolment's money as the LMS and CS Portal are told it: the fee,
 * what is paid, the balance, the bonus and the receipt the counsellor took.
 *
 * A snapshot taken at approval, for information — the people teaching and
 * mentoring this client see what was agreed and collected without a login to
 * finance. Finance stays the record: payments recorded later open more of the
 * course through the access updates, and are not re-sent here.
 *
 * Paid is the larger of what was declared at the close and what accounts have
 * recorded, the same figure the LMS opens modules by. The bonus is beside the
 * money, never in it: the balance is the fee less what was paid, whatever the
 * bonus.
 */
export function enrolmentFeeSummary(doc: InvoiceDoc): {
  currency: string;
  feeMinor: number;
  paidMinor: number;
  balanceMinor: number;
  /** currency: the bonus's own; USD for a sales CRM's close that sent none; else (typed here) the invoice's. */
  bonus: { given: boolean; amountMinor: number; currency: string } | null;
  receipt: { url: string; name: string; mimeType?: string } | null;
  declaredPaidMinor: number;
  declaredPaymentMethod: string;
  recordedPaidMinor: number;
  declaredPayments: { method: string; amountMinor: number; paidOn: string; receipt: { url: string; name: string } | null }[];
} {
  const d = doc as unknown as {
    currency?: string;
    totalMinor?: number;
    amountPaidMinor?: number;
    enrolment?: { crm?: string; declaredPaidMinor?: number; bonus?: { given?: boolean; amountMinor?: number; currency?: string } | null };
    external?: { source?: string };
    attachments?: { name?: string; url?: string; key?: string; mimeType?: string }[];
  };
  const fee = d.totalMinor ?? 0;
  const paid = Math.max(d.amountPaidMinor ?? 0, d.enrolment?.declaredPaidMinor ?? 0);
  const bonus = d.enrolment?.bonus;
  // The receipt the CRM wrote at the close — under its own prefix, so a file
  // somebody attached here later is never passed off as the client's receipt.
  const receipt = (d.attachments ?? []).find((a) => String(a.key ?? "").startsWith("enrolment-receipts/") && a.url);
  const declared = declaredSide(doc as never);
  return {
    currency: d.currency ?? "AED",
    feeMinor: fee,
    paidMinor: paid,
    balanceMinor: Math.max(0, fee - paid),
    bonus: bonus ? { given: Boolean(bonus.given), amountMinor: bonus.given ? bonus.amountMinor ?? 0 : 0, currency: bonusCurrency(d.enrolment, d.currency, d.external?.source) } : null,
    receipt: receipt
      ? { url: receipt.url!, name: receipt.name ?? "Receipt", ...(receipt.mimeType ? { mimeType: receipt.mimeType } : {}) }
      // From a CRM that sends a receipt with each payment: the first one's (2026-10-12).
      : declared.declaredPayments.find((p) => p.receipt)?.receipt ?? null,
    // The close as the counsellor declared it, and what accounts recorded — CS Portal shows both (2026-10-12).
    declaredPaidMinor: declared.declaredPaidMinor,
    declaredPaymentMethod: declared.declaredPaymentMethod,
    recordedPaidMinor: d.amountPaidMinor ?? 0,
    declaredPayments: declared.declaredPayments,
  };
}

const LMS_RANK = { unpaid: 0, partial: 1, paid: 2 } as const;
type LmsStatus = keyof typeof LMS_RANK;

/**
 * After a payment: when the enrolment now counts as more paid than the LMS
 * was last told, queue the news so the LMS opens more of the course. Only ever
 * moves up — a payment deleted or edited down never locks anything again.
 * Never fails the payment it follows.
 */
export async function syncLmsAccess(doc: InvoiceDoc): Promise<void> {
  // Cancelled after it was paid (2026-12-17): the credit note that settled it opens nothing more of the course.
  if ((doc as unknown as { cancellation?: unknown }).cancellation) return;
  try {
    const { LmsProvision } = await import("../integrations/lms-provision.model");
    // No row: not an LMS enrolment, or not approved yet — approval carries it.
    const row = await LmsProvision.findOne({ invoiceId: doc._id }).lean();
    if (!row) return;
    const status = lmsPaymentStatus(doc);
    const access = (row as { access?: { pending?: LmsStatus; sent?: LmsStatus } }).access;
    const known = access?.pending ?? access?.sent ?? (row.payload as { paymentStatus?: LmsStatus } | undefined)?.paymentStatus;
    if (known && LMS_RANK[status] <= LMS_RANK[known]) return;

    if (row.status === "sent") {
      await LmsProvision.updateOne(
        { _id: row._id },
        { $set: { "access.pending": status, "access.attempts": 0, "access.nextAttemptAt": new Date() }, $unset: { "access.lastError": 1 } },
      );
      // Opens the course now rather than on the next tick; the timer retries if it cannot.
      const { kickLmsProvisioning } = await import("../../jobs/lms-provision.worker");
      kickLmsProvisioning();
    } else {
      // Not in the LMS yet, or waiting for somebody to map its course: the
      // provisioning itself will carry the newer status.
      await LmsProvision.updateOne({ _id: row._id }, { $set: { "payload.paymentStatus": status } });
    }
  } catch (err) {
    const { logger } = await import("../../lib/logger");
    logger.error({ err, invoiceId: String(doc._id) }, "Could not queue an LMS access update");
  }
}

/**
 * The systems whose enrolments reach the LMS: Delta's sales CRM (and the CRMs
 * copied from it, which share "crm"), Draw's, and the Banglore CRM's should it
 * name itself "banglore-crm".
 */
export const LMS_SOURCES: ReadonlySet<string> = new Set(["crm", "draw-crm", "banglore-crm"]);

/**
 * The LMS courses an approved enrolment opens, in order and each once.
 *
 * Line by line: the line's catalogue item's courses where it has a mapping —
 * a mapping somebody set here is this system's own answer and wins — or else
 * the courses the raising system said that line opens. That second half is
 * what a line of plain text relies on, which is what a course nobody has added
 * to the catalogue produces; it is only trusted while the line is still the
 * course that was sold, so a line somebody has since rewritten is not guessed
 * at. An enrolment from before the per-course list falls back, as it always
 * did, to the one slug the enrolment named.
 */
export async function lmsCoursesForInvoice(doc: InvoiceDoc): Promise<string[]> {
  const { Item, itemLmsCourses } = await import("../inventory/item.model");
  const lines = (doc.lineItems as unknown as { itemId?: unknown; description?: string }[]) ?? [];
  const enrolment = (doc as unknown as { enrolment?: { lmsCourseSlug?: string; courses?: { name?: string; lmsCourseSlugs?: string[] }[] } }).enrolment;
  const sold = enrolment?.courses ?? [];
  const courses: string[] = [];
  const add = (slugs: string[]) => {
    for (const slug of slugs.map((s) => String(s).trim()).filter(Boolean)) if (!courses.includes(slug)) courses.push(slug);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const item = line.itemId
      ? await Item.findById(line.itemId).select("lmsCourseSlug lmsCourseSlugs").lean<{ lmsCourseSlug?: string; lmsCourseSlugs?: string[] } | null>()
      : null;
    const mapped = itemLmsCourses(item);
    if (mapped.length) {
      add(mapped);
      continue;
    }
    const course = sold[i];
    if (course && (course.name ?? "").trim() === (line.description ?? "").trim()) add(course.lmsCourseSlugs ?? []);
  }
  if (!courses.length) add([enrolment?.lmsCourseSlug ?? ""]);
  return courses;
}

export async function queueLmsProvision(orgId: string, doc: InvoiceDoc): Promise<void> {
  try {
    await queueLmsProvisionOrThrow(orgId, doc);
  } catch (err) {
    const { logger } = await import("../../lib/logger");
    logger.error({ err, invoiceId: String(doc._id) }, "Could not queue the LMS provisioning");
  }
}

/** The same, saying why when it cannot — for the hand-over button and the worker's sweep, which report it. */
export async function queueLmsProvisionOrThrow(orgId: string, doc: InvoiceDoc): Promise<void> {
  {
    const { lmsConfigured } = await import("../../lib/lms-client");
    if (!lmsConfigured()) return;

    const d = doc as unknown as Record<string, unknown>;
    const external = d.external as { source?: string } | undefined;
    if (!external?.source || !LMS_SOURCES.has(external.source)) return;
    if (!(d.enrolment as { course?: string } | undefined)?.course) return;

    const { LmsProvision } = await import("../integrations/lms-provision.model");
    if (await LmsProvision.exists({ invoiceId: doc._id })) return;

    const [customer, courses] = await Promise.all([
      Customer.findById(doc.customerId).lean(),
      lmsCoursesForInvoice(doc),
    ]);
    const courseSlug = courses[0] ?? "";

    const base = {
      organizationId: doc.organizationId,
      invoiceId: doc._id,
      invoiceNumber: doc.invoiceNumber,
      source: external.source,
    };

    if (!courseSlug) {
      // Recorded rather than dropped: an enrolment nobody provisioned is worth
      // finding, and "no course mapped" is the answer somebody needs.
      await LmsProvision.create({
        ...base,
        payload: {},
        status: "unmapped",
        lastError: "No LMS course on this invoice — no catalogue item maps to one, and the enrolment named none",
      });
      const { logger } = await import("../../lib/logger");
      logger.warn({ invoice: doc.invoiceNumber }, "Approved enrolment has no LMS course mapped");
      return;
    }

    const email = (customer as { email?: string } | null)?.email?.trim();
    const saleCrm = enrolmentCrm((d.enrolment as { crm?: string } | undefined)?.crm, external.source);
    if (!email) {
      await LmsProvision.create({
        ...base,
        payload: {},
        status: "unmapped",
        lastError: `${doc.customerName} has no email address, so there is no LMS account to create`,
      });
      return;
    }

    await LmsProvision.create({
      ...base,
      payload: {
        email,
        name: doc.customerName,
        ...((customer as { phone?: string } | null)?.phone ? { phone: (customer as { phone?: string }).phone } : {}),
        courseSlug,
        invoiceId: String(doc._id),
        invoiceNumber: doc.invoiceNumber,
        /*
         * The fee, exactly, in the currency's smallest unit — which is how the
         * LMS records an order, the same as its own gateways do. `amount` is
         * the same fee in whole units, kept only for an LMS from before it read
         * `amountMinor`: that one stored whole units where it meant minor ones,
         * and showed every order from here a hundred times too small.
         */
        amountMinor: doc.totalMinor ?? 0,
        amount: Math.round((doc.totalMinor ?? 0) / 100),
        currency: doc.currency ?? "AED",
        // Paid opens every module, partial the first half, unpaid none.
        paymentStatus: lmsPaymentStatus(doc),
        // What the enrolment was at approval, shown in the LMS and in CS Portal.
        feeSummary: enrolmentFeeSummary(doc),
        // The sales CRM that sold it, as a tag on the enrolment there too.
        ...(saleCrm ? { crm: saleCrm } : {}),
        // The academy it was sold for: a Bangalore one is a Bangalore student there.
        academy: enrolmentAcademy((d.enrolment as { academy?: string } | undefined)?.academy, saleCrm),
      },
      status: "pending",
      // The rest of what was sold, sent once the first has made the student.
      ...(courses.length > 1
        ? { extraCourses: courses.slice(1).map((slug) => ({ slug, status: "pending", attempts: 0, nextAttemptAt: new Date() })) }
        : {}),
    });

    // Into the LMS — and on to CS Portal — now, rather than on the next
    // tick. The approval does not wait for it; the timer retries if it cannot.
    const { kickLmsProvisioning } = await import("../../jobs/lms-provision.worker");
    kickLmsProvisioning();
  }
}

/* ── The LMS hand-over of one enrolment, read and re-run by hand (2026-12-19) ──
   IN-00716 was approved on 15 Dec and never queued: nothing said so, and nothing went back for it. The invoice page
   now shows where the hand-over stands, and whoever may approve can queue a missing one or send a stopped one again.
   The worker's sweep (jobs/lms-provision.worker.ts) does the same for a missing one on its own. */

export interface LmsHandover {
  /** Whether this invoice is one the LMS is ever sent: an approved enrolment from a sales CRM. */
  applies: boolean;
  /** missing — approved, never queued; unmapped — no LMS course / no email; pending; failed; sent. */
  state: "not_applicable" | "missing" | "unmapped" | "pending" | "failed" | "sent";
  detail: string;
  attempts: number;
  sentAt: string | null;
  /** What the button would do, or null when there is nothing to do. */
  action: "create" | "retry" | null;
}

function lmsApplies(doc: InvoiceDoc): boolean {
  const d = doc as unknown as { external?: { source?: string }; enrolment?: { course?: string }; approval?: { state?: string }; status?: string };
  return !!d.external?.source && LMS_SOURCES.has(d.external.source) && !!d.enrolment?.course
    && d.approval?.state === "approved" && d.status !== "void";
}

async function lmsHandoverOf(doc: InvoiceDoc): Promise<LmsHandover> {
  const none: LmsHandover = { applies: false, state: "not_applicable", detail: "", attempts: 0, sentAt: null, action: null };
  const { lmsConfigured } = await import("../../lib/lms-client");
  if (!lmsApplies(doc) || !lmsConfigured()) return none;
  const { LmsProvision } = await import("../integrations/lms-provision.model");
  const row = await LmsProvision.findOne({ invoiceId: doc._id }).select("status attempts lastError sentAt studentCreated lmsCourseTitle").lean<{
    status?: string; attempts?: number; lastError?: string; sentAt?: Date; studentCreated?: boolean; lmsCourseTitle?: string;
  } | null>();
  const base = { applies: true, attempts: row?.attempts ?? 0, sentAt: row?.sentAt ? new Date(row.sentAt).toISOString() : null };
  if (!row) return { ...base, state: "missing", detail: "Approved, but never sent to the LMS", action: "create" };
  if (row.status === "sent") {
    return { ...base, state: "sent", action: null, detail: `${row.studentCreated === false ? "Had an LMS account — course added" : "LMS account created"}${row.lmsCourseTitle ? `: ${row.lmsCourseTitle}` : ""}` };
  }
  if (row.status === "unmapped") return { ...base, state: "unmapped", detail: row.lastError || "Its course is not linked to an LMS course", action: "retry" };
  if (row.status === "failed") return { ...base, state: "failed", detail: row.lastError || "The LMS turned it down", action: "retry" };
  return { ...base, state: "pending", detail: row.lastError ? `Not reached yet (${row.lastError}) — trying again` : "On its way to the LMS", action: "retry" };
}

/**
 * The same, asked by the sales CRM that raised the enrolment (2026-12-19) — its own enrolment only, found by the id
 * it sent it with. Unknown to this organization: not found.
 */
export async function sendLmsHandoverFor(orgId: string, source: string, externalId: string, lmsCourseSlugs: string[] = []): Promise<LmsHandover> {
  const invoice = await Invoice.findOne({ organizationId: orgId, "external.source": source, "external.externalId": externalId }).select("_id").lean<{ _id: unknown } | null>();
  if (!invoice) throw new AppError("NOT_FOUND", "Finance has no enrolment with that id from this system");
  await takeLmsCourses(orgId, String(invoice._id), lmsCourseSlugs);
  return sendLmsHandover(orgId, String(invoice._id));
}

/**
 * The LMS courses the sales CRM names when it asks again (2026-12-24): its course was linked to an LMS course only
 * after the close, so the invoice names none and would stop as "unmapped" every time. Taken only where the invoice
 * still resolves no LMS course at all — a catalogue mapping, or what the close said, wins — and never once sent.
 */
async function takeLmsCourses(orgId: string, id: string, given: string[]): Promise<void> {
  const slugs = Array.from(new Set(given.map((s) => String(s ?? "").trim()).filter(Boolean))).slice(0, 10);
  if (!slugs.length) return;
  const doc = await findDoc(orgId, id);
  if (!lmsApplies(doc)) return;
  if ((await lmsCoursesForInvoice(doc)).length) return;
  const { LmsProvision } = await import("../integrations/lms-provision.model");
  if (await LmsProvision.exists({ invoiceId: doc._id, status: "sent" })) return;
  await Invoice.updateOne({ _id: doc._id, organizationId: orgId }, { $set: { "enrolment.lmsCourseSlug": slugs[0] } });
  // More than one (a bundle): the rest ride on the single line, where there is just the one.
  const lines = (doc.lineItems as unknown as { description?: string }[]) ?? [];
  if (slugs.length > 1 && lines.length === 1) {
    await Invoice.updateOne(
      { _id: doc._id, organizationId: orgId },
      { $set: { "enrolment.courses": [{ name: (lines[0]!.description ?? "").trim(), lmsCourseSlugs: slugs }] } },
    );
  }
}

export async function getLmsHandover(orgId: string, id: string): Promise<LmsHandover> {
  return lmsHandoverOf(await findDoc(orgId, id));
}

/**
 * Queue a hand-over that was never made, or send a stopped one again — now. A stopped or unmapped one is made anew
 * from the invoice as it is today (a course linked since, an email put right), since nothing of it reached the LMS;
 * one still waiting is only tried at once. One already sent is left alone: the student has their account.
 */
export async function sendLmsHandover(orgId: string, id: string): Promise<LmsHandover> {
  const doc = await findDoc(orgId, id);
  const { lmsConfigured } = await import("../../lib/lms-client");
  if (!lmsConfigured()) throw new AppError("CONFLICT", "The LMS is not connected on this server");
  if (!lmsApplies(doc)) throw new AppError("CONFLICT", "Only an approved enrolment from a sales CRM is sent to the LMS");
  const { LmsProvision } = await import("../integrations/lms-provision.model");
  const row = await LmsProvision.findOne({ invoiceId: doc._id }).select("status").lean<{ _id: unknown; status?: string } | null>();
  if (row?.status === "sent") throw new AppError("CONFLICT", "This enrolment already has its LMS account");

  if (row?.status === "pending") {
    await LmsProvision.updateOne({ _id: row._id, status: "pending" }, { $set: { nextAttemptAt: new Date() } });
  } else {
    if (row) await LmsProvision.deleteOne({ _id: row._id, status: { $in: ["failed", "unmapped"] } });
    try {
      await queueLmsProvisionOrThrow(orgId, doc);
    } catch (err) {
      const { logger } = await import("../../lib/logger");
      logger.error({ err, invoiceId: String(doc._id) }, "Could not queue the LMS provisioning (asked by hand)");
      throw new AppError("CONFLICT", `Could not queue it for the LMS: ${(err as Error).message}`);
    }
  }
  const { kickLmsProvisioning } = await import("../../jobs/lms-provision.worker");
  kickLmsProvisioning();
  return lmsHandoverOf(doc);
}

export async function restoreInvoice(orgId: string, id: string): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  if ((doc.status as string) !== "void") {
    throw new AppError("CONFLICT", "Only a voided invoice can be restored");
  }

  const paid = (doc.amountPaidMinor as number) ?? 0;
  const total = (doc.totalMinor as number) ?? 0;
  doc.status = paid <= 0 ? "draft" : paid >= total ? "paid" : "partial";
  doc.balanceMinor = total - paid;
  // It is not a sent document again until somebody sends it.
  if (doc.status === "draft") doc.set("sentAt", undefined);
  await doc.save();

  // Voiding put the stock back. An invoice returning to a sent state is
  // selling it again; one returning to draft has sold nothing yet.
  if (doc.status !== "draft") {
    void _reconcileInventory(orgId, doc as unknown as InvoiceDoc, []);
  }
  feeUpdate(doc._id, "restore");

  await doc.populate("tagIds", "name color");
  return toDTO(doc);
}

/** Ten is plenty for an ID, a form and a payment slip, and stops a runaway loop. */
const MAX_ATTACHMENTS = 10;

export async function addAttachment(
  orgId: string,
  id: string,
  file: { buffer: Buffer; originalName: string; mimeType: string },
  scope: Scope,
): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  assertOwned(scope, doc.salespersonId, "Invoice");
  assertEditable(doc, scope);

  const existing = (doc as unknown as { attachments?: unknown[] }).attachments ?? [];
  if (existing.length >= MAX_ATTACHMENTS) {
    throw new AppError("CONFLICT", `An invoice can hold at most ${MAX_ATTACHMENTS} documents`);
  }

  const { uploadFile, storageConfigured } = await import("../../lib/storage");
  if (!storageConfigured()) throw new AppError("VALIDATION_ERROR", "File storage is not configured");

  // The uploader's filename never becomes the key. It is theirs to choose, and
  // a key built from it could otherwise reach outside this invoice's prefix.
  const safe = file.originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  const uploaded = await uploadFile({
    key: `invoices/${orgId}/${id}/${Date.now()}-${safe}`,
    buffer: file.buffer,
    mimeType: file.mimeType,
    originalName: file.originalName,
  });

  (existing as Record<string, unknown>[]).push({
    name: file.originalName.slice(0, 200),
    url: uploaded.url,
    key: uploaded.key,
    size: uploaded.size,
    mimeType: uploaded.mimeType,
    uploadedAt: new Date(),
  });
  doc.set("attachments", existing);
  await doc.save();
  return toDTO(doc as unknown as InvoiceDoc);
}

export async function removeAttachment(
  orgId: string,
  id: string,
  key: string,
  scope: Scope,
): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  assertOwned(scope, doc.salespersonId, "Invoice");
  assertEditable(doc, scope);

  const list = ((doc as unknown as { attachments?: { key?: string }[] }).attachments ?? []);
  const idx = list.findIndex((a) => a.key === key);
  if (idx === -1) throw new AppError("NOT_FOUND", "Document not found");

  list.splice(idx, 1);
  doc.set("attachments", list);
  await doc.save();
  // The file stays in storage (2026-11-10): only this invoice's link to it goes. Other apps link the same files —
  // the sales CRM's lead and the CS Portal show close and balance receipts, the CS Portal finance's payment slips —
  // and deleting one left their links dead. Nothing in finance deletes a stored file (lib/storage.ts).
  return toDTO(doc as unknown as InvoiceDoc);
}

/**
 * Remove an invoice that should not be on the books at all.
 *
 * Any status (the user, 2026-10-16: "we need delete option … some don't have
 * delete option"): a draft, a voided one, and a sent, part-paid or paid one
 * entered by mistake. Voiding, which keeps the number, remains the ordinary
 * way to cancel a real one; deleting costs a gap in the numbering.
 *
 * Money is never erased by it: an invoice with payments recorded keeps them
 * until each is deleted (each takes its bank line and receipt with it), so a
 * delete is always a deliberate two steps. And it goes only when nothing else
 * depends on it — a credit note, a commission, a quotation converted into it,
 * a balance payment or a CS Portal course payment made from it — since
 * each of those would be left referring to an invoice that no longer exists.
 *
 * A sales CRM's enrolment can go too. What it already set going stays — the
 * student's LMS access and their CS Portal account are removed by hand —
 * but anything still queued for it is stopped: an LMS provisioning not yet
 * done, and the instalment reminders.
 */
export async function deleteInvoice(orgId: string, id: string): Promise<void> {
  const doc = await findDoc(orgId, id);
  refuseIfCancelled(doc, "deleting it");

  const payments = (doc.payments as unknown as unknown[]) ?? [];
  if (payments.length > 0) {
    throw new AppError(
      "CONFLICT",
      `This invoice has ${payments.length === 1 ? "a payment" : `${payments.length} payments`} recorded against it. Delete ${payments.length === 1 ? "it" : "them"} first (each takes its receipt and bank line with it), or void the invoice instead.`,
    );
  }

  const objectId = new Types.ObjectId(id);
  const [{ CreditNote }, { CommissionRecord }, { Quotation }, { BalancePaymentModel }, { CourseChangeModel }, { TetraDepositModel }] = await Promise.all([
    import("../credit-note/credit-note.model"),
    import("../commission/commission-record.model"),
    import("../quotation/quotation.model"),
    import("../balance-payment/balance-payment.model"),
    import("../course-change/course-change.model"),
    import("../tetra-deposit/tetra-deposit.model"),
  ]);

  const [credited, commissioned, quoted, balance, courseChange, deposit] = await Promise.all([
    CreditNote.exists({ organizationId: orgId, invoiceId: objectId }),
    CommissionRecord.exists({ organizationId: orgId, invoiceId: objectId }),
    Quotation.exists({
      organizationId: orgId,
      $or: [{ "convertedTo.invoiceId": objectId }, { "convertedTo.invoiceIds": objectId }],
    }),
    BalancePaymentModel.exists({ organizationId: orgId, invoiceId: objectId }),
    CourseChangeModel.exists({ organizationId: orgId, invoiceId: objectId }),
    // A deleted deposit no longer holds its invoice.
    TetraDepositModel.exists({ organizationId: orgId, status: { $ne: "deleted" }, $or: [{ "courseInvoice.invoiceId": objectId }, { "enrolmentPayment.invoiceId": objectId }] }),
  ]);

  if (credited) throw new AppError("CONFLICT", "A credit note refers to this invoice, so it cannot be deleted");
  if (commissioned) throw new AppError("CONFLICT", "A commission was calculated from this invoice, so it cannot be deleted");
  if (quoted) throw new AppError("CONFLICT", "A quotation was converted into this invoice, so it cannot be deleted");
  if (balance) throw new AppError("CONFLICT", "A balance payment from a sales CRM refers to this invoice, so it cannot be deleted");
  if (courseChange) throw new AppError("CONFLICT", "A course change from a sales CRM refers to this invoice, so it cannot be deleted");
  if (deposit) throw new AppError("CONFLICT", "A CS Portal payment refers to this invoice, so it cannot be deleted");

  // Gone from the database once deleted, so CS Portal is told from what it was.
  const gone = doc.toObject();
  await doc.deleteOne();
  feeUpdate(gone as never, "delete", { deleted: true });

  // Nothing still queued for it is done any more. What was done stays done.
  const [{ LmsProvision }, { InstalmentReminder }] = await Promise.all([
    import("../integrations/lms-provision.model"),
    import("./instalment-reminder.model"),
  ]);
  await Promise.all([
    LmsProvision.deleteOne({ invoiceId: objectId, status: { $ne: "sent" } }),
    InstalmentReminder.deleteMany({ invoiceId: objectId }),
  ]);
}

/**
 * An enrolment cannot reach the client, or be paid, until somebody has checked it.
 *
 * Only applies where there is an enrolment. An invoice raised by accounts has
 * none and passes straight through, which is what keeps this from landing a
 * backlog of existing drafts in front of an approver.
 */

/**
 * Approve an invoice, which is what lets it be sent and paid.
 *
 * Recorded against a name and a time. Whoever raised it cannot do this — the
 * route is behind `invoice:write`, which somebody limited to their own records
 * does not have.
 */
export async function approveInvoice(
  orgId: string,
  id: string,
  actor: { userId: string; name: string },
  /**
   * Each declared payment's reference, in the close's order (2026-11-18: "enter the payment reference when
   * approving … mandatory"): required for every one approval records, unless it was cash; none already on another
   * payment, none twice among them. The Approve button always sends the list; a script that sends none is not held.
   */
  opts: { references?: unknown[] } = {},
): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  const a = approvalOf(doc);
  if (a.state === "not_required") throw new AppError("CONFLICT", "This invoice does not need approval");
  if (a.state === "approved") throw new AppError("CONFLICT", "This invoice is already approved");
  const plan = declaredPlan(doc);
  const references = plan.record ? plan.declared.map((_, i) => String(opts.references?.[i] ?? "").trim().slice(0, 200)) : [];
  if (plan.record && Array.isArray(opts.references)) {
    const currency = doc.currency ?? "AED";
    plan.declared.forEach((p, i) => {
      if (referenceProblem(p.method, references[i])) {
        throw new AppError("VALIDATION_ERROR", `Enter the reference of payment ${i + 1} (${p.method.replace(/_/g, " ")} ${formatMoney(p.amountMinor, currency)}) — the bank or gateway's code; not needed for cash`);
      }
    });
    const twice = repeatedReference(references);
    if (twice) throw new AppError("VALIDATION_ERROR", `Reference ${twice} is typed for two payments — each payment's is its own`);
    for (const r of references) await assertReferenceFree(orgId, r);
  }

  doc.set("approval", {
    state: "approved",
    byId: new Types.ObjectId(actor.userId),
    byName: actor.name,
    at: new Date(),
    // Cleared, because it has been acted on. Leaving it would read as a
    // standing objection to something that has since been approved.
    returnedReason: undefined,
    submittedAt: a.submittedAt,
  });
  // Each method's bank account (Settings → Where payments go), for the payments the approval records.
  const defaults = await paymentAccountsOf(orgId);
  const accountFor = new Map<string, Awaited<ReturnType<typeof resolvePaymentAccount>>>();
  for (const m of PAYMENT_METHODS) accountFor.set(m, await resolvePaymentAccount(orgId, m, undefined, defaults));
  const before = ((doc.payments as unknown[]) ?? []).length;
  // Paid in full at the close, all of it in another currency: only payments in the invoice's own currency carry
  // VAT, so the invoice carries none (2026-11-13).
  if (closePaidInOtherCurrency(doc)) stripVatForOtherCurrency(doc);
  // Part paid at the close (or paid in full partly in another currency), with VAT on payments received: a pro-forma,
  // each payment its own tax invoice.
  else if (startsProforma(doc) && await vatOnPaymentsFor(orgId)) doc.set("proforma", { at: new Date() });
  // In the same save: an approval and the payments it records stand or fall together.
  const recorded = recordDeclaredPayments(doc, accountFor, references);
  const taxInvoices = await stampTaxInvoices(doc);
  // Part paid at the close: the next instalment is due 29 days after the money was paid.
  applyInstalmentDue(doc as never);
  await doc.save();
  // …and each in its bank account.
  for (const p of ((doc.payments as unknown as { _id: unknown }[]) ?? []).slice(before)) await syncPaymentLine(doc as never, p._id);

  if (recorded && (doc.balanceMinor ?? 0) <= 0) {
    const org = await Organization.findById(orgId);
    const intervals: number[] = (org as unknown as { reminderIntervals?: number[] })?.reminderIntervals ?? [-3, 1, 7];
    void cancelReminders(id, intervals);
  }
  void notifyDecided(doc, actor.name, "approved");
  void queueLmsProvision(orgId, doc);
  feeUpdate(doc._id, "approval");
  // An enrolment, approved, is issued: the client gets the invoice by email and
  // the salesperson a copy (the user, 2026-10-07). Reminders are not started by
  // this. An invoice typed here is not issued by its approval — it still waits
  // for Send.
  const fromSale = Boolean(
    (doc as unknown as { external?: { source?: string } }).external?.source
      || (doc as unknown as { enrolment?: { course?: string } }).enrolment?.course,
  );
  if (fromSale) {
    const issue: Record<string, unknown> = {};
    if (!doc.sentAt) issue.sentAt = new Date();
    if ((doc.status as string) === "draft") issue.status = "sent";
    if (Object.keys(issue).length) {
      await Invoice.updateOne({ _id: doc._id }, { $set: issue });
      doc.set(issue);
    }
    void _dispatchInvoiceEmail(orgId, doc as unknown as InvoiceDoc, undefined, {
      kind: "invoice_approved", actor, salesperson: true, reminders: false,
    });
  }
  void emailTaxInvoices(orgId, doc._id, taxInvoices);
  return toDTO(doc as unknown as InvoiceDoc);
}

/**
 * The payments the counsellor declared at the close, recorded against the
 * invoice the moment it is approved (the user, 2026-10-05: "record
 * automatically") — each with its own method, date and receipt, so accounts do
 * not type them in again. One payment where the CRM sent only a total, a method
 * and a receipt (its receipt is the invoice's first attachment).
 *
 * Left for accounts — the enrolment says why — when anything is recorded
 * already (they got there first), when the payments come to more than the
 * invoice, or when one is an EMI, whose terms the close does not ask. The
 * approval never waits on this. Returns how many were recorded.
 */
/**
 * What approving this invoice does with the payments declared at its close: `declared` (one built from a CRM's
 * total, method and receipt where it sent no list), and whether they are recorded (`record`) or left for accounts
 * (`skip`, why) — when anything is recorded already, when they come to more than the invoice, or when one is an EMI.
 */
function declaredPlan(doc: Awaited<ReturnType<typeof findDoc>>): { declared: StoredDeclaredPayment[]; record: boolean; skip?: string } {
  const e = (doc as unknown as {
    enrolment?: { declaredPayments?: StoredDeclaredPayment[] | null; declaredPaidMinor?: number; declaredPaymentMethod?: DeclaredPayment["method"] | null } | null;
  }).enrolment;
  if (!e) return { declared: [], record: false };
  const external = Boolean((doc as unknown as { external?: { source?: string } }).external?.source);
  const firstAttachment = ((doc as unknown as { attachments?: { url?: string; key?: string }[] }).attachments ?? [])[0];
  const declared: StoredDeclaredPayment[] = e.declaredPayments?.length
    ? e.declaredPayments
    : (e.declaredPaidMinor ?? 0) > 0 && e.declaredPaymentMethod
      ? [{ method: e.declaredPaymentMethod, amountMinor: e.declaredPaidMinor!, receipt: external ? firstAttachment : undefined }]
      : [];
  if (!declared.length) return { declared, record: false };
  const currency = doc.currency ?? "AED";
  const total = doc.totalMinor ?? 0;
  const sum = declared.reduce((s, p) => s + p.amountMinor, 0);
  if (((doc.payments as unknown[]) ?? []).length > 0) return { declared, record: false, skip: "Payments were already recorded against the invoice" };
  if (sum > total) return { declared, record: false, skip: `The payments (${formatMoney(sum, currency)}) come to more than the invoice (${formatMoney(total, currency)})` };
  if (declared.some((p) => p.method === "easebuzz_emi")) return { declared, record: false, skip: "An EMI payment needs its terms — record the payments by hand" };
  return { declared, record: true };
}

function recordDeclaredPayments(
  doc: Awaited<ReturnType<typeof findDoc>>,
  accountFor: Map<string, Parameters<typeof stampAccount>[1]> = new Map(),
  /** Each one's reference, as typed at approval (2026-11-18) — in the close's order. */
  references: string[] = [],
): number {
  const plan = declaredPlan(doc);
  const declared = plan.declared;
  if (!declared.length) return 0;
  if (!plan.record) {
    doc.set("enrolment.declaredPaymentsOnApproval", { state: "skipped", reason: plan.skip ?? "", at: new Date() });
    return 0;
  }
  const currency = doc.currency ?? "AED";
  const total = doc.totalMinor ?? 0;
  const sum = declared.reduce((s, p) => s + p.amountMinor, 0);

  const enrolledOn = doc.issueDate ? dateOnly(new Date(doc.issueDate as unknown as Date)) : dateOnly(new Date());
  for (const [i, p] of declared.entries()) {
    const payment: Record<string, unknown> = {
      method: p.method,
      amountMinor: p.amountMinor,
      paidOn: new Date(p.paidOn || enrolledOn),
      reference: references[i] ?? "",
      // A payment made in another currency is recorded in the invoice's, as the
      // CRM converted it; the note keeps what the client actually handed over.
      notes: `Collected at the close — recorded on approval${
        p.original?.currency ? ` · paid ${formatOriginalPayment(p.original, currency)}` : ""
      }`,
      accountName: "",
      chargesMinor: 0,
      proofUrl: p.receipt?.url ?? "",
      proofKey: p.receipt?.key ?? "",
      // What the client handed over, kept on the payment itself (2026-11-13) — and another currency carries no VAT.
      ...(p.original?.currency ? { original: { currency: p.original.currency, amountMinor: p.original.amountMinor, rate: p.original.rate } } : {}),
      ...(isVatFreePayment(p, currency) ? { vatFree: true } : {}),
    };
    // Its method's bank account — the rupees the client handed over land in a rupee account as they were.
    stampAccount(payment, accountFor.get(p.method) ?? null, currency, p.original);
    (doc.payments as unknown[]).push(payment);
  }
  doc.amountPaidMinor = sum;
  doc.balanceMinor = total - sum;
  doc.status = doc.balanceMinor <= 0 ? "paid" : "partial";
  doc.set("enrolment.declaredPaymentsOnApproval", { state: "recorded", at: new Date() });
  return declared.length;
}

/**
 * The payments taken at the close of an enrolment approved before approval recorded them (2026-10-05): recorded now
 * exactly as approval records them (recordDeclaredPayments — its method, the day it was paid, the close's receipt, its
 * bank account), with the bank lines, LMS access and CS Portal fee update a recorded payment brings (the user,
 * 2026-11-01: an approved close from 2 October had AED 2,250 collected yet nothing on its invoice — overdue, and no
 * commission). `dryRun` says what would be recorded, saving nothing.
 */
export async function recordDeclaredAfterApproval(
  orgId: string,
  id: string,
  opts: { dryRun?: boolean } = {},
): Promise<{ recorded: number; skipped?: string; payments: { id: string; method: string; amountMinor: number; paidOn: string; proof: boolean }[] }> {
  const doc = await findDoc(orgId, id);
  if (approvalOf(doc).state !== "approved") return { recorded: 0, skipped: "Not approved", payments: [] };
  const done = (doc as unknown as { enrolment?: { declaredPaymentsOnApproval?: { state?: string } | null } }).enrolment?.declaredPaymentsOnApproval?.state;
  if (done) return { recorded: 0, skipped: `Its approval ${done === "recorded" ? "recorded them" : "left them out"} already`, payments: [] };
  const defaults = await paymentAccountsOf(orgId);
  const accountFor = new Map<string, Awaited<ReturnType<typeof resolvePaymentAccount>>>();
  for (const m of PAYMENT_METHODS) accountFor.set(m, await resolvePaymentAccount(orgId, m, undefined, defaults));
  const before = ((doc.payments as unknown[]) ?? []).length;
  const recorded = recordDeclaredPayments(doc, accountFor);
  if (!recorded) {
    const why = (doc as unknown as { enrolment?: { declaredPaymentsOnApproval?: { reason?: string } | null } }).enrolment?.declaredPaymentsOnApproval?.reason;
    return { recorded: 0, skipped: why ?? "Nothing was collected at the close", payments: [] };
  }
  const added = () => ((doc.payments as unknown as { _id: unknown; method: string; amountMinor: number; paidOn: Date; proofUrl?: string }[]) ?? []).slice(before)
    .map((p) => ({ id: String(p._id), method: p.method, amountMinor: p.amountMinor, paidOn: dateOnly(new Date(p.paidOn)), proof: Boolean(p.proofUrl) }));
  if (opts.dryRun) return { recorded, payments: added() };

  const taxInvoices = await stampTaxInvoices(doc);
  applyInstalmentDue(doc as never);
  await doc.save();
  for (const p of ((doc.payments as unknown as { _id: unknown }[]) ?? []).slice(before)) await syncPaymentLine(doc as never, p._id);
  if ((doc.balanceMinor ?? 0) <= 0) {
    const org = await Organization.findById(orgId);
    const intervals: number[] = (org as unknown as { reminderIntervals?: number[] })?.reminderIntervals ?? [-3, 1, 7];
    void cancelReminders(id, intervals);
  }
  void syncLmsAccess(doc);
  feeUpdate(doc._id, "payment");
  void emailTaxInvoices(orgId, doc._id, taxInvoices);
  return { recorded, payments: added() };
}

/** Send an invoice back to whoever raised it, with a reason they can act on. */
export async function returnInvoice(
  orgId: string,
  id: string,
  reason: string,
  actor: { userId: string; name: string },
): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  const a = approvalOf(doc);
  if (a.state === "not_required") throw new AppError("CONFLICT", "This invoice does not need approval");
  if (effectiveStatus(doc) !== "draft") {
    throw new AppError("CONFLICT", "Only an unsent invoice can be sent back");
  }

  doc.set("approval", {
    state: "returned",
    byId: new Types.ObjectId(actor.userId),
    byName: actor.name,
    at: new Date(),
    returnedReason: reason,
    submittedAt: a.submittedAt,
  });
  await doc.save();

  /*
   * Only for invoices raised here.
   *
   * An enrolment that came from another system belongs to somebody who works in
   * that system, and this notice would reach them — if it reached them at all —
   * as a message about an invoice number, linking to a screen they have no
   * login for. Worse, it goes to whoever the invoice is *assigned* to here,
   * which for a rep with no account in finance is an administrator standing in
   * for them: the one person it is not about.
   *
   * The source system is told through the status its own screens already poll,
   * and it writes to the rep in its own words, about its own record. Two emails
   * about one send-back, one of them useless, is worse than one that works.
   */
  const fromElsewhere = Boolean((doc as unknown as { external?: { source?: string } }).external?.source);
  if (!fromElsewhere) void notifyDecided(doc, actor.name, "returned", reason);

  return toDTO(doc as unknown as InvoiceDoc);
}

/**
 * Put a corrected invoice back in front of an approver.
 *
 * Whoever raised it does this themselves, so it is the one transition they may
 * make on their own record.
 */
export async function resubmitInvoice(
  orgId: string,
  id: string,
  scope: Scope,
): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  assertOwned(scope, doc.salespersonId, "Invoice");
  if (approvalOf(doc).state !== "returned") {
    throw new AppError("CONFLICT", "Only an invoice that was sent back can be submitted again");
  }

  doc.set("approval.state", "pending");
  doc.set("approval.submittedAt", new Date());
  await doc.save();

  void notifyApprovers(doc as unknown as InvoiceDoc);
  return toDTO(doc as unknown as InvoiceDoc);
}

/** The approval block, defaulted for invoices raised before there was one. */
function approvalOf(doc: unknown): {
  state: string;
  returnedReason?: string;
  submittedAt?: Date;
} {
  const a = (doc as { approval?: Record<string, unknown> }).approval;
  return {
    state: (a?.state as string) ?? "not_required",
    returnedReason: a?.returnedReason as string | undefined,
    submittedAt: a?.submittedAt as Date | undefined,
  };
}

/**
 * Refuse to put an invoice in front of a client before it has been checked.
 *
 * Silent for an invoice that needs no approval, which is every invoice raised
 * by somebody trusted with the whole ledger — so turning this on for
 * salespeople does not land a backlog of existing drafts in front of anybody.
 */
function assertApproved(doc: unknown): void {
  const a = approvalOf(doc);
  if (!approvalBlocksSending(a.state as never)) return;
  throw new AppError(
    "CONFLICT",
    a.state === "returned"
      ? `This invoice was sent back and needs correcting first${a.returnedReason ? `: ${a.returnedReason}` : ""}.`
      : "This invoice is waiting for approval.",
  );
}

export async function sendInvoice(orgId: string, id: string, scope: Scope, actor?: { userId: string; name: string }): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  assertOwned(scope, doc.salespersonId, "Invoice");
  const eff = effectiveStatus(doc);
  if (eff !== "draft") throw new AppError("CONFLICT", `Cannot send a ${eff} invoice`);
  assertApproved(doc);

  // Reject the send up front if any tracked line would oversell (drive stock
  // negative). Done synchronously so the client gets a 409 and nothing changes.
  const stockLines = (doc.lineItems as unknown as { itemId?: string; warehouseId?: string; quantity: number; description: string }[]) ?? [];
  const { assertStockAvailableForInvoice } = await import("../inventory/inventory.service");
  await assertStockAvailableForInvoice(orgId, stockLines);

  doc.status = "sent";
  doc.sentAt = new Date();
  await doc.save();
  void _dispatchInvoiceEmail(orgId, doc, undefined, { kind: "invoice", actor });
  void _deductInventory(orgId, doc);
  return toDTO(doc);
}

async function _deductInventory(orgId: string, doc: InvoiceDoc) {
  try {
    const { deductStockForInvoice } = await import("../inventory/inventory.service");
    const lines = (doc.lineItems as unknown as { itemId?: string; warehouseId?: string; quantity: number; description: string }[]) ?? [];
    await deductStockForInvoice(orgId, String(doc._id), doc.invoiceNumber, lines, doc.customerName ?? "");
  } catch (err) {
    const { logger } = await import("../../lib/logger");
    logger.error({ err }, "Inventory deduction failed for invoice");
  }
}

export async function resendInvoice(
  orgId: string,
  id: string,
  scope: Scope,
  message?: string,
  actor?: { userId: string; name: string },
): Promise<void> {
  const doc = await findDoc(orgId, id);
  assertOwned(scope, doc.salespersonId, "Invoice");
  void _dispatchInvoiceEmail(orgId, doc, message, { kind: "invoice_resend", actor });
}

/** Record what became of an attempt, so the invoice stops claiming it was sent. */
async function _recordDelivery(
  invoiceId: unknown,
  state: "sent" | "failed" | "no_address" | "not_configured" | "opted_out",
  extra: { messageId?: string; error?: string } = {},
): Promise<void> {
  await Invoice.findByIdAndUpdate(invoiceId, {
    $set: {
      emailDelivery: {
        state,
        at: new Date(),
        messageId: extra.messageId ?? "",
        error: extra.error ?? "",
      },
      ...(extra.messageId ? { lastEmailId: extra.messageId } : {}),
    },
  }).catch(() => {});
}

interface DispatchOpts {
  /** For the email log: invoice (Send), invoice_resend, invoice_approved. */
  kind?: string;
  actor?: { userId: string; name: string };
  /** Also send the salesperson a copy (on approval). */
  salesperson?: boolean;
  /** Start payment reminders once the client has it. Not on approval: an enrolment's balance is not chased by email unless somebody decides it is. */
  reminders?: boolean;
}

async function _dispatchInvoiceEmail(orgId: string, doc: InvoiceDoc, message?: string, opts: DispatchOpts = {}) {
  const kind = opts.kind ?? "invoice";
  const log = (k: string) => ({
    organizationId: orgId,
    kind: k,
    ref: { type: "invoice", id: String(doc._id), label: doc.invoiceNumber },
    ...(opts.actor ? { actorId: opts.actor.userId, actorName: opts.actor.name } : {}),
  });
  try {
    const [customer, org] = await Promise.all([
      Customer.findById(doc.customerId),
      Organization.findById(orgId),
    ]);
    const clientEmail = customer?.email ?? "";
    const orgName = org?.name ?? "Delta Finance";
    const footerText = (org?.branding as { footerText?: string })?.footerText ?? "";
    // The organization's own logo where it has set one; the email template
    // falls back to Delta's otherwise.
    const logoUrl = (org?.branding as { logoUrl?: string })?.logoUrl ?? "";
    const totalFormatted = formatMoney(doc.totalMinor ?? 0, doc.currency ?? "AED");

    /*
     * The invoice itself, drawn here and attached.
     *
     * The message has always described the invoice and left the reader to log
     * in somewhere for the document. The same drawing the download uses, from
     * shared, so what is emailed and what is downloaded cannot differ.
     *
     * Failing to draw it must not stop the message: an invoice email without
     * its attachment is worth far more than no email at all, so this falls
     * back to what was sent before rather than throwing.
     */
    let attachments: { filename: string; content: Buffer; contentType?: string }[] | undefined;
    try {
      const { invoicePdfBuffer, invoicePdfName } = await import("@delta/shared");
      const bankAccountId = (org as unknown as { invoiceDefaults?: { bankAccountId?: unknown } })
        ?.invoiceDefaults?.bankAccountId;
      const bankAccount = bankAccountId
        ? await (await import("../banking/bank-account.model")).BankAccount.findById(bankAccountId).lean()
        : null;
      attachments = [
        {
          filename: invoicePdfName(doc.invoiceNumber),
          content: invoicePdfBuffer({
            invoice: toDTO(doc),
            org: org as never,
            customer: customer as never,
            bankAccount: bankAccount as never,
          }),
          contentType: "application/pdf",
        },
      ];
    } catch (err) {
      const { logger } = await import("../../lib/logger");
      logger.warn({ err, invoiceId: String(doc._id) }, "Could not draw the invoice PDF — sending without it");
    }

    // The invoice written out for the message body. The attachment is the
    // document; this is so it can be read on a phone without opening one.
    const dto = toDTO(doc);
    const m = (minor: number) => formatMoney(minor, doc.currency ?? "AED");
    const detail = {
      lineItems: dto.lineItems.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        unitPrice: m(l.unitPriceMinor),
        amount: m(l.lineTotalMinor),
      })),
      subtotal: m(dto.subtotalMinor),
      taxes: dto.taxBreakdown.map((t) => ({ label: t.code, amount: m(t.amountMinor) })),
      total: m(dto.totalMinor),
      ...(dto.amountPaidMinor > 0 ? { amountPaid: m(dto.amountPaidMinor) } : {}),
      balanceDue: m(dto.balanceMinor),
      issueDate: dto.issueDate,
      ...(dto.reference ? { reference: dto.reference } : {}),
    };

    const content = {
      orgName,
      invoiceNumber: doc.invoiceNumber,
      customerName: doc.customerName,
      totalFormatted,
      dueDate: dateOnly(doc.dueDate),
      footerText,
      logoUrl,
      detail,
      attachments,
    };

    // The salesperson's copy (on approval): the CRM's own address for the
    // closer where the enrolment came from one, else their account here.
    if (opts.salesperson) {
      let to = String((doc as unknown as { enrolment?: { meetingByEmail?: string } }).enrolment?.meetingByEmail ?? "");
      if (!to && doc.salespersonId) {
        const { User } = await import("../user/user.model");
        to = (await User.findById(doc.salespersonId).select("email").lean())?.email ?? "";
      }
      to = to.trim().toLowerCase();
      if (!to) {
        const { logEmail } = await import("../../lib/email");
        await logEmail(log("invoice_salesperson"), { to: [], subject: `Invoice ${doc.invoiceNumber} — salesperson's copy`, result: { error: "no_recipients" } });
      } else if (to !== clientEmail.trim().toLowerCase()) {
        await sendInvoiceEmail({
          ...content,
          to,
          message: `Your copy: ${doc.customerName}'s enrolment was approved, and this invoice has been emailed to them.`,
          log: log("invoice_salesperson"),
        });
      }
    }

    // A customer with no address is the commonest reason an invoice was never
    // emailed, and it used to leave no trace at all.
    if (!clientEmail) {
      await _recordDelivery(doc._id, "no_address", {
        error: `${doc.customerName} has no email address on file`,
      });
      const { logEmail } = await import("../../lib/email");
      await logEmail(log(kind), { to: [], subject: `Invoice ${doc.invoiceNumber} from ${orgName}`, result: { error: "no_recipients" } });
      return;
    }

    const { id: emailId, error } = await sendInvoiceEmail({
      log: log(kind),
      to: clientEmail,
      orgName,
      invoiceNumber: doc.invoiceNumber,
      customerName: doc.customerName,
      totalFormatted,
      dueDate: dateOnly(doc.dueDate),
      footerText,
      logoUrl,
      message,
      detail,
      attachments,
    });

    if (error) {
      await _recordDelivery(doc._id, error === "not_configured" ? "not_configured" : error === "opted_out" ? "opted_out" : "failed", { error });
      // No reminders behind a message that never arrived: chasing payment for
      // an invoice the customer has not seen is worse than not chasing.
      return;
    }
    await _recordDelivery(doc._id, "sent", { messageId: emailId });
    if (opts.reminders === false) return;

    const intervals: number[] = (org as unknown as { reminderIntervals?: number[] })?.reminderIntervals ?? [-3, 1, 7];
    await scheduleReminders({
      invoiceId: String(doc._id),
      orgId,
      orgName,
      footerText,
      customerEmail: clientEmail,
      customerName: doc.customerName,
      invoiceNumber: doc.invoiceNumber,
      totalFormatted,
      dueDate: dateOnly(doc.dueDate),
      intervals,
    });
  } catch (err) {
    // non-fatal — email failure must not block the send action, but it is
    // written down rather than only logged, because a log nobody reads is how
    // this went unnoticed for months.
    const { logger } = await import("../../lib/logger");
    logger.error({ err }, "Invoice email dispatch failed");
    await _recordDelivery(doc._id, "failed", {
      error: err instanceof Error ? err.message : "dispatch failed",
    });
  }
}

export async function voidInvoice(orgId: string, id: string): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  refuseIfCancelled(doc, "voiding it");
  if ((doc.status as string) === "paid") {
    throw new AppError("CONFLICT", "Paid invoices cannot be voided");
  }
  if ((doc.status as string) === "void") {
    throw new AppError("CONFLICT", "Invoice is already voided");
  }
  const wasSent = ["sent", "viewed", "partial"].includes(doc.status as string);
  doc.status = "void";
  await doc.save();
  if (wasSent) void _restoreInventory(orgId, doc);
  feeUpdate(doc._id, "void");
  return toDTO(doc);
}

/** A payment's typed statement date onto its line in Banking, as it is now (2026-11-07). */
async function stampPaymentStatementDate(orgId: string, invoiceId: unknown, paymentId: string): Promise<void> {
  const inv = await Invoice.findOne({ _id: invoiceId, organizationId: orgId }).select("payments._id payments.bankTransactionId payments.statementDate").lean<any>();
  const pm = (inv?.payments ?? []).find((x: any) => String(x._id) === paymentId);
  if (!pm?.bankTransactionId) return;
  const { stampLineStatementDate } = await import("../banking/banking.service");
  await stampLineStatementDate(orgId, pm.bankTransactionId, pm.statementDate ?? null);
}

export async function updatePayment(
  orgId: string,
  id: string,
  paymentId: string,
  input: RecordPaymentInput,
  /** Who is typing it — only the invoice screen passes it: moved too far back, it waits for a manager. */
  late?: LateActor,
  /** A new receipt for it, in place of the one it has (the user, 2026-11-04). */
  file?: ProofFile,
  /** `reference`: hold it to the reference rule (2026-11-18, payment-reference.ts) — the invoice screen asks it. */
  checks: { reference?: boolean } = {},
): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  refuseIfCancelled(doc, "changing its payments");
  if (effectiveStatus(doc) === "void") throw new AppError("CONFLICT", "Cannot edit a payment on a voided invoice");

  const list = doc.payments as unknown as {
    id: (pid: string) => (Record<string, unknown>) | null;
  } & { amountMinor: number; _id: { toString(): string } }[];
  const pm = list.id(paymentId);
  if (!pm) throw new AppError("NOT_FOUND", "Payment not found");
  // Its reference (2026-11-18): required unless cash; checked against the others only when it changes, so an old
  // payment that shares one with another can still have its amount or date corrected.
  if (checks.reference) {
    requireReference(input.method, input.reference);
    if (normalizeReference(input.reference) !== normalizeReference((pm as { reference?: string }).reference)) await assertReferenceFree(orgId, input.reference, paymentId);
  }

  if (input.method === "easebuzz_emi" && (!input.emi || !input.emi.tenureMonths)) {
    throw new AppError("VALIDATION_ERROR", "EMI tenure is required for Easebuzz EMI payments");
  }

  // Total settled with this payment's amount swapped in — payments and whatever else settled it (credit applied), which
  // is carried as it was (audit F05) — must not exceed the invoice total.
  const others = (doc.payments as unknown as { amountMinor: number; _id: { toString(): string } }[])
    .filter((p) => p._id.toString() !== paymentId)
    .reduce((s, p) => s + (p.amountMinor ?? 0), 0);
  const credit = settledBesidePayments(doc);
  const newPaid = others + input.amountMinor + credit;
  if (newPaid > (doc.totalMinor ?? 0)) {
    throw new AppError("CONFLICT", `Total payments${credit ? " and credit" : ""} would exceed the invoice total of ${doc.totalMinor ?? 0}`);
  }

  const p = pm as Record<string, unknown>;
  // Its bank account: the one given ("" for none); left out, the one it has. Its line moves with it — unless a bank
  // statement was reconciled against it.
  const account = input.bankAccountId !== undefined
    ? await resolvePaymentAccount(orgId, input.method, input.bankAccountId)
    : p.bankAccountId ? await resolvePaymentAccount(orgId, input.method, String(p.bankAccountId)).catch(() => null) : null;
  // What would land, and where — the line moves only when that or its date changes.
  const keepForeign = account && account.currency !== (doc.currency ?? "AED") ? p.bankAmountMinor ?? null : null;
  const next: Record<string, unknown> = {
    amountMinor: input.amountMinor, chargesMinor: input.chargesMinor ?? 0, bankAmountMinor: input.bankAmountMinor ?? keepForeign,
  };
  // What it was paid in where it was taken (rupees typed in a CRM or CS Portal): into an account of that currency,
  // that is what lands when no amount is given — it used to be left out of the account, asking for a figure the
  // payment already had (2026-11-26).
  const paidAs = p.original as { currency?: string; amountMinor?: number } | undefined;
  stampAccount(next, account, doc.currency ?? "AED", paidAs);
  const moves = String(next.bankAccountId ?? "") !== String(p.bankAccountId ?? "")
    || (next.bankNote ? null : next.bankAmountMinor ?? null) !== (p.bankNote ? null : p.bankAmountMinor ?? null)
    || new Date(input.paidOn).getTime() !== new Date(p.paidOn as Date).getTime();
  // Its date moved too far back: it waits for a manager again, out of its account meanwhile.
  const lateNow = await lateForDate(orgId, late, input.paidOn, p.paidOn as Date, p.lateEntry as never);
  if (moves || lateNow.pending) await assertLineMovable(orgId, p as never);
  // Its statement date typed in (2026-11-07): not on a line a reconciliation dated — that one is its reconciliation's.
  const typedStatement = input.statementDate === undefined ? undefined : input.statementDate || null;
  if (typedStatement !== undefined) {
    const { reconciledStatementDate } = await import("../banking/banking.service");
    const fixed = await reconciledStatementDate(orgId, p.bankTransactionId);
    const had = p.statementDate ? new Date(p.statementDate as Date).toISOString().slice(0, 10) : null;
    if (fixed && (typedStatement ?? null) !== had && typedStatement !== fixed) {
      throw new AppError("CONFLICT", `Its line in Banking was reconciled with the statement date ${fixed} — reopen that reconciliation to change it.`);
    }
  }
  // Its receipt replaced — stored only once nothing above refused the edit. The old file is left in storage.
  if (file) replaceProof(doc, p, await storeProof(orgId, id, file));
  if (lateNow.next !== undefined) p.lateEntry = lateNow.next;
  if (typedStatement !== undefined) p.statementDate = typedStatement ? new Date(`${typedStatement}T00:00:00.000Z`) : null;
  // Its method changed to or from INR Transfer: whether it carries VAT follows. Otherwise it stays as it was
  // recorded — an older rupee payment is corrected by scripts/inr-payments-no-vat.ts, not by an edit.
  if (p.method !== input.method) {
    p.vatFree = isVatFreePayment({ method: input.method, original: p.original as { currency?: string } | undefined }, doc.currency) ? true : undefined;
  }
  p.method = input.method;
  p.amountMinor = input.amountMinor;
  p.paidOn = new Date(input.paidOn);
  p.reference = input.reference ?? "";
  p.notes = input.notes ?? "";
  p.accountName = input.accountName ?? "";
  p.chargesMinor = input.chargesMinor ?? 0;
  p.bankAmountMinor = input.bankAmountMinor ?? keepForeign;
  stampAccount(p, account, doc.currency ?? "AED", paidAs);
  p.emi =
    input.method === "easebuzz_emi" && input.emi
      ? {
          bank: input.emi.bank ?? "",
          tenureMonths: input.emi.tenureMonths,
          monthlyAmountMinor: input.emi.monthlyAmountMinor ?? 0,
          interestPct: input.emi.interestPct ?? 0,
          processingFeeMinor: input.emi.processingFeeMinor ?? 0,
          transactionId: input.emi.transactionId ?? "",
        }
      : undefined;

  doc.amountPaidMinor = newPaid;
  doc.balanceMinor = (doc.totalMinor ?? 0) - newPaid;
  doc.status = doc.balanceMinor <= 0 ? "paid" : "partial";
  // Saved only if nobody changed the invoice since it was read (a credit applied at the same moment) — validation.
  doc.increment();
  // A payment's date moved: the next instalment is due 29 days after the latest.
  applyInstalmentDue(doc as never);
  // On a pro-forma, its tax invoice follows the new amount (its number kept).
  await stampTaxInvoices(doc);

  await doc.save();
  if (lateNow.pending) await openLateEntry(orgId, lateNow.pending, paymentLateInfo(doc, p));
  else if (lateNow.withdraw) await withdrawLateFor(orgId, "invoice_payment", doc._id, paymentId);
  await syncPaymentLine(doc as never, paymentId);
  await stampPaymentStatementDate(orgId, doc._id, paymentId);
  await doc.populate("tagIds", "name color");
  void syncLmsAccess(doc);
  feeUpdate(doc._id, "payment edited");

  if (doc.balanceMinor <= 0) {
    const org = await Organization.findById(orgId);
    const intervals: number[] = (org as unknown as { reminderIntervals?: number[] })?.reminderIntervals ?? [-3, 1, 7];
    void cancelReminders(id, intervals);
  }

  return toDTO(doc);
}

/**
 * Remove a payment that should not have been recorded.
 *
 * For a payment entered by mistake — the wrong invoice, a duplicate, an amount
 * typed twice. Editing covers a wrong figure; this covers one that should not
 * be there at all, and without it the only remedy was to edit the amount down
 * to nothing and leave a payment of zero on the record.
 *
 * The invoice's paid total, balance and status are recomputed from what is
 * left, exactly as editing one does — a payment removed without that would
 * leave an invoice claiming money it no longer holds.
 *
 * Refused on a voided invoice, on the same grounds editing is: a void invoice
 * is a record of something that was cancelled, not a document to keep working
 * on.
 */
export async function deletePayment(
  orgId: string,
  id: string,
  paymentId: string,
): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  refuseIfCancelled(doc, "deleting a payment");
  if (effectiveStatus(doc) === "void") {
    throw new AppError("CONFLICT", "Cannot delete a payment on a voided invoice");
  }

  const list = doc.payments as unknown as {
    id: (pid: string) => ({ deleteOne: () => void }) | null;
  };
  const pm = list.id(paymentId);
  if (!pm) throw new AppError("NOT_FOUND", "Payment not found");
  // Its line in the bank account goes with it — not once a bank statement was reconciled against it.
  const gone = { ...(pm as unknown as { toObject?: () => Record<string, unknown> }).toObject?.() } as never;
  await assertLineMovable(orgId, gone);
  // Whatever settled it besides payments (credit applied), before this payment goes.
  const credit = settledBesidePayments(doc);
  // Its tax invoice, on a pro-forma, kept as cancelled.
  noteCancelledTaxInvoice(doc, pm);
  pm.deleteOne();

  // What is left settled: the payments still on it and the credit — the credit is not a payment, and deleting a
  // payment no longer wipes it out (audit F05).
  const remaining = (doc.payments as unknown as { amountMinor?: number }[])
    .reduce((sum, p) => sum + (p.amountMinor ?? 0), 0) + credit;

  doc.amountPaidMinor = remaining;
  doc.balanceMinor = (doc.totalMinor ?? 0) - remaining;
  // Back to "sent" when nothing is left against it: an invoice with no payment
  // is not partially paid, it is simply outstanding. effectiveStatus still
  // decides whether that reads as overdue.
  doc.status = doc.balanceMinor <= 0 ? "paid" : remaining > 0 ? "partial" : "sent";
  doc.increment();
  // From the latest payment left, where one is.
  applyInstalmentDue(doc as never);
  // The payment now clearing a pro-forma, if any, takes the VAT left.
  await stampTaxInvoices(doc);

  await doc.save();
  await removePaymentLine(orgId, gone);
  await withdrawLateFor(orgId, "invoice_payment", doc._id, paymentId);
  await doc.populate("tagIds", "name color");
  feeUpdate(doc._id, "payment deleted");
  return toDTO(doc);
}

/**
 * What settled an invoice besides its payments: credit applied (2026-11-27, audit F05). Read from the invoice itself —
 * settled less payments — so it holds whatever credit was applied, however and whenever, without assuming where an
 * older credit note's credit went. Carried across a payment edit or delete.
 */
export function settledBesidePayments(doc: { amountPaidMinor?: number | null; payments?: unknown }): number {
  const paid = ((doc.payments as { amountMinor?: number }[] | undefined) ?? []).reduce((n, p) => n + (p.amountMinor ?? 0), 0);
  return Math.max(0, (doc.amountPaidMinor ?? 0) - paid);
}

/**
 * A voided credit note's credit given back to an invoice it was applied to (2026-11-27, audit F05): settled less that
 * amount, never below the payments. A void or draft invoice is left as it is.
 */
export async function giveCreditBack(orgId: string, invoiceId: string, amountMinor: number, why: string): Promise<void> {
  const doc = await Invoice.findOne({ _id: invoiceId, organizationId: orgId });
  if (!doc || doc.status === "void" || doc.status === "draft") return;
  const paid = (doc.payments as unknown as { amountMinor?: number }[]).reduce((n, p) => n + (p.amountMinor ?? 0), 0);
  const settled = Math.max(paid, (doc.amountPaidMinor ?? 0) - amountMinor);
  doc.amountPaidMinor = settled;
  doc.balanceMinor = (doc.totalMinor ?? 0) - settled;
  doc.status = doc.balanceMinor <= 0 ? "paid" : settled > 0 ? "partial" : "sent";
  doc.increment();
  await doc.save();
  feeUpdate(doc._id, why);
}

async function _restoreInventory(orgId: string, doc: InvoiceDoc) {
  try {
    const { restoreStockForInvoice } = await import("../inventory/inventory.service");
    const lines = (doc.lineItems as unknown as { itemId?: string; warehouseId?: string; quantity: number; description: string }[]) ?? [];
    await restoreStockForInvoice(orgId, String(doc._id), doc.invoiceNumber, lines, "system");
  } catch (err) {
    const { logger } = await import("../../lib/logger");
    logger.error({ err }, "Inventory restore failed for voided invoice");
  }
}

/** What the managers are shown of a payment typed in late. */
function paymentLateInfo(doc: unknown, p: unknown) {
  const d = doc as Record<string, any>, x = p as Record<string, any>;
  return {
    kind: "invoice_payment" as const, refId: d._id, paymentId: x._id, number: String(d.invoiceNumber ?? ""),
    title: `${d.customerName ?? ""} · ${String(x.method ?? "").replace(/_/g, " ")}`, amountMinor: Number(x.amountMinor ?? 0), currency: String(d.currency ?? "AED"),
  };
}

/** A payment's receipt as uploaded with the form. */
type ProofFile = { buffer: Buffer; mimeType: string; originalName: string };

/** A payment's receipt into storage, under its invoice. */
async function storeProof(orgId: string, invoiceId: string, file: ProofFile) {
  const { uploadFile, storageConfigured } = await import("../../lib/storage");
  if (!storageConfigured()) throw new AppError("VALIDATION_ERROR", "File storage is not configured");
  const key = `invoices/${orgId}/${invoiceId}/proof-${Date.now()}-${file.originalName.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
  return uploadFile({ key, buffer: file.buffer, mimeType: file.mimeType, originalName: file.originalName });
}

/**
 * A payment's receipt replaced (the user, 2026-11-04: the wrong file was on a payment, and editing it had no way to
 * change it). A payment recorded from the close carries the salesperson's receipt, which the invoice also keeps as
 * the close's — its declared payment's receipt and its attachment. Those copies are the same file, so they are
 * replaced with it: left alone, CS Portal would go on showing the old file beside the new one.
 */
export function replaceProof(
  doc: unknown,
  payment: Record<string, unknown>,
  uploaded: { url: string; key: string; size: number; mimeType: string; originalName: string },
): void {
  const was = String(payment.proofUrl ?? "");
  payment.proofUrl = uploaded.url;
  payment.proofKey = uploaded.key;
  if (!was) return;
  const d = doc as {
    enrolment?: { declaredPayments?: { receipt?: Record<string, unknown> | null }[] } | null;
    attachments?: Record<string, unknown>[];
    markModified?: (path: string) => void;
  };
  const file = { name: uploaded.originalName, url: uploaded.url, key: uploaded.key, size: uploaded.size, mimeType: uploaded.mimeType };
  let declared = false;
  for (const p of d.enrolment?.declaredPayments ?? []) {
    if (p?.receipt && String(p.receipt.url ?? "") === was) { p.receipt = { ...file }; declared = true; }
  }
  let attached = false;
  for (const a of d.attachments ?? []) {
    if (String(a?.url ?? "") === was) { Object.assign(a, file, { uploadedAt: new Date() }); attached = true; }
  }
  if (declared) d.markModified?.("enrolment.declaredPayments");
  if (attached) d.markModified?.("attachments");
}

export async function recordPayment(
  orgId: string,
  id: string,
  input: RecordPaymentInput,
  file?: ProofFile,
  /**
   * A payment recorded from elsewhere — one a CS took in CS Portal and
   * accounts approved: its receipt where it already lives, and the reference
   * that makes recording it again a no-op.
   */
  from?: { externalRef: string; proofUrl?: string; original?: { currency: string; amountMinor: number; rate: number } },
  /** Who is typing it — only the invoice screen passes it: dated too far back, it waits for a manager. */
  late?: LateActor,
  /**
   * `reference`: required unless cash, and no other payment's (2026-11-18) — the invoice screen and the approvals
   * that record money in (a CRM balance payment, a CS Portal course payment) ask it; scripts that move payments
   * already recorded don't.
   */
  checks: { reference?: boolean } = {},
): Promise<InvoiceDTO> {
  const doc = await findDoc(orgId, id);
  refuseIfCancelled(doc, "recording a payment");
  if (from?.externalRef && ((doc.payments as unknown as { externalRef?: string }[]) ?? []).some((p) => p.externalRef === from.externalRef)) {
    // Recorded already — a retry after the first attempt got this far.
    await doc.populate("tagIds", "name color");
    return toDTO(doc);
  }
  const eff = effectiveStatus(doc);
  if (eff === "void") throw new AppError("CONFLICT", "Cannot record payment on a voided invoice");
  if (eff === "paid") throw new AppError("CONFLICT", "Invoice is already fully paid");
  // Its reference (2026-11-18): required unless cash, and no other payment's.
  if (checks.reference) {
    requireReference(input.method, input.reference);
    await assertReferenceFree(orgId, input.reference);
  }
  // Money is not recorded against something nobody has checked.
  assertApproved(doc);

  const currentBalance = doc.balanceMinor ?? 0;
  if (input.amountMinor > currentBalance) {
    const currency = doc.currency ?? "AED";
    throw new AppError("CONFLICT", `${formatMoney(input.amountMinor, currency)} is more than the balance due of ${formatMoney(currentBalance, currency)}`);
  }

  if (input.method === "easebuzz_emi" && (!input.emi || !input.emi.tenureMonths)) {
    throw new AppError("VALIDATION_ERROR", "EMI tenure is required for Easebuzz EMI payments");
  }

  let proofUrl = from?.proofUrl ?? "";
  let proofKey = "";
  if (file) {
    const uploaded = await storeProof(orgId, id, file);
    proofUrl = uploaded.url;
    proofKey = uploaded.key;
  }

  // Its bank account: the one given ("" for none), else its method's (Settings → Where payments go).
  const account = await resolvePaymentAccount(orgId, input.method, input.bankAccountId);
  const payment: Record<string, unknown> = {
    method: input.method,
    amountMinor: input.amountMinor,
    paidOn: new Date(input.paidOn),
    reference: input.reference ?? "",
    notes: input.notes ?? "",
    accountName: input.accountName ?? "",
    chargesMinor: input.chargesMinor ?? 0,
    emi:
      input.method === "easebuzz_emi" && input.emi
        ? {
            bank: input.emi.bank ?? "",
            tenureMonths: input.emi.tenureMonths,
            monthlyAmountMinor: input.emi.monthlyAmountMinor ?? 0,
            interestPct: input.emi.interestPct ?? 0,
            processingFeeMinor: input.emi.processingFeeMinor ?? 0,
            transactionId: input.emi.transactionId ?? "",
          }
        : undefined,
    proofUrl,
    proofKey,
    ...(from?.externalRef ? { externalRef: from.externalRef } : {}),
    // Typed in another currency where it was taken (rupees in CS Portal): kept as it was paid — and it carries no VAT.
    ...(from?.original?.currency ? { original: from.original } : {}),
    ...(isVatFreePayment({ method: input.method, original: from?.original }, doc.currency) ? { vatFree: true } : {}),
    ...(input.bankAmountMinor ? { bankAmountMinor: input.bankAmountMinor } : {}),
    ...(input.statementDate ? { statementDate: new Date(`${input.statementDate}T00:00:00.000Z`) } : {}),
  };
  // Typed in rupees where it was taken, into the rupee account: those rupees are what lands (2026-11-26 — only an
  // enrolment's own payments did this; a balance payment or a CS Portal course payment stayed out of the account).
  stampAccount(payment, account, doc.currency ?? "AED", from?.original);
  const lateNow = await lateForDate(orgId, late, input.paidOn, null, null);
  payment.lateEntry = lateNow.next ?? null;

  (doc.payments as unknown[]).push(payment);
  const newPaid = (doc.amountPaidMinor ?? 0) + input.amountMinor;
  const newBalance = (doc.totalMinor ?? 0) - newPaid;
  doc.amountPaidMinor = newPaid;
  doc.balanceMinor = newBalance;
  doc.status = newBalance <= 0 ? "paid" : "partial";
  // Saved only if nobody changed the invoice since it was read — a credit applied at the same moment is never
  // overwritten (audit F05 validation).
  doc.increment();
  // Still part paid: the next instalment is due 29 days after this money was paid.
  applyInstalmentDue(doc as never);
  // On a pro-forma: this payment's tax invoice.
  const taxInvoices = await stampTaxInvoices(doc);

  await doc.save();
  // Its line in the bank account.
  const added = ((doc.payments as unknown as { _id: unknown }[]) ?? []).at(-1);
  if (added && lateNow.pending) await openLateEntry(orgId, lateNow.pending, paymentLateInfo(doc, added));
  if (added) await syncPaymentLine(doc as never, added._id);
  if (added && input.statementDate) await stampPaymentStatementDate(orgId, doc._id, String(added._id));
  await doc.populate("tagIds", "name color");
  // More of an enrolment paid opens more of its course in the LMS.
  void syncLmsAccess(doc);
  feeUpdate(doc._id, "payment");
  void emailTaxInvoices(orgId, doc._id, taxInvoices);

  if (newBalance <= 0) {
    const org = await Organization.findById(orgId);
    const intervals: number[] = (org as unknown as { reminderIntervals?: number[] })?.reminderIntervals ?? [-3, 1, 7];
    void cancelReminders(id, intervals);
  }

  return toDTO(doc);
}
