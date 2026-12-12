"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, qs, type QueryParams } from "@/lib/api";
import type { ManualPayrollLineInput } from "@delta/shared";
import type {
  AdjustmentResult, AvailableBatch, CommissionPullResult,
  ImportPreview, ImportResult, PayResult, Reconciliation, RunDetail, RunSummary,
  PeopleReport, DepartmentReport, PersonDetail, PersonLedger, LedgerKind,
  PayrollSetup, ManualRunCreated, ManualLinesResult,
} from "./types";

const KEY = ["payroll"] as const;

/** What HR is offering across every linked organization. Not asked for an organization that enters its own (2026-11-11). */
export function useAvailableBatches(enabled = true) {
  return useQuery({
    queryKey: [...KEY, "available"],
    queryFn: () => api.get<AvailableBatch[]>("payroll/available"),
    retry: false,
    enabled,
  });
}

/**
 * A dry run of one month's import. Never cached — it compares live against
 * HRMS, and importing on the strength of a stale answer is how a month gets
 * brought in that no longer matches what HR has.
 */
export function useImportPreview(hrmsOrgId: string | null, period: string | null) {
  return useQuery({
    queryKey: [...KEY, "preview", hrmsOrgId, period],
    queryFn: () => api.get<ImportPreview>(`payroll/import/preview?hrmsOrgId=${hrmsOrgId}&period=${period}`),
    enabled: Boolean(hrmsOrgId && period),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

export function useImportRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { hrmsOrgId: string; period: string }) =>
      api.post<ImportResult>("payroll/import", input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function usePayrollRuns(params: QueryParams) {
  return useQuery({
    queryKey: [...KEY, "runs", params],
    queryFn: () => api.getList<RunSummary>("payroll/runs", params),
    placeholderData: (prev) => prev,
  });
}

export function usePayrollRun(id: string | null) {
  return useQuery({
    queryKey: [...KEY, "runs", id],
    queryFn: () => api.get<RunDetail>(`payroll/runs/${id}`),
    enabled: Boolean(id),
  });
}

export interface NewAdjustment {
  lineId: string;
  kind: "addition" | "deduction";
  label: string;
  amountMinor: number;
  notes?: string;
}

export function useAddAdjustments(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (items: NewAdjustment[]) =>
      api.post<AdjustmentResult>(`payroll/runs/${runId}/adjustments`, { items }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: [...KEY, "runs", runId] }),
  });
}

export function usePullCommissions(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<CommissionPullResult>(`payroll/runs/${runId}/commissions/pull`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: [...KEY, "runs", runId] }),
  });
}

/** The CS Portal's approved commission onto the run, on its own (2026-11-06). */
export function usePullCsCommission(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<CommissionPullResult>(`payroll/runs/${runId}/cs-commission/pull`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: [...KEY, "runs", runId] });
      void qc.invalidateQueries({ queryKey: ["cs-commission"] });
    },
  });
}

/** The mentors' approved meeting commission onto the run, on its own (2026-12-07). */
export function usePullMentorCommission(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<CommissionPullResult>(`payroll/runs/${runId}/mentor-commission/pull`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: [...KEY, "runs", runId] });
      void qc.invalidateQueries({ queryKey: ["crm-commission"] });
    },
  });
}

export function usePullSlabSalaries(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<CommissionPullResult>(`payroll/runs/${runId}/slabs/pull`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: [...KEY, "runs", runId] }),
  });
}

export type PullKind = "commission" | "cs_commission" | "mentor_commission" | "slabs";

/** Undo a pull (2026-12-04): every line it put on the run comes off, and the commission is free to pull or pay again. */
export function useUndoPull(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (what: PullKind) =>
      api.post<{ removed: number; skipped: string[]; message: string }>(`payroll/runs/${runId}/pulls/undo`, { what }),
    // Whatever came off before a failure is off: the run is read again either way.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: [...KEY, "runs", runId] });
      void qc.invalidateQueries({ queryKey: ["cs-commission"] });
      void qc.invalidateQueries({ queryKey: ["crm-commission"] });
    },
  });
}

