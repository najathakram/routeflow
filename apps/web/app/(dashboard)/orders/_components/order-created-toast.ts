import type { ToastData } from "@routeflow/ui/web";
import { unitWords } from "@routeflow/pricing";
import { markOrderCreatedHere } from "@/lib/order-created-echo";
import { formatMoney } from "@/lib/format";

export interface AddedLine {
  name: string;
  /** The quantity in the line's own words ("3 cases", "2 boxes + 6 pcs", "2"). See `addedLineQty`. */
  qty: string;
}

/** The quantity of one submitted line in its own unit words (pack + loose for a boxed line, the named unit, or a bare count). */
export function addedLineQty(li: {
  qty: number;
  unitsPerBox?: number;
  boxes?: number;
  pieces?: number;
  unitLabel?: string;
  packLabel?: string | null;
  baseLabel?: string | null;
}): string {
  if (li.unitLabel) return `${li.qty} ${li.unitLabel}`;
  if (li.unitsPerBox) {
    const w = unitWords({ packLabel: li.packLabel, baseUnitLabel: li.baseLabel });
    const boxes = li.boxes ?? 0;
    const pieces = li.pieces ?? 0;
    const parts = [
      ...(boxes > 0 ? [`${boxes} ${w.packFor(boxes)}`] : []),
      ...(pieces > 0 ? [`${pieces} ${w.baseShortFor(pieces)}`] : []),
    ];
    if (parts.length) return parts.join(" + ");
  }
  return String(li.qty);
}

const MAX_NAMED_LINES = 3;

/** "+3 cases Corn Chips, +2 Iced Tea · new total $131.94", or null when there is nothing to say. */
function mergeDescription(
  addedLines: AddedLine[] | undefined,
  total: number | string | null | undefined,
): string | undefined {
  const lines = addedLines ?? [];
  const named = lines.slice(0, MAX_NAMED_LINES).map((l) => `+${l.qty} ${l.name}`);
  if (lines.length > MAX_NAMED_LINES) named.push(`+${lines.length - MAX_NAMED_LINES} more`);
  const parts = [
    named.join(", "),
    total != null && total !== "" && Number.isFinite(Number(total))
      ? `new total ${formatMoney(total)}`
      : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

/** W-3487: the prices a merge could not change, said once after the save; undefined when there are none. */
function pricesStayedLine(created: OrderCreatedToastInput["created"]): string | undefined {
  const stayed = (created?.pricesStayed ?? []).map(
    (p, i) => `${p.name} ${i ? "" : "stayed "}${formatMoney(p.unitPrice)}`,
  );
  if (!stayed.length) return undefined;
  return `The price of ${stayed.join(" and of ")}, because credit was already given on that invoice.`;
}

export interface OrderCreatedToastInput {
  /** The operator's answer to the merge prompt ("merge" folds the lines into an open order). */
  mergeChoice?: string | null;
  /** True for "Save as draft". */
  asDraft?: boolean | null;
  /** The API response — only `id` / `orderNumber` are read; the merge case returns the merged order. */
  created?: {
    id?: string | null;
    orderNumber?: string | null;
    /** The merged order's total AS THE SERVER RETURNED IT (a number or a Decimal string); shown, never recomputed. */
    total?: number | string | null;
    /** W-3487: open prices a typed one could not replace, because credit was already given on the invoice. */
    pricesStayed?: Array<{ name: string; unitPrice: number }>;
  } | null;
  /** W-3578: a delivery day was typed, but it had passed: the order has none. */
  dayLeftOut?: boolean;
  /** N01, merge only: what the merge added, one entry per submitted line ("3 cases" of "Corn Chips"). */
  addedLines?: AddedLine[];
  /** Navigates to an order. Optional: with no handler the toast has no action (the old behaviour). */
  onViewOrder?: (orderId: string) => void;
}

/**
 * The success toast for CreateOrderModal. The modal closes on success and the operator used to
 * have no path from the confirmation to the order (order-ui-redesign-spec.md §8): a forced
 * redirect would fight rapid multi-order entry, so this offers a one-click "View order" action
 * on the toast instead of navigating on its own.
 */
/** F28: with an action the toast stays until dismissed (the X), so a glance away never loses "View order". */
export const ACTION_TOAST_MS = 24 * 60 * 60 * 1000;

/** What POS mode's own toasts carry besides their title. F17: with View order they stay until used, as above. */
export function posFinishToast(
  created: { id: string } & NonNullable<OrderCreatedToastInput["created"]>,
  viewOrder?: (orderId: string) => void,
) {
  const description = pricesStayedLine(created);
  if (!viewOrder) return { description };
  const action = { label: "View order", onClick: () => viewOrder(created.id) };
  return { description, action, duration: ACTION_TOAST_MS };
}

export function orderCreatedToast({
  mergeChoice,
  asDraft,
  created,
  dayLeftOut,
  addedLines,
  onViewOrder,
}: OrderCreatedToastInput): Omit<ToastData, "id"> {
  // F17: record this tab's own order so the realtime echo does not toast it a second time.
  markOrderCreatedHere(created?.orderNumber);
  const merged = mergeChoice === "merge";
  const orderId = created?.id ?? null;
  const action =
    orderId && onViewOrder
      ? {
          label: merged ? "View merged order" : "View order",
          onClick: () => onViewOrder(orderId),
        }
      : undefined;

  if (merged) {
    const description = [mergeDescription(addedLines, created?.total), pricesStayedLine(created)]
      .filter(Boolean)
      .join(". ");
    return {
      title: `Merged into order ${created?.orderNumber ?? "#" + created?.id?.slice(0, 6)}`,
      ...(description ? { description } : {}),
      variant: "success",
      action,
      ...(action ? { duration: ACTION_TOAST_MS } : {}),
    };
  }
  return {
    title: asDraft ? "Order saved as draft" : "Order created",
    ...(dayLeftOut && {
      description: "The delivery day has passed, so the order was saved without one.",
    }),
    variant: "success",
    action,
    ...(action ? { duration: ACTION_TOAST_MS } : {}),
  };
}

/** The id of the order-created toast still on screen, so the next one can replace it (row 604 S6). */
let lastOrderCreatedToastId: string | null = null;

/**
 * Shows the order-created toast, replacing the previous one rather than stacking a 24 h toast per order.
 * The echo dedupe (`markOrderCreatedHere`) still runs for every order, inside `orderCreatedToast`.
 */
export function showOrderCreatedToast(
  api: { toast: (data: Omit<ToastData, "id">) => string; dismiss: (id: string) => void },
  input: OrderCreatedToastInput,
): string {
  const data = orderCreatedToast(input);
  if (lastOrderCreatedToastId) api.dismiss(lastOrderCreatedToastId);
  lastOrderCreatedToastId = api.toast(data);
  return lastOrderCreatedToastId;
}

/**
 * Takes the order-created toast down when the person leaves the orders list (UX audit 2026-11-24 F39). It stays
 * until dismissed on purpose (F28: a glance away never loses "View order"), but that promise is about the list:
 * carried onto Customers or Invoices it sat over other work for the rest of the day, and on the new order's own page
 * it offered "View order" for the order already on screen.
 */
export function dismissOrderCreatedToast(api: { dismiss: (id: string) => void }): void {
  if (!lastOrderCreatedToastId) return;
  api.dismiss(lastOrderCreatedToastId);
  lastOrderCreatedToastId = null;
}
