import { computeLineSubtotal, roundMoney } from "@routeflow/pricing";
import { planPromos, priceReplacedLine } from "./buyer-replace-keep";

/**
 * W-2973: 20,000 random orders with one product on one to three lines, saved by the customer. A save is never dearer than a
 * fresh sale at today's prices, and a list nobody touched is never dearer than it was.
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

function total(lines: any[], items: any[], pricePerUnit: number, promos: any[], fresh: boolean) {
  const product = { id: "p", category: null, pricePerUnit, unitsPerBox: 12 };
  const held = new Map<string, any>(lines.map((l) => [l.id, l]));
  const products = new Map([["p", product]]);
  const groups = planPromos(items, held, lines, products, new Set(["p"]), true);
  return roundMoney(
    items.reduce((sum, item) => {
      const denomination = { boxes: item.qty / 12, pieces: 0, unitsPerBox: 12 };
      const { priced } = priceReplacedLine({
        product,
        item,
        held,
        denomination,
        isBuyerEdit: true,
        groups: fresh ? new Map(groups) : groups, // the plain map: every line as a fresh sale
        tier: 1,
        buyerPromos: promos,
        stickyPrice: null,
        qtyPieces: item.qty,
        qtyUnits: denomination.boxes,
      });
      return sum + computeLineSubtotal({ ...priced, qty: item.qty, ...denomination });
    }, 0),
  );
}

it("never dearer than today's fresh price, nor than stored when nobody touched it", () => {
  const bad: unknown[] = [];
  let orders = 0;
  let cheaper = 0;
  for (let i = 0; i < 20_000; i++) {
    const kind = pick(["plain", "plain", "free", "percent", "break", "typed"]);
    const lines = Array.from({ length: pick([1, 2, 2, 3]) }, (_, k) => {
      const boxes = 1 + Math.floor(rnd() * 6);
      const base = {
        id: `l${k}`,
        productId: "p",
        status: "PENDING",
        createdAt: new Date(0),
        qty: boxes * 12,
        boxes,
        pieces: 0,
        unitsPerBox: 12,
        unitPrice: pick([11, 12, 13]),
        priceType: "STANDARD",
        originalPrice: null,
        promoFreeUnits: 0,
      };
      if (kind === "free")
        return { ...base, ...PROMO, unitPrice: 12, promoFreeUnits: Math.floor(boxes / 3) };
      if (kind === "percent") return { ...base, ...PROMO, unitPrice: 9, originalPrice: 12 };
      if (kind === "break")
        return { ...base, ...PROMO, unitPrice: pick([9, 10.8]), originalPrice: 12 };
      return kind === "typed" && k === 0
        ? { ...base, unitPrice: 10, originalPrice: 12, priceType: "DISCOUNTED", overriddenBy: "s" }
        : base;
    });
    const [list, promos, touched] = [pick([8, 10, 12, 12, 15]), pick(DEALS), rnd() < 0.7];
    const items = lines
      .map((l) => ({
        productId: "p",
        sourceLineId: l.id,
        qty: touched ? 12 * Math.floor(rnd() * 8) : l.qty,
      }))
      .filter((x) => x.qty > 0);
    if (!items.length) continue;
    orders++;
    const was = lines.reduce((sum, l) => sum + (l.boxes - l.promoFreeUnits) * l.unitPrice, 0);
    const today = total(lines, items, list, promos, true);
    const got = total(lines, items, list, promos, false);
    if (got < today) cheaper++;
    if (got > today || (!touched && got > roundMoney(was)))
      bad.push({ list, promos, lines, items, was, today, got });
  }
  expect(bad).toEqual([]);
  expect([orders > 19_000, cheaper > 1_000]).toEqual([true, true]); // it did try something
});
