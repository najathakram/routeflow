import { roundMoney } from "@routeflow/pricing";

/**
 * W-2583: a save was refused or lost, so the page read the invoice again. This decides, three ways, what that read
 * means for what the person typed. Pure: the page passes hydrated form lines (a unit line's `qty` counts its unit).
 */
export interface RebaseLine {
  id?: string;
  orderItemId?: string | null;
  productId?: string | null;
  description?: string;
  qty: number;
  unitPrice: number;
}
export interface RebaseState<L extends RebaseLine> {
  header: Record<string, string>;
  lines: L[];
}
export interface RebaseServer<L extends RebaseLine> extends RebaseState<L> {
  updatedAt: string;
  payments: ReadonlyArray<{ id: string; amount: number | string; status?: string }>;
}
export type Rebase<L extends RebaseLine> =
  | { kind: "unchanged" }
  | { kind: "saved" }
  | { kind: "payment"; amount: number }
  | { kind: "changed"; state: RebaseState<L> };

const keyOf = (l: RebaseLine) => l.orderItemId ?? l.id;
const sameLine = (a: RebaseLine, b: RebaseLine) =>
  (a.productId ?? a.description) === (b.productId ?? b.description) &&
  a.qty === b.qty &&
  roundMoney(a.unitPrice) === roundMoney(b.unitPrice);

/** Same content, whatever the row ids: a save may rewrite the invoice's rows. */
function sameState<L extends RebaseLine>(a: RebaseState<L>, b: RebaseState<L>): boolean {
  const lines = (s: RebaseState<L>) =>
    s.lines
      .filter((l) => l.qty !== 0)
      .map((l) =>
        JSON.stringify([l.productId ?? l.description, l.qty, roundMoney(Number(l.unitPrice))]),
      )
      .sort()
      .join();
  return (
    Object.keys(b.header).every((k) => (a.header[k] ?? "").trim() === (b.header[k] ?? "").trim()) &&
    lines(a) === lines(b)
  );
}

/** Three-way: what the person changed stays theirs; everything they left alone takes the stored value. */
function merge<L extends RebaseLine>(
  base: RebaseState<L>,
  mine: RebaseState<L>,
  fresh: RebaseState<L>,
): RebaseState<L> {
  const header = Object.fromEntries(
    Object.entries(mine.header).map(([k, v]) => [
      k,
      v.trim() === (base.header[k] ?? "").trim() ? (fresh.header[k] ?? "") : v,
    ]),
  );
  const baseById = new Map(base.lines.map((l) => [l.id, l]));
  const freshByKey = new Map(fresh.lines.map((l) => [keyOf(l), l]));
  const known = new Set(base.lines.map(keyOf));
  const lines: L[] = [];
  for (const m of mine.lines) {
    const b = m.id ? baseById.get(m.id) : undefined;
    if (!b) {
      lines.push(m); // added here
      continue;
    }
    const theirs = freshByKey.get(keyOf(b));
    if (!sameLine(m, b)) lines.push({ ...m, id: theirs?.id, orderItemId: theirs?.orderItemId });
    else if (theirs) lines.push(theirs);
  }
  lines.push(...fresh.lines.filter((l) => !known.has(keyOf(l)))); // added by the other person
  return { header, lines };
}

export function rebaseInvoiceEdit<L extends RebaseLine>(
  base: RebaseServer<L>,
  mine: RebaseState<L>,
  fresh: RebaseServer<L>,
): Rebase<L> {
  const seen = new Set(base.payments.map((p) => p.id));
  const amount = roundMoney(
    fresh.payments
      .filter((p) => !seen.has(p.id) && p.status !== "VOID")
      .reduce((sum, p) => sum + Number(p.amount), 0),
  );
  if (fresh.updatedAt === base.updatedAt && amount === 0) return { kind: "unchanged" };
  if (sameState(mine, fresh) && !sameState(mine, base)) return { kind: "saved" };
  if (amount > 0 && sameState(base, fresh)) return { kind: "payment", amount };
  return { kind: "changed", state: merge(base, mine, fresh) };
}
