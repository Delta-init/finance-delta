"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ApproveCustomerRefundInput, CancelEnrolmentInput, CloseWithFeeInput, CreateCustomerRefundInput, CustomerRefund, CustomerRefundSummary, Invoice,
  ReasonedCustomerRefundInput,
} from "@delta/shared";
import { api, qs, type QueryParams } from "@/lib/api";

/*
 * An invoice cancelled after it was paid, and its customer refund vouchers (2026-12-17). Each of these changes the
 * invoice, its credit notes and — for an approved or voided voucher — an account's lines too, so all are read again.
 */
const KEY = ["customer-refunds"] as const;

function refresh(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: KEY });
  qc.invalidateQueries({ queryKey: ["invoices"] });
  qc.invalidateQueries({ queryKey: ["credit-notes"] });
  qc.invalidateQueries({ queryKey: ["bank-accounts"] });
  qc.invalidateQueries({ queryKey: ["approvals"] });
}

export function useCustomerRefunds(params: QueryParams = {}, enabled = true) {
  return useQuery({
    queryKey: [...KEY, params],
    queryFn: () => api.getList<CustomerRefund>("customer-refunds", params),
    placeholderData: (prev) => prev,
    enabled,
  });
}

/** The cards: what the same filters match, what waits for approval, and what customers are still owed. No paging. */
export function useCustomerRefundSummary(params: QueryParams = {}) {
  const { page: _p, pageSize: _s, sort: _o, dir: _d, ...filters } = params as Record<string, unknown>;
  return useQuery({
    queryKey: [...KEY, "summary", filters],
    queryFn: () => api.get<CustomerRefundSummary>(`customer-refunds/summary${qs(filters as QueryParams)}`),
    placeholderData: (prev) => prev,
    retry: false,
  });
}

function onInvoice<I>(invoiceId: string, step: string) {
  return (input: I) => api.post<Invoice>(`customer-refunds/invoices/${invoiceId}/${step}`, input ?? {});
}

export function useCancelEnrolment(invoiceId: string) {
  const qc = useQueryClient();
  return useMutation({ meta: { skipToast: true }, mutationFn: onInvoice<CancelEnrolmentInput>(invoiceId, "cancel-enrolment"), onSuccess: () => refresh(qc) });
}

export function useUndoInvoiceCancellation(invoiceId: string) {
  const qc = useQueryClient();
  return useMutation({ meta: { skipToast: true }, mutationFn: () => onInvoice<object>(invoiceId, "undo-cancellation")({}), onSuccess: () => refresh(qc) });
}

/** Closed with what the academy keeps: what is still owed back becomes income again — a fee. */
export function useCloseWithFee(invoiceId: string) {
  const qc = useQueryClient();
  return useMutation({ meta: { skipToast: true }, mutationFn: onInvoice<CloseWithFeeInput>(invoiceId, "close-with-fee"), onSuccess: () => refresh(qc) });
}

export function useReopenInvoiceRefund(invoiceId: string) {
  const qc = useQueryClient();
  return useMutation({ meta: { skipToast: true }, mutationFn: () => onInvoice<object>(invoiceId, "reopen-refund")({}), onSuccess: () => refresh(qc) });
}

export function useCreateCustomerRefund() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CreateCustomerRefundInput) => api.post<CustomerRefund>("customer-refunds", input),
    onSuccess: () => refresh(qc),
  });
}

export function useApproveCustomerRefund() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ id, ...input }: ApproveCustomerRefundInput & { id: string }) => api.post<CustomerRefund>(`customer-refunds/${id}/approve`, input),
    onSuccess: () => refresh(qc),
  });
}

export function useRejectCustomerRefund() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ id, ...input }: ReasonedCustomerRefundInput & { id: string }) => api.post<CustomerRefund>(`customer-refunds/${id}/reject`, input),
    onSuccess: () => refresh(qc),
  });
}

export function useVoidCustomerRefund() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ id, ...input }: ReasonedCustomerRefundInput & { id: string }) => api.post<CustomerRefund>(`customer-refunds/${id}/void`, input),
    onSuccess: () => refresh(qc),
  });
}
