import { MovementType, Prisma } from "@prisma/client";
import type { AuditRef } from "@routeflow/types";
import type { PackIntroRow } from "../products/pack-intro-undo";
import { BILL_VOID_SHORTFALL_NOTE, billReversalTargetId, poReversalOf } from "./bill-revert";
import { costDecimal } from "./costing";
import { foldLedger, isReplayCorrection, type FoldRow } from "./fold-ledger";

/** On the receipt of a line whose case size was changed after a put-back: its cost is read as it stands. */
export const COST_AS_TYPED_NOTE = "Cost as typed on the bill";

export type StoryRow = FoldRow &
  Pick<Prisma.StockMovementGetPayload<object>, "id" | "notes" | "reasonNote" | "createdAt"> & {
    /** When this number became another bill's: a deleted bill's number is given out again. */
    billsFrom?: readonly Date[];
  };
type Answer = { at: number; size: number; pack: number; cost: number; row?: StoryRow };
type Find<A> = { findMany(args: A): Promise<unknown[]> };
/** The rows with `billsFrom`, for bills that were taken back: no other row is ever matched. */
export async function withBillDates(
  db: {
    vendorBill: Find<Prisma.VendorBillFindManyArgs>;
    auditLog: Find<Prisma.AuditLogFindManyArgs>;
  },
  rows: readonly StoryRow[],
): Promise<readonly StoryRow[]> {
  const back = rows.filter((m) => billReversalTargetId(m.notes)).map((m) => m.reference ?? "");
  if (!back.length) return rows;
  const from = new Map(back.map((no) => [no, [] as Date[]]));
  const bills = (await db.vendorBill.findMany({
    where: { billNumber: { in: [...from.keys()] } },
    select: { billNumber: true, createdAt: true },
  })) as { billNumber: string; createdAt: Date }[];
  for (const b of bills) from.get(b.billNumber)!.push(b.createdAt);
  // Rows without a bill, or older than it, are a deleted bill's, or several: each deletion is on record.
  const lost = [...from].filter(([no, [made]]) =>
    rows.some((m) => m.reference === no && !(m.createdAt >= made)),
  );
  const refs = (no: string) => ({ path: ["refs", "0", "label"], equals: no });
  const gone = lost.length
    ? await db.auditLog.findMany({
        where: {
          entityType: { in: ["VendorBill", "tenant"] },
          OR: [
            { action: "tenant.financial-data-cleared" }, // every bill
            ...lost.map(([no]) => ({ action: "supplier-bill.deleted", meta: refs(no) })),
          ],
        },
        select: { createdAt: true, meta: true },
      })
    : [];
  for (const { createdAt, meta } of gone as { createdAt: Date; meta: { refs: AuditRef[] } }[])
    for (const [no, dates] of from) if ((meta.refs[0]?.label ?? no) === no) dates.push(createdAt);
  return rows.map((m) => ({ ...m, billsFrom: from.get(m.reference ?? "") }));
}

/** `away`: when these goods were off stock: until they came, and while their bill was in draft. `next`: as it came back. */
type Told = StoryRow & { quantity: Prisma.Decimal; away: number[][]; gone: number; next?: Told[] };
/** `was`: what a piece counted as, in its own day's terms, `factor` times what its row says. */
type Receipt = {
  pieces: Prisma.Decimal;
  was: Prisma.Decimal;
  factor: number;
  row: StoryRow;
  told: Told[];
  /** Its price was changed on a draft whose goods had counted at another unit than the line's. */
  changed: boolean;
  /** What a piece of it counts as today, unless a typed cost holds. */
  piece: Prisma.Decimal;
};

const { PURCHASE, ADJUSTMENT, COST_BASIS, LANDED_COST } = MovementType;
const dec = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n);
const at = (m: StoryRow) => m.createdAt.getTime();
const average = (rows: FoldRow[]) => foldLedger(rows, { isStandard: false, averageCost: null }).avg;
const same = (a: Prisma.Decimal | null | undefined, cost: FoldRow["unitCost"]) =>
  a != null && Prisma.Decimal.abs(a.sub(cost ?? -1)).lte(0.0002);
const typedAs = (a: Prisma.Decimal | null, cost: FoldRow["unitCost"]) =>
  same(a, cost) || !!a?.toDecimalPlaces(2).eq(cost ?? -1);
const isClosing = (m: StoryRow) =>
  m.notes === `${BILL_VOID_SHORTFALL_NOTE}${m.reference}: in today's pieces`;
const sameBill = (x: StoryRow, y: StoryRow) => x.reference === y.reference && x.notes === y.notes;
const isCosted = (m: StoryRow) =>
  (m.type === PURCHASE || m.type === ADJUSTMENT) && m.unitCost != null && Number(m.quantity) > 0;
