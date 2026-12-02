/**
 * Amendment 2 (IF-1S decision record, "the never-invoiced prior-billed pool", 12-02): the ONE refund pool of an order with NO
 * invoice rows. Both the replay of the order's earlier refunds and the pricing of the own return run through `takeFromPool`, so
 * the producer and the consumer can never disagree again (the root cause of R-738 and R-812: the prior sum added each earlier
 * item's raw billed qty while the pricer capped every take at the line and the product).
 *
 * The pool, from the order's non-CANCELLED lines with a product: `lineLeft[line] = qty`, `productLeft[product] = Σ qty`,
 * `moneyLeft[product] = Σ subtotal`, and the product's ORIGINAL sold average `Σ subtotal / Σ qty` (SA-628b).
 *
 * One take, in this order: line groups (items naming a live line of their own product; SA-1042 rule 7) take
 * `min(want, lineLeft, productLeft)` at their line's own rate `subtotal / qty`; then pooled items take `min(want, productLeft)`
 * at the sold average. Per product the money priced is clipped at `moneyLeft`, which then falls by what was priced. `listValue`
 * is what the items are worth at those rates with no pool (rule 6's exhaustion test: worth something, priced 0.00).
 *
 * A REPLAYED prior item (`prior: true`) that names a line now gone or CANCELLED takes from its product's pool as a pooled item,
 * never skipped (Red team RT1/RT6). The own return keeps master's rule for such a line group: priced and listed at nothing.
 *
 * Pure: no DB, no Nest. Counted in the line's own unit (the axis of this branch: `line.qty`, a STANDARD item's stored qty). No
 * rounding here: the pricer rounds the final net once.
 */
export interface PoolLine {
  id: string;
  productId: string | null;
  qty: unknown;
  subtotal: unknown;
  status?: string | null;
}
export interface PoolItem {
  productId: string;
  qty: unknown;
  sourceOrderItemId?: string | null;
}
export interface NeverInvoicedPool {
  lineLeft: Map<string, number>;
  productLeft: Map<string, number>;
  moneyLeft: Map<string, number>;
  /** The product's original sold average, `Σ subtotal / Σ qty` (absent when nothing of it was sold). */
  avg: Map<string, number>;
}
export interface PoolTake {
  amount: number;
  takenQty: number;
  listValue: number;
}

const live = (li: PoolLine): li is PoolLine & { productId: string } =>
  !!li.productId && li.status !== "CANCELLED";

export function openNeverInvoicedPool(lines: readonly PoolLine[]): NeverInvoicedPool {
  const pool: NeverInvoicedPool = {
    lineLeft: new Map(),
    productLeft: new Map(),
    moneyLeft: new Map(),
    avg: new Map(),
  };
  for (const li of lines) {
    if (!live(li)) continue;
    const q = Number(li.qty);
    pool.lineLeft.set(li.id, q);
    pool.productLeft.set(li.productId, (pool.productLeft.get(li.productId) ?? 0) + q);
    pool.moneyLeft.set(li.productId, (pool.moneyLeft.get(li.productId) ?? 0) + Number(li.subtotal));
  }
  for (const [productId, sold] of pool.productLeft)
    if (sold > 0) pool.avg.set(productId, pool.moneyLeft.get(productId)! / sold);
  return pool;
}

export function takeFromPool(
  pool: NeverInvoicedPool,
  lines: readonly PoolLine[],
  items: readonly PoolItem[],
  opts: { prior?: boolean } = {},
): PoolTake {
  const liveLines = new Map<string, PoolLine & { productId: string }>();
  for (const li of lines) if (live(li)) liveLines.set(li.id, li);

  // Line groups (product + live line), then pooled items, in the order they came.
  const lineGroups = new Map<string, { productId: string; line: PoolLine; qty: number }>();
  const pooled: Array<{ productId: string; qty: number }> = [];
  for (const it of items) {
    const want = Number(it.qty);
    if (!(want > 0)) continue;
    if (it.sourceOrderItemId) {
      const line = liveLines.get(it.sourceOrderItemId);
      if (line && line.productId === it.productId) {
        const key = `${it.productId}\u0000${line.id}`;
        const g = lineGroups.get(key);
        if (g) g.qty += want;
        else lineGroups.set(key, { productId: it.productId, line, qty: want });
        continue;
      }
      if (!opts.prior) continue; // the own return: master's rule, a gone line prices nothing
    }
    pooled.push({ productId: it.productId, qty: want });
  }

  let amount = 0;
  let takenQty = 0;
  let listValue = 0;
  const price = (productId: string, money: number) => {
    const left = pool.moneyLeft.get(productId) ?? 0;
    const paid = Math.max(0, Math.min(money, left));
    pool.moneyLeft.set(productId, left - paid);
    return paid;
  };
  const take = (productId: string, want: number, lineId?: string) => {
    let t = Math.min(want, pool.productLeft.get(productId) ?? 0);
    if (lineId) t = Math.min(t, pool.lineLeft.get(lineId) ?? 0);
    t = Math.max(0, t);
    pool.productLeft.set(productId, (pool.productLeft.get(productId) ?? 0) - t);
    if (lineId) pool.lineLeft.set(lineId, (pool.lineLeft.get(lineId) ?? 0) - t);
    takenQty += t;
    return t;
  };

  for (const g of lineGroups.values()) {
    const lineQty = Number(g.line.qty);
    if (!(lineQty > 0)) continue;
    const rate = Number(g.line.subtotal) / lineQty;
    listValue += g.qty * rate;
    amount += price(g.productId, take(g.productId, g.qty, g.line.id) * rate);
  }
  for (const p of pooled) {
    const avg = pool.avg.get(p.productId);
    if (avg === undefined) continue;
    listValue += p.qty * avg;
    amount += price(p.productId, take(p.productId, p.qty) * avg);
  }
  return { amount, takenQty, listValue };
}
