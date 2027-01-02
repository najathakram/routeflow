import { computeLineSubtotal, roundMoney } from "@routeflow/pricing";
import { planPromos, priceReplacedLine } from "./buyer-replace-keep";
import { rescaleBogoFreeUnits } from "./buyer-merge-pricing";

/**
 * W-2973: 20,000 random orders with one product on one to three lines (boxes, or packs without a split), saved by the
 * customer: counts up and down, raises split by the category tax, packs sent in boxes, new lines. A save is never dearer than
 * today's prices, a list nobody touched never dearer than it was, the free boxes are never more than what was earned or
 * today's number, and a second save moves nothing.
 */
let seed = 2973; // the same orders every run
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <X>(a: X[]) => a[Math.floor(rnd() * a.length)];
const deal = (type: string, value: number, minQty: number | null, id = type): any => ({
  id,
  type,
  value,
  minQty,
  scope: "ALL",
  category: null,
  productIds: [],
});
const TEN = deal("QTY_BREAK", 10, 48);
const FREE = deal("BUY_N_GET_M", 1, 2);
const DEALS = [
  [],
  [],
  [FREE],
  [deal("PERCENT", 25, null)],
  [deal("QTY_BREAK", 25, 48)],
  [TEN, deal("QTY_BREAK", 25, 96, "b2")],
  [TEN, FREE],
];
const PROMO = { priceType: "PROMO" };

const typed = (l: any) => l.priceType === "DISCOUNTED";
const unitsOf = (l: any) => Number(l.boxes ?? l.qty);
const sum = (lines: any[], of: (l: any) => number) => lines.reduce((n, l) => n + of(l), 0);
const free = (l: any) => l.promoFreeUnits ?? 0;
const cost = (lines: any[]) => roundMoney(sum(lines, (l) => l.subtotal));
const withSubtotal = (l: any) => ({
  ...l,
  subtotal: computeLineSubtotal({ ...l, freeUnits: free(l) }),
});

/** The lines as the save writes them; `fresh` = every line by today's rules, as a product on several lines was before. */
function save(lines: any[], items: any[], pricePerUnit: number, promos: any[], fresh = false) {
  const product = { id: "p", category: null, pricePerUnit, unitsPerBox: 12 };
  const held = new Map<string, any>(lines.map((l) => [l.id, l]));
  const groups = planPromos(items, held, lines, new Map([["p", product]]), new Set(["p"]), true);
  return items.map((item, i) => {
    const split = item.boxes != null || held.get(item.sourceLineId)?.boxes != null;
    const boxes = split ? item.qty / 12 : null;
    const pieces = split ? 0 : null;
    const { priced, stamp } = priceReplacedLine({
      product,
      item,
      held,
      denomination: { boxes, pieces, unitsPerBox: 12 },
      isBuyerEdit: true,
      groups: fresh ? new Map(groups) : groups,
      tier: 1,
      buyerPromos: promos,
      stickyPrice: null,
      qtyPieces: split ? item.qty : item.qty * 12,
      qtyUnits: boxes ?? item.qty,
    });
    const { freeUnits: promoFreeUnits, ...price } = priced;
    const of = { ...STORED, id: `n${i}`, qty: item.qty, boxes, pieces };
    return withSubtotal({
      ...of,
      unitsPerBox: split ? 12 : null,
      ...price,
      promoFreeUnits,
      ...stamp,
    });
  });
}
const STORED = {
  productId: "p",
  status: "PENDING",
  createdAt: new Date(0),
  unitPrice: 12,
  priceType: "STANDARD",
  originalPrice: null,
  promoFreeUnits: 0,
};
const sold = (id: string, n: number, split: boolean, over: object) =>
  withSubtotal({
    ...STORED,
    id,
    ...(split
      ? { qty: n * 12, boxes: n, pieces: 0, unitsPerBox: 12 }
      : { qty: n, boxes: null, pieces: null, unitsPerBox: null }),
    ...over,
  });
const again = (lines: any[]) =>
  lines.map((l) => ({ productId: "p", sourceLineId: l.id, qty: l.qty }));

/** The free boxes the stored lines earned, at the counts they have now: the plain lines together, a typed one alone. */
function earned(lines: any[], items: any[], now: any[], promos: any[]) {
  const count = (l: any) =>
    sum(now, (x) =>
      (items[now.indexOf(x)].sourceLineId ?? items[now.indexOf(x)].raisedFrom) === l.id
        ? unitsOf(x)
        : 0,
    );
  const of = (group: any[]) => {
    const [oldUnits, newUnits] = [sum(group, unitsOf), sum(group, count)];
    const storedFreeUnits = sum(group, free);
    if (oldUnits === newUnits) return storedFreeUnits;
    const product = { productId: "p", category: null, unitPrice: 12 };
    return rescaleBogoFreeUnits({ promos, ...product, storedFreeUnits, oldUnits, newUnits });
  };
  return of(lines.filter((l) => !typed(l))) + sum(lines.filter(typed), (l) => of([l]));
}

