import type { MovedPrice } from "@routeflow/types";
import { fmt as money } from "./formatting";

export const priceDiffers = (a: number, b: number) => Math.abs(a - b) >= 0.005;

/** W-3621: this customer's price for a line that still has its earlier one; undefined = nothing to offer. */
export const offerOf = (m: MovedPrice, now: number, before: number) =>
  !m.left && !priceDiffers(now, before) && m.price != null && priceDiffers(m.price, before)
    ? m.price
    : undefined;

const count = (n: number, one = "", many = "") =>
  n === 1 ? `1 price${one}` : `${n} prices${many}`;

type Named = Pick<MovedPrice, "price" | "back" | "unread"> & { name: string };
const list = (lines: Named[]) => lines.map((l) => `${l.name} ${money(l.price!)}`).join(", ");
/** Why a line kept its price: the customer's own, the one it had there before, or that none is known. */
const reason = (l: Named, who: string) =>
  l.price != null
    ? l.back
      ? `it was ${money(l.price)} when this invoice was last with ${who}`
      : `${who}'s price is ${money(l.price)}`
    : l.unread
      ? `${who}'s price couldn't be read just now`
      : `no price found for ${who}`;

/** Every word about prices after a customer change, for each page that shows them. */
export const movedWords = {
  differ: (n: number, who: string) => `${count(n, " is", " are")} different for ${who}.`,
  ifUpdated: (n: number, from: number, to: number) =>
    ` If you update ${n === 1 ? "it" : "them"}, the total goes from ${money(from)} to ${money(to)}.`,
  updateAll: (n: number) => (n === 1 ? "Update the price" : `Update all ${n} prices`),
  updated: (n: number, from: number, to: number) =>
    `${count(n)} updated. The total was ${money(from)} and is now ${money(to)}. Not saved yet.`,
  noRecord: " Save keeps the new prices. The earlier ones aren't kept.",
  updatedBefore: (n: number, who: string) => `${count(n, " was", " were")} updated for ${who}.`,
  own: (price: number, who: string) => `${who}'s price is ${money(price)}.`,
  use: (price: number) => `Use ${money(price)}`,
  then: (price: number, who: string) =>
    `It was ${money(price)} when this invoice was last with ${who}.`,
  putBack: (price: number) => `Put back ${money(price)}`,
  /** A button's full name for a screen reader: many lines have one. */
  useFor: (action: string, name: string) => `${action} for ${name}`,
  undoFor: (name: string, before: number) => `Undo ${name}: back to ${money(before)}`,
  was: (before: number) => `Was ${money(before)}.`,
  isBack: "The earlier price is back.",
  areBack: "The earlier prices are back.",
  hover: (before: number, now: number, who: string) =>
    `Changed from ${money(before)} to ${money(now)} for ${who}.`,
  /** Lines with their prices: today's, and the ones they had when the invoice was last here. */
  named: (lines: Named[], who: string) => {
    const [today, then] = [lines.filter((l) => !l.back), lines.filter((l) => l.back)];
    return [
      today.length && `${who}'s prices: ${list(today)}.`,
      then.length && `When this invoice was last with ${who}: ${list(then)}.`,
    ]
      .filter(Boolean)
      .join(" ");
  },
  /** Instead of naming every line. */
  unread: (who: string) => `${who}'s prices couldn't be read just now.`,
  /** Lines without a button. */
  leftOut: (lines: Named[], who: string) =>
    `Not changed: ${lines.map((l) => `${l.name} (${reason(l, who)})`).join(", ")}.`,
};
