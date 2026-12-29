import { MovementType, Prisma } from "@prisma/client";
import { nearestPieceCost } from "@routeflow/pricing";
import type { PackIntroRow } from "../products/pack-intro-undo";
import { BILL_VOID_SHORTFALL_NOTE, billReversalTargetId, poReversalOf } from "./bill-revert";
import { foldLedger, isReplayCorrection, type FoldRow } from "./fold-ledger";

/** On the receipt of a line whose case size was changed after a put-back: its cost is read as it stands. */
export const COST_AS_TYPED_NOTE = "Cost as typed on the bill";

export type StoryRow = FoldRow &
  Pick<Prisma.StockMovementGetPayload<object>, "id" | "notes" | "reasonNote" | "createdAt">;
type Answer = { at: number; size: number; pack: number; cost: number; row?: StoryRow };
/** `since`: when these goods were first recorded. */
type Told = StoryRow & { quantity: Prisma.Decimal; since: number; gone: boolean };
/** `was`: what a piece counted as, in its own day's terms, `factor` times what its row says. `olds`: what it replaced. */
type Receipt = {
  was: Prisma.Decimal;
  factor: number;
  row: StoryRow;
  told: Told[];
  olds: Receipt[];
};

const { PURCHASE, ADJUSTMENT, COST_BASIS, LANDED_COST } = MovementType;
const dec = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n);
const at = (m: StoryRow) => m.createdAt.getTime();
const average = (rows: FoldRow[]) => foldLedger(rows, { isStandard: false, averageCost: null }).avg;
const same = (a: Prisma.Decimal | null | undefined, cost: FoldRow["unitCost"]) =>
  a != null && Prisma.Decimal.abs(a.sub(cost ?? -1)).lte(0.0002);
const isClosing = (m: StoryRow) =>
  m.notes === `${BILL_VOID_SHORTFALL_NOTE}${m.reference}: in today's pieces`;
const sameBill = (x: StoryRow, y: StoryRow) => x.reference === y.reference && x.notes === y.notes;
const isCosted = (m: StoryRow) =>
  (m.type === PURCHASE || m.type === ADJUSTMENT) && m.unitCost != null && Number(m.quantity) > 0;

/**
 * W-3458: the average a product's own receipts give, read in date order and in today's pieces, as if the box size had been
 * known from the first day. `rows` in accounting order. What this reading can't explain is read as before, never refused.
 */
export function foldStory(
  rows: readonly StoryRow[],
  intros: readonly PackIntroRow[],
  opts: Parameters<typeof foldLedger>[1],
) {
  const today = foldLedger(rows, opts);
  if (opts.isStandard || !intros.every((i) => Number.isInteger(i.to) && Number(i.to) > 1))
    return today;
  const told = foldLedger(tellStory(rows, intros), opts);
  return told.stock.eq(today.stock) && told.unplaceableAtStock == null ? told : today;
}

