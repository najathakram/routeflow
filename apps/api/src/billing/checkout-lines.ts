import { fromCents } from "@routeflow/pricing";
import type { CheckoutPickLine } from "@routeflow/types";
import type { checkoutAddonLineItem } from "./stripe-addon-items";

/** The add-on lines `SubscriptionMutationService.checkoutAddonLines` returns: the ONE add-on line builder. */
export interface CheckoutAddonLines {
  lineItems: ReturnType<typeof checkoutAddonLineItem>[];
  skus: string[];
  /** `names[i]` names `lineItems[i]`. */
  names?: string[];
}

/**
 * AUTOPAY-1 W2 fix round (R-664): the ONE list a checkout session bills: the plan line, then each add-on line from
 * `checkoutAddonLines`, in that order. The session's `line_items` are this; the confirms list {@link checkoutConfirmLines}.
 */
export function checkoutLineItems<P extends { unit_amount: number }>(
  planPriceData: P,
  addons: CheckoutAddonLines,
) {
  return [{ price_data: planPriceData, quantity: 1 }, ...addons.lineItems];
}

/** W-2917 P3: the month due today, as one line that does not recur: the whole month of every line above it. */
export function monthDueLine(items: ReturnType<typeof checkoutLineItems>, month: string) {
  return {
    price_data: {
      currency: "usd",
      unit_amount: items.reduce((sum, l) => sum + l.price_data.unit_amount * l.quantity, 0),
      product_data: { name: `${month} subscription` },
    },
    quantity: 1,
  };
}

/**
 * The confirm's lines for exactly {@link checkoutLineItems}: each line's name, quantity and month (unit × quantity, whole
 * cents through @routeflow/pricing), and the month's total. Exported for every confirm (plan pick, Pay now): a confirm
 * lists these, never its own reading of the add-on rows.
 */
export function checkoutConfirmLines(
  planName: string,
  planPriceData: { unit_amount: number },
  addons: CheckoutAddonLines,
): { lines: CheckoutPickLine[]; total: number } {
  const items = checkoutLineItems(planPriceData, addons);
  // a line the catalog gave no name (a reader that returns none) is named by its SKU, never dropped
  const names = [planName, ...addons.lineItems.map((_l, i) => addons.names?.[i] ?? addons.skus[i])];
  const cents = items.map((l) => l.price_data.unit_amount * l.quantity);
  return {
    lines: items.map((l, i) => ({
      name: names[i],
      quantity: l.quantity,
      monthly: fromCents(cents[i]),
    })),
    total: fromCents(cents.reduce((a, c) => a + c, 0)),
  };
}
