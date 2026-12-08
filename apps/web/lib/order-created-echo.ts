/**
 * Row 604 F17: the tab that created an order also receives the realtime `order.created` event for it. Recording the
 * order here lets the realtime handler skip its "New order placed" toast, so one order gives one toast.
 */
const mine = new Map<string, number>();
const mineIds = new Set<string>();
const REMEMBER_MS = 60_000;
/** How long the realtime toast waits, so a create response that lands after the event can still claim it. */
export const ECHO_GRACE_MS = 1500;

export function markOrderCreatedHere(orderNumber: string | null | undefined): void {
  if (orderNumber) mine.set(orderNumber, Date.now());
}

export function wasCreatedHere(
  orderNumber: string | null | undefined,
  orderId?: string | null,
): boolean {
  if (orderId && mineIds.has(orderId)) return true;
  if (!orderNumber) return false;
  const at = mine.get(orderNumber);
  if (at === undefined) return false;
  if (Date.now() - at > REMEMBER_MS) {
    mine.delete(orderNumber);
    return false;
  }
  return true;
}

/**
 * W-1870 PR-5 (V2, R-2679): the server emits "New order placed" BEFORE it builds the invoice, so a slow sale's own echo
 * can land while this tab still waits for the reply, and a timer cannot tell it from someone else's order. Instead of
 * tuning a timer: while a sale THIS tab rang is in flight, order echoes are held. The reply carries the invoice, whose
 * `orderId` is the echo's `orderId`: that echo is dropped, every other held echo is shown at once. A failed sale shows
 * them all. A hard cap shows them anyway, so nothing is ever lost, and an error toast is never held (only this path).
 */
export const SALE_ECHO_CAP_MS = 15_000;
interface HeldEcho {
  orderId?: string | null;
  orderNumber?: string | null;
  show: () => void;
}
interface SaleInFlight {
  timer: ReturnType<typeof setTimeout>;
}
const sales = new Set<SaleInFlight>();
let held: HeldEcho[] = [];

function releaseHeld() {
  const out = held;
  held = [];
  out.forEach((h) => h.show());
}

/** Call before POST /orders/sell; hand the result to `endSaleInFlight`. */
export function beginSaleInFlight(): SaleInFlight {
  const sale: SaleInFlight = {
    timer: setTimeout(() => {
      sales.delete(sale);
      if (sales.size === 0) releaseHeld();
    }, SALE_ECHO_CAP_MS),
  };
  sales.add(sale);
  return sale;
}

/** The reply (`orderId` of its invoice) or a failure (no reply). */
export function endSaleInFlight(sale: SaleInFlight, reply?: { orderId?: string | null }): void {
  clearTimeout(sale.timer);
  sales.delete(sale);
  if (reply?.orderId) {
    mineIds.add(reply.orderId);
    held = held.filter((h) => h.orderId !== reply.orderId);
  }
  if (sales.size === 0) releaseHeld();
}

/** True when the echo was held (a sale is in flight); the caller then shows nothing now. */
export function holdOrderEcho(echo: HeldEcho): boolean {
  if (sales.size === 0) return false;
  held.push(echo);
  return true;
}
