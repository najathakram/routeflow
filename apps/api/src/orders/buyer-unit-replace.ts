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

/** The plan again, on the LOCKED lines. A Case line the office touched meanwhile gets today's 409. */
export function takeBuyerUnitLines<T extends Entry>(
  seen: ReadonlyArray<Line>,
  held: ReadonlyArray<Line>,
  dto: { items: T[]; namesLines?: boolean; replaceAll?: boolean },
): Plan<T> | null {
  const before = seen.filter(isUnitAwareLine);
  if (!before.length && !held.some(isUnitAwareLine)) return null;
  const plan = planBuyerUnitReplace(held, dto);
  const gone = before.some((b) => !held.some((h) => h.id === b.id && isUnitAwareLine(h)));
  if (!plan || gone) assertNoUnitAwareLines(before.length ? before : held, "edited");
  dto.items = plan!.rest;
  return plan;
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
