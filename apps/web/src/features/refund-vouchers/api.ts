"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CancelPurchaseInput, CloseWithDeductionInput, CreateRefundVoucherInput, Expense, RefundSummary, RefundVoucher, VoidRefundVoucherInput } from "@delta/shared";
import { api, qs, type QueryParams } from "@/lib/api";

/*
 * A purchase cancelled after it was paid, and its refund vouchers (2026-12-10). Each of these changes the expense and
 * — for a refund — its account's lines too, so both are read again.
 */
const KEY = ["refund-vouchers"] as const;

function refresh(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: KEY });
  qc.invalidateQueries({ queryKey: ["expenses"] });
  qc.invalidateQueries({ queryKey: ["bank-accounts"] });
}

export function useRefundVouchers(params: QueryParams = {}) {
  return useQuery({
    queryKey: [...KEY, params],
    queryFn: () => api.getList<RefundVoucher>("refund-vouchers", params),
    placeholderData: (prev) => prev,
  });
}

/** The cards: what the same filters match, and what vendors still owe back. No paging. */
export function useRefundSummary(params: QueryParams = {}) {
  const { page: _p, pageSize: _s, sort: _o, dir: _d, ...filters } = params as Record<string, unknown>;
  return useQuery({
    queryKey: [...KEY, "summary", filters],
    queryFn: () => api.get<RefundSummary>(`refund-vouchers/summary${qs(filters as QueryParams)}`),
    placeholderData: (prev) => prev,
    retry: false,
  });
}

export function useCancelPurchase(expenseId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CancelPurchaseInput) => api.post<Expense>(`expenses/${expenseId}/cancel-purchase`, input),
    onSuccess: () => refresh(qc),
  });
}

export function useUndoCancellation(expenseId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: () => api.post<Expense>(`expenses/${expenseId}/undo-cancellation`, {}),
    onSuccess: () => refresh(qc),
  });
}

/** Closed with what the vendor kept: what is still owed back becomes a charge expense. */
export function useCloseWithDeduction(expenseId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CloseWithDeductionInput) => api.post<Expense>(`expenses/${expenseId}/close-with-deduction`, input),
    onSuccess: () => refresh(qc),
  });
}

/** A closing taken back: the charge goes and the money is owed back again. */
export function useReopenRefund(expenseId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: () => api.post<Expense>(`expenses/${expenseId}/reopen-refund`, {}),
    onSuccess: () => refresh(qc),
  });
}

export function useCreateRefundVoucher() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CreateRefundVoucherInput) => api.post<RefundVoucher>("refund-vouchers", input),
    onSuccess: () => refresh(qc),
  });
}

export function useVoidRefundVoucher() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ id, ...input }: VoidRefundVoucherInput & { id: string }) => api.post<RefundVoucher>(`refund-vouchers/${id}/void`, input),
    onSuccess: () => refresh(qc),
  });
}
