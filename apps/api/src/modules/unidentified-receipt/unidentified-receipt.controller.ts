import type { Request } from "express";
import { unidentifiedReceiptQuerySchema } from "@delta/shared";
import { AppError, asyncHandler, created, ok } from "../../lib/http";
import { parseQuery } from "../../middleware/validate";
import * as svc from "./unidentified-receipt.service";

const org = (req: Request) => req.auth!.organizationId;
const uid = (req: Request) => req.auth!.userId;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export const list = asyncHandler(async (req, res) => {
  const result = await svc.listReceipts(org(req), parseQuery(unidentifiedReceiptQuerySchema, req.query));
  ok(res, result.data, result.meta);
});
export const summary = asyncHandler(async (req, res) => {
  ok(res, await svc.receiptSummary(org(req), parseQuery(unidentifiedReceiptQuerySchema, req.query)));
});
export const unmatchedLines = asyncHandler(async (req, res) => {
  ok(res, await svc.unmatchedLines(org(req), { bankAccountId: str(req.query.bankAccountId), q: str(req.query.q) }));
});
/** Open receipts that could be a payment's money (GET ?amountMinor=&currency=&bankAccountId=&paidOn=). */
export const forPayment = asyncHandler(async (req, res) => {
  const amountMinor = Number(req.query.amountMinor);
  if (!(amountMinor > 0)) throw new AppError("VALIDATION_ERROR", "Give the payment's amount");
  ok(res, await svc.openReceiptsFor(org(req), { amountMinor, currency: str(req.query.currency) ?? "AED", bankAccountId: str(req.query.bankAccountId), paidOn: str(req.query.paidOn) }));
});
export const get = asyncHandler(async (req, res) => { ok(res, await svc.getReceipt(org(req), req.params.id!)); });
export const candidates = asyncHandler(async (req, res) => { ok(res, await svc.receiptCandidates(org(req), req.params.id!, str(req.query.q))); });
export const create = asyncHandler(async (req, res) => { created(res, await svc.createReceipt(org(req), uid(req), req.body)); });
export const update = asyncHandler(async (req, res) => { ok(res, await svc.updateReceipt(org(req), req.params.id!, req.body)); });
export const allocate = asyncHandler(async (req, res) => { ok(res, await svc.allocateReceipt(org(req), uid(req), req.params.id!, req.body)); });
export const unallocate = asyncHandler(async (req, res) => {
  ok(res, await svc.unallocateReceipt(org(req), uid(req), req.params.id!, req.params.allocationId!, req.body));
});
export const returnReceipt = asyncHandler(async (req, res) => { ok(res, await svc.returnReceipt(org(req), uid(req), req.params.id!, req.body)); });
export const voidReceipt = asyncHandler(async (req, res) => { ok(res, await svc.voidReceipt(org(req), uid(req), req.params.id!, req.body)); });
