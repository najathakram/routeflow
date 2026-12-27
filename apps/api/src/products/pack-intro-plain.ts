import { MovementType, Prisma } from "@prisma/client";
import { round3, round4 } from "@routeflow/pricing";
import type { PackAsk, PackUnit } from "@routeflow/types";
import { isReplayCorrection } from "../inventory/fold-ledger";
import { OPEN_COUNT_STATUSES } from "../inventory/stock-count-commit";
import { needsLivePack, orderStockReference, STOCK_LINE_UNIT_SELECT } from "../orders/order-stock";
import { packIntrosOf } from "./pack-intro-undo";

/** W-2213: what came in and what went out of a product, each side in one unit, with the costs and prices behind them. */
interface PlainStock {
  came: number;
  went: number;
  costs: number[];
  prices: number[];
}

const spread = (xs: number[]) => ({ min: Math.min(...xs), max: Math.max(...xs) });
/** A box costs more than one and a half times a piece, so figures closer than that are one unit. */
const oneUnit = (xs: number[]) => {
  const { min, max } = spread(xs);
  return xs.length === 0 || (min > 0 && max < 1.5 * min);
};

/**
 * W-2213, amendment 3: the short list. Every row is a receipt or a sale on an order, every order line is plain and says what
 * its rows took, each side is in one unit, and the rows give the stock. Then the two answers always hold the right count.
 * Anything else is null: today's one question and today's result. Nothing here reads the price being saved, so trying prices tells no cost.
 */
export async function readPlain(
  tx: Prisma.TransactionClient,
  tenantId: string,
  product: { id: string; currentStock: unknown; costingMethod: string },
  n: number,
): Promise<PlainStock | null> {
  const productId = product.id;
  // A box of 2 can cost less than one and a half pieces, so its two units can't be told apart.
  if (n < 3 || product.costingMethod === "STANDARD") return null;
  if ((await packIntrosOf(tx, productId)).length > 0) return null;
  const counts = await tx.stockCountLine.count({
    where: { productId, session: { status: { in: [...OPEN_COUNT_STATUSES] } } },
  });
  if (counts > 0) return null;
  const moves = await tx.stockMovement.findMany({
    where: { productId },
    select: { type: true, quantity: true, unitCost: true, reference: true },
  });
  const lines = await tx.orderItem.findMany({
    where: {
      productId,
      status: { not: "CANCELLED" },
      order: { tenantId, status: { notIn: ["DRAFT", "CANCELLED"] } },
    },
    select: { ...STOCK_LINE_UNIT_SELECT, orderId: true, qty: true, unitPrice: true },
  });
  return plainOf(
    moves.map((m) => ({ ...m, quantity: Number(m.quantity), unitCost: Number(m.unitCost) })),
    lines.map((l) => ({ ...l, qty: Number(l.qty), unitPrice: Number(l.unitPrice) })),
    Number(product.currentStock),
  );
}

type Move = { type: string; quantity: number; unitCost: number; reference: string | null };
type Line = Parameters<typeof needsLivePack>[0] & {
  orderId: string;
  qty: number;
  unitPrice: number;
};

export function plainOf(all: Move[], lines: Line[], stock: number): PlainStock | null {
  const moves = all.filter((m) => !isReplayCorrection(m));
  const bills = new Map<string, { qty: number; cost: number }>();
  const open = new Map<string, number>();
  const take = (ref: string, q: number) => open.set(ref, round3((open.get(ref) ?? 0) + q));
  for (const m of moves) {
    if (m.type === MovementType.SALE) {
      if (!m.reference?.startsWith(orderStockReference(""))) return null;
      take(m.reference, m.quantity);
    } else if (m.type !== MovementType.PURCHASE || !m.reference) return null;
    else {
      // A receipt that was put back comes to nothing.
      const key = `${m.reference} ${m.unitCost}`;
      bills.set(key, { qty: round3((bills.get(key)?.qty ?? 0) + m.quantity), cost: m.unitCost });
    }
  }
  const went = -round3([...open.values()].reduce((t, q) => t + q, 0));
  for (const l of lines) take(orderStockReference(l.orderId), l.qty);
  const live = [...bills.values()].filter((b) => b.qty !== 0);
  const came = round3(live.reduce((t, b) => t + b.qty, 0));
  const costs = live.map((b) => b.cost);
  const prices = lines.map((l) => l.unitPrice);
  const plain =
    lines.every(needsLivePack) &&
    [...open.values()].every((q) => q === 0) &&
    live.every((b) => b.qty > 0) &&
    oneUnit(costs) &&
    oneUnit(prices) &&
    round3(came - went) === stock;
  return plain ? { came, went, costs, prices } : null;
}

/** The count the two answers give. */
export const plainCount = (p: PlainStock, n: number, received: PackUnit, sold: PackUnit) =>
  round3(p.came * (received === "box" ? n : 1) - p.went * (sold === "box" ? n : 1));

/** The unit every figure fits against the price of a box, within [low, high] of it; null when both or neither do. */
function fits(
  xs: number[],
  n: number,
  boxPrice: number,
  [low, high]: readonly [number, number],
): PackUnit | null {
  if (xs.length === 0 || boxPrice <= 0) return null;
  const { min, max } = spread(xs);
  const piece = max * n <= high * boxPrice;
  return piece === min >= low * boxPrice ? null : piece ? "piece" : "box";
}

/** The two questions, filled in where the prices prove them, and the figures each pair of answers saves. */
export function plainAsk(
  p: PlainStock,
  i: {
    n: number;
    boxPrice: number;
    priceTyped: boolean;
    stock: number;
    cost: number;
    seesCost: boolean;
  },
): PackAsk | undefined {
  const units: PackUnit[] = ["piece", "box"];
  // Without the right to see cost nothing read from a cost is filled in: trying prices would tell the cost.
  const received = i.seesCost ? fits(p.costs, i.n, i.boxPrice, [0.25, 1.25]) : null;
  const sold = fits(p.prices, i.n, i.boxPrice, [0.75, 1.5]);
  // Else the price itself may be for one piece.
  const proven = i.priceTyped || received === "piece" || sold === "piece";
  const each = (xs: number[]) => (new Set(xs).size === 1 ? { each: xs[0] } : {});
  const rows = [
    {
      side: "received" as const,
      qty: p.came,
      ...(i.seesCost ? each(p.costs) : {}),
      suggested: proven ? received : null,
    },
    { side: "sold" as const, qty: p.went, ...each(p.prices), suggested: proven ? sold : null },
  ].filter((r) => r.qty !== 0);
  // Nothing came in: a cost still held was typed by hand, so today's question, which asks about it.
  if (p.came === 0) return undefined;
  // A side with nothing is not asked: the one answer stands for both.
  const pairs = units.flatMap((r) => units.map((s) => [r, s] as const));
  const outcomes = pairs
    .filter(([r, s]) => rows.length === 2 || r === s)
    .map(([r, s]) => ({
      received: r,
      sold: s,
      stock: plainCount(p, i.n, r, s),
      ...(i.seesCost && i.cost > 0 ? { average: r === "box" ? round4(i.cost / i.n) : i.cost } : {}),
    }));
  return { rows, boxPrice: i.boxPrice, stock: i.stock, outcomes };
}
