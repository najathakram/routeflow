/**
 * Amendment 2 (decision record "the never-invoiced prior-billed pool"): the pure engine both the replay and the pricer use.
 * Never invoiced. A = {q2, d4, 10.00}, B = {q2, d2, 14.00}, one product P. Each sequence is priced in REFUND order: return k is
 * priced from the pool left after replaying returns 1..k-1 (the ones that were refunded; a refused one took 0.00).
 */
import {
  openNeverInvoicedPool,
  takeFromPool,
  type PoolItem,
  type PoolLine,
} from "./never-invoiced-pool";

const A: PoolLine = { id: "A", productId: "P", qty: 2, subtotal: 10, status: "DELIVERED" };
const B: PoolLine = { id: "B", productId: "P", qty: 2, subtotal: 14, status: "DELIVERED" };
const on = (lineId: string, qty: number): PoolItem => ({
  productId: "P",
  qty,
  sourceOrderItemId: lineId,
});
const pooled = (qty: number): PoolItem => ({ productId: "P", qty });
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Prices `returns` in this refund order; what each one is priced at, and what was left after the last. */
function refundInOrder(lines: PoolLine[], returns: PoolItem[][]) {
  const paid: number[] = [];
  const listed: number[] = [];
  for (let k = 0; k < returns.length; k++) {
    const pool = openNeverInvoicedPool(lines);
    for (let j = 0; j < k; j++) takeFromPool(pool, lines, returns[j], { prior: true });
    const own = takeFromPool(pool, lines, returns[k]);
    paid.push(r2(own.amount));
    listed.push(r2(own.listValue));
  }
  const pool = openNeverInvoicedPool(lines);
  for (const r of returns) takeFromPool(pool, lines, r, { prior: true });
  return { paid, listed, pool };
}

