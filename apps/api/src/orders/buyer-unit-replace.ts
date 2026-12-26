/**
 * W-2968: a buyer's full list (qty in PIECES, lines named by `orderItemId`) on an order with a Case line. The Case
 * entries are taken out before the pack machinery: an unchanged one keeps its row, a new count goes through
 * `updateUnitLine` with its loose pieces, a missing one is removed by the replace's delete.
 */
import type { LineSplit } from "@routeflow/pricing";
import { resolveLineUnits } from "../products/line-units";
import {
  assertNoUnitAwareLines,
  isUnitAwareLine,
  planBuyerUnitReplace,
  type UnitReplaceEntry as Entry,
  type UnitReplaceLine as Line,
  type UnitReplacePlan as Plan,
} from "./unit-aware-guard";
import type { UnitEditContext } from "./unit-line-edit";

/**
 * The plan again, on the LOCKED lines. A Case line the office removed meanwhile gets today's 409; one it only changed
 * takes the buyer's count, as a plain line does. A line added since the first read (`seen`) is kept: the buyer never
 * saw it, so never removed it. `dto` is only read: a retried transaction starts again from the list as sent.
 */
export function takeBuyerUnitLines<T extends Entry>(
  seen: ReadonlyArray<Line>,
  held: ReadonlyArray<Line>,
  dto: { items: T[]; namesLines?: boolean; replaceAll?: boolean },
): Plan<T> | null {
  const before = seen.filter(isUnitAwareLine);
  const read = new Set(seen.map((l) => l.id));
  const unseen = held.filter((l) => !read.has(l.id));
  if (!before.length && !unseen.some(isUnitAwareLine)) return null;
  // an order the buyer read with no Case line: their list goes on as it is, whatever its shape
  const plan: Plan<T> | null = before.length
    ? planBuyerUnitReplace(
        held.filter((l) => read.has(l.id)),
        dto,
      )
    : { rest: dto.items, unitIds: new Set(), keptIds: [], changed: [] };
  const gone = before.some((b) => !held.some((h) => h.id === b.id && isUnitAwareLine(h)));
  if (!plan || gone) assertNoUnitAwareLines(before, "edited");
  for (const l of unseen) plan!.keptIds.push(l.id);
  // copies: the pairing writes on the entries it is given
  return { ...plan!, rest: plan!.rest.map((i) => ({ ...i })) };
}

/**
 * Each changed count as arguments for the writer the per-line diff uses (today's Case price rule). The caller is
 * `updateOrderItems` itself, so the line writer keeps its one guarded caller.
 */
export function buyerUnitWrites(unit: UnitEditContext, plan: Plan<unknown>) {
  return plan.changed.map(({ line, count, loose, factor }) => {
    const product = unit.products.get(line.productId!)!;
    const sent = { id: line.id, unitLabel: line.unitLabel, qty: count };
    const resolved = resolveLineUnits(product, unit.ladders.get(product.id) ?? [], sent, line);
    const split: LineSplit | undefined = loose
      ? { qty: count * factor + loose, boxes: count, pieces: loose }
      : undefined;
    const item = split ? { ...sent, qty: undefined } : sent;
    return [line.id, product, resolved, item, false, line.qty, split] as const;
  });
}
