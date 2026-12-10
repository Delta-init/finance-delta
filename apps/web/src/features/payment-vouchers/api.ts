"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreatePaymentVoucherInput, PayableExpense, PaymentVoucher, PaymentVoucherSummary, VoidPaymentVoucherInput } from "@delta/shared";
import { api, qs, type QueryParams } from "@/lib/api";

/*
 * Payment vouchers (2026-12-10): one payment out of a bank account for one or more approved expenses. Making or
 * voiding one changes its expenses and its account's lines too, so both are read again.
 */
const KEY = ["payment-vouchers"] as const;

function refresh(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: KEY });
  qc.invalidateQueries({ queryKey: ["expenses"] });
  qc.invalidateQueries({ queryKey: ["bank-accounts"] });
}

export function usePaymentVouchers(params: QueryParams = {}) {
  return useQuery({
    queryKey: [...KEY, params],
    queryFn: () => api.getList<PaymentVoucher>("payment-vouchers", params),
    placeholderData: (prev) => prev,
  });
}

/** The list's cards: what the same filters match. No paging — the cards are the whole match. */
export function usePaymentVoucherSummary(params: QueryParams = {}) {
  const { page: _p, pageSize: _s, sort: _o, dir: _d, ...filters } = params as Record<string, unknown>;
  return useQuery({
    queryKey: [...KEY, "summary", filters],
    queryFn: () => api.get<PaymentVoucherSummary>(`payment-vouchers/summary${qs(filters as QueryParams)}`),
    placeholderData: (prev) => prev,
    retry: false,
  });
}

export function usePaymentVoucher(id: string | undefined) {
  return useQuery({
    queryKey: [...KEY, id],
    queryFn: () => api.get<PaymentVoucher>(`payment-vouchers/${id}`),
    enabled: !!id,
  });
}

/** The expenses a new voucher may pay, in one currency — oldest first. */
export function usePayableExpenses(currency: string | undefined) {
  return useQuery({
    queryKey: [...KEY, "payable", currency ?? ""],
    queryFn: () => api.get<PayableExpense[]>(`payment-vouchers/payable${qs(currency ? { currency } : {})}`),
    enabled: !!currency,
    retry: false,
  });
}

export function useCreatePaymentVoucher() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CreatePaymentVoucherInput) => api.post<PaymentVoucher>("payment-vouchers", input),
    onSuccess: () => refresh(qc),
  });
}

export function useVoidPaymentVoucher(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: VoidPaymentVoucherInput) => api.post<PaymentVoucher>(`payment-vouchers/${id}/void`, input),
    onSuccess: () => refresh(qc),
  });
}
