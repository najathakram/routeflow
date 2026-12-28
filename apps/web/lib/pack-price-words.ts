import { TIER_FIELDS, formatReceiptMoney, isPackUnitWord, roundMoney } from "@routeflow/pricing";
import type { ApiProduct } from "./api/products";
import { productTierLabel } from "./tier-one-label";

/** The one id of a message that carries these words: the next product save dismisses it. */
export const PACK_PRICE_WORDS = "pack-price-words";

type Pack = Pick<ApiProduct, "unit" | "unitsPerBox">;
const sizeOf = (p: Pack) => Math.max(Number(p.unitsPerBox ?? 1), 1);

/** W-3404: a new box size never changes a price. Says what the price is for now and what it needs to be, or null. */
export function packPriceWords(
  name: string,
  was: Pack,
  now: ApiProduct,
  tierLabels?: Record<string, string>,
): { id: string; description: string } | null {
  const [from, to] = [sizeOf(was), sizeOf(now)];
  // A pack word with no size was, and is, priced per pack.
  const perPack = (size: number, p: Pack) => size === 1 && isPackUnitWord(p.unit);
  if (from === to || perPack(from, was) || perPack(to, now)) return null;
  const row = now as unknown as Record<string, unknown>;
  const price = Number(now.pricePerUnit);
  const next = (v: unknown) => roundMoney((Number(v) * to) / from);
  const own = TIER_FIELDS.slice(1).filter((f) => Number(row[f]) > 0 && Number(row[f]) !== price);
  if (![price, ...own.map((f) => row[f])].every((v) => next(v) > 0)) return null;
  const each = (size: number) => {
    const one = roundMoney(price / size);
    return `${roundMoney(one * size) === price ? "" : "about "}${formatReceiptMoney(one)}`;
  };
  const word = isPackUnitWord(now.unit) ? now.unit.trim().toLowerCase() : "box";
  const pack = to > 1 && `a ${word} of ${to}`;
  const tiers = own
    .map((f) => `${productTierLabel(tierLabels, f.slice(-1))}: ${formatReceiptMoney(next(row[f]))}`)
    .join(", ");
  const said = [
    `${name}: the price didn't change, so ${formatReceiptMoney(price)} is now for ${pack ? `${pack} (${each(to)} a piece)` : "a quantity of 1"}.`,
    `To sell ${pack ? `${pack} at ${each(from)} a piece` : `one piece at ${each(from)}`}, the price needs to be ${formatReceiptMoney(next(price))}${tiers && ` (${tiers})`}.`,
    "Quantities on standing orders and recurring invoices, and customers' own prices, now count the same way: check them first.",
  ];
  return { id: PACK_PRICE_WORDS, description: said.join(" ") };
}
