"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CreateBankAccountInput,
  UpdateBankAccountInput,
  BankAccount,
  BankTransaction,
  BankTransactionSummary,
  ReconciliationSession,
  ReconciliationOpening,
  CreateBankTransactionInput,
  UpdateBankTransactionInput,
  BulkImportTransactionsInput,
  PreviewImportInput,
  MatchTransactionInput,
  StartReconciliationInput,
  UpdateReconciliationInput,
  EditReconciliationInput,
  CashCountInput,
  CreateTransferInput,
  UpdateTransferInput,
  StatementCheck,
  CheckStatementInput,
  AddStatementLineInput,
  BulkDeleteTransactionsResult,
  ExpenseCandidates,
  SetBalanceInput,
  SetBalancePreview,
} from "@delta/shared";
import { api, qs, type QueryParams } from "@/lib/api";

const ACCOUNTS_KEY = ["bank-accounts"] as const;
const txKey = (accountId: string) => [...ACCOUNTS_KEY, accountId, "transactions"] as const;
const reconcileKey = (accountId: string) => [...ACCOUNTS_KEY, accountId, "reconciliations"] as const;

/**
 * Refetch everything a change to an account can touch.
 *
 * Invalidating ["bank-accounts", id] looks like it covers the lot, and misses
 * the one query that matters most: the account *list* is keyed
 * ["bank-accounts", params], which that prefix cannot match. So the balance in
 * a page header went on showing a figure from before the change while the rows
 * underneath it were right.
 *
 * Invalidating the root covers the list, the account, its transactions and its
 * counts in one go. A handful of extra refetches is a cheap price for never
 * showing two figures that disagree about the same tin.
 */
function refreshAccount(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: ACCOUNTS_KEY });
}

// ── Accounts ──────────────────────────────────────────────────────────────────

export function useBankAccounts(params: QueryParams = {}) {
  return useQuery({
    queryKey: [...ACCOUNTS_KEY, params],
    queryFn: () => api.getList<BankAccount>("bank-accounts", params),
    placeholderData: (prev) => prev,
  });
}

export function useBankAccount(id: string | undefined) {
  return useQuery({
    queryKey: [...ACCOUNTS_KEY, id],
    queryFn: () => api.get<BankAccount>(`bank-accounts/${id}`),
    enabled: !!id,
  });
}

export function useCreateBankAccount() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CreateBankAccountInput) =>
      api.post<BankAccount>("bank-accounts", input),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useUpdateBankAccount(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: UpdateBankAccountInput) =>
      api.patch<BankAccount>(`bank-accounts/${id}`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useDeactivateBankAccount(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: () => api.post<BankAccount>(`bank-accounts/${id}/deactivate`),
    onSuccess: () => refreshAccount(qc),
  });
}

// ── Set balance (2026-12-08) ──────────────────────────────────────────────────

export function useSetBalancePreview(id: string, params: { date: string; when: "start" | "end"; balanceMinor: number }, enabled: boolean) {
  return useQuery({
    queryKey: [...ACCOUNTS_KEY, id, "set-balance-preview", params],
    queryFn: () => api.get<SetBalancePreview>(`bank-accounts/${id}/balance-points/preview${qs(params)}`),
    placeholderData: (prev) => prev,
    enabled: !!id && enabled,
    retry: false,
  });
}

export function useSetBalance(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: SetBalanceInput) => api.post<BankAccount>(`bank-accounts/${id}/balance-points`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useRemoveSetBalance(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (pointId: string) => api.del<BankAccount>(`bank-accounts/${id}/balance-points/${pointId}`),
    onSuccess: () => refreshAccount(qc),
  });
}

// ── Transactions ──────────────────────────────────────────────────────────────

export function useBankTransactions(accountId: string, params: QueryParams = {}) {
  return useQuery({
    queryKey: [...txKey(accountId), params],
    queryFn: () => api.getList<BankTransaction>(`bank-accounts/${accountId}/transactions`, params),
    placeholderData: (prev) => prev,
    enabled: !!accountId,
  });
}

/**
 * The period's totals for the table's filters (2026-11-16): money in, out, net, and the account's balance at each end.
 * Kept under the account's transactions, so anything that refreshes the list refreshes these. An API from before
 * answers 404: the cards just don't show.
 */
export function useBankTransactionSummary(accountId: string, params: QueryParams, enabled: boolean) {
  return useQuery({
    queryKey: [...txKey(accountId), "summary", params],
    queryFn: () => api.get<BankTransactionSummary>(`bank-accounts/${accountId}/transactions/summary${qs(params)}`),
    placeholderData: (prev) => prev,
    enabled: !!accountId && enabled,
    retry: false,
  });
}

