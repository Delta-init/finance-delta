"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AllocateUnidentifiedReceiptInput, CreateUnidentifiedReceiptInput, ReturnUnidentifiedReceiptInput, UnidentifiedReceipt,
  UnidentifiedReceiptCandidate, UnidentifiedReceiptSummary, UpdateUnidentifiedReceiptInput, UploadedExpenseFile,
} from "@delta/shared";
import { api, qs, type QueryParams } from "@/lib/api";

/*
 * Unidentified receipts (2026-12-12): money in a bank account before anybody said whose it is. Making, allocating or
 * sending one back changes its account's lines and the invoices it was allocated to, so those are read again too.
 */
const KEY = ["unidentified-receipts"] as const;

function refresh(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: KEY });
  void qc.invalidateQueries({ queryKey: ["bank-accounts"] });
  void qc.invalidateQueries({ queryKey: ["invoices"] });
}

export interface UnmatchedMoneyIn {
  id: string; accountId: string; accountName: string; currency: string; date: string;
  description: string; reference: string; amountMinor: number; reconciled: boolean;
}

export function useUnidentifiedReceipts(params: QueryParams = {}) {
  return useQuery({
    queryKey: [...KEY, params],
    queryFn: () => api.getList<UnidentifiedReceipt>("unidentified-receipts", params),
    placeholderData: (prev) => prev,
  });
}

/** The cards: what is still unidentified, by age. The same filters, bar status and age. */
export function useUnidentifiedReceiptSummary(params: QueryParams = {}) {
  const { page: _p, pageSize: _s, sort: _o, dir: _d, status: _st, age: _a, ...filters } = params as Record<string, unknown>;
  return useQuery({
    queryKey: [...KEY, "summary", filters],
    queryFn: () => api.get<UnidentifiedReceiptSummary>(`unidentified-receipts/summary${qs(filters as QueryParams)}`),
    placeholderData: (prev) => prev,
    retry: false,
  });
}

export function useUnidentifiedReceipt(id: string | undefined) {
  return useQuery({
    queryKey: [...KEY, "one", id],
    queryFn: () => api.get<UnidentifiedReceipt>(`unidentified-receipts/${id}`),
    enabled: !!id,
  });
}

export function useReceiptCandidates(id: string | undefined, q: string) {
  return useQuery({
    queryKey: [...KEY, "candidates", id, q],
    queryFn: () => api.get<UnidentifiedReceiptCandidate[]>(`unidentified-receipts/${id}/candidates${qs(q ? { q } : {})}`),
    enabled: !!id,
    placeholderData: (prev) => prev,
  });
}

export function useUnmatchedMoneyIn(bankAccountId: string, q: string, enabled: boolean) {
  return useQuery({
    queryKey: [...KEY, "unmatched", bankAccountId, q],
    queryFn: () => api.get<UnmatchedMoneyIn[]>(`unidentified-receipts/unmatched-lines${qs({ ...(bankAccountId ? { bankAccountId } : {}), ...(q ? { q } : {}) })}`),
    enabled,
    placeholderData: (prev) => prev,
  });
}

function mutation<I>(fn: (input: I) => Promise<UnidentifiedReceipt>) {
  return () => {
    const qc = useQueryClient();
    return useMutation({ meta: { skipToast: true }, mutationFn: fn, onSuccess: () => refresh(qc) });
  };
}

export const useCreateUnidentifiedReceipt = mutation((input: CreateUnidentifiedReceiptInput) => api.post<UnidentifiedReceipt>("unidentified-receipts", input));
export const useUpdateUnidentifiedReceipt = mutation(({ id, input }: { id: string; input: UpdateUnidentifiedReceiptInput }) => api.patch<UnidentifiedReceipt>(`unidentified-receipts/${id}`, input));
export const useAllocateUnidentifiedReceipt = mutation(({ id, input }: { id: string; input: AllocateUnidentifiedReceiptInput }) => api.post<UnidentifiedReceipt>(`unidentified-receipts/${id}/allocate`, input));
export const useUnallocateUnidentifiedReceipt = mutation(({ id, allocationId, reason }: { id: string; allocationId: string; reason: string }) =>
  api.post<UnidentifiedReceipt>(`unidentified-receipts/${id}/allocations/${allocationId}/reverse`, { reason }));
export const useReturnUnidentifiedReceipt = mutation(({ id, input }: { id: string; input: ReturnUnidentifiedReceiptInput }) => api.post<UnidentifiedReceipt>(`unidentified-receipts/${id}/return`, input));
export const useVoidUnidentifiedReceipt = mutation(({ id, reason }: { id: string; reason: string }) => api.post<UnidentifiedReceipt>(`unidentified-receipts/${id}/void`, { reason }));

/** A document for a receipt — kept where expense uploads are, which the receipt's save then claims. */
export async function uploadReceiptDocument(file: File): Promise<UploadedExpenseFile> {
  const form = new FormData();
  form.append("file", file);
  return api.postForm<UploadedExpenseFile>("expenses/uploads", form);
}
