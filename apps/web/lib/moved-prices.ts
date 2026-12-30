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

type Priced = { name: string; price: number };
const named = (lines: Priced[], who: string) =>
  `${who}'s prices: ${lines.map((l) => `${l.name} ${money(l.price)}`).join(", ")}.`;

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
  named,
  /** Lines without a button: this customer's price, or that there is none. */
  leftOut: (known: Priced[], none: Priced[], who: string) =>
    [
      known.length && named(known, who),
      none.length && `No price found for ${who}: ${none.map((l) => l.name).join(", ")}.`,
    ]
      .filter(Boolean)
      .join(" "),
};
