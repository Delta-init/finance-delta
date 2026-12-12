"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, FileText, Loader2, Paperclip, Search, Stamp, Upload, X } from "lucide-react";
import {
  type PayableExpense, type UploadedExpenseFile,
  expensePaymentMethodSchema, formatMoney, paymentMethodLabel, referenceNeeded, toMinor,
} from "@delta/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { useBankAccounts } from "@/features/banking/api";
import { useOrganization } from "@/features/organization/api";
import { VendorPicker } from "@/features/vendors/VendorPicker";
import { useVendor } from "@/features/vendors/api";
import { useCreatePaymentVoucher, useJoinableExpenses, usePayableExpenses } from "@/features/payment-vouchers/api";

/**
 * A new payment voucher (the user, 2026-12-10: three purchases approved one by one, paid to the shop in a single
 * bank transfer). Who was paid, from which account, how and when — then the expenses that payment covers, each for
 * all it owes or a part of it. Saved, it is one line in the account, matched to every expense on it.
 *
 * `?expenses=id,id` (the expense page's "Pay on a voucher") starts with those ticked.
 */
const UPLOAD_ACCEPT = "image/jpeg,image/png,image/webp,image/gif,application/pdf";
const UPLOAD_TYPES = new Set(UPLOAD_ACCEPT.split(","));
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_RECEIPTS = 10;

const today = () => new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10); // the Dubai day
const major = (minor: number) => (minor / 100).toFixed(2);
/** What was typed as money, in minor units — 0 when it is not a number. */
const typedMinor = (v: string | undefined) => {
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? toMinor(n) : 0;
};

export default function NewPaymentVoucherPage() {
  // useSearchParams needs a Suspense boundary above it.
  return <Suspense fallback={null}><NewVoucher /></Suspense>;
}