export function useCreateBankTransaction(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CreateBankTransactionInput) =>
      api.post<BankTransaction>(`bank-accounts/${accountId}/transactions`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

/**
 * Correcting or removing an entry.
 *
 * Both invalidate the account as well as the list: a change anywhere restates
 * the running balance down the whole statement and the account's own balance,
 * so the figures on screen above the table are stale too.
 */
export function useUpdateBankTransaction(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ txId, input }: { txId: string; input: UpdateBankTransactionInput }) =>
      api.patch<BankTransaction>(`bank-accounts/${accountId}/transactions/${txId}`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

/** Transfers between the organization's own accounts (2026-10-22): both lines, and both accounts, at once. */
export interface TransferResult { id: string; out: BankTransaction; in: BankTransaction }

export function useCreateTransfer() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CreateTransferInput) => api.post<TransferResult>("bank-accounts/transfers", input),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useUpdateTransfer() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ id, input }: { id: string; input: UpdateTransferInput }) => api.patch<TransferResult>(`bank-accounts/transfers/${id}`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useDeleteTransfer() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (id: string) => api.del<void>(`bank-accounts/transfers/${id}`),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useDeleteBankTransaction(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (txId: string) =>
      api.del<void>(`bank-accounts/${accountId}/transactions/${txId}`),
    onSuccess: () => refreshAccount(qc),
  });
}

/** The expenses a money-out line could be (2026-11-11: "Bank and expenses required matching only"). */
export function useExpenseCandidates(accountId: string, txId: string | null, opts: { wide: boolean; q: string }) {
  return useQuery({
    queryKey: ["bank-accounts", accountId, "expense-candidates", txId, opts],
    queryFn: () => api.get<ExpenseCandidates>(`bank-accounts/${accountId}/transactions/${txId}/expense-candidates${qs({ wide: opts.wide ? "1" : undefined, q: opts.q || undefined })}`),
    enabled: !!txId,
    staleTime: 0,
  });
}

/** The line matched to an expense: the expense paid through it, nothing added. */
export function useMatchToExpense(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ txId, expenseId }: { txId: string; expenseId: string }) =>
      api.post<{ expense: { id: string; expenseNumber: string } }>(`bank-accounts/${accountId}/transactions/${txId}/match-expense`, { expenseId }),
    onSuccess: () => { refreshAccount(qc); void qc.invalidateQueries({ queryKey: ["expenses"] }); },
  });
}

/** Several lines deleted at once (2026-11-11) — the server says which stayed, and why. */
export function useBulkDeleteBankTransactions(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (ids: string[]) =>
      api.post<BulkDeleteTransactionsResult>(`bank-accounts/${accountId}/transactions/bulk-delete`, { ids }),
    onSuccess: () => refreshAccount(qc),
  });
}

/**
 * Asks the server which of these lines it already has, before anything is
 * written. Not cached — the answer depends on what was imported a moment ago.
 */
export function usePreviewImport(accountId: string) {
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: PreviewImportInput) =>
      api.post<{ total: number; duplicates: number[]; newCount: number; inBooks?: { index: number; label: string }[] }>(
        `bank-accounts/${accountId}/transactions/import-preview`,
        input,
      ),
  });
}

export function useBulkImportTransactions(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: BulkImportTransactionsInput) =>
      api.post<{ count: number; skipped: number; transactions: BankTransaction[] }>(
        `bank-accounts/${accountId}/transactions/bulk`,
        input,
      ),
    onSuccess: () => refreshAccount(qc),
  });
}

function useTxAction(action: string, accountId: string, txId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (body?: unknown) =>
      body !== undefined
        ? api.post<BankTransaction>(
            `bank-accounts/${accountId}/transactions/${txId}/${action}`,
            body as Record<string, unknown>,
          )
        : api.post<BankTransaction>(
            `bank-accounts/${accountId}/transactions/${txId}/${action}`,
          ),
    onSuccess: () => refreshAccount(qc),
  });
}

export const useMatchTransaction = (accountId: string, txId: string) => {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: MatchTransactionInput) =>
      api.post<BankTransaction>(
        `bank-accounts/${accountId}/transactions/${txId}/match`,
        input,
      ),
    onSuccess: () => refreshAccount(qc),
  });
};
export const useUnmatchTransaction = (accountId: string, txId: string) =>
  useTxAction("unmatch", accountId, txId);

