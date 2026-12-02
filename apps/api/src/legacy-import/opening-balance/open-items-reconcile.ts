import { toCents } from "@routeflow/pricing";
import type { SourceAmount } from "./open-items-profile";

export interface SideTotals {
  debit: number;
  credit: number;
  net: number;
}
export interface ReconcileSide {
  source: SideTotals;
  staged: SideTotals;
  matches: boolean;
}
export interface CustomerReconcile extends ReconcileSide {
  customer: string;
}
export interface OpenItemsReconcile {
  overall: ReconcileSide;
  customers: CustomerReconcile[];
}

interface Cents {
  debit: number;
  credit: number;
}
/** Signed cents through the pricing helper: it refuses negatives, so a credit is scaled by its size. */
export const signedCents = (n: number) => (n < 0 ? -toCents(-n) : toCents(n));
const add = (into: Cents, balance: number) => {
  const c = signedCents(balance);
  if (c > 0) into.debit += c;
  else into.credit -= c;
};
const dollars = (c: Cents): SideTotals => ({
  debit: c.debit / 100,
  credit: c.credit / 100,
  net: (c.debit - c.credit) / 100,
});

/**
 * IF-3a: what the file states against what is staged, per customer (the file's own customer text) and overall, per sign,
 * summed in whole cents so 0.10 + 0.20 is exactly 0.30. A held row stays on the source side only, so it shows as a gap.
 */
export function reconcileOpenItems(
  source: readonly SourceAmount[],
  staged: readonly SourceAmount[],
): OpenItemsReconcile {
  const per = new Map<string, { source: Cents; staged: Cents }>();
  const overall = { source: { debit: 0, credit: 0 }, staged: { debit: 0, credit: 0 } };
  const slot = (customer: string) => {
    let s = per.get(customer);
    if (!s)
      per.set(customer, (s = { source: { debit: 0, credit: 0 }, staged: { debit: 0, credit: 0 } }));
    return s;
  };
  for (const r of source) {
    add(slot(r.customer).source, r.balance);
    add(overall.source, r.balance);
  }
  for (const r of staged) {
    add(slot(r.customer).staged, r.balance);
    add(overall.staged, r.balance);
  }
  const side = (s: { source: Cents; staged: Cents }): ReconcileSide => ({
    source: dollars(s.source),
    staged: dollars(s.staged),
    matches: s.source.debit === s.staged.debit && s.source.credit === s.staged.credit,
  });
  return {
    overall: side(overall),
    customers: [...per.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([customer, s]) => ({ customer, ...side(s) })),
  };
}