const isReceipt = (m: StoryRow) => m.type === PURCHASE && isCosted(m);
/** The receipt this row takes back. */
const takenBack = (m: StoryRow) =>
  (m.type === PURCHASE && billReversalTargetId(m.notes)) || poReversalOf(m);

/**
 * W-3458: the average a product's own receipts give, read in date order and in today's pieces, as if the box size had been
 * known from the first day. `rows` in accounting order. What this reading can't explain is read as before, never refused.
 * `check` is for the list of costs that change: "set" for a Set cost read as the unit put right, and a piece's cost for
 * each price that was changed on a bill back in draft.
 */
export function foldStory(
  rows: readonly StoryRow[],
  intros: readonly PackIntroRow[],
  opts: Parameters<typeof foldLedger>[1],
) {
  const today = { ...foldLedger(rows, opts), check: [] as string[] };
  if (opts.isStandard || !intros.every((i) => Number.isInteger(i.to) && Number(i.to) > 1))
    return today;
  const read = (fix: boolean) => {
    const { story, check } = tellStory(rows, intros, fix);
    return { ...foldLedger(story, opts), check };
  };
  // A Set cost that is exactly what the other cost answer gives put the unit right, or is a new price. Where today's
  // figure fits the new price, it stays.
  const price = read(false);
  const told = same(price.avg, today.avg) ? price : read(true);
  return told.stock.eq(today.stock) && told.unplaceableAtStock == null ? told : today;
}

