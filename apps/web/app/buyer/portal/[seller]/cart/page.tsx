"use client";

import * as React from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import {
  ArrowLeft,
  ShoppingCart,
  Trash2,
  Package,
  Loader2,
  AlertTriangle,
  Store,
} from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { useBuyerAuth } from "@/lib/buyer-auth-context";
import { fmtCalendarDate } from "@/lib/formatting";
import { useBuyerCartForceNew } from "@/lib/buyer-cart-intent";
import { useBuyerCart } from "@/lib/buyer-cart";
import {
  BUYER_QTY_SPLIT_MISMATCH_COPY,
  cartOrderItems,
  completeLineFromCatalog,
} from "@/lib/buyer-cart-line";
import { CartRowQty } from "../_components/CartRowQty";
import { CartQuoteSummary } from "../_components/CartQuoteSummary";
import {
  BUYER_ORDER_CONFLICT_COPY,
  BUYER_ORDER_CONFLICT_NO_ID_COPY,
  BUYER_ORDER_BUSY_COPY,
  BUYER_ORDER_CANCELLED_COPY,
  BUYER_ORDER_EDITED_COPY,
  BUYER_ORDER_NOT_SENT_COPY,
  BUYER_ORDER_REPLAYED_COPY,
  BUYER_ORDER_TOO_HINT,
  buyerReplayBox,
  buyerKeyRefusal,
  buyerRefusalForOrder,
  orderUnconfirmed,
  type BuyerKeyRefusal,
} from "@/lib/buyer-order-conflict";
import {
  useBuyerProducts,
  useBuyerCreateOrder,
  useBuyerCartQuote,
  useBuyerActiveOrder,
  useBuyerOrder,
  useBuyerPromotions,
  toPromotionRules,
} from "@/lib/api/buyer";
import type { FulfilmentMethod } from "@routeflow/types";
import {
  computeLineSubtotal,
  normalizeBoxesPieces,
  applyBestPromotion,
  roundMoney,
  pricedPerLabel,
} from "@routeflow/pricing";
import { useBuyerSellerCapabilities } from "@/lib/api/buyer-capabilities";
import { objectPositionForUrl } from "@/lib/image-focal";
import {
  FULFIL_METHOD_LABEL,
  FULFIL_METHOD_NOT_OFFERED_COPY,
  buyerFulfilmentChoice,
  isFulfilMethodNotOffered,
  sellerShowsRouteWording,
} from "@/lib/buyer-fulfilment";
import { buyerBlockedMessage, parseSellingRestricted } from "@/lib/api/selling-restricted";
import { API_ERROR_CODES, buyerNeedsStateCopy } from "@routeflow/types";
import { isSellerUnavailableRefusal, sellerUnavailableCopy } from "@/lib/seller-unavailable";
import { BUYER_INSUFFICIENT_STOCK_COPY } from "@/lib/buyer-backorder";
import { useMutedWhileOpen } from "@/lib/use-muted-while-open";
import {
  SellerUnavailableLine,
  useSellerAcceptingOrders,
} from "@/components/SellerUnavailableLine";

function fmt(n: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);
}

type EarlierOrder = { orderId: string; status: string };

/** A message under the button, below a phone's screen: each new one is brought into view. */
function useIntoView(shown: unknown) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!shown) return;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    ref.current?.scrollIntoView?.({ block: "center", behavior: calm ? "auto" : "smooth" });
  }, [shown]);
  return ref;
}

/** Reads the earlier order afresh. A component, so the read happens only while the changed-cart box is up. */
function EarlierOrderStatus({
  orderId,
  onRead,
}: {
  orderId: string;
  onRead: (read: EarlierOrder) => void;
}) {
  const { data, isFetchedAfterMount, isError } = useBuyerOrder(orderId, { fresh: true });
  const status = isFetchedAfterMount && !isError ? data?.status : undefined;
  React.useEffect(() => {
    if (status) onRead({ orderId, status });
  }, [orderId, status, onRead]);
  return null;
}

