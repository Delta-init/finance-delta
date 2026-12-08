/**
 * The running balance down a bank account, in date order.
 *
 * Kept free of every other import so it can be tested directly. This is the
 * one calculation an edit or a deletion has to get right: a transaction's
 * running balance is not its own property, it is the account's balance as at
 * that point in the statement, so changing any amount moves every figure below
 * it.
 *
 * Ordered by date, then by insertion, which is what a bank statement means and
 * what makes a back-dated correction land in the right place. Before this the
 * balance was stamped from whatever the account happened to hold at the moment
 * the row was inserted, so anything entered out of order carried a figure that
 * did not match its position in the list.
 *
 * Excluded and duplicate rows still count, exactly as they did when they were
 * created. Dropping them here would silently restate the balance of every
 * account that has ever excluded anything, which is a separate decision from
 * being able to edit a transaction.
 */

export interface BalanceRow {
  id: string;
  /** Milliseconds. Compared numerically so equal dates fall back to insertion. */
  dateMs: number;
  /** Tiebreak within a day: earlier insertion first. */
  seq: number;
  amountMinor: number;
  runningBalanceMinor: number;
}

/**
 * A set balance (2026-12-08): from `atMs` — the start of a day — the account holds `balanceMinor`, whatever the lines
 * before add up to. Lines dated that day or later count on top of it; the ones before keep the balance they had.
 */
export interface BalancePoint {
  id: string;
  atMs: number;
  balanceMinor: number;
}

export interface BalanceResult {
  /** Only the rows whose stored balance is now wrong. */
  changed: { id: string; runningBalanceMinor: number }[];
  /** The account's balance once every transaction is applied. */
  closingBalanceMinor: number;
  /** Each set balance with what the books said just before it. */
  points: { id: string; bookMinor: number }[];
}

/** Date first, then insertion order, so the sequence is total and stable. */
export function compareRows(a: BalanceRow, b: BalanceRow): number {
  return a.dateMs - b.dateMs || a.seq - b.seq;
}

export function computeRunningBalances(
  openingBalanceMinor: number,
  rows: BalanceRow[],
  points: BalancePoint[] = [],
): BalanceResult {
  const ordered = [...rows].sort(compareRows);
  const sets = [...points].sort((a, b) => a.atMs - b.atMs);

  let balance = openingBalanceMinor;
  let next = 0;
  const changed: { id: string; runningBalanceMinor: number }[] = [];
  const booked: { id: string; bookMinor: number }[] = [];
  /** Every set balance due by `ms` takes over, remembering what it replaced. */
  const take = (ms: number) => {
    while (next < sets.length && sets[next]!.atMs <= ms) {
      booked.push({ id: sets[next]!.id, bookMinor: balance });
      balance = sets[next]!.balanceMinor;
      next += 1;
    }
  };

  for (const row of ordered) {
    take(row.dateMs);
    balance += row.amountMinor;
    // Only what actually moved, so a correction near the end of a long history
    // writes a handful of rows rather than all of them.
    if (row.runningBalanceMinor !== balance) {
      changed.push({ id: row.id, runningBalanceMinor: balance });
    }
  }
  // Set after the last line: nothing counts on top of it yet.
  take(Number.POSITIVE_INFINITY);

  return { changed, closingBalanceMinor: balance, points: booked };
}

/**
 * A balance read off the last line by some day, put right for a set balance that falls after that line and by that
 * day — no line carries it yet. `lastRowMs` is null when there is no line at all (then `value` is the opening balance).
 */
export function withSetBalances(points: BalancePoint[], lastRowMs: number | null, byMs: number, value: number): number {
  const due = points.filter((p) => p.atMs <= byMs && (lastRowMs === null || p.atMs > lastRowMs)).sort((a, b) => a.atMs - b.atMs);
  return due.length ? due[due.length - 1]!.balanceMinor : value;
}
