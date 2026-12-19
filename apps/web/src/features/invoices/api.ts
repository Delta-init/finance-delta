"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CreateInvoiceInput,
  Invoice,
  InvoiceSummary,
  InvoiceListSummary,
  RecordPaymentInput,
  UpdateInvoiceInput,
} from "@delta/shared";
import { api, qs, type QueryParams } from "@/lib/api";

const KEY = ["invoices"] as const;

export function useInvoices(params: QueryParams, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: [...KEY, params],
    queryFn: () => api.getList<Invoice>("invoices", params),
    placeholderData: (prev) => prev,
    enabled: options?.enabled ?? true,
  });
}

/** The list's cards: what the table's filters match (2026-10-22); the page, its size and its sort are not filters. */
export function useInvoiceListSummary(params: QueryParams = {}) {
  const { page: _p, pageSize: _s, sort: _o, dir: _d, ...filters } = params as Record<string, unknown>;
  return useQuery({
    queryKey: [...KEY, "list-summary", filters],
    queryFn: () => api.get<InvoiceListSummary>(`invoices/list-summary${qs(filters as QueryParams)}`),
    placeholderData: (prev) => prev,
    retry: false,
  });
}

export function useInvoice(id: string | undefined) {
  return useQuery({
    queryKey: ["invoice", id],
    queryFn: () => api.get<Invoice>(`invoices/${id}`),
    enabled: !!id,
  });
}

export function useCreateInvoice() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CreateInvoiceInput) => api.post<Invoice>("invoices", input),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useUpdateInvoice(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: UpdateInvoiceInput) => api.patch<Invoice>(`invoices/${id}`, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
      qc.invalidateQueries({ queryKey: ["invoice", id] });
    },
  });
}

export function useDeleteInvoice() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (id: string) => api.del<void>(`invoices/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

function useAction(path: (id: string) => string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (id: string) => api.post<Invoice>(path(id)),
    onSuccess: (_d, id) => {
      qc.invalidateQueries({ queryKey: KEY });
      qc.invalidateQueries({ queryKey: ["invoice", id] });
    },
  });
}

export const useSendInvoice = () => useAction((id) => `invoices/${id}/send`);
export const useVoidInvoice = () => useAction((id) => `invoices/${id}/void`);
export const useRestoreInvoice = () => useAction((id) => `invoices/${id}/restore`);

export function useResendInvoice() {
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ id, message }: { id: string; message?: string }) =>
      api.post<{ queued: boolean }>(`invoices/${id}/resend`, { message }),
  });
}

export function useRecordPayment(invoiceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ input, file }: { input: RecordPaymentInput; file?: File }) => {
      if (file) {
        const form = new FormData();
        form.append("data", JSON.stringify(input));
        form.append("file", file);
        return api.postForm<Invoice>(`invoices/${invoiceId}/payments`, form);
      }
      return api.post<Invoice>(`invoices/${invoiceId}/payments`, input);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
      qc.invalidateQueries({ queryKey: ["invoice", invoiceId] });
      // A new payment belongs in the payments list straight away, for the same
      // reason an edited one does.
      qc.invalidateQueries({ queryKey: ["payments"] });
      // Its line in its bank account moved too (payment-bank.ts, 2026-10-16).
      qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0] ?? "").startsWith("bank") });
    },
  });
}

export function useUpdatePayment(invoiceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ paymentId, input, file }: { paymentId: string; input: RecordPaymentInput; file?: File }) => {
      // A new receipt in place of its old one (2026-11-04): sent as a form, as recording one is.
      if (file) {
        const form = new FormData();
        form.append("data", JSON.stringify(input));
        form.append("file", file);
        return api.patchForm<Invoice>(`invoices/${invoiceId}/payments/${paymentId}`, form);
      }
      return api.patch<Invoice>(`invoices/${invoiceId}/payments/${paymentId}`, input);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
      qc.invalidateQueries({ queryKey: ["invoice", invoiceId] });
      // The payments list and a payment's own page read their own queries.
      // Without this an edit saved correctly and the page went on showing the
      // old figure until it was reloaded by hand.
      qc.invalidateQueries({ queryKey: ["payments"] });
      // Its line in its bank account moved too (payment-bank.ts, 2026-10-16).
      qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0] ?? "").startsWith("bank") });
    },
  });
}

export function useDeletePayment(invoiceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (paymentId: string) =>
      api.del<Invoice>(`invoices/${invoiceId}/payments/${paymentId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
      qc.invalidateQueries({ queryKey: ["invoice", invoiceId] });
      // The payments list and the standalone payment page read their own
      // queries, and a payment that has just gone must not still be sitting in
      // either of them.
      qc.invalidateQueries({ queryKey: ["payments"] });
      // Its line in its bank account moved too (payment-bank.ts, 2026-10-16).
      qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0] ?? "").startsWith("bank") });
    },
  });
}

export function useApproveInvoice(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    // Each payment collected at the close's reference, in the close's order (2026-11-18) — recorded with it.
    mutationFn: (references: string[] = []) => api.post<Invoice>(`invoices/${id}/approval/approve`, { references }),
    onSuccess: (d) => {
      qc.setQueryData(["invoice", id], d);
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

export function useReturnInvoice(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (reason: string) => api.post<Invoice>(`invoices/${id}/approval/return`, { reason }),
    onSuccess: (d) => {
      qc.setQueryData(["invoice", id], d);
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

export function useResubmitInvoice(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: () => api.post<Invoice>(`invoices/${id}/approval/resubmit`, {}),
    onSuccess: (d) => {
      qc.setQueryData(["invoice", id], d);
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

/** What this person is owed and what is waiting on them. Scoped by the server. */
export function useInvoiceSummary(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: [...KEY, "summary"],
    queryFn: () => api.get<InvoiceSummary>("invoices/summary"),
    enabled: options?.enabled ?? true,
  });
}

export function useAddInvoiceAttachment(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (file: File) => {
      const form = new FormData();
      form.append("file", file);
      return api.postForm<Invoice>(`invoices/${id}/attachments`, form);
    },
    onSuccess: (data) => {
      qc.setQueryData(["invoice", id], data);
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

export function useRemoveInvoiceAttachment(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    // The key is a storage path with slashes in it, so it has to survive being
    // put in the URL.
    mutationFn: (key: string) =>
      api.del<Invoice>(`invoices/${id}/attachments/${encodeURIComponent(key)}`),
    onSuccess: (data) => {
      qc.setQueryData(["invoice", id], data);
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

/** Where an approved enrolment's LMS hand-over stands (2026-12-19) — see LmsHandoverCard. */
export interface LmsHandover {
  applies: boolean;
  state: "not_applicable" | "missing" | "unmapped" | "pending" | "failed" | "sent";
  detail: string;
  attempts: number;
  sentAt: string | null;
  action: "create" | "retry" | null;
}

export function useLmsHandover(id: string | undefined) {
  return useQuery({
    queryKey: ["invoice", id, "lms-handover"],
    queryFn: () => api.get<LmsHandover>(`invoices/${id}/lms-handover`),
    enabled: !!id,
    retry: false,
    // Still on its way: look again, so "Waiting" turns to "Done" without a reload.
    refetchInterval: (q) => (q.state.data?.state === "pending" ? 5000 : false),
  });
}

export function useSendLmsHandover(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: () => api.post<LmsHandover>(`invoices/${id}/lms-handover`, {}),
    onSuccess: (data) => qc.setQueryData(["invoice", id, "lms-handover"], data),
  });
}