/**
 * Refresh from HRMS (2026-12-04): each payslip's earnings and deductions as HRMS has them now. A payslip changed in
 * HRMS after the import kept its old lines here while its net pay moved. Nobody's pay changes — except, before
 * approval, a salary slab worked out on a payslip HR has since changed, which is worked out again (2026-12-04).
 */
export function useRefreshLines(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ changed: number; netDiffers: string[]; slabsOutOfStep?: number; slabsRedone?: number; message: string }>(`payroll/runs/${runId}/lines/refresh`, {}),
    // A slab worked out again before approval changes pay, and may have half-happened on a failure: read the run again.
    onSettled: () => void qc.invalidateQueries({ queryKey: [...KEY, "runs", runId] }),
  });
}

/**
 * Correct slab (2026-12-04): a salary slab worked out on a payslip HR has since changed, put right — these people, or
 * everybody out of step. Before approval the item is worked out again; after it the difference goes on as a correction.
 */
export function useCorrectSlabs(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (lineIds?: string[]) =>
      api.post<{ corrected: number; held: string[]; message: string }>(`payroll/runs/${runId}/slabs/correct`, lineIds?.length ? { lineIds } : {}),
    onSettled: () => void qc.invalidateQueries({ queryKey: [...KEY, "runs", runId] }),
  });
}