export default function BuyerCartPage() {
  const params = useParams();
  const router = useRouter();
  const { buyer, activeSeller, isLoading: authLoading } = useBuyerAuth();
  const sellerSlug = params.seller as string;

  const cart = useBuyerCart(buyer?.id, sellerSlug);
  const createOrder = useBuyerCreateOrder({ muted: useMutedWhileOpen(orderUnconfirmed) }); // W-2977: this page words it

  const [notes, setNotes] = React.useState("");
  const [deliveryDate, setDeliveryDate] = React.useState("");
  const [urgent, setUrgent] = React.useState(false);
  const [forceNew, setForceNew] = useBuyerCartForceNew(buyer?.id, sellerSlug, cart.items.length);
  const [orderPlaced, setOrderPlaced] = React.useState<{ id: string; orderNumber: string } | null>(
    null,
  );
  const [orderError, setOrderError] = React.useState<string | null>(null);
  const orderErrorRef = useIntoView(orderError);
  // A refusal of this cart's order key (lib/buyer-order-conflict.ts): fixed copy and a way out.
  const [conflict, setConflict] = React.useState<BuyerKeyRefusal | null>(null);
  const boxRef = useIntoView(conflict);
  // A changed cart may be over an order that has since been cancelled: the box reads it.
  const [earlier, setEarlier] = React.useState<EarlierOrder | null>(null);
  const box =
    conflict &&
    buyerRefusalForOrder(
      conflict,
      earlier?.orderId === conflict.orderId ? earlier?.status : undefined,
    );
  // W-2762: the server answered with the order an earlier press had already made.
  const [replayedOrderId, setReplayedOrderId] = React.useState<string | null>(null);

  // Order ahead: the seller's offer from the ONE buyer capability source (GET /buyer/capabilities).
  // Loading / error / 503 => no data => no choice and no fulfillPath (the server default applies).
  const { data: capability, refetch: refetchCapability } = useBuyerSellerCapabilities();
  // SA-733r6: a paused seller takes no online orders; the quiet line above says so and Checkout is disabled.
  const sellerAccepting = useSellerAcceptingOrders();
  const choice = buyerFulfilmentChoice(capability);
  const [pickedMethod, setPickedMethod] = React.useState<FulfilmentMethod | null>(null);
  const fulfillPath =
    pickedMethod && choice.methods.includes(pickedMethod) ? pickedMethod : choice.defaultMethod;

  // Read the active order for the CHOSEN path (the server's merge search is path-scoped), so the
  // banner can only name an order this cart would really fold into.
  // W-3578: and only one for the day picked here. `waiting` is the order that stays as it is when there is none.
  const wantedDay = (sellerShowsRouteWording(capability) && deliveryDate) || undefined;
  const { data: waiting } = useBuyerActiveOrder(fulfillPath ?? undefined);
  const activeQuery = useBuyerActiveOrder(fulfillPath ?? undefined, wantedDay);
  const activeOrder = activeQuery.data;
  // The cart only knows whether an open order exists once this read has SUCCEEDED. Until then (or if it
  // failed) the server would still fold the cart into an open order, so the button must not offer to
  // place one: it is disabled while the read is pending and never submits after an error.
  const activeReady = activeQuery.isSuccess;
  const activeFailed = activeQuery.isError;

  // Whether we'll merge into the existing order
  // The server folds a buyer cart only into an order on the SAME fulfil path, so with a path being
  // sent a differing active order is not a merge target. No path sent => today's rule.
  const pathMatches = !fulfillPath || activeOrder?.fulfillPath === fulfillPath;
  // "No open order" arrives as an empty body (read client-side as ""), not null, so test truthiness.
  // `mergeTarget` is the ONE derived value for the banner, the button label and the post-submit
  // destination ("added to ORD-x" vs "order placed"), so they cannot disagree. The REQUEST sends
  // `forceNew` only for the buyer's explicit "Create new order instead": the server folds into the
  // open order whenever `forceNew` is absent, and `forceNew` also pins the new order out of every
  // later merge, so it is never sent for a buyer who simply has no open order.
  // An order carrying an order discount is never folded into (W-762 / SA-918): the server makes the cart its own order.
  const discounted = Number(activeOrder?.discountAmount ?? 0) > 0;
  const mergeable = activeReady && Boolean(activeOrder) && pathMatches && !discounted;
  const willMerge = !forceNew && mergeable;
  const mergeTarget = willMerge ? activeOrder : null;

  // Resolve prices for exactly the cart's products. This MUST be an id filter:
  // a plain page of the catalog silently omits any product outside it, and the
  // lookup below then prices those lines at 0.
  const cartProductIds = React.useMemo(() => cart.items.map((i) => i.productId), [cart.items]);
  const { data: productsResult, isSuccess: catalogLoaded } = useBuyerProducts(
    cartProductIds.length > 0 ? { ids: cartProductIds } : { limit: 0 },
  );

  // State portal limits (spec §4): a line the catalog no longer returns for this buyer is taken out of the cart, but
  // only after a SUCCESSFUL load (a failed fetch removes nothing), and the buyer is told calmly, by name, once.
  const [removedNames, setRemovedNames] = React.useState<string[]>([]);
  React.useEffect(() => {
    if (!catalogLoaded || cartProductIds.length === 0) return;
    const known = new Set((productsResult?.data ?? []).map((p) => p.id));
    const gone = cart.items.filter((i) => !known.has(i.productId));
    if (gone.length === 0) return;
    for (const g of gone) cart.removeItem(g.productId);
    setRemovedNames((prev) => [...prev, ...gone.map((g) => g.name)]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per loaded catalog result
  }, [catalogLoaded, productsResult]);
  // An older Add (dashboard / favorites) may have stored a boxed product without its pack size;
  // give it the catalog's pack as whole Cases BEFORE it is priced, so the row, the subtotal and
  // the payload agree.
  const { adoptCatalogPacks } = cart;
  React.useEffect(() => {
    if (!catalogLoaded) return;
    adoptCatalogPacks(new Map((productsResult?.data ?? []).map((p) => [p.id, p.unitsPerBox])));
  }, [catalogLoaded, productsResult, adoptCatalogPacks]);
  const { data: promotions } = useBuyerPromotions();

  // Catalog meta (price/category/box) keyed by product id — category drives
  // CATEGORY-scoped promo matching, unitsPerBox drives boxed proration.
  const productMeta = React.useMemo(() => {
    const map = new Map<
      string,
      { buyerPrice: number; category: string | null; unitsPerBox: number | null }
    >();
    for (const p of productsResult?.data ?? []) {
      map.set(p.id, {
        buyerPrice: p.buyerPrice,
        category: p.category,
        unitsPerBox: p.unitsPerBox,
      });
    }
    return map;
  }, [productsResult]);

  // P5-04: evaluate the best active promotion per line via the SAME pricing.ts
  // helper the server uses at order-write, so the displayed savings equals the
  // billed savings to the cent. `net` is the promo-adjusted selling-unit price;
  // `original` is the pre-promo price for the strikethrough (null = no promo).
  const promoRules = React.useMemo(() => toPromotionRules(promotions), [promotions]);

  // R1: the server enforces and bills the CATALOG's pack, so every line is read in it. A line stored
  // with a different pack (a repack), none, or for a product that is no longer boxed is rebuilt here
  // before it is priced, shown or sent; `adoptCatalogPacks` (above) writes the same rebuild back to
  // storage. A product with NO catalog row is passed through as stored (it is priced "unavailable").
  const lines = React.useMemo(
    () =>
      cart.items.map((i) => {
        const row = productMeta.get(i.productId);
        return row ? completeLineFromCatalog(i, row.unitsPerBox) : i;
      }),
    [cart.items, productMeta],
  );

  const pricedLines = React.useMemo(() => {
    return lines.map((item) => {
      const meta = productMeta.get(item.productId);
      // No catalog row = the product was removed, deactivated, or is gated by
      // the regulated-category rules. Never quietly price it at 0 — say so.
      const unresolved = meta == null;
      const base = meta?.buyerPrice ?? 0;
      // The CATALOG's pack when the row exists (null = not boxed: the server bills qty x price), never the
      // stored pack; only an unresolved line falls back to what it was stored with.
      const unitsPerBox = meta ? meta.unitsPerBox : (item.unitsPerBox ?? null);
      const norm = normalizeBoxesPieces({
        boxes: item.boxes ?? null,
        pieces: item.pieces ?? null,
        qty: item.qty,
        unitsPerBox,
      });
      const qtyPieces = norm.qty;
      // Whole selling units on the line — boxes for a boxed line (mixed
      // lines count ONLY full boxes; loose pieces never earn a free unit),
      // qty itself for a piece line. Feeds the BUY_N_GET_M gate.
      const qtyUnits = norm.boxes != null ? norm.boxes : norm.qty;
      const lineArgs = {
        qty: item.qty,
        boxes: item.boxes ?? null,
        pieces: item.pieces ?? null,
        unitsPerBox,
      };
      const promo = applyBestPromotion(base, promoRules, {
        productId: item.productId,
        category: meta?.category ?? null,
        qtyPieces,
        qtyUnits,
        // REG-B109: select by the money this line actually bills — the SAME
        // denomination `lineArgs` bills with below, so a mixed box+piece line's
        // loose pieces count in the comparison instead of being dropped.
        boxes: lineArgs.boxes,
        pieces: lineArgs.pieces,
        unitsPerBox: lineArgs.unitsPerBox,
      });
      const net = promo.unitPrice;
      const original = promo.originalPrice; // null when no promo applied (incl. BUY_N_GET_M)
      const freeUnits = promo.freeUnits ?? 0;
      return {
        item,
        base,
        net,
        original,
        unresolved,
        freeUnits,
        appliedPromoId: promo.appliedPromoId,
        // freeUnits reduces the SUBTOTAL (whole selling units), never the
        // unit price — never re-derive qty × unitPrice for this line.
        lineSubtotal: computeLineSubtotal({ unitPrice: net, ...lineArgs, freeUnits }),
        lineOriginalSubtotal: computeLineSubtotal({ unitPrice: original ?? net, ...lineArgs }),
      };
    });
  }, [lines, productMeta, promoRules]);

  const lineByProduct = React.useMemo(
    () => new Map(pricedLines.map((l) => [l.item.productId, l])),
    [pricedLines],
  );

  // Unpriceable lines are excluded rather than counted as $0, so the estimate
  // never understates what the seller will actually invoice.
  const unresolvedCount = pricedLines.filter((l) => l.unresolved).length;

  // SA-1172 (B304): the server's own figure for this cart. The body is exactly what Place order sends (unresolved
  // lines included); nothing priceable, or the catalog still loading, means no quote and the plain fallback line.
  // Place order never reads it.
  const quoteItems = React.useMemo(() => cartOrderItems(lines), [lines]);
  const { quote, busy: quoteBusy } = useBuyerCartQuote(
    sellerSlug,
    quoteItems,
    fulfillPath,
    catalogLoaded && unresolvedCount < pricedLines.length,
  );
  const subtotal = roundMoney(
    pricedLines.reduce((sum, l) => sum + (l.unresolved ? 0 : l.lineSubtotal), 0),
  );
  const savings = pricedLines.reduce(
    (sum, l) => sum + (l.unresolved ? 0 : l.lineOriginalSubtotal - l.lineSubtotal),
    0,
  );

  // While a send is running the box's way out is off: its answer still has to be handled here, with this cart.
  const linkOffClass = createOrder.isPending ? "opacity-50" : "";
  const linkOffProps = createOrder.isPending
    ? {
        "aria-disabled": true,
        tabIndex: -1,
        onClick: (e: React.MouseEvent) => e.preventDefault(),
      }
    : {};

  // `again`: "Order this cart too", always its own order. `fresh`: "Send order", after a key that is not ours.
  const handlePlaceOrder = async (mode?: "again" | "fresh") => {
    // Never submit before the open-order read has succeeded: the label would be a guess.
    if (!activeReady) return;
    setOrderError(null);
    // The box stays while "too" is sent: a lost answer is retried from it, with the same key.
    if (mode !== "again") setConflict(null);
    try {
      const result = await createOrder.mutateAsync({
        items: cartOrderItems(lines),
        notes: notes || undefined,
        urgent,
        requestedDeliveryDate: wantedDay,
        status: "PENDING",
        forceNew: mode === "again" || forceNew,
        ...(mode ? { [mode]: true } : {}),
        ...(fulfillPath ? { fulfillPath } : {}),
      });

      const replayBox = buyerReplayBox(result);
      if (replayBox) {
        setConflict(replayBox);
        return;
      }

      // Clear cart ONLY after confirmed success to avoid data loss on network failure
      cart.clearCart();
      setForceNew(false);

      if (result?.replayed) {
        setReplayedOrderId(result.id);
      } else if (mergeTarget && mode !== "again") {
        // The server id is the truth; the client-derived merge target is only a fallback.
        router.push(`/buyer/portal/${sellerSlug}/orders/${result?.id ?? mergeTarget.id}`);
      } else {
        setOrderPlaced(result);
      }
    } catch (err: any) {
      const data = err?.response?.data;
      const refusal = buyerKeyRefusal(err);
      if (refusal) {
        if (refusal.kind === "busy") setOrderError(BUYER_ORDER_BUSY_COPY);
        else setConflict(refusal);
        return;
      }
      // A regulated line the buyer isn't licensed for (e.g. a stale cart item whose
      // license lapsed) — point them at the Licenses page instead of a generic retry.
      if (err?.response?.status === 409 && data?.code === "REGULATED_AUTH_REQUIRED") {
        const names = (data.blockedCategories ?? [])
          .map((b: { categoryName: string }) => b.categoryName)
          .join(", ");
        setOrderError(
          `Your order includes regulated items${names ? ` (${names})` : ""} that need a verified license. Submit or renew it on the Licenses page, then try again.`,
        );
        return;
      }
      // Row 531: the server refused a cart whose qty and box split disagree; nothing was saved.
      if (err?.response?.status === 400 && data?.code === API_ERROR_CODES.QTY_SPLIT_MISMATCH) {
        setOrderError(BUYER_QTY_SPLIT_MISMATCH_COPY);
        return;
      }
      // OOS PR2 (R4): a stock refusal is coded; show the portal's own fixed copy, never a raw server string.
      if (err?.response?.status === 409 && data?.code === API_ERROR_CODES.INSUFFICIENT_STOCK) {
        setOrderError(BUYER_INSUFFICIENT_STOCK_COPY);
        return;
      }
      // A paused seller: the one seller-unavailable sentence (the toast is opted out), then re-read the capability so
      // the line and the disabled button show the same state.
      if (isSellerUnavailableRefusal(err)) {
        setOrderError(sellerUnavailableCopy(activeSeller?.tenant.name));
        void refetchCapability?.();
        return;
      }
      const restricted = parseSellingRestricted(err);
      if (restricted) {
        // Row 672 (SA-924): a refusal that only waits on the buyer's own state asks for it.
        setOrderError(buyerNeedsStateCopy(err) ?? buyerBlockedMessage(restricted));
        return;
      }
      if (isFulfilMethodNotOffered(err)) {
        setOrderError(FULFIL_METHOD_NOT_OFFERED_COPY);
        return;
      }
      // W-2977: the order may be stored; the kept key makes pressing again safe.
      if (orderUnconfirmed(err)) {
        setOrderError(
          "We couldn't confirm your order. Check Orders before you press the button again.",
        );
        return;
      }
      setOrderError(data?.message ?? "Failed to create order. Please try again.");
    }
  };

  if (authLoading) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="h-8 w-8 animate-spin text-buyer-500" />
      </div>
    );
  }

  const continueShopping = (
    <Button
      className="bg-buyer-500 hover:bg-buyer-600 focus-visible:ring-buyer-500"
      onClick={() => router.push(`/buyer/portal/${sellerSlug}/shop`)}
    >
      <Store className="mr-1.5 h-4 w-4" /> Continue Shopping
    </Button>
  );

  // Ahead of the empty-cart view: the cart was just emptied.
  if (replayedOrderId) {
    return (
      <div className="p-6 max-w-2xl mx-auto">
        <div
          role="status"
          className="rounded-xl border border-surface-border bg-white p-8 text-center"
        >
          <h2 className="text-xl font-bold text-navy mb-2">Order already placed</h2>
          <p className="text-sm text-navy/70 mb-4">{BUYER_ORDER_REPLAYED_COPY}</p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <Link
              href={`/buyer/portal/${sellerSlug}/orders/${replayedOrderId}`}
              className="inline-flex min-h-[44px] items-center font-medium text-buyer-700 underline"
            >
              Open that order
            </Link>
            {continueShopping}
          </div>
        </div>
      </div>
    );
  }

  // Success state
  if (orderPlaced) {
    return (
      <div className="p-6 max-w-2xl mx-auto">
        <div className="rounded-xl border border-success/30 bg-success-bg/50 p-8 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-success/10">
            <ShoppingCart className="h-8 w-8 text-success" />
          </div>
          <h2 className="text-xl font-bold text-navy mb-2">Order placed</h2>
          <p className="text-sm text-navy/70 mb-6">
            Your order <strong>{orderPlaced.orderNumber}</strong> has been submitted.
          </p>
          <div className="flex items-center justify-center gap-3">
            <Button
              variant="secondary"
              onClick={() => router.push(`/buyer/portal/${sellerSlug}/orders/${orderPlaced.id}`)}
            >
              View order
            </Button>
            {continueShopping}
          </div>
        </div>
      </div>
    );
  }

  // Empty cart

  // Calm and non-error: no toast, no red; its only action is OK.
  const removedNotice =
    removedNames.length > 0 ? (
      <div
        role="status"
        data-testid="cart-removed-notice"
        className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface-raised px-4 py-3 text-sm text-navy"
      >
        <span>
          Some items are no longer available to you, so we took them out of your cart:{" "}
          {removedNames.join(", ")}.
        </span>
        <button
          type="button"
          className="font-medium text-brand-600 hover:underline"
          onClick={() => setRemovedNames([])}
        >
          OK
        </button>
      </div>
    ) : null;

  // Row 531 R2: a stored line whose quantity was rebuilt (its qty and split disagreed, or its product was
  // repacked) is announced ONCE, calmly (status, not alert). OK clears the flags in state and storage.
  const correctedCount = cart.items.filter((i) => i.corrected).length;
  const correctedNotice =
    correctedCount > 0 ? (
      <div
        role="status"
        data-testid="cart-corrected-notice"
        className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface-raised px-4 py-3 text-sm text-navy"
      >
        <span>
          We corrected the quantity on {correctedCount} {correctedCount === 1 ? "item" : "items"}.
          Please review.
        </span>
        <button
          type="button"
          className="min-h-11 min-w-11 font-medium text-brand-600 hover:underline"
          onClick={() => cart.acknowledgeCorrections()}
        >
          OK
        </button>
      </div>
    ) : null;

  if (cart.items.length === 0) {
    return (
      <div className="p-6">
        {removedNotice}
        <button
          onClick={() => router.push(`/buyer/portal/${sellerSlug}/shop`)}
          className="mb-4 flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
        >
          <ArrowLeft className="h-4 w-4" /> Back to Shop
        </button>
        <div className="rounded-xl border border-dashed border-surface-border bg-white p-12 text-center">
          <ShoppingCart className="mx-auto mb-4 h-12 w-12 text-navy/20" />
          <h2 className="text-lg font-semibold text-navy mb-2">Your cart is empty</h2>
          <p className="text-sm text-navy/70 mb-4">Add products from the shop to get started.</p>
          <Button
            className="bg-buyer-500 hover:bg-buyer-600 focus-visible:ring-buyer-500"
            onClick={() => router.push(`/buyer/portal/${sellerSlug}/shop`)}
          >
            <Store className="mr-1.5 h-4 w-4" /> Browse products
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-4xl xl:max-w-6xl">
      <button
        onClick={() => router.push(`/buyer/portal/${sellerSlug}/shop`)}
        className="mb-4 flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
      >
        <ArrowLeft className="h-4 w-4" /> Continue Shopping
      </button>

      <h1 className="text-2xl font-bold text-navy mb-4">Cart</h1>
      {removedNotice}
      {correctedNotice}

      {/* Active order merge banner */}
      {mergeTarget && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-buyer-200 bg-buyer-50 px-4 py-1">
          <div className="flex items-center gap-2 text-sm text-buyer-700">
            <ShoppingCart className="h-4 w-4 flex-shrink-0" />
            <span>
              Items will be added to your existing order{" "}
              <strong>#{(mergeTarget as any).orderNumber ?? mergeTarget.id.slice(0, 8)}</strong>
              {mergeTarget.requestedDeliveryDate &&
                ` (delivery requested ${fmtCalendarDate(mergeTarget.requestedDeliveryDate)})`}
            </span>
          </div>
          <button
            onClick={() => setForceNew(true)}
            className="inline-flex min-h-[44px] items-center text-xs font-medium text-buyer-500 hover:text-buyer-700 underline whitespace-nowrap"
          >
            Create new order instead
          </button>
        </div>
      )}

      {wantedDay && activeReady && !activeOrder && waiting && (
        <p
          role="status"
          className="mb-4 rounded-lg border border-surface-border bg-surface-raised px-4 py-3 text-sm text-navy/70"
        >
          Your order #{waiting.orderNumber ?? waiting.id.slice(0, 8)} stays as it is. This cart
          becomes its own order for {fmtCalendarDate(wantedDay)}.
        </p>
      )}

      {forceNew && mergeable && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-surface-border bg-surface-raised px-4 py-1">
          <p className="text-sm text-navy/70">A new order will be created.</p>
          <button
            onClick={() => setForceNew(false)}
            className="inline-flex min-h-[44px] items-center text-xs font-medium text-buyer-500 hover:text-buyer-700 underline whitespace-nowrap"
          >
            Add to existing order instead
          </button>
        </div>
      )}

      {/* W-665: 3-up only from xl (with the wider page), so the 2/3 column always holds the table's 640px; at lg
          beside the portal sidebar it got ~470-555px and the table scrolled inside its card, hiding Remove. */}
      <div className="grid gap-6 xl:grid-cols-3">
        {/* Items */}
        {/* min-w-0: below xl the grid is one auto column, which grew to the items table's 640px min-width and made the whole page (and the refusal banner) scroll sideways at 390px. */}
        <div className="min-w-0 xl:col-span-2">
          <div className="rounded-xl border border-surface-border bg-white overflow-hidden">
            {/* A line edit marks the order key, so the lines are locked while a send is running: its answer is not in yet. */}
            <fieldset disabled={createOrder.isPending} className="min-w-0 disabled:opacity-50">
              <div className="overflow-x-auto">
                <table role="table" className="w-full max-md:block md:min-w-[640px]">
                  <thead role="rowgroup" className="max-md:hidden">
                    <tr
                      role="row"
                      className="border-b border-surface-border bg-surface-raised text-xs text-navy/70 uppercase tracking-wider"
                    >
                      <th role="columnheader" className="px-4 py-2.5 text-left">
                        Product
                      </th>
                      <th role="columnheader" className="px-4 py-2.5 text-center w-32">
                        Qty
                      </th>
                      <th role="columnheader" className="px-4 py-2.5 text-right w-24">
                        Price
                      </th>
                      <th role="columnheader" className="px-4 py-2.5 text-right w-24">
                        Subtotal
                      </th>
                      <th role="columnheader" className="px-4 py-2.5 w-12"></th>
                    </tr>
                  </thead>
                  <tbody role="rowgroup" className="divide-y divide-surface-border max-md:block">
                    {lines.map((item) => {
                      const priced = lineByProduct.get(item.productId);
                      const price = priced?.net ?? 0;
                      const original = priced?.original ?? null;
                      const freeUnits = priced?.freeUnits ?? 0;
                      return (
                        <tr
                          role="row"
                          key={item.productId}
                          className="hover:bg-surface-raised/50 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-4 max-md:gap-y-2 max-md:p-3"
                        >
                          <td role="cell" className="px-4 py-3 max-md:w-full max-md:p-0">
                            <div className="flex items-center gap-3">
                              <div className="h-10 w-10 flex-shrink-0 rounded-lg bg-surface-raised flex items-center justify-center overflow-hidden">
                                {item.thumbnailUrl ? (
                                  <img
                                    src={item.thumbnailUrl}
                                    alt=""
                                    className="h-full w-full object-cover"
                                    style={{
                                      objectPosition: objectPositionForUrl(item.thumbnailUrl),
                                    }}
                                  />
                                ) : (
                                  <Package className="h-5 w-5 text-navy/15" />
                                )}
                              </div>
                              <div>
                                <p className="text-sm font-medium text-navy">{item.name}</p>
                                <p className="text-xs text-navy/70">
                                  {
                                    pricedPerLabel({
                                      unit: item.unit,
                                      unitsPerBox: item.unitsPerBox,
                                    }).perText
                                  }
                                </p>
                                {freeUnits > 0 && (
                                  <p className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-buyer-50 px-1.5 py-0.5 text-[10px] font-semibold text-buyer-700">
                                    {freeUnits} free
                                  </p>
                                )}
                              </div>
                            </div>
                          </td>
                          <td
                            role="cell"
                            className="px-4 py-3 max-md:w-full max-md:min-w-0 max-md:p-0"
                          >
                            <CartRowQty
                              item={item}
                              name={item.name}
                              onCount={(n) => cart.updateQty(item.productId, n)}
                              onUnit={(unit) => cart.setUnit(item.productId, unit)}
                              onRemove={() => cart.removeItem(item.productId, true)}
                            />
                          </td>
                          <td
                            role="cell"
                            className="px-4 py-3 text-right text-sm max-md:p-0 max-md:text-left"
                          >
                            <span className="block text-[10px] uppercase tracking-wider text-navy/60 md:hidden">
                              Price
                            </span>
                            {priced?.unresolved ? (
                              <span className="text-[11px] text-navy/50">Price unavailable</span>
                            ) : original != null && original > price ? (
                              <span className="flex flex-col items-end leading-tight">
                                <span className="text-[11px] strike">{fmt(original)}</span>
                                <span className="font-medium text-buyer-600">{fmt(price)}</span>
                              </span>
                            ) : (
                              <span className="text-navy/70">{fmt(price)}</span>
                            )}
                          </td>
                          <td
                            role="cell"
                            className="px-4 py-3 text-right text-sm font-medium text-navy max-md:p-0 max-md:text-left"
                          >
                            <span className="block text-[10px] font-normal uppercase tracking-wider text-navy/60 md:hidden">
                              Subtotal
                            </span>
                            {priced?.unresolved ? (
                              <span className="text-navy/40">—</span>
                            ) : (
                              fmt(priced?.lineSubtotal ?? 0)
                            )}
                          </td>
                          <td role="cell" className="px-4 py-3 max-md:ml-auto max-md:p-0">
                            <button
                              onClick={() => cart.removeItem(item.productId, true)}
                              aria-label={`Remove ${item.name}`}
                              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded p-1.5 text-navy/30 hover:bg-danger-bg hover:text-danger transition-colors"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </fieldset>
          </div>
        </div>

        {/* Order options + summary */}
        <div className="min-w-0 space-y-4">
          {/* Options */}
          <div className="rounded-xl border border-surface-border bg-white p-4 space-y-4">
            <h3 className="text-sm font-semibold text-navy">Order options</h3>

            {sellerShowsRouteWording(capability) && (
              <div>
                <label className="block text-xs text-navy/70 mb-1">Requested delivery date</label>
                <input
                  type="date"
                  value={deliveryDate}
                  onChange={(e) => setDeliveryDate(e.target.value)}
                  className="h-9 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-buyer-500 focus:outline-none focus:ring-1 focus:ring-buyer-500"
                />
              </div>
            )}

            {choice.showChoice && (
              <fieldset>
                <legend className="block text-xs text-navy/70 mb-1">How do you want it?</legend>
                <div className="space-y-1.5">
                  {choice.methods.map((m) => (
                    <label
                      key={m}
                      className="flex items-center gap-2 cursor-pointer text-sm text-navy"
                    >
                      <input
                        type="radio"
                        name="fulfillPath"
                        value={m}
                        checked={fulfillPath === m}
                        onChange={() => setPickedMethod(m)}
                        className="h-4 w-4 accent-buyer-500"
                      />
                      {FULFIL_METHOD_LABEL[m]}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            <div>
              <label className="block text-xs text-navy/70 mb-1">Order notes</label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Special instructions…"
                rows={3}
                className="w-full rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/70 focus:border-buyer-500 focus:outline-none focus:ring-1 focus:ring-buyer-500"
              />
            </div>

            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={urgent}
                onChange={(e) => setUrgent(e.target.checked)}
                className="h-4 w-4 rounded border-navy/30 accent-buyer-500"
              />
              <span className="text-sm text-navy">
                <AlertTriangle className="inline h-3.5 w-3.5 text-warning mr-1" />
                Mark as urgent
              </span>
            </label>
          </div>

          {/* Summary */}
          <div className="rounded-xl border border-surface-border bg-white p-4 space-y-3">
            <h3 className="text-sm font-semibold text-navy">Order summary</h3>
            <CartQuoteSummary
              quote={quote}
              busy={quoteBusy}
              merging={willMerge}
              clientSubtotal={subtotal}
              savings={savings}
              unresolvedCount={unresolvedCount}
              subtotalLabel={`Subtotal (${cart.totalQty} items)`}
            />
          </div>

          {/* Actions */}
          <div className="space-y-2">
            <SellerUnavailableLine className="rounded-lg bg-surface-raised px-3 py-2 text-xs text-navy/80" />
            {activeFailed && (
              <div
                role="alert"
                className="flex items-center justify-between gap-3 rounded-lg bg-danger-bg px-3 py-1 text-xs text-danger"
              >
                <span>Couldn&apos;t check for an open order.</span>
                <button
                  type="button"
                  onClick={() => activeQuery.refetch()}
                  className="inline-flex min-h-[44px] items-center font-medium underline"
                >
                  Retry
                </button>
              </div>
            )}
            <Button
              className="min-h-[44px] w-full bg-buyer-500 hover:bg-buyer-600 focus-visible:ring-buyer-500"
              onClick={() => handlePlaceOrder()}
              loading={createOrder.isPending || (!activeReady && !activeFailed)}
              disabled={createOrder.isPending || !activeReady || !sellerAccepting}
              aria-describedby={sellerAccepting ? undefined : "seller-unavailable-line"}
            >
              {!activeReady && !activeFailed
                ? "Checking your orders"
                : willMerge
                  ? "Add to existing order"
                  : "Place order"}
            </Button>
          </div>

          {conflict?.kind === "changed" && conflict.orderId && (
            <EarlierOrderStatus
              key={conflict.orderId}
              orderId={conflict.orderId}
              onRead={setEarlier}
            />
          )}

          {box && (
            <div
              ref={boxRef}
              role="alert"
              className="rounded-lg bg-danger-bg px-3 py-2 text-xs text-danger"
            >
              {(box.kind === "changed" || box.kind === "cancelled") && (
                <>
                  <p className="mb-2">
                    {box.kind === "cancelled"
                      ? BUYER_ORDER_CANCELLED_COPY
                      : BUYER_ORDER_EDITED_COPY}
                  </p>
                  <Link
                    href={`/buyer/portal/${sellerSlug}/orders${box.orderId ? `/${box.orderId}` : ""}`}
                    {...linkOffProps}
                    className={`inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-buyer-500 px-3 text-sm font-medium text-white hover:bg-buyer-600 ${linkOffClass}`}
                  >
                    {box.orderId ? "Open that order" : "Check My orders"}
                  </Link>
                </>
              )}
              {box.kind === "notSent" && <p>{BUYER_ORDER_NOT_SENT_COPY}</p>}
              {(box.kind === "placed" || box.kind === "draft") &&
                (box.orderId ? (
                  <Link
                    href={`/buyer/portal/${sellerSlug}/orders/${box.orderId}`}
                    {...linkOffProps}
                    className={`underline ${linkOffClass}`}
                  >
                    {BUYER_ORDER_CONFLICT_COPY}
                  </Link>
                ) : (
                  BUYER_ORDER_CONFLICT_NO_ID_COPY
                ))}
              {box.kind === "draft" && <p>This cart was not sent.</p>}
              {box.kind === "notSent" && (
                <button
                  type="button"
                  onClick={() => handlePlaceOrder("fresh")}
                  disabled={createOrder.isPending || !sellerAccepting}
                  className="inline-flex min-h-[44px] items-center font-medium underline disabled:opacity-50"
                >
                  Send order
                </button>
              )}
              {(box.kind === "changed" || box.kind === "cancelled" || box.kind === "draft") && (
                <>
                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={() => handlePlaceOrder("again")}
                      disabled={createOrder.isPending || !sellerAccepting}
                      aria-describedby={box.kind === "cancelled" ? undefined : "order-too-hint"}
                      className="inline-flex min-h-[44px] items-center font-medium underline disabled:opacity-50"
                    >
                      {box.kind === "cancelled" ? "Order this cart" : "Order this cart too"}
                    </button>
                    {box.kind !== "cancelled" && <p id="order-too-hint">{BUYER_ORDER_TOO_HINT}</p>}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      cart.clearCart(true);
                      setConflict(null);
                    }}
                    disabled={createOrder.isPending}
                    className="inline-flex min-h-[44px] items-center font-medium underline disabled:opacity-50"
                  >
                    Empty cart
                  </button>
                </>
              )}
            </div>
          )}

          {orderError && (
            <div
              ref={orderErrorRef}
              role="alert"
              className="rounded-lg bg-danger-bg px-3 py-2 text-xs text-danger"
            >
              {orderError}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
