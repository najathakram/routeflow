import { TIER_FIELDS, formatReceiptMoney, isPackUnitWord, pluralize } from "@routeflow/pricing";
import { pricedPerLabel, roundMoney, type TierField } from "@routeflow/pricing";

export type Pack = { unit?: string | null; unitsPerBox?: unknown };
export const boxSizeOf = (p: Pack) => Math.max(Number(p.unitsPerBox ?? 1), 1);

/** What one price pays for. Null: a pack word with no size, whose price was per pack all along. */
function countsFor(p: Pack) {
  const size = boxSizeOf(p);
  if (size === 1 && isPackUnitWord(p.unit)) return null;
  const unit = p.unit?.toLowerCase();
  const label = pricedPerLabel({ unit, unitsPerBox: Math.max(size, 2), price: 1 });
  const word = size > 1 ? label.word : label.perPiece!.word;
  return { size, word, one: size > 1 ? `a ${word} of ${size}` : `one ${word}` };
}

/** W-3404: a new box size changes what a price pays for, never the price. The words, and the prices that keep a piece's. */
export function packPriceOffer(was: Pack, now: Pack & { [k in TierField]?: string | null }) {
  const [before, after] = [countsFor(was), countsFor(now)];
  if (!before || !after || before.size === after.size) return null;
  const set = TIER_FIELDS.filter((f) => Number(now[f]) > 0);
  const scaled = (f: TierField) => roundMoney((Number(now[f]) * after.size) / before.size);
  if (set[0] !== "pricePerUnit" || set.some((f) => scaled(f) === 0)) return null;
  const old = formatReceiptMoney(now.pricePerUnit);
  const next = formatReceiptMoney(scaled("pricePerUnit"));
  const many =
    pluralize(after.word) + (before.size > 1 && after.size > 1 ? ` of ${after.size}` : "");
  return {
    title: `${old} now counts for ${after.one}.`,
    text: `If ${old} is the price of ${before.one}, ${after.one} is ${next}.`,
    hasTiers: set.length > 1,
    button: `Use ${next} ${after.size > 1 ? `a ${after.word}` : `for ${after.one}`}`,
    done: `${after.one} is now ${next}.`,
    standing: `It is on a standing order, and that quantity now counts ${many} too. Change the quantity before the price.`,
    from: Object.fromEntries(set.map((f) => [f, String(now[f])])),
    to: Object.fromEntries(set.map((f) => [f, scaled(f).toFixed(2)])),
  };
}