export function useRemoveAdjustment(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (externalId: string) =>
      api.del<{ externalId: string }>(`payroll/runs/${runId}/adjustments/${encodeURIComponent(externalId)}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: [...KEY, "runs", runId] }),
  });
}

export interface PayPayload {
  lineIds?: string[];
  /** Or each person and how much of their pay this payment is (2026-11-03). Only to an API whose run says `payInParts`. */
  amounts?: Array<{ lineId: string; amountMinor: number }>;
  bankAccountId: string;
  method: "bank_transfer" | "cash" | "cheque" | "card" | "online";
  paidOn: string;
  reference?: string;
  /** The bank's charges on the transfer (2026-12-11), on top. */
  chargesMinor?: number;
}

export function useApproveRun(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ status: string; message: string }>(`payroll/runs/${runId}/approve`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** Undo an approval while nothing is paid: back to before it was signed off (2026-11-01). */
export function useUnapproveRun(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (reason: string) =>
      api.post<{ status: string; message: string }>(`payroll/runs/${runId}/unapprove`, { reason }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useReturnRun(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (reason: string) =>
      api.post<{ status: string; message: string }>(`payroll/runs/${runId}/return`, { reason }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** Hold one person back from payment, or release them (2026-10-30). */
export function useHoldLine(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ lineId, hold, reason }: { lineId: string; hold: boolean; reason?: string }) =>
      api.post<{ status: string; message: string }>(`payroll/runs/${runId}/lines/${lineId}/hold`, { hold, reason }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function usePayRun(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PayPayload) => api.post<PayResult>(`payroll/runs/${runId}/pay`, input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** Re-tell HRMS about a payment it never acknowledged. Moves no money. */
export function useRetrySync(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (paymentId: string) =>
      api.post<{ synced: boolean; message: string }>(`payroll/runs/${runId}/payments/${paymentId}/retry-sync`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** Everything about payroll that needs somebody to look at it. */
export function useReconciliation() {
  return useQuery({
    queryKey: [...KEY, "reconciliation"],
    queryFn: () => api.get<Reconciliation>("payroll/reconciliation"),
    retry: false,
  });
}

export function useReversePayment(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ paymentId, reason }: { paymentId: string; reason: string }) =>
      api.post<{ message: string; commissionsReopened: number }>(
        `payroll/runs/${runId}/payments/${paymentId}/reverse`, { reason },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** The bank's charges on a recorded payment (2026-12-12): set, changed, or 0 to take them off. */
export function useSetPaymentCharges(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ paymentId, chargesMinor }: { paymentId: string; chargesMinor: number }) =>
      api.post<{ paymentId: string; chargesMinor: number; totalMinor: number }>(
        `payroll/runs/${runId}/payments/${paymentId}/charges`, { chargesMinor },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

// ── People: earned vs cost ───────────────────────────────────────────────────

export function usePeopleReport(params: { from: string; to: string; departmentId?: string; search?: string }) {
  return useQuery({
    queryKey: [...KEY, "people-report", params],
    queryFn: () =>
      api.get<PeopleReport>(
        `payroll/people-report?${new URLSearchParams(
          Object.entries(params).filter(([, v]) => v) as [string, string][],
        )}`,
      ),
    placeholderData: (prev) => prev,
  });
}

export function useDepartmentReport(params: { from: string; to: string }) {
  return useQuery({
    queryKey: [...KEY, "people-report", "departments", params],
    queryFn: () =>
      api.get<DepartmentReport>(`payroll/people-report/departments?from=${params.from}&to=${params.to}`),
    placeholderData: (prev) => prev,
  });
}

/** A person's ledger, a page at a time — searched, filtered and paged by the server (2026-11-05). */
export function usePersonLedger(
  employeeId: string | null,
  params: { page: number; pageSize: number; kind?: LedgerKind; q?: string; from?: string; to?: string; sort?: "asc" | "desc" },
) {
  return useQuery({
    queryKey: [...KEY, "people-report", employeeId, "ledger", params],
    queryFn: () => api.get<PersonLedger>(`payroll/people-report/${employeeId}/ledger${qs(params)}`),
    enabled: Boolean(employeeId),
    placeholderData: keepPreviousData,
  });
}

export function usePersonDetail(employeeId: string | null, params: { from: string; to: string }) {
  return useQuery({
    queryKey: [...KEY, "people-report", employeeId, params],
    queryFn: () =>
      api.get<PersonDetail>(`payroll/people-report/${employeeId}?from=${params.from}&to=${params.to}`),
    enabled: Boolean(employeeId),
  });
}

// ── Manual payroll (2026-11-11): months entered or imported in finance ──────

/** Where this organization's months come from — HRMS, or entered here — and the currency a new month starts in. */
export function usePayrollSetup() {
  return useQuery({
    queryKey: [...KEY, "setup"],
    queryFn: () => api.get<PayrollSetup>("payroll/setup"),
    staleTime: 60_000,
  });
}

export function useCreateManualRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { period: string; currency?: string; lines?: ManualPayrollLineInput[] }) =>
      api.post<ManualRunCreated>("payroll/manual/runs", input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** One person typed (refused whole if wrong), or an import's rows with `partial` (the good ones added). */
export function useAddManualLines(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { lines: ManualPayrollLineInput[]; partial?: boolean }) =>
      api.post<ManualLinesResult>(`payroll/runs/${runId}/lines`, input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useUpdateManualLine(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ lineId, line }: { lineId: string; line: ManualPayrollLineInput }) =>
      api.patch<ManualLinesResult>(`payroll/runs/${runId}/lines/${lineId}`, line),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useRemoveManualLine(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (lineId: string) => api.del<ManualLinesResult>(`payroll/runs/${runId}/lines/${lineId}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** A month made by mistake, before approval. */
export function useDeleteManualRun(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.del<{ runNumber: string; message: string }>(`payroll/runs/${runId}`),
    // Everything but the month itself, which is gone: asking for it again would only say so.
    onSuccess: () => {
      qc.removeQueries({ queryKey: [...KEY, "runs", runId], exact: true });
      void qc.invalidateQueries({ queryKey: KEY, predicate: (q) => !(q.queryKey[1] === "runs" && q.queryKey[2] === runId) });
    },
  });
}
