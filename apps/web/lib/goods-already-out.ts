import { goodsUsedAgain, toPieces, unitWords, type StockLineUnits } from "@routeflow/pricing";
import type { OrderGoodsOut } from "@routeflow/types";

/** A line as the page opened on it. */
export type StoredLine = StockLineUnits & {
  id: string;
  productId?: string | null;
  qty: unknown;
  status?: string;
  product?: { unitsPerBox?: number | null };
};
/** A line on the screen now, in pieces; `pieces` undefined = its count is as it was opened. */
export type EditedLine = {
  key: string;
  id: string;
  productId?: string;
  name: string;
  pieces?: number;
};

export const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * W-3158: a raise first uses goods that already left for a delivered order. One note per product where that happens, on its
 * last raised line, by the save's own sum. `left`: what the save takes off the shelf; `net`: the raise less every cut.
 */
export function goodsOutNotes(
  goods: OrderGoodsOut[],
  stored: readonly StoredLine[],
  lines: readonly EditedLine[],
) {
  return goods.flatMap((g) => {
    const was = new Map(
      stored
        .filter((s) => s.productId === g.productId && s.status !== "CANCELLED")
        .map((s) => [s.id, toPieces(s, s.qty, s.product?.unitsPerBox)]),
    );
    const now = lines.filter((l) => l.productId === g.productId);
    const more = (l: EditedLine) => (l.pieces === undefined ? 0 : l.pieces - (was.get(l.id) ?? 0));
    const raise = round3(now.reduce((n, l) => n + Math.max(0, more(l)), 0));
    const gone = [...was].filter(([id]) => !now.some((l) => l.id === id));
    const cut =
      gone.reduce((n, [, from]) => n + from, 0) - now.reduce((n, l) => n + Math.min(0, more(l)), 0);
    const net = round3(raise - cut);
    const need = round3(raise - Math.min(cut, g.back));
    const used = goodsUsedAgain(need, g.asked + net, g.out, g.kept);
    const last = now.filter((l) => more(l) > 0).pop();
    const left = round3(need - used);
    return last && used > 0 ? [{ ...g, ...last, raise, net, used, left }] : [];
  });
}
export type GoodsOutNote = ReturnType<typeof goodsOutNotes>[number];

/** `stock` is absent for a person who may not read it. */
export function goodsOutWords(n: GoodsOutNote, stock: number | undefined, mayCount: boolean) {
  const out = n.packed ? `${n.out} ${unitWords().baseFor(n.out)}` : n.out;
  const all = n.used === n.raise;
  const these = all ? `these ${n.used}` : `${n.used} of these ${n.raise}`;
  const left = `Stock ${n.left ? "goes to" : "stays at"} ${round3((stock ?? 0) - n.left)}. `;
  const more = all ? `these are ${n.used} more` : `all ${n.raise} are more`;
  return `${out} already left your stock for this order, and ${these} count as part of them. ${stock === undefined ? "" : left}If ${more}, ${mayCount ? "" : "ask an admin to "}lower the stock count by ${n.used} after you save.`;
}