function tellStory(all: readonly StoryRow[], intros: readonly PackIntroRow[], fix: boolean) {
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

  let check: string[] = []; // of the last `tell`
  const typed = new Set<StoryRow>(); // restated costs the rows don't explain: they count as typed
  const tell = (known: StoryRow[], given: Answer[]): Told[] => {
    const since = (t: number, k: "pack" | "cost") =>
      given.reduce((f, a) => (a.at > t ? f * a[k] : f), 1);
    const receipts = new Map<string, Receipt>();
    const back: { of: Receipt; t: Told; quantity: Prisma.Decimal; at: number }[] = [];
    // How often the row's bill was taken back before it, and the lines of its product that came with it.
    const stay = (m: StoryRow) =>
      known.filter((x) => x.reference === m.reference && at(x) < at(m) && takenBack(x)).length;
    const withIt = (m: StoryRow) =>
      known.filter((x) => isReceipt(x) && sameBill(x, m) && stay(x) === stay(m));
    const out: Told[] = [];
    let stock = dec(0);
    for (const m of known) {
      if (restated.has(m) && !typed.has(m)) continue;
      const undone = receipts.get(takenBack(m) || "");
      if (undone && !undone.told[0].gone && dec(undone.row.quantity).add(m.quantity).isZero()) {
        for (const t of undone.told) {
          t.gone = at(m);
          stock = stock.sub(t.quantity);
          back.push({ of: undone, t, quantity: t.quantity, at: at(m) });
        }
        continue;
      }
      const cost = since(at(m), "cost");
      const quantity = dec(m.quantity).mul(since(at(m), "pack"));
      const scaled = (n: FoldRow["unitCost"]) => (n == null ? null : dec(n).div(cost));
      const unitCost = scaled(m.unitCost);
      const row: Told = { ...m, quantity, away: [[0, at(m)]], gone: 0, unitCost };
      const told: Told[] = [];
      if (isReceipt(m)) {
        // Goods that come back are the goods that left, and their cost counts in the terms it was first answered in.
        const nth = (t: number) => m.billsFrom?.filter((d) => +d <= t).length; // which bill of this number
        const came = back.filter((g) => sameBill(g.of.row, m) && nth(g.at) === nth(at(m)));
        came.sort((x, y) => stay(y.of.row) - stay(x.of.row)); // what left last comes back first
        const went = [...new Set(came.map((g) => g.of))];
        const olds = went
          .filter((of) => stay(of.row) === stay(went[0].row))
          .map((of) => {
            const k = since(at(of.row), "cost") / cost;
            const pack = since(at(of.row), "pack") / since(at(m), "pack");
            return { ...of, was: of.was.div(k), factor: (of.factor * pack) / k };
          });
        // A price left as the bill last went out counts as it did then; a changed one at the bill's own money. More lines
        // at this price than left at it: another line has it now, and the one with the old quantity is the old one.
        const pieces = (x: StoryRow) => dec(x.quantity).mul(since(at(x), "pack"));
        const sum = (of: Prisma.Decimal[]) => of.reduce((n, x) => n.add(x), dec(0));
        const last = olds.filter((o) => costDecimal(o.was.div(o.factor)).eq(m.unitCost!));
        const now = last.length ? withIt(m).filter((x) => dec(x.unitCost!).eq(m.unitCost!)) : [];
        const alike = last.filter((o) => o.pieces.eq(quantity));
        const equal = now.filter((x) => pieces(x).eq(quantity));
        const place = (x: StoryRow) => withIt(x).indexOf(x);
        const there = alike.map((o) => place(o.row));
        const here = equal.map(place);
        const old =
          alike[there.indexOf(place(m))] ||
          alike.filter((_, i) => !here.includes(there[i]))[
            equal.filter((_, i) => !there.includes(here[i])).indexOf(m)
          ] ||
          (now.length <= last.length || sum(now.map(pieces)).lte(sum(last.map((o) => o.pieces)))
            ? last[0]
            : undefined);
        const stated = m.reasonNote === COST_AS_TYPED_NOTE;
        const { was, factor, changed } = (!stated && old) || {
          was: dec(m.unitCost!),
          factor: 1,
          changed: !stated && olds.some((o) => o.factor !== 1 || o.changed),
        };
        const piece = was.div(cost);
        row.unitCost = piece;
        for (const g of typed.size === 0 || stock.lte(0) ? came : []) {
          const taken = Prisma.Decimal.min(row.quantity, g.quantity);
          g.quantity = g.quantity.sub(taken);
          row.quantity = row.quantity.sub(taken);
          if (taken.eq(0)) continue;
          told.push({ ...row, quantity: taken, away: [...g.t.away, [g.at, at(m)]] });
        }
        for (const g of came) g.t.next ??= [];
        came[0]?.t.next!.push(...told, ...(row.quantity.gt(0) ? [row] : []));
        receipts.set(m.id, { was, factor, changed, piece, pieces: quantity, row: m, told });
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
    const inAndOut = (m: Told) => [m, { ...m, quantity: m.quantity.neg() }];
    const kept = out.flatMap((m, i) => (!m.gone ? [m] : first < 0 || i < first ? inAndOut(m) : []));
    // Pieces that came without a cost while nothing else gives one keep the average of their day, with a bill that came
    // back since as it was last corrected.
    const last = (x: Told): Told[] => x.next?.flatMap(last) ?? [x];
    const early = !back.length ? [] : first < 0 ? out : out.slice(0, first);
    const counted = new Map<Told, Told>();
    early.forEach((m, i) => {
      if (m.gone || m.unitCost != null || m.quantity.lte(0)) return;
      let known = false; // that day, a cost that still stood came before
      const then = early.slice(0, i).flatMap((x) => {
        if (at(x) >= at(m) || x.next?.some((y) => at(y) < at(m))) return [];
        const now = last(x).map((y) => ({ ...x, quantity: y.quantity, unitCost: y.unitCost }));
        if (x.gone && x.gone < at(m)) return now.flatMap(inAndOut);
        known ||= isCosted(x);
        return known ? now : [counted.get(x) ?? x];
      });
      const avg = average(then);
      if (avg) counted.set(m, { ...m, type: ADJUSTMENT, unitCost: avg, avgCostAfter: avg });
    });
    // Goods a cost was typed on keep it when their bill comes back with a later date. Goods first recorded after a typed
    // cost and dated before it go on top of it.
    const sets = kept.filter((s) => s.type === COST_BASIS);
    const away = (s: Told, m: Told) => m.away.some(([from, to]) => at(s) > from && at(s) < to);
    const after = (m: Told) => sets.filter((s) => away(s, m) && byPlace(s, m) > 0).pop();
    const late = new Map<Told, Told[]>(sets.map((s) => [s, []]));
    for (const m of kept)
      if (!m.gone && isReceipt(m)) {
        const held = sets.filter((s) => !away(s, m) && byPlace(s, after(m) ?? m) < 0).pop();
        m.unitCost = held?.unitCost ?? m.unitCost;
      }
    check = [...receipts.values()].flatMap(({ changed, piece, told: [t] }) =>
      changed && !t.gone && t.unitCost === piece ? [costDecimal(piece).toString()] : [],
    );
    const rest = kept.filter((m) => {
      if (m.gone || !(m.type === LANDED_COST ? Number(m.costValue) > 0 : isCosted(m))) return true;
      const set = after(m);
      return !(set && late.get(set)!.push(m));
    });
    return rest.flatMap((m) => [counted.get(m) ?? m, ...(late.get(m) ?? [])]);
  };

  // Oldest first. An answer whose cost the rows before it don't give stands on a cost typed without a row: it counts as
  // typed. One that only the other cost answer would have given corrects that answer, with `fix`.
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
    const now = average(tell(known, given));
    const last = given.pop() ?? answers[0];
    const other = last && { ...last, cost: last.cost === 1 ? last.size : 1 };
    if (!fix || !other || typed.size > 0 || typedAs(now, m.unitCost)) continue;
    const avg = average(tell(known, [...given, other]));
    if (!avg?.gt(0) || !typedAs(avg, m.unitCost)) continue;
    fixes.add(m);
    last.cost = other.cost;
  }
  const story: FoldRow[] = tell(
    rows.filter((m) => !fixes.has(m)),
    answers,
  );
  return { story, check: [...check, ...[...fixes].map(() => "set")] };
}