it("never dearer than today's answer or than an untouched order was, no free box twice, a second save moves nothing", () => {
  const bad: unknown[] = [];
  const tried = { orders: 0, cheaper: 0, split: 0, packs: 0, added: 0 };
  for (let i = 0; i < 20_000; i++) {
    const kind = pick(["plain", "free", "free", "percent", "break", "typed", "typedFree"]);
    const lines = Array.from({ length: pick([1, 2, 2, 3]) }, (_, k) => {
      const n = 1 + Math.floor(rnd() * 6);
      const split = rnd() < 0.8;
      if (kind.startsWith("typed") && k === 0) {
        const by = { priceType: "DISCOUNTED", overriddenBy: "s", originalPrice: 12 };
        return sold("l0", n, split, {
          ...by,
          unitPrice: 10,
          promoFreeUnits: n > 2 ? pick([0, 1]) : 0,
        });
      }
      if (kind === "free" || kind === "typedFree")
        return sold(`l${k}`, n, split, {
          ...PROMO,
          promoFreeUnits: Math.floor((n * pick([1, 2])) / 3),
        });
      if (kind === "percent")
        return sold(`l${k}`, n, split, { ...PROMO, unitPrice: 9, originalPrice: 12 });
      if (kind === "break")
        return sold(`l${k}`, n, split, { ...PROMO, unitPrice: pick([9, 10.8]), originalPrice: 12 });
      return sold(`l${k}`, n, split, { unitPrice: pick([11, 12, 13]) });
    });
    const [list, promos, touched] = [pick([8, 10, 12, 12, 15]), pick(DEALS), rnd() < 0.7];
    const items: any[] = lines.flatMap((l): any[] => {
      const entry = { productId: "p", sourceLineId: l.id };
      const boxed = l.boxes != null;
      const as = (n: number) => (boxed ? { qty: n * 12, boxes: n, pieces: 0 } : { qty: n });
      const to = touched ? Math.floor(rnd() * 8) : unitsOf(l);
      if (to > unitsOf(l) && rnd() < 0.3) {
        tried.split++;
        const half = { productId: "p", raisedFrom: l.id, ...as(to - unitsOf(l)) };
        return [{ ...entry, ...as(unitsOf(l)) }, half];
      }
      if (to && touched && !boxed && rnd() < 0.2) {
        tried.packs++;
        return [{ ...entry, qty: to * 12, boxes: to, pieces: 0 }];
      }
      return to ? [{ ...entry, ...as(to) }] : [];
    });
    if (touched && rnd() < 0.15) {
      tried.added++;
      items.push({ productId: "p", qty: 24, boxes: 2, pieces: 0 });
    }
    if (!items.length) continue;
    tried.orders++;
    const today = save(lines, items, list, promos, true);
    const got = save(lines, items, list, promos);
    if (cost(got) < cost(today)) tried.cheaper++;
    const own = items.map((x) => x.sourceLineId ?? x.raisedFrom);
    const added = sum(
      today.filter((_, k) => !own[k]),
      free,
    );
    const most = Math.max(sum(today, free), earned(lines, items, got, promos) + added);
    const second = save(got, again(got), list, promos);
    const wrong = [
      cost(got) > cost(today) && "dearer than today",
      !touched && cost(got) > cost(lines) && "untouched, dearer",
      sum(got, free) > most && "too many free boxes",
      cost(second) !== cost(got) && "the second save moved it",
    ].filter(Boolean);
    if (wrong.length) bad.push({ wrong, list, promos, lines, items, today, got, second });
  }
  expect(bad.slice(0, 2)).toEqual([]);
  expect(bad.length).toBe(0);
  // it did try something
  expect(Object.values(tried).every((n) => n > 500)).toBe(true);
});

it("a line sent in boxes that was sold in packs has no agreed answer: today's free boxes, once", () => {
  const deal = { ...PROMO, unitPrice: 12 };
  const lines = [sold("a", 3, false, { ...deal, promoFreeUnits: 2 }), sold("b", 3, true, deal)];
  const items = [
    { productId: "p", sourceLineId: "a", qty: 48, boxes: 4, pieces: 0 }, // the cart's way, one box more
    { productId: "p", sourceLineId: "b", qty: 36 },
  ];
  const got = save(lines, items, 12, [FREE]);
  expect([cost(got), sum(got, free)]).toEqual([60, 2]);
});
