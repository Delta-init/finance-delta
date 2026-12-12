"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { formatMoney, type UnidentifiedReceipt } from "@delta/shared";
import { api, qs } from "@/lib/api";
import { useCan } from "@/lib/use-can";

/**
 * Approving a payment that may already be in the account as an unidentified receipt (2026-12-12): open receipts with
 * the same amount are named, so the payment is allocated from one rather than counted twice. Shown only to those who
 * may read banking; nothing when none matches.
 */
export function OpenReceiptHint({ amountMinor, currency, method }: { amountMinor: number; currency: string; method: string }) {
  const can = useCan().can("banking:read");
  const { data } = useQuery({
    queryKey: ["unidentified-receipts", "for-payment", amountMinor, currency],
    queryFn: () => api.get<(UnidentifiedReceipt & { strong: boolean })[]>(`unidentified-receipts/for-payment${qs({ amountMinor, currency })}`),
    enabled: can && amountMinor > 0 && method !== "cash",
    retry: false,
    staleTime: 60_000,
  });
  const same = (data ?? []).filter((r) => r.leftMinor === amountMinor).slice(0, 3);
  if (!same.length) return null;
  return (
    <p className="rounded-md bg-warning/10 p-2 text-xs text-warning">
      Open unidentified receipt{same.length > 1 ? "s" : ""} with this amount:{" "}
      {same.map((r, i) => (
        <span key={r.id}>
          {i ? ", " : ""}
          <Link href={`/unidentified-receipts?open=${r.id}`} target="_blank" className="font-medium underline">{r.receiptNumber}</Link>
          {` (${formatMoney(r.amountMinor, r.currency)}, ${r.accountName}, ${r.receivedOn}${r.reference ? `, ${r.reference}` : ""})`}
        </span>
      ))}
      . If it is this money, approve and then allocate it there, so it isn&apos;t counted twice.
    </p>
  );
}
