import type { Request, Response } from "express";
import { invoiceQuerySchema, taxDocumentQuerySchema } from "@delta/shared";
import { asyncHandler, created, ok, AppError } from "../../lib/http";
import { parseQuery } from "../../middleware/validate";
import { resolveScope } from "../../lib/ownership";
import * as invoiceService from "./invoice.service";
import { autoCalculate } from "../commission/commission.service";
import { assertAccountChosen } from "../banking/account-chosen";

const orgId = (req: Request) => req.auth!.organizationId;

/**
 * Whose invoices this caller may touch. `invoice:write` is org-wide and also
 * covers deleting, voiding and recording payments; `invoice:write:own` covers
 * raising and sending your own and nothing else.
 */
const readScope = (req: Request) => resolveScope(req.auth!, "invoice:read", "invoice:read:own");
const writeScope = (req: Request) => resolveScope(req.auth!, "invoice:write", "invoice:write:own");

export const list = asyncHandler(async (req, res) => {
  const query = parseQuery(invoiceQuerySchema, req.query);
  const result = await invoiceService.listInvoices(orgId(req), query, readScope(req));
  ok(res, result.data, result.meta);
});

/** Sales → Pro-formas & tax invoices: the pro-formas and each payment's tax invoice in the period. */
export const taxInvoices = asyncHandler(async (req, res) => {
  const { listProformasAndTaxInvoices } = await import("./payment-tax-invoice");
  const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
  const method = typeof req.query.method === "string" && /^[a-z_]{2,40}$/.test(req.query.method) ? req.query.method : undefined;
  const salespersonId = typeof req.query.salespersonId === "string" && /^[a-f\d]{24}$/i.test(req.query.salespersonId) ? req.query.salespersonId : undefined;
  ok(res, await listProformasAndTaxInvoices(orgId(req), { from: day(req.query.from), to: day(req.query.to), q: typeof req.query.q === "string" ? req.query.q.slice(0, 100) : undefined, method, salespersonId }));
});

/** …→ All tax documents: invoices and payment tax invoices in one list, a page at a time, with what they come to. */
export const taxDocuments = asyncHandler(async (req, res) => {
  const { listTaxDocuments } = await import("./payment-tax-invoice");
  const query = parseQuery(taxDocumentQuerySchema, req.query);
  const r = await listTaxDocuments(orgId(req), { ...query, pending: query.pending === "yes" });
  ok(res, r.rows, { page: r.page, pageSize: r.pageSize, total: r.total, pageCount: Math.max(1, Math.ceil(r.total / r.pageSize)), totals: r.totals });
});

/** The list's cards: what its filters match (2026-10-22). */
export const listSummary = asyncHandler(async (req, res) => {
  ok(res, await invoiceService.invoiceListSummary(orgId(req), parseQuery(invoiceQuerySchema, req.query), readScope(req)));
});

export const get = asyncHandler(async (req, res) => {
  ok(res, await invoiceService.getInvoice(orgId(req), req.params.id!, readScope(req)));
});

/** Every email sent about this invoice — only for somebody who may see the invoice. */
export const emails = asyncHandler(async (req, res) => {
  await invoiceService.getInvoice(orgId(req), req.params.id!, readScope(req));
  const { invoiceEmails } = await import("../email-log/email-log.service");
  ok(res, await invoiceEmails(orgId(req), req.params.id!));
});

/** The logo its PDF is drawn with, loaded — see invoiceLogo. */
export const logo = asyncHandler(async (req, res) => {
  ok(res, await invoiceService.invoiceLogo(orgId(req), req.params.id!, readScope(req)));
});

export const create = asyncHandler(async (req, res) => {
  const invoice = await invoiceService.createInvoice(orgId(req), req.body, writeScope(req));
  void autoCalculate(orgId(req), invoice.id, "invoice_raised").catch(() => undefined);
  created(res, invoice);
});

export const update = asyncHandler(async (req, res) => {
  ok(res, await invoiceService.updateInvoice(orgId(req), req.params.id!, req.body, writeScope(req)));
});

export const remove = asyncHandler(async (req: Request, res: Response) => {
  await invoiceService.deleteInvoice(orgId(req), req.params.id!);
  res.status(204).end();
});

