import type { Request } from "express";
import { payableExpenseQuerySchema, paymentVoucherQuerySchema } from "@delta/shared";
import { asyncHandler, created, ok } from "../../lib/http";
import { parseQuery } from "../../middleware/validate";
import * as svc from "./payment-voucher.service";

const org = (req: Request) => req.auth!.organizationId;
const uid = (req: Request) => req.auth!.userId;

export const list = asyncHandler(async (req, res) => {
  const result = await svc.listVouchers(org(req), parseQuery(paymentVoucherQuerySchema, req.query));
  ok(res, result.data, result.meta);
});

/** The list's cards: what the same filters match. */
export const summary = asyncHandler(async (req, res) => {
  ok(res, await svc.voucherSummary(org(req), parseQuery(paymentVoucherQuerySchema, req.query)));
});

/** The expenses a new voucher may pay. */
export const payable = asyncHandler(async (req, res) => {
  ok(res, await svc.payableExpenses(org(req), parseQuery(payableExpenseQuerySchema, req.query)));
});

export const get = asyncHandler(async (req, res) => {
  ok(res, await svc.getVoucher(org(req), req.params.id!));
});

export const create = asyncHandler(async (req, res) => {
  created(res, await svc.createVoucher(org(req), uid(req), req.body));
});

export const voidVoucher = asyncHandler(async (req, res) => {
  ok(res, await svc.voidVoucher(org(req), req.params.id!, req.body, uid(req)));
});