describe("never-invoiced pool (Amendment 2)", () => {
  it("opens from the live lines: lineLeft = qty, productLeft = Σ qty, moneyLeft = Σ subtotal; CANCELLED lines are out", () => {
    const C: PoolLine = { id: "C", productId: "P", qty: 5, subtotal: 50, status: "CANCELLED" };
    const pool = openNeverInvoicedPool([A, B, C]);
    expect(pool.lineLeft.get("A")).toBe(2);
    expect(pool.lineLeft.has("C")).toBe(false);
    expect(pool.productLeft.get("P")).toBe(4);
    expect(pool.moneyLeft.get("P")).toBe(24);
  });

  it("case 1 (R-812): office A4 refunded, then B2: 10.00, 14.00 (wrong value at eb1e1f37c1: 0.00)", () => {
    expect(refundInOrder([A, B], [[on("A", 4)], [on("B", 2)]]).paid).toEqual([10, 14]);
  });

  it("case 2: the reverse order, B2 then A4: 14.00, 10.00", () => {
    expect(refundInOrder([A, B], [[on("B", 2)], [on("A", 4)]]).paid).toEqual([14, 10]);
  });

  it("case 3: A only, office 2 then 2: 10.00, then 0.00 with a list value (refused; wrong value with no replay: 10.00)", () => {
    const r = refundInOrder([A], [[on("A", 2)], [on("A", 2)]]);
    expect(r.paid).toEqual([10, 0]);
    expect(r.listed[1]).toBe(10);
  });

  it("case 4: A only, office 1 then 3: 5.00, 5.00; the reverse (3 first): 10.00, then 0.00 (refused)", () => {
    expect(refundInOrder([A], [[on("A", 1)], [on("A", 3)]]).paid).toEqual([5, 5]);
    const rev = refundInOrder([A], [[on("A", 3)], [on("A", 1)]]);
    expect(rev.paid).toEqual([10, 0]);
    expect(rev.listed[1]).toBe(5);
  });

  it("case 7: B2 then pooled 4: 14.00, 10.00 (wrong value with no money cap: 12.00, 26.00 against 24.00 sold)", () => {
    expect(refundInOrder([A, B], [[on("B", 2)], [pooled(4)]]).paid).toEqual([14, 10]);
  });

  it("case 8: one return {B2 + pooled 2}: 24.00 (line group first at its own rate, the pooled part clipped by the money cap)", () => {
    expect(refundInOrder([A, B], [[on("B", 2), pooled(2)]]).paid).toEqual([24]);
  });

  it("case 9: order independence: a 4-return set over three lines, all 24 refund orders: same pieces left, replay = what was paid", () => {
    const C: PoolLine = { id: "C", productId: "P", qty: 3, subtotal: 9, status: "DELIVERED" };
    const lines = [A, B, C];
    const set: PoolItem[][] = [[on("A", 2)], [on("B", 1)], [pooled(2)], [on("C", 2)]];
    const perms: number[][] = [];
    const walk = (left: number[], acc: number[]) =>
      left.length === 0
        ? perms.push(acc)
        : left.forEach((x, i) =>
            walk(
              left.filter((_, j) => j !== i),
              [...acc, x],
            ),
          );
    walk([0, 1, 2, 3], []);
    expect(perms).toHaveLength(24);
    const leftAfter = new Set<string>();
    for (const order of perms) {
      const returns = order.map((i) => set[i]);
      const { paid, pool } = refundInOrder(lines, returns);
      leftAfter.add(JSON.stringify([...pool.productLeft, ...pool.lineLeft]));
      // the replay of the refunds as paid takes exactly what was paid, in pieces and money
      const replay = openNeverInvoicedPool(lines);
      const again = returns.map((r) => r2(takeFromPool(replay, lines, r, { prior: true }).amount));
      expect(again).toEqual(paid);
    }
    expect(leftAfter.size).toBe(1);
  });

  it("case 10 (K7): line qty cut after a refund: the next return is 0.00 (refused)", () => {
    const cut: PoolLine = { ...A, qty: 1, subtotal: 5 };
    const pool = openNeverInvoicedPool([cut]);
    takeFromPool(pool, [cut], [on("A", 2)], { prior: true });
    const own = takeFromPool(pool, [cut], [on("A", 1)]);
    expect(own.amount).toBe(0);
    expect(own.listValue).toBe(5);
  });

  it("case 11 (RT1): a prior item whose line is now CANCELLED takes from its product pool: R2 of 2 on B is 0.00 (refused)", () => {
    const gone: PoolLine = { id: "A", productId: "P", qty: 2, subtotal: 10, status: "CANCELLED" };
    const b: PoolLine = { id: "B", productId: "P", qty: 2, subtotal: 10, status: "DELIVERED" };
    const lines = [gone, b];
    const pool = openNeverInvoicedPool(lines);
    expect(r2(takeFromPool(pool, lines, [on("A", 2)], { prior: true }).amount)).toBe(10); // wrong value if skipped: 0
    const own = takeFromPool(pool, lines, [on("B", 2)]);
    expect(own.amount).toBe(0); // wrong value without the gone-line rule: 10.00
    expect(own.listValue).toBe(10);
    // the pooled variant of R2 is 0.00 too
    const pool2 = openNeverInvoicedPool(lines);
    takeFromPool(pool2, lines, [on("A", 2)], { prior: true });
    expect(takeFromPool(pool2, lines, [pooled(2)]).amount).toBe(0);
  });

  it("case 11b (RT6): master over-credited A twice (20.00 out); an R3 of 2 on B still prices 14.00 (never netted against B)", () => {
    const pool = openNeverInvoicedPool([A, B]);
    takeFromPool(pool, [A, B], [on("A", 2)], { prior: true });
    takeFromPool(pool, [A, B], [on("A", 2)], { prior: true });
    expect(r2(takeFromPool(pool, [A, B], [on("B", 2)]).amount)).toBe(14);
  });

  it("the own return keeps master's rule for a line group whose line is gone: priced nothing, listed nothing", () => {
    const gone: PoolLine = { ...A, status: "CANCELLED" };
    const pool = openNeverInvoicedPool([gone, B]);
    expect(takeFromPool(pool, [gone, B], [on("A", 2)])).toEqual({
      amount: 0,
      takenQty: 0,
      listValue: 0,
    });
  });
});