export const restore = asyncHandler(async (req, res) => {
  ok(res, await invoiceService.restoreInvoice(orgId(req), req.params.id!));
});

export const send = asyncHandler(async (req, res) => {
  ok(res, await invoiceService.sendInvoice(orgId(req), req.params.id!, writeScope(req), await actorOf(req)));
});

export const voidInvoice = asyncHandler(async (req, res) => {
  ok(res, await invoiceService.voidInvoice(orgId(req), req.params.id!));
});

export const recordPayment = asyncHandler(async (req, res) => {
  await assertAccountChosen(orgId(req), req.body?.bankAccountId);
  const payment = await invoiceService.recordPayment(orgId(req), req.params.id!, req.body, req.file, undefined, { userId: req.auth!.userId, reason: req.body?.lateReason }, { reference: true });
  void autoCalculate(orgId(req), req.params.id!, "payment_received").catch(() => undefined);
  created(res, payment);
});

export const updatePayment = asyncHandler(async (req, res) => {
  await assertAccountChosen(orgId(req), req.body?.bankAccountId);
  const invoice = await invoiceService.updatePayment(orgId(req), req.params.id!, req.params.paymentId!, req.body, { userId: req.auth!.userId, reason: req.body?.lateReason }, req.file, { reference: true });
  void autoCalculate(orgId(req), req.params.id!, "payment_received").catch(() => undefined);
  ok(res, invoice);
});

export const deletePayment = asyncHandler(async (req, res) => {
  const invoice = await invoiceService.deletePayment(orgId(req), req.params.id!, req.params.paymentId!);
  // Commission and anything else keyed off what has been received has to be
  // told, the same way it is told when a payment arrives or changes.
  void autoCalculate(orgId(req), req.params.id!, "payment_received").catch(() => undefined);
  ok(res, invoice);
});

export const resend = asyncHandler(async (req, res) => {
  await invoiceService.resendInvoice(orgId(req), req.params.id!, writeScope(req), req.body?.message, await actorOf(req));
  ok(res, { queued: true });
});

/** Who is acting, for the record an approval leaves behind. */
async function actorOf(req: Request) {
  const { User } = await import("../user/user.model");
  const u = await User.findOne({
    _id: req.auth!.userId,
    "memberships.organizationId": orgId(req),
  }).select("name");
  return { userId: req.auth!.userId, name: u?.name ?? "Unknown" };
}

export const addAttachment = asyncHandler(async (req: Request, res: Response) => {
  if (!req.file) throw new AppError("VALIDATION_ERROR", "No file was uploaded");
  ok(res, await invoiceService.addAttachment(orgId(req), req.params.id!, req.file, writeScope(req)));
});

export const removeAttachment = asyncHandler(async (req: Request, res: Response) => {
  // The key arrives as a path segment, so it is encoded on the way in.
  ok(res, await invoiceService.removeAttachment(
    orgId(req),
    req.params.id!,
    decodeURIComponent(req.params.key!),
    writeScope(req),
  ));
});

export const summary = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await invoiceService.invoiceSummary(orgId(req), readScope(req)));
});

export const approveInvoice = asyncHandler(async (req: Request, res: Response) => {
  // Each declared payment's reference (2026-11-18), in the close's order.
  const references = Array.isArray(req.body?.references) ? (req.body.references as unknown[]).slice(0, 20).map((r) => (typeof r === "string" ? r : "")) : [];
  ok(res, await invoiceService.approveInvoice(orgId(req), req.params.id!, await actorOf(req), { references }));
});

/** Where the LMS hand-over of an enrolment stands, and (POST) queue a missing one or send a stopped one again. */
export const lmsHandover = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await invoiceService.getLmsHandover(orgId(req), req.params.id!));
});
export const sendLmsHandover = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await invoiceService.sendLmsHandover(orgId(req), req.params.id!));
});

export const returnInvoice = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await invoiceService.returnInvoice(
    orgId(req), req.params.id!, req.body.reason, await actorOf(req),
  ));
});

export const resubmitInvoice = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await invoiceService.resubmitInvoice(orgId(req), req.params.id!, writeScope(req)));
});