/**
 * Unlinking from a list, where the row is not known until it is clicked.
 *
 * `useUnmatchTransaction` fixes the transaction when the hook is created,
 * which a table of rows cannot do — a hook per row is a hook in a loop. This
 * takes the row at the moment somebody asks, the same way deleting one does.
 */
export function useUnlinkTransaction(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (txId: string) =>
      api.post<BankTransaction>(`bank-accounts/${accountId}/transactions/${txId}/unmatch`),
    onSuccess: () => refreshAccount(qc),
  });
}
export const useExcludeTransaction = (accountId: string, txId: string) =>
  useTxAction("exclude", accountId, txId);
export const useMarkDuplicate = (accountId: string, txId: string) =>
  useTxAction("duplicate", accountId, txId);
/** The way back from excluded or duplicate — both were one-way. */
export const useRestoreTransaction = (accountId: string, txId: string) =>
  useTxAction("restore", accountId, txId);

// ── Reconciliation ────────────────────────────────────────────────────────────

export function useReconciliations(accountId: string, params: QueryParams = {}) {
  return useQuery({
    queryKey: [...reconcileKey(accountId), params],
    queryFn: () =>
      api.getList<ReconciliationSession>(
        `bank-accounts/${accountId}/reconciliations`,
        params,
      ),
    enabled: !!accountId,
  });
}

export function useReconciliation(accountId: string, sessionId: string | undefined) {
  return useQuery({
    queryKey: [...reconcileKey(accountId), sessionId],
    queryFn: () =>
      api.get<ReconciliationSession>(
        `bank-accounts/${accountId}/reconciliations/${sessionId}`,
      ),
    enabled: !!accountId && !!sessionId,
  });
}

/** What a period starting on `from` opens at — the last reconciliation's closing balance, else the book's (2026-10-23). */
export function useReconciliationOpening(accountId: string, from: string) {
  return useQuery({
    queryKey: [...reconcileKey(accountId), "opening", from],
    queryFn: () => api.get<ReconciliationOpening>(`bank-accounts/${accountId}/reconciliations/opening?from=${encodeURIComponent(from)}`),
    enabled: !!accountId && /^\d{4}-\d{2}-\d{2}$/.test(from),
  });
}

/** A session's lines to tick: its period's unreconciled ones (+ earlier ones on request) and what it ticked — not paged. */
export function useReconciliationLines(accountId: string, sessionId: string, earlier: boolean, opts: { tickedOnly?: boolean; enabled?: boolean } = {}) {
  const q = opts.tickedOnly ? "?ticked=1" : earlier ? "?earlier=1" : "";
  return useQuery({
    queryKey: [...reconcileKey(accountId), sessionId, "lines", earlier, !!opts.tickedOnly],
    queryFn: () => api.get<BankTransaction[]>(`bank-accounts/${accountId}/reconciliations/${sessionId}/lines${q}`),
    enabled: !!accountId && !!sessionId && (opts.enabled ?? true),
  });
}

export function useStartReconciliation(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: StartReconciliationInput) =>
      api.post<ReconciliationSession>(
        `bank-accounts/${accountId}/reconciliations`,
        input,
      ),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useUpdateReconciliation(accountId: string, sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: UpdateReconciliationInput) =>
      api.patch<ReconciliationSession>(
        `bank-accounts/${accountId}/reconciliations/${sessionId}`,
        input,
      ),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useCompleteReconciliation(accountId: string, sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: () =>
      api.post<ReconciliationSession>(
        `bank-accounts/${accountId}/reconciliations/${sessionId}/complete`,
      ),
    onSuccess: () => refreshAccount(qc),
  });
}

/** An open reconciliation's period and figures, or a completed one's notes (2026-10-23). */
export function useEditReconciliation(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ sessionId, input }: { sessionId: string; input: EditReconciliationInput }) =>
      api.patch<ReconciliationSession>(`bank-accounts/${accountId}/reconciliations/${sessionId}/details`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

/** The latest completed reconciliation, open again — its lines let go until it is completed again. */
export function useReopenReconciliation(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (sessionId: string) =>
      api.post<ReconciliationSession>(`bank-accounts/${accountId}/reconciliations/${sessionId}/reopen`),
    onSuccess: () => refreshAccount(qc),
  });
}