function tellStory(all: readonly StoryRow[], intros: readonly PackIntroRow[]): FoldRow[] {
  const places = new Map(all.map((m, i) => [m.id, i]));
  const byPlace = (x: StoryRow, y: StoryRow) => places.get(x.id)! - places.get(y.id)!;
  const rows = all.filter((m) => !isReplayCorrection(m));
  rows.sort((x, y) => at(x) - at(y) || byPlace(x, y));

  // An answer's rows restate the average. They pair with its audit row: anyone can type the same words.
  const restated = new Set(rows.filter(isClosing));
  const answers = intros.map((i): Answer => {
    const size = Number(i.to);
    const [pack, cost] = [i.reading, i.costAnswer ?? i.reading].map((r) =>
      r === "box" ? size : 1,
    );
    const far = (m: StoryRow) => Math.abs(at(m) - i.at.getTime());
    const own = [
      ...(pack > 1 ? [ADJUSTMENT, COST_BASIS].map((t) => `${t}Units per box set to ${size}`) : []),
      ...(pack !== cost ? [`${COST_BASIS}Cost per box entered at pack of ${size}`] : []),
    ].flatMap((text) => {
      const like = rows.filter((m) => `${m.type}${m.reasonNote ?? m.notes}` === text);
      const near = like.filter((m) => far(m) < 60_000 && !restated.has(m));
      return near.sort((x, y) => far(x) - far(y)).slice(0, 1);
    });
    own.forEach((m) => restated.add(m));
    const row = own.filter((m) => m.type === COST_BASIS).pop();
    return { at: Math.min(i.at.getTime(), ...own.map(at)), size, pack, cost, row };
  });

  const typed = new Set<StoryRow>(); // restated costs the rows don't explain: they count as typed
  const tell = (known: StoryRow[], given: Answer[]): Told[] => {
    const since = (t: number, k: "pack" | "cost") =>
      given.reduce((f, a) => (a.at > t ? f * a[k] : f), 1);
    const receipts = new Map<string, Receipt>();
    const back: { of: Receipt; quantity: Prisma.Decimal; since: number }[] = [];
    const replaced = new Set<Receipt>();
    const out: Told[] = [];
    let stock = dec(0);
    for (const m of known) {
      if (restated.has(m) && !typed.has(m)) continue;
      const id = (m.type === PURCHASE && billReversalTargetId(m.notes)) || poReversalOf(m);
      const undone = receipts.get(id || "");
      if (undone && !undone.told[0].gone && dec(undone.row.quantity).add(m.quantity).isZero()) {
        undone.olds.forEach((r) => replaced.add(r));
        for (const t of undone.told) {
          t.gone = true;
          stock = stock.sub(t.quantity);
          back.push({ of: undone, quantity: t.quantity, since: t.since });
        }
        continue;
      }
      const cost = since(at(m), "cost");
      const quantity = dec(m.quantity).mul(since(at(m), "pack"));
      const scaled = (n: FoldRow["unitCost"]) => (n == null ? null : dec(n).div(cost));
      const row = { ...m, quantity, since: at(m), gone: false, unitCost: scaled(m.unitCost) };
      const told: Told[] = [];
      if (m.type === PURCHASE && isCosted(m)) {
        // Goods that come back are the goods that left, and their cost counts in the terms it was first answered in.
        const came = back.filter(({ of }) => sameBill(of.row, m));
        const last = came.map(({ of }) => of).filter((of) => !replaced.has(of));
        const olds = last.map((of) => {
          const k = since(at(of.row), "cost") / cost;
          const pack = since(at(of.row), "pack") / since(at(m), "pack");
          return { was: of.was.div(k).toNumber(), factor: (of.factor * pack) / k };
        });
        const read = nearestPieceCost(
          Number(m.unitCost),
          m.reasonNote === COST_AS_TYPED_NOTE ? [] : olds,
        );
        row.unitCost = dec(read.cost).div(cost);
        for (const g of typed.size === 0 || stock.lte(0) ? came : []) {
          const taken = Prisma.Decimal.min(row.quantity, g.quantity);
          g.quantity = g.quantity.sub(taken);
          row.quantity = row.quantity.sub(taken);
          if (taken.gt(0)) told.push({ ...row, quantity: taken, since: g.since });
        }
        const { factor } = read;
        receipts.set(m.id, { was: dec(read.cost), factor, row: m, told, olds: last });
      } else if (m.type === ADJUSTMENT && Number(m.unitCost ?? 1) === 0 && quantity.gt(0)) {
        // W-2014: a $0 row that left the average as the row before it had it knew no cost.
        const before = all[places.get(m.id)! - 1]?.avgCostAfter;
        if (before != null && dec(before).eq(m.avgCostAfter ?? -1)) row.unitCost = null;
        row.avgCostAfter = null;
      } else row.avgCostAfter = scaled(m.avgCostAfter ?? null);
      if (told.length === 0 || row.quantity.gt(0)) told.push(row);
      stock = stock.add(quantity);
      out.push(...told);
    }
    out.sort(byPlace);

    // A receipt taken back never happened. While nothing else gives a cost, its own is remembered, as `costing.ts` does.
    const first = out.findIndex((m) => !m.gone && (m.type === COST_BASIS || isCosted(m)));
    const kept = out.flatMap((m, i) =>
      !m.gone ? [m] : first < 0 || i < first ? [m, { ...m, quantity: m.quantity.neg() }] : [],
    );
    // Goods first recorded after a typed cost and dated before it go on top of it.
    const late = new Map<Told, Told[]>(
      kept.filter((m) => m.type === COST_BASIS).map((s) => [s, []]),
    );
    const rest = kept.filter((m) => {
      if (m.gone || !(m.type === LANDED_COST ? Number(m.costValue) > 0 : isCosted(m))) return true;
      const set = [...late.keys()].filter((s) => at(s) < m.since && byPlace(s, m) > 0).pop();
      return !(set && late.get(set)!.push(m));
    });
    return rest.flatMap((m) => [m, ...(late.get(m) ?? [])]);
  };

  // Oldest first. A cost a person typed that is what the other cost answer would have given corrects that answer (the last
  // one, or the first when it was typed before it): it's no new price. An answer whose cost the rows before it don't give stands on a cost typed without a row: it counts as typed.
  const fixes = new Set<StoryRow>();
  for (const m of rows) {
    if (m.type !== COST_BASIS || m.unitCost == null || isClosing(m)) continue;
    const own = answers.find((a) => a.row === m);
    if (restated.has(m) && !own) continue;
    const known = rows.filter((x) => at(x) < (own?.at ?? at(m)) && !fixes.has(x));
    const given = answers.filter((a) => a.at < at(m) && a !== own);
    if (own) {
      const before = average([...known].sort(byPlace))?.div(own.cost);
      const told = average(tell(known, [...given, own]));
      if (same(before, m.unitCost) || same(told, m.unitCost)) continue;
      for (const x of rows) if (x === m || (x.type === COST_BASIS && isClosing(x))) typed.add(x);
      continue;
    }
    const last = given.pop() ?? answers[0];
    if (last && typed.size === 0) {
      const other = { ...last, cost: last.cost === 1 ? last.size : 1 };
      const avg = average(tell(known, [...given, other]));
      const fits = same(avg, m.unitCost) || avg?.toDecimalPlaces(2).eq(m.unitCost);
      if (!avg?.gt(0) || !fits) continue;
      fixes.add(m);
      last.cost = other.cost;
    }
  }
  const story = rows.filter((m) => !fixes.has(m));
  return tell(story, answers);
}