function NewVoucher() {
  const router = useRouter();
  // Read once, as the page opened.
  const search = useSearchParams();
  const preselected = useMemo(() => (search.get("expenses") ?? "").split(",").filter(Boolean), []); // eslint-disable-line react-hooks/exhaustive-deps
  const create = useCreatePaymentVoucher();
  const { data: org } = useOrganization();
  const { data: accountList, isLoading: accountsLoading } = useBankAccounts({ isActive: "true", pageSize: 100, sort: "name", dir: "asc" });
  const accounts = accountList?.data ?? [];

  // Who was paid: a vendor on file, or the shop's name typed.
  const [vendorId, setVendorId] = useState("");
  const [payeeName, setPayeeName] = useState("");
  const { data: vendor } = useVendor(vendorId || undefined);
  useEffect(() => { if (vendor) setPayeeName(vendor.companyName || vendor.name); }, [vendor]);

  const [method, setMethod] = useState<string>("bank_transfer");
  const [accountId, setAccountId] = useState("");
  const [paidOn, setPaidOn] = useState(today());
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  // The method's own account (Settings → Where payments go), until one is picked by hand.
  const pickedByHand = useRef(false);
  useEffect(() => {
    if (pickedByHand.current || !accounts.length) return;
    const own = org?.paymentAccounts?.[method] ?? "";
    setAccountId(accounts.some((a) => a.id === own) ? own : accountId || "");
  }, [method, org, accounts.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const account = accounts.find((a) => a.id === accountId);
  const currency = account?.currency;
  const pickedAccountName = account?.accountName ?? "";

  // What the payment covers. `pay` holds what is typed per expense; `cost` what a waiting purchase actually cost.
  const payable = usePayableExpenses(currency);
  const rows = payable.data ?? [];
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [pay, setPay] = useState<Record<string, string>>({});
  const [cost, setCost] = useState<Record<string, string>>({});
  const [find, setFind] = useState("");
  const [spread, setSpread] = useState("");
  // Paid already, each on its own line — joined into this one transfer, in full (2026-12-12).
  const [findPaid, setFindPaid] = useState("");
  const [paidQuery, setPaidQuery] = useState("");
  useEffect(() => { const t = setTimeout(() => setPaidQuery(findPaid.trim()), 300); return () => clearTimeout(t); }, [findPaid]);
  const joinable = useJoinableExpenses(currency, paidQuery);
  const [joined, setJoined] = useState<Map<string, PayableExpense>>(new Map());
  useEffect(() => { setJoined(new Map()); }, [currency]);
  function toggleJoined(e: PayableExpense) {
    const next = new Map(joined);
    if (next.has(e.id)) next.delete(e.id);
    else next.set(e.id, e);
    setJoined(next);
  }
  const joinedList = [...joined.values()];
  const joinedMinor = joinedList.reduce((n, e) => n + e.totalMinor, 0);
  const paidRows = [...joinedList.filter((e) => !(joinable.data ?? []).some((r) => r.id === e.id)), ...(joinable.data ?? [])];

  const totalOf = (e: PayableExpense) => (e.awaitingPayment && cost[e.id] !== undefined ? typedMinor(cost[e.id]) : e.totalMinor);
  const owes = (e: PayableExpense) => Math.max(0, totalOf(e) - e.paidMinor);

  // Another account's currency is another list: what was ticked there no longer applies.
  const listedFor = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!payable.data || listedFor.current === currency) return;
    const first = listedFor.current === undefined;
    listedFor.current = currency;
    const start = first ? payable.data.filter((e) => preselected.includes(e.id)) : [];
    setTicked(new Set(start.map((e) => e.id)));
    setPay(Object.fromEntries(start.map((e) => [e.id, major(e.leftMinor)])));
    setCost({});
  }, [payable.data, currency]); // eslint-disable-line react-hooks/exhaustive-deps

  function toggle(e: PayableExpense) {
    const next = new Set(ticked);
    if (next.has(e.id)) next.delete(e.id);
    else {
      next.add(e.id);
      if (!typedMinor(pay[e.id])) setPay((p) => ({ ...p, [e.id]: major(owes(e)) }));
    }
    setTicked(next);
  }
  function typePay(e: PayableExpense, v: string) {
    setPay((p) => ({ ...p, [e.id]: v }));
    if (typedMinor(v) > 0 && !ticked.has(e.id)) setTicked(new Set(ticked).add(e.id));
  }
  function typeCost(e: PayableExpense, v: string) {
    setCost((c) => ({ ...c, [e.id]: v }));
    // Paying it in full follows what it cost.
    if (ticked.has(e.id) && typedMinor(pay[e.id]) === owes(e)) setPay((p) => ({ ...p, [e.id]: major(Math.max(0, typedMinor(v) - e.paidMinor)) }));
  }
  /** One amount over the listed expenses, oldest first: each gets all it owes until the money runs out. */
  function spreadOldestFirst() {
    let left = typedMinor(spread);
    if (!left) return;
    const nextTicked = new Set<string>();
    const nextPay: Record<string, string> = {};
    for (const e of shown) {
      if (left <= 0) break;
      const amount = Math.min(owes(e), left);
      if (amount <= 0) continue;
      nextTicked.add(e.id);
      nextPay[e.id] = major(amount);
      left -= amount;
    }
    setTicked(nextTicked);
    setPay(nextPay);
    if (left > 0) toast.error(`${formatMoney(left, currency)} is more than these expenses owe — it was left off`);
  }

  // Opened with expenses (the expense page, or ticked on the list) this account can't pay on a voucher.
  const notListed = payable.data ? preselected.filter((id) => !payable.data!.some((e) => e.id === id)).length : 0;

  const q = find.trim().toLowerCase();
  const shown = q
    ? rows.filter((e) => [e.expenseNumber, e.description, e.categoryName, e.submittedByName, e.departmentName ?? ""].some((s) => s.toLowerCase().includes(q)))
    : rows;
  const lines = rows.filter((e) => ticked.has(e.id));
  const totalMinor = lines.reduce((n, e) => n + typedMinor(pay[e.id]), 0) + joinedMinor;
  const over = lines.filter((e) => typedMinor(pay[e.id]) > owes(e));
  const empty = lines.filter((e) => !typedMinor(pay[e.id]));
  const partly = lines.filter((e) => typedMinor(pay[e.id]) > 0 && typedMinor(pay[e.id]) < owes(e));

  // Its receipt: stored as soon as it is picked, saved with the voucher by its key.
  const fileRef = useRef<HTMLInputElement>(null);
  const [receipts, setReceipts] = useState<UploadedExpenseFile[]>([]);
  const [uploading, setUploading] = useState(0);
  async function onFiles(picked: File[]) {
    if (fileRef.current) fileRef.current.value = "";
    const room = MAX_RECEIPTS - receipts.length - uploading;
    if (picked.length > room) toast.error(`At most ${MAX_RECEIPTS} documents`);
    for (const file of picked.slice(0, Math.max(0, room))) {
      if (!UPLOAD_TYPES.has(file.type)) { toast.error(`${file.name}: only JPG, PNG, WebP, GIF or PDF`); continue; }
      if (file.size > MAX_UPLOAD_BYTES) { toast.error(`${file.name} is over the 10 MB limit`); continue; }
      setUploading((n) => n + 1);
      try {
        const form = new FormData();
        form.append("file", file);
        const up = await api.postForm<UploadedExpenseFile>("expenses/uploads", form);
        setReceipts((r) => [...r, up]);
      } catch (err) {
        toast.error(`${file.name}: ${err instanceof ApiError ? err.message : "could not upload"}`);
      } finally {
        setUploading((n) => n - 1);
      }
    }
  }

  const needsReference = referenceNeeded(method);
  const missing =
    !payeeName.trim() ? "Say who was paid"
    : !accountId ? "Pick the account it was paid from"
    : !paidOn ? "Pick the payment date"
    : paidOn > today() ? "The payment date is in the future"
    : needsReference && !reference.trim() ? "Type the bank or cheque reference"
    : !lines.length && !joinedList.length ? "Tick the expenses this payment covers"
    : empty.length ? `Type what was paid on ${empty[0]!.expenseNumber}, or untick it`
    : over.length ? `${over[0]!.expenseNumber} owes ${formatMoney(owes(over[0]!), currency)} — less than what is typed`
    : uploading ? "The receipt is still uploading"
    : !receipts.length ? "Attach the receipt"
    : "";

  async function save() {
    if (missing || !currency) return;
    try {
      const made = await create.mutateAsync({
        payeeName: payeeName.trim(),
        ...(vendorId ? { vendorId } : {}),
        paidOn,
        paymentMethod: method as never,
        bankAccountId: accountId,
        reference: reference.trim(),
        notes: notes.trim(),
        attachments: receipts.map((r) => ({ name: r.name, key: r.key, url: r.url, size: r.size, mimeType: r.mimeType })),
        lines: lines.map((e) => ({
          expenseId: e.id,
          amountMinor: typedMinor(pay[e.id]),
          ...(e.awaitingPayment && cost[e.id] !== undefined && typedMinor(cost[e.id]) !== e.totalMinor ? { costMinor: typedMinor(cost[e.id]) } : {}),
        })).concat(joinedList.map((e) => ({ expenseId: e.id, amountMinor: e.totalMinor }))),
      });
      toast.success(`${made.voucherNumber} saved — ${formatMoney(made.totalMinor, made.currency)} out of ${made.bankAccountName}`);
      router.push(`/payment-vouchers/${made.id}`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The voucher could not be saved");
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-5 p-6">
      <div className="flex items-center gap-3">
        <Link href="/payment-vouchers" className="rounded-md p-1.5 text-foreground-muted hover:bg-surface-muted" aria-label="Back to payment vouchers">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold"><Stamp className="h-5 w-5 text-primary" /> New payment voucher</h1>
          <p className="text-sm text-foreground-muted">One payment out of a bank account, for one expense or several — in full or in part.</p>
        </div>
      </div>

      {/* The payment */}
      <div className="space-y-4 rounded-lg border border-border bg-surface p-5">
        <h2 className="text-sm font-semibold">The payment</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="pv-payee">Paid to <span className="text-danger">*</span></Label>
            <Input id="pv-payee" value={payeeName} maxLength={200} placeholder="The shop or person the money went to" onChange={(e) => { setPayeeName(e.target.value); }} />
          </div>
          <div className="space-y-1.5">
            <Label>Vendor <span className="font-normal text-foreground-muted">(optional — fills the name)</span></Label>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1"><VendorPicker value={vendorId} onChange={setVendorId} placeholder="Pick a vendor on file" /></div>
              {vendorId && (
                <Button variant="ghost" size="sm" onClick={() => setVendorId("")} aria-label="Clear the vendor"><X className="h-4 w-4" /></Button>
              )}
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Paid by <span className="text-danger">*</span></Label>
            <Select value={method} onValueChange={setMethod}>
              <SelectTrigger aria-label="Paid by"><SelectValue /></SelectTrigger>
              <SelectContent>
                {expensePaymentMethodSchema.options.map((m) => <SelectItem key={m} value={m}>{paymentMethodLabel(m)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Paid from <span className="text-danger">*</span></Label>
            <Select value={accountId || "__none__"} onValueChange={(v) => { pickedByHand.current = true; setAccountId(v === "__none__" ? "" : v); }}>
              <SelectTrigger aria-label="Paid from"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">{accountsLoading ? "Loading accounts…" : "Pick the account"}</SelectItem>
                {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.accountName} ({a.currency})</SelectItem>)}
              </SelectContent>
            </Select>
            <p className="text-xs text-foreground-muted">It shows in that account as one line of money out.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pv-date">Paid on <span className="text-danger">*</span></Label>
            <Input id="pv-date" type="date" value={paidOn} max={today()} onChange={(e) => setPaidOn(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pv-reference">
              Reference {needsReference ? <span className="text-danger">*</span> : <span className="font-normal text-foreground-muted">(not needed for cash)</span>}
            </Label>
            <Input id="pv-reference" value={reference} maxLength={120} placeholder="Bank or cheque reference" onChange={(e) => setReference(e.target.value)} />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label>Receipt <span className="text-danger">*</span></Label>
          <div className="flex flex-wrap items-center gap-2">
            {receipts.map((r) => (
              <span key={r.key} className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-surface-muted px-2 py-1 text-xs">
                <FileText className="h-3.5 w-3.5 shrink-0 text-foreground-muted" />
                <a href={r.url} target="_blank" rel="noreferrer" className="truncate hover:underline">{r.name}</a>
                <button type="button" onClick={() => setReceipts((all) => all.filter((x) => x.key !== r.key))} className="rounded p-0.5 text-foreground-muted hover:bg-danger/10 hover:text-danger" aria-label={`Remove ${r.name}`}>
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {uploading > 0 && <span className="inline-flex items-center gap-1.5 text-xs text-foreground-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Uploading…</span>}
            <input ref={fileRef} type="file" accept={UPLOAD_ACCEPT} multiple className="hidden" onChange={(e) => void onFiles(Array.from(e.target.files ?? []))} />
            <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()} disabled={receipts.length + uploading >= MAX_RECEIPTS}>
              {receipts.length ? <Paperclip className="h-4 w-4" /> : <Upload className="h-4 w-4" />} {receipts.length ? "Add another" : "Attach the transfer slip or receipt"}
            </Button>
          </div>
          <p className="text-xs text-foreground-muted">JPG, PNG, WebP, GIF or PDF, up to 10 MB each.</p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="pv-notes">Notes <span className="font-normal text-foreground-muted">(optional)</span></Label>
          <Textarea id="pv-notes" rows={2} value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} />
        </div>
      </div>

      {/* What it covers */}
      <div className="space-y-3 rounded-lg border border-border bg-surface p-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">What it pays</h2>
            <p className="text-xs text-foreground-muted">
              {currency
                ? `Every unpaid expense in ${currency}, oldest first. Tick the ones this payment covers; type less than an expense owes to pay it in part.`
                : "Pick the account it was paid from to list the unpaid expenses in its currency."}
            </p>
          </div>
          {currency && rows.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-subtle" />
                <Input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find an expense…" className="w-48 pl-8" />
              </div>
              <Input type="number" min="0" step="0.01" value={spread} onChange={(e) => setSpread(e.target.value)} placeholder={`Amount paid (${currency})`} className="w-40" aria-label="Amount to spread" />
              <Button type="button" variant="outline" size="sm" onClick={spreadOldestFirst} disabled={!typedMinor(spread)} title="Share this amount over the listed expenses, oldest first">
                Spread oldest first
              </Button>
            </div>
          )}
        </div>

        {currency && notListed > 0 && (
          <p className="rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-xs">
            {notListed === 1 ? "One of the expenses you came with is" : `${notListed} of the expenses you came with are`} not in this list: paid already,
            not approved yet, in another currency than this account, or paid its own way (a bill, payroll, an HRMS payment).
          </p>
        )}

        {!currency ? null : payable.isLoading ? (
          <div className="flex items-center gap-2 py-8 text-sm text-foreground-muted"><Loader2 className="h-4 w-4 animate-spin" /> Loading unpaid expenses…</div>
        ) : payable.isError ? (
          <p className="py-6 text-sm text-danger">The unpaid expenses could not be loaded — the finance server may still be updating.</p>
        ) : rows.length === 0 ? (
          <p className="py-6 text-sm text-foreground-muted">No approved expense in {currency} is waiting to be paid.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="bg-surface-muted text-left text-xs font-medium uppercase tracking-wide text-foreground-muted">
                  <th className="w-10 px-3 py-2" />
                  <th className="px-3 py-2">Expense</th>
                  <th className="px-3 py-2">Date</th>
                  <th className="px-3 py-2 text-right">Amount</th>
                  <th className="px-3 py-2 text-right">Still owed</th>
                  <th className="w-40 px-3 py-2 text-right">Pay now</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {shown.map((e) => {
                  const on = ticked.has(e.id);
                  const typed = typedMinor(pay[e.id]);
                  const tooMuch = on && typed > owes(e);
                  return (
                    <tr key={e.id} className={cn(on && "bg-primary-50")}>
                      <td className="px-3 py-2 align-top"><Checkbox checked={on} onChange={() => toggle(e)} aria-label={`Pay ${e.expenseNumber}`} /></td>
                      <td className="px-3 py-2 align-top">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <Link href={`/expenses/${e.id}`} target="_blank" className="font-medium text-primary hover:underline">{e.expenseNumber}</Link>
                          {e.awaitingPayment && <Badge tone="warning">Purchase — waiting for payment</Badge>}
                          {e.paidMinor > 0 && <Badge tone="primary">Part paid</Badge>}
                        </div>
                        <p className="max-w-md break-words">{e.description}</p>
                        <p className="text-xs text-foreground-muted">{[e.categoryName, e.departmentName, e.submittedByName].filter(Boolean).join(" · ")}</p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 align-top text-foreground-muted">{e.expenseDate}</td>
                      <td className="px-3 py-2 text-right align-top tabular-nums">
                        {e.awaitingPayment ? (
                          <div className="space-y-0.5">
                            <Input
                              type="number" min="0" step="0.01" className="ml-auto h-8 w-28 text-right"
                              value={cost[e.id] ?? major(e.totalMinor)} onChange={(ev) => typeCost(e, ev.target.value)} aria-label={`What ${e.expenseNumber} actually cost`}
                            />
                            <p className="text-xs text-foreground-muted">approved {formatMoney(e.totalMinor, e.currency)}</p>
                          </div>
                        ) : formatMoney(e.totalMinor, e.currency)}
                      </td>
                      <td className="px-3 py-2 text-right align-top tabular-nums">
                        {formatMoney(owes(e), e.currency)}
                        {e.paidMinor > 0 && <p className="text-xs text-foreground-muted">{formatMoney(e.paidMinor, e.currency)} paid</p>}
                      </td>
                      <td className="px-3 py-2 text-right align-top">
                        <Input
                          type="number" min="0" step="0.01" className={cn("ml-auto h-8 w-32 text-right", tooMuch && "border-danger")}
                          value={pay[e.id] ?? ""} placeholder="0.00" onChange={(ev) => typePay(e, ev.target.value)} aria-label={`Pay now on ${e.expenseNumber}`}
                        />
                        {tooMuch ? <p className="mt-0.5 text-xs text-danger">more than it owes</p>
                          : on && typed > 0 && typed < owes(e) ? <p className="mt-0.5 text-xs text-foreground-muted">{formatMoney(owes(e) - typed, e.currency)} left after</p>
                          : null}
                      </td>
                    </tr>
                  );
                })}
                {shown.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-foreground-muted">No unpaid expense matches “{find}”.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
        {rows.length >= 300 && <p className="text-xs text-foreground-muted">The 300 oldest are listed — pay these first, or find one by its number.</p>}
      </div>

      {/* Paid already — joined into this transfer (2026-12-12) */}
      {currency && (
        <div className="space-y-3 rounded-lg border border-border bg-surface p-5">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold">Paid already — join into this transfer</h2>
              <p className="max-w-2xl text-xs text-foreground-muted">
                Expenses in {currency} recorded as paid one by one, when the bank shows them as this one transfer. Ticked, each joins in full: its own line
                leaves the account and this voucher&rsquo;s one line carries it. Voiding the voucher gives each its own payment back. Not listed: ones
                reconciled against a statement, payroll, bills, and ones on a voucher already.
              </p>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-subtle" />
              <Input value={findPaid} onChange={(e) => setFindPaid(e.target.value)} placeholder="Find a paid expense…" className="w-56 pl-8" />
            </div>
          </div>
          {joinable.isLoading ? (
            <div className="flex items-center gap-2 py-6 text-sm text-foreground-muted"><Loader2 className="h-4 w-4 animate-spin" /> Loading paid expenses…</div>
          ) : joinable.isError ? (
            <p className="py-4 text-sm text-danger">The paid expenses could not be loaded — the finance server may still be updating.</p>
          ) : paidRows.length === 0 ? (
            <p className="py-4 text-sm text-foreground-muted">{paidQuery ? `No paid expense matches “${paidQuery}”.` : `No paid expense in ${currency} can be joined.`}</p>
          ) : (
            <div className="max-h-[420px] overflow-auto rounded-lg border border-border">
              <table className="w-full min-w-[720px] text-sm">
                <thead className="sticky top-0">
                  <tr className="bg-surface-muted text-left text-xs font-medium uppercase tracking-wide text-foreground-muted">
                    <th className="w-10 px-3 py-2" />
                    <th className="px-3 py-2">Expense</th>
                    <th className="px-3 py-2">Paid</th>
                    <th className="px-3 py-2 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {paidRows.map((e) => {
                    const on = joined.has(e.id);
                    const moves = on && e.paid?.accountName && pickedAccountName && e.paid.accountName !== pickedAccountName;
                    return (
                      <tr key={e.id} className={cn(on && "bg-primary-50")}>
                        <td className="px-3 py-2 align-top"><Checkbox checked={on} onChange={() => toggleJoined(e)} aria-label={`Join ${e.expenseNumber}`} /></td>
                        <td className="px-3 py-2 align-top">
                          <Link href={`/expenses/${e.id}`} target="_blank" className="font-medium text-primary hover:underline">{e.expenseNumber}</Link>
                          <p className="max-w-md break-words">{e.description}</p>
                          <p className="text-xs text-foreground-muted">{[e.categoryName, e.departmentName, e.submittedByName].filter(Boolean).join(" · ")}</p>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 align-top text-foreground-muted">
                          {e.paid?.paidOn}
                          <p className="text-xs">{[e.paid?.accountName, e.paid?.reference].filter(Boolean).join(" · ")}</p>
                          {moves && <p className="text-xs text-warning">moves to {pickedAccountName}, on {paidOn}</p>}
                        </td>
                        <td className="px-3 py-2 text-right align-top tabular-nums">{formatMoney(e.totalMinor, e.currency)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {joinedList.length > 0 && (
            <p className="text-xs text-foreground-muted">
              {joinedList.length} paid {joinedList.length === 1 ? "expense" : "expenses"} joined — {formatMoney(joinedMinor, currency)} of this transfer
            </p>
          )}
        </div>
      )}

      {/* The total, and saving */}
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface p-4 shadow-sm">
        <div>
          <p className="text-xs text-foreground-muted">
            {lines.length + joinedList.length ? `${lines.length + joinedList.length} ${lines.length + joinedList.length === 1 ? "expense" : "expenses"} on this voucher${joinedList.length ? ` (${joinedList.length} paid already, joined)` : ""}` : "Nothing ticked yet"}
            {partly.length > 0 && ` · ${partly.map((e) => e.expenseNumber).join(", ")} ${partly.length === 1 ? "stays" : "stay"} part paid`}
          </p>
          <p className="text-xl font-semibold tabular-nums">{formatMoney(totalMinor, currency ?? "AED")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {missing && <p className="text-xs text-foreground-muted">{missing}</p>}
          <Button variant="ghost" onClick={() => router.push("/payment-vouchers")}>Cancel</Button>
          <Button onClick={save} disabled={!!missing} loading={create.isPending}>
            <Stamp className="h-4 w-4" /> Save voucher
          </Button>
        </div>
      </div>
    </div>
  );
}