/** An open reconciliation removed, or the latest completed one undone; says how many lines it let go. */
export function useDeleteReconciliation(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (sessionId: string) =>
      api.del<{ unreconciled: number }>(`bank-accounts/${accountId}/reconciliations/${sessionId}`),
    onSuccess: () => refreshAccount(qc),
  });
}

/** Counting a tin: settles it in one go and posts any difference as an entry. */
export function useRecordCashCount(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CashCountInput) =>
      api.post<ReconciliationSession>(`bank-accounts/${accountId}/cash-count`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useUpdateCashCount(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ sessionId, input }: { sessionId: string; input: CashCountInput }) =>
      api.patch<ReconciliationSession>(`bank-accounts/${accountId}/cash-count/${sessionId}`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

/** Withdraws a count: takes back its adjustment and releases the rows it locked. */
export function useDeleteCashCount(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (sessionId: string) =>
      api.del<void>(`bank-accounts/${accountId}/cash-count/${sessionId}`),
    onSuccess: () => refreshAccount(qc),
  });
}

export function useAddTransactionAttachment(accountId: string, txId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (file: File) => {
      const form = new FormData();
      form.append("file", file);
      return api.postForm<BankTransaction>(
        `bank-accounts/${accountId}/transactions/${txId}/attachments`,
        form,
      );
    },
    onSuccess: () => refreshAccount(qc),
  });
}

export function useRemoveTransactionAttachment(accountId: string, txId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    // The key is a storage path with slashes in it, so it has to survive the URL.
    mutationFn: (key: string) =>
      api.del<BankTransaction>(
        `bank-accounts/${accountId}/transactions/${txId}/attachments/${encodeURIComponent(key)}`,
      ),
    onSuccess: () => refreshAccount(qc),
  });
}

// ── Reconciling by uploading the statement (2026-11-07) ──────────────────────────────────────────────────────────

type StatementResult = { check: StatementCheck; session: ReconciliationSession };

/** The statement file itself, kept with the reconciliation as evidence. */
export function useUploadStatementFile(accountId: string, sessionId: string) {
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (file: File) => {
      const form = new FormData();
      form.append("file", file);
      return api.postForm<{ name: string; url: string }>(`bank-accounts/${accountId}/reconciliations/${sessionId}/statement/file`, form);
    },
  });
}

/** Checked against the books — the lines read from the file, or, without them, the statement uploaded last. */
export function useCheckStatement(accountId: string, sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: CheckStatementInput | Record<string, never>) =>
      api.post<StatementResult>(`bank-accounts/${accountId}/reconciliations/${sessionId}/statement/check`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

/** An amount that differs: its difference recorded as a bank charge, and paired. */
export function useStatementCharge(accountId: string, sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (index: number) => api.post<StatementResult>(`bank-accounts/${accountId}/reconciliations/${sessionId}/statement/lines/${index}/charge`, {}),
    onSuccess: () => { refreshAccount(qc); void qc.invalidateQueries({ queryKey: ["expenses"] }); },
  });
}

/** Lines matched by hand (2026-12-12): statement lines with the account's lines, both sides adding up the same. */
export function useStatementMatch(accountId: string, sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (input: { indexes: number[]; bookLineIds: string[] }) =>
      api.post<StatementResult>(`bank-accounts/${accountId}/reconciliations/${sessionId}/statement/match`, input),
    onSuccess: () => refreshAccount(qc),
  });
}

/** A match by hand taken apart: its lines matched afresh. */
export function useStatementUnmatch(accountId: string, sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (index: number) => api.post<StatementResult>(`bank-accounts/${accountId}/reconciliations/${sessionId}/statement/lines/${index}/unmatch`, {}),
    onSuccess: () => refreshAccount(qc),
  });
}

/** Money in the books lack and nobody can name yet: held as an unidentified receipt (2026-12-12). */
export function useStatementUnidentified(accountId: string, sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: (index: number) => api.post<StatementResult>(`bank-accounts/${accountId}/reconciliations/${sessionId}/statement/lines/${index}/unidentified`, {}),
    onSuccess: () => { refreshAccount(qc); void qc.invalidateQueries({ queryKey: ["unidentified-receipts"] }); },
  });
}

/** A line the books lack, put in them. */
export function useStatementAdd(accountId: string, sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ index, input }: { index: number; input: AddStatementLineInput }) =>
      api.post<StatementResult>(`bank-accounts/${accountId}/reconciliations/${sessionId}/statement/lines/${index}/add`, input),
    onSuccess: () => { refreshAccount(qc); void qc.invalidateQueries({ queryKey: ["expenses"] }); },
  });
}
