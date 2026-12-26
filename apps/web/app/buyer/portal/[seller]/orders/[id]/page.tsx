"use client";

import { orderLineName } from "@/lib/product-display";
import * as React from "react";
import { useParams, useRouter } from "next/navigation";
import {
  ArrowLeft,
  Package,
  Clock,
  CheckCircle2,
  Truck,
  Store,
  XCircle,
  AlertTriangle,
  Edit3,
  Repeat,
  Minus,
  Plus,
  Loader2,
  Search,
  Trash2,
  FileText,
  MessageSquarePlus,
} from "lucide-react";
import { Badge, Button, Modal, useToast } from "@routeflow/ui/web";
import { useBuyerAuth } from "@/lib/buyer-auth-context";
import { useBuyerCart } from "@/lib/buyer-cart";
import { ORDER_AGAIN_STATUSES, orderAgainCartLines } from "@/lib/buyer-order-again";
import {
  useBuyerOrder,
  useBuyerCancelOrder,
  useBuyerUpdateOrderItems,
  useBuyerEditPreview,
  useBuyerProducts,
  useBuyerCreateChangeRequest,
  type BuyerOrder,
} from "@/lib/api/buyer";
import {
  billedChargeLines,
  computeLineSubtotal,
  editRowCount,
  editRowLimitLine,
  editRowMax,
  invoiceLineQtyText,
  normalizeBoxesPieces,
  packFromOwnSplit,
  roundMoney,
  seedEditRowUnit,
  setEditRowCount,
  type EditRow,
  type EditRowUnit,
} from "@routeflow/pricing";
import { lineDisplayPack } from "@/lib/line-own-pack";
import { buyerEditPayloadItems } from "@/lib/buyer-edit-payload";
import { BUYER_EDIT_INVOICES_NEED_REVIEW_COPY } from "@/lib/buyer-edit-refusal-copy";
import {
  API_ERROR_CODES,
  BUYER_EDIT_DELIVERED_LINES_COPY,
  SHIPPED_ORDER_MESSAGE,
  type BuyerOrderLine,
} from "@routeflow/types";
import { describeChangeRequest, describeResolution } from "@/lib/change-requests";
import { fmtCalendarDate } from "@/lib/formatting";
import { ComponentSubLines } from "@/components/ComponentSubLines";
import { LineHandle, LineRow } from "@/components/MovableTableRow";
import { SortableLines } from "@/components/SortableLines";
import { SortLinesButton } from "@/components/SortLinesButton";
import { useOrderLineOrder } from "@/lib/use-order-line-order";
import { DeliveryTrackingCard } from "./_components/DeliveryTrackingCard";
import { ShipmentCard } from "./_components/ShipmentCard";
import { useBuyerSellerCapabilities } from "@/lib/api/buyer-capabilities";
import { LineNote } from "@/components/LineNote";
import {
  NO_FLEET_STEP_LABELS,
  PICKUP_STEP_LABELS,
  SHIP_STEP_LABELS,
  buyerOrderStatusLabel,
  buyerTimelineNote,
  noFleetStepIndex,
  orderTravelView,
  pickupStepIndex,
  shipStepIndex,
  type BuyerOrderTravelView,
} from "@/lib/buyer-fulfilment";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const STATUS_STEPS = [
  "PENDING",
  "CONFIRMED",
  "OUT_FOR_DELIVERY",
  "PARTIALLY_DELIVERED",
  "DELIVERED",
];

interface BuyerEditLine {
  /** B297 row 352: the stored line this row edits (unset on a row added in this session). */
  orderItemId?: string;
  unitPrice: number;
  qty: number;
  unitsPerBox?: number | null;
  boxSplit?: boolean;
  /** B1395: the unit the row counts in (boxes, pieces or packs), decided once at seed and kept for the edit session. */
  editUnit?: EditRowUnit;
  /** BUY_N_GET_M snapshot on the loaded line + the whole-unit count it was earned at. */
  promoFreeUnits?: number | null;
  promoBaseUnits?: number | null;
  /** W-2968: a stored Case line: its own pack, the loose pieces the count carries, and the two saved prices. */
  unitLine?: {
    label: string;
    loose: number;
    qty: number;
    price: number;
    changedPrice?: number;
  };
}

/** B1395: the row as the one pricing helper reads it (step, typed count and limit all go through it). */
function editRowOf(i: BuyerEditLine): EditRow {
  return { orderItemId: i.orderItemId, qty: i.qty, unitsPerBox: i.unitsPerBox, unit: i.editUnit };
}

/** W-3100: a box line is counted, priced and saved in the pack it was SOLD in, even when the product's changed since. */
function rowPack(li: BuyerOrder["lineItems"][number]): number | null {
  return lineDisplayPack(li) ?? li.product?.unitsPerBox ?? null;
}

/** W-2968: a Case line counts in Cases at its OWN stored pack, never the product's. */
function unitLineRow(
  li: BuyerOrderLine,
): Pick<BuyerEditLine, "unitsPerBox" | "editUnit" | "unitLine"> {
  const pack = li.boxes == null ? 1 : Number(li.unitsPerBox);
  const loose = li.boxes == null ? 0 : Number(li.pieces ?? 0);
  return {
    unitsPerBox: pack,
    editUnit: "CASE",
    unitLine: {
      label: li.unitLabel!,
      loose,
      qty: Number(li.qty),
      price: Number(li.unitPrice),
      changedPrice: li.changedUnitPrice,
    },
  };
}

/** A row's identity: its stored line, else (a row added in this session) its product. */
function editRowKey(i: { orderItemId?: string; productId: string }): string {
  return i.orderItemId ?? i.productId;
}

/**
 * Only prorate lines the server will prorate: those stored box-aware (boxSplit).
 * Selling-unit and newly-added lines stay unitPrice*qty, matching the server's
 * denomination gate — otherwise the preview and the saved total would disagree.
 */
function buyerLineSplit(item: BuyerEditLine): { boxes: number | null; pieces: number | null } {
  const upb = Number(item.unitsPerBox ?? 0);
  if (upb > 1 && item.boxSplit) {
    const s = normalizeBoxesPieces({ qty: item.qty, unitsPerBox: upb });
    return { boxes: s.boxes, pieces: s.pieces };
  }
  return { boxes: null, pieces: null };
}

/**
 * BUY_N_GET_M free units for the edit preview, rescaled when the buyer changes
 * the qty: the snapshot was earned at `promoBaseUnits` whole selling units, so a
 * shrunk line earns proportionally fewer and a grown one never earns MORE than
 * was agreed (mirrors the order engine's `rescaleBogoFreeUnits` fallback and the
 * invoice edit form). Capped at units − 1 — the buyer always pays the N in every
 * (N + M), so no line is ever entirely free.
 */
function buyerLineFreeUnits(item: BuyerEditLine, boxes: number | null): number {
  const stored = Math.max(0, Math.trunc(Number(item.promoFreeUnits ?? 0) || 0));
  if (stored <= 0) return 0;
  const units = Math.trunc(Number(boxes != null ? boxes : item.qty) || 0);
  if (units <= 0) return 0;
  const base = Math.max(0, Math.trunc(Number(item.promoBaseUnits ?? units) || 0));
  const earned = base > 0 ? Math.floor((stored * units) / base) : stored;
  return Math.min(stored, earned, units - 1);
}

/**
 * B1387: Delivered / Remaining on the read view. `deliveredQty` is written against `qty`
 * (delivered-stamp.ts), so on a split line it counts PIECES: "12" on a 3-box line of 12 is one box.
 * Re-denominate at the line's OWN stored pack (never the live product's) through the shared
 * formatter. A line with no split, or whose pack the split cannot recover, keeps the plain number.
 */
function splitProgressText(
  li: {
    qty: number | string;
    boxes: number | null;
    pieces: number | null;
    unitLabel: string | null;
  },
  pieces: number,
): string {
  const pack = li.boxes != null ? packFromOwnSplit({ ...li, qty: Number(li.qty) }) : null;
  if (pack == null || !Number.isInteger(pieces)) return String(pieces);
  const n = normalizeBoxesPieces({ qty: pieces, unitsPerBox: pack });
  return invoiceLineQtyText({
    qty: n.qty,
    boxes: n.boxes,
    pieces: n.pieces,
    unitLabel: li.unitLabel,
  });
}

/** The free whole units `buyerLineAmount` nets off this line — also the label. */
function buyerLineAmountFreeUnits(item: BuyerEditLine): number {
  return buyerLineFreeUnits(item, buyerLineSplit(item).boxes);
}

/**
 * Boxed-aware line amount for the edit preview: a boxed line prices by the BOX
 * (unitPrice is the box price, qty is the piece count), so it prorates as
 * `unitPrice * (boxes + pieces / unitsPerBox)`. Matches the server on save; a
 * plain unitPrice*qty over-shows boxed lines by unitsPerBox.
 */
function buyerLineAmount(item: BuyerEditLine): number {
  const upb = Number(item.unitsPerBox ?? 0);
  const split = buyerLineSplit(item);
  return computeLineSubtotal({
    unitPrice: item.unitPrice,
    qty: item.qty,
    boxes: split.boxes,
    pieces: split.pieces,
    unitsPerBox: upb,
    // BUY_N_GET_M: free whole units come off before pricing, exactly like the
    // server — without this a 12-box line with 2 free previews at full price.
    freeUnits: buyerLineFreeUnits(item, split.boxes),
  });
}

function getStatusVariant(s: string): "success" | "warning" | "danger" | "neutral" {
  if (s === "DELIVERED" || s === "COMPLETED") return "success";
  if (s === "PARTIALLY_DELIVERED") return "warning";
  if (s === "PENDING" || s === "CONFIRMED" || s === "OUT_FOR_DELIVERY") return "warning";
  if (s === "REFUSED") return "warning";
  if (s === "CANCELLED") return "danger";
  return "neutral";
}

/** The regulated levy this order bills: its live lines' own stored amounts (never re-derived). 0 for none. */
function orderLevyOf(order: {
  lineItems: ReadonlyArray<{ status?: string; categoryTaxAmount?: unknown }>;
}): number {
  const live = order.lineItems.filter((l) => l.status !== "CANCELLED");
  return roundMoney(billedChargeLines(live).reduce((n, c) => n + c.amount, 0));
}

/** The edit page's words under the summary card; the longest one reserves the card's room. */
const ESTIMATES = "Line amounts are estimates until then.";
const NOT_WORKED_OUT = "The total couldn't be worked out. Your order is priced when you save.";

/** The summary card's rows. */
function summaryRows(f: {
  subtotal: number;
  tax: number;
  levy: number;
  shipping?: number;
  discount: number;
  total: number;
}): Array<{ label: string; value: string; bold?: boolean }> {
  return [
    { label: "Subtotal", value: fmt(f.subtotal) },
    { label: "Tax", value: fmt(f.tax) },
    // SA-1172 K9 (S-3): the regulated levy is part of the total, so it is a row, or the figures do not add up.
    ...(f.levy > 0 ? [{ label: "Other taxes and fees", value: fmt(f.levy) }] : []),
    ...(f.shipping ? [{ label: "Shipping", value: fmt(f.shipping) }] : []),
    { label: "Discount", value: f.discount > 0 ? `-${fmt(f.discount)}` : fmt(0) },
    { label: "Total", value: fmt(f.total), bold: true },
  ];
}

function fmt(n: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);
}

function formatDate(d: string) {
  // One date format on this page: the same "Sep 10, 2026" that fmtCalendarDate prints.
  return new Date(d).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatStatus(s: string) {
  return s
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// ─── Status Timeline ──────────────────────────────────────────────────────────

const ROUTE_TIMELINE = [
  { icon: Clock, label: "Pending" },
  { icon: CheckCircle2, label: "Confirmed" },
  { icon: Truck, label: "Out for delivery" },
  { icon: Package, label: "Partial delivery" },
  { icon: CheckCircle2, label: "Delivered" },
];
// Business profiles 1B: a SHIP order of a configured seller, and any order of a configured seller
// without a fleet, get a timeline with no route steps (lib/buyer-fulfilment).
const STEP_ICONS: Record<string, typeof Clock> = {
  Pending: Clock,
  Confirmed: CheckCircle2,
  Shipped: Package,
  Delivered: CheckCircle2,
  "Ready for pickup": Store,
  "Picked up": CheckCircle2,
};
const SHIP_TIMELINE = SHIP_STEP_LABELS.map((label) => ({ icon: STEP_ICONS[label], label }));
const NO_FLEET_TIMELINE = NO_FLEET_STEP_LABELS.map((label) => ({ icon: STEP_ICONS[label], label }));
const PICKUP_TIMELINE = PICKUP_STEP_LABELS.map((label) => ({ icon: STEP_ICONS[label], label }));

function timelineFor(order: BuyerOrder, view: BuyerOrderTravelView) {
  if (view === "shipment") return { icons: SHIP_TIMELINE, currentIdx: shipStepIndex(order) };
  if (view === "none") {
    return { icons: NO_FLEET_TIMELINE, currentIdx: noFleetStepIndex(order.status) };
  }
  if (view === "pickup")
    return { icons: PICKUP_TIMELINE, currentIdx: pickupStepIndex(order.status) };
  return { icons: ROUTE_TIMELINE, currentIdx: STATUS_STEPS.indexOf(order.status) };
}

function OrderTimeline({ order, view }: { order: BuyerOrder; view: BuyerOrderTravelView }) {
  const isCancelled = order.status === "CANCELLED";
  // SA-1101: a refused order did not reach "Delivered": no step reads complete, and it ends on a Refused marker.
  const isRefused = order.status === "REFUSED";
  const { icons, currentIdx } = timelineFor(order, view);

  return (
    <div data-testid="order-timeline" className="flex items-center justify-between gap-0">
      {icons.map((step, i) => {
        const Icon = step.icon;
        // UX guide B20: "Partial delivery" ticks only for a partially delivered order; a full DELIVERED one skips it.
        const skipped =
          icons[i].label === "Partial delivery" && order.status !== "PARTIALLY_DELIVERED";
        const isComplete = !isCancelled && !isRefused && i <= currentIdx && !skipped;
        const isCurrent = !isCancelled && !isRefused && i === currentIdx;
        // The connector follows the path travelled, so a skipped step never breaks the line.
        const reached = !isCancelled && !isRefused && i <= currentIdx;

        return (
          <React.Fragment key={step.label}>
            {i > 0 && (
              <div
                data-testid="timeline-connector"
                data-state={reached ? "reached" : "ahead"}
                className={`flex-1 h-0.5 ${reached ? "bg-buyer-500" : "bg-surface-border"}`}
              />
            )}
            <div
              data-testid="timeline-step"
              data-state={isCurrent ? "current" : isComplete ? "complete" : "upcoming"}
              aria-current={isCurrent ? "step" : undefined}
              className="flex flex-col items-center gap-1"
            >
              <div
                className={`flex h-9 w-9 items-center justify-center rounded-full border-2 transition-colors ${
                  isCurrent
                    ? "border-buyer-500 bg-buyer-50 text-buyer-600"
                    : isComplete
                      ? "border-buyer-500 bg-buyer-500 text-white"
                      : "border-surface-border bg-white text-navy/30"
                }`}
              >
                <Icon className="h-4 w-4" />
              </div>
              <span
                className={`text-[10px] font-medium ${isCurrent ? "text-buyer-600" : `max-sm:hidden ${isComplete ? "text-navy" : "text-navy/70"}`}`}
              >
                {step.label}
              </span>
            </div>
          </React.Fragment>
        );
      })}
      {isCancelled && (
        <div className="flex flex-col items-center gap-1 ml-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-full border-2 border-danger bg-danger-bg text-danger">
            <XCircle className="h-4 w-4" />
          </div>
          <span className="text-[10px] font-medium text-danger">Cancelled</span>
        </div>
      )}
      {isRefused && (
        <div className="flex flex-col items-center gap-1 ml-4" data-testid="timeline-refused">
          <div className="flex h-9 w-9 items-center justify-center rounded-full border-2 border-warning bg-warning-bg text-warning">
            <XCircle className="h-4 w-4" />
          </div>
          <span className="text-[10px] font-medium text-warning">Refused</span>
        </div>
      )}
    </div>
  );
}

// ─── Request-a-change modal (P5-10) ───────────────────────────────────────────
// Files a post-dispatch ChangeRequest (P5-09 engine). Deliberately shows NO
// prices anywhere (not even catalog prices in the search results): an added
// line is priced by the SERVER at approval through the one buyer pricing path
// (tier -> sticky -> promo) — a client-side preview would be a second pricing
// derivation that can drift from the merged result.

type CrFormType = "ADD_ITEM" | "CHANGE_QTY" | "REMOVE_ITEM" | "NOTE";

const CR_TYPE_OPTIONS: Array<{ value: CrFormType; label: string }> = [
  { value: "ADD_ITEM", label: "Add an item" },
  { value: "CHANGE_QTY", label: "Change a quantity" },
  { value: "REMOVE_ITEM", label: "Remove an item" },
  { value: "NOTE", label: "Note for the driver" },
];

function RequestChangeModal({
  order,
  open,
  onClose,
  onFiled,
}: {
  order: BuyerOrder;
  open: boolean;
  onClose: () => void;
  onFiled: () => void;
}) {
  const createCr = useBuyerCreateChangeRequest();
  const [type, setType] = React.useState<CrFormType>("ADD_ITEM");
  const [orderItemId, setOrderItemId] = React.useState("");
  const [qty, setQty] = React.useState(1);
  const [note, setNote] = React.useState("");
  const [formError, setFormError] = React.useState<string | null>(null);
  const [product, setProduct] = React.useState<{ id: string; name: string } | null>(null);
  const [search, setSearch] = React.useState("");
  const [searchDebounced, setSearchDebounced] = React.useState("");

  React.useEffect(() => {
    const t = setTimeout(() => setSearchDebounced(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  const showSearch = open && type === "ADD_ITEM" && !product && searchDebounced.length >= 2;
  const { data: searchResults } = useBuyerProducts(
    showSearch ? { search: searchDebounced, limit: 6 } : { limit: 0 },
  );

  // Only active, not-yet-delivered lines can be changed/removed — the server
  // hard-blocks delivered lines at approval (409 LINE_ALREADY_DELIVERED).
  const changeableLines = order.lineItems.filter(
    (li) => li.status !== "CANCELLED" && Number(li.deliveredQty ?? 0) === 0,
  );
  const selectedLine = changeableLines.find((li) => li.id === orderItemId);

  const isValid =
    type === "ADD_ITEM"
      ? !!product && qty >= 1
      : type === "NOTE"
        ? note.trim().length > 0
        : !!selectedLine && (type === "REMOVE_ITEM" || qty >= 1);

  const resetAndClose = () => {
    setType("ADD_ITEM");
    setOrderItemId("");
    setQty(1);
    setNote("");
    setProduct(null);
    setSearch("");
    setFormError(null);
    onClose();
  };

  const handleSubmit = async () => {
    if (!isValid || createCr.isPending) return;
    setFormError(null);
    try {
      await createCr.mutateAsync({
        orderId: order.id,
        type,
        ...(type === "ADD_ITEM" ? { productId: product!.id, qty } : {}),
        ...(type === "CHANGE_QTY" ? { orderItemId, qty } : {}),
        ...(type === "REMOVE_ITEM" ? { orderItemId } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onFiled();
      resetAndClose();
    } catch (err: any) {
      const code = err?.response?.data?.code;
      if (code === "EDIT_WINDOW_OPEN") {
        setFormError(
          "This order can still be edited directly — close this and use “Edit items” instead.",
        );
      } else if (code === "CHANGE_WINDOW_CLOSED") {
        setFormError(
          "The delivery run for this order has ended — changes can no longer be requested.",
        );
      } else if (code === API_ERROR_CODES.QTY_SPLIT_MISMATCH) {
        setFormError("This item's quantity didn't come through. Choose it again and resend."); // SA-1173 K3: fixed text, never the raw message
      } else if (code === API_ERROR_CODES.ORDER_WITH_CARRIER_NO_CHANGE_REQUEST) {
        setFormError(SHIPPED_ORDER_MESSAGE); // B1135: the order has shipped; there is no request to send
      } else {
        setFormError(err?.response?.data?.message ?? "Failed to send the change request.");
      }
    }
  };

  return (
    <Modal
      open={open}
      onClose={resetAndClose}
      title="Request a change"
      description="Your order is out for delivery, so changes need the seller's confirmation."
      footer={
        <>
          <Button variant="secondary" onClick={resetAndClose}>
            Cancel
          </Button>
          <Button
            className="bg-buyer-500 hover:bg-buyer-600 focus-visible:ring-buyer-500"
            onClick={handleSubmit}
            disabled={!isValid}
            loading={createCr.isPending}
          >
            Send request
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {/* Type picker */}
        <div className="grid grid-cols-2 gap-2">
          {CR_TYPE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => {
                setType(opt.value);
                setFormError(null);
                setOrderItemId("");
                setQty(1);
                setProduct(null);
                setSearch("");
              }}
              className={`rounded-lg border px-3 py-2 text-left text-sm font-medium transition-colors ${
                type === opt.value
                  ? "border-buyer-500 bg-buyer-50 text-buyer-600"
                  : "border-surface-border bg-white text-navy/70 hover:text-navy"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {/* ADD_ITEM: product search (NO prices shown) + qty */}
        {type === "ADD_ITEM" && (
          <div className="space-y-2">
            {product ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-raised px-3 py-2">
                <span className="text-sm font-medium text-navy truncate">{product.name}</span>
                <button
                  type="button"
                  onClick={() => setProduct(null)}
                  className="text-xs font-medium text-navy/60 hover:text-navy"
                >
                  Change
                </button>
              </div>
            ) : (
              <div className="relative">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy/30" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search products by name, SKU or barcode…"
                  className="w-full rounded-lg border border-surface-border bg-white py-2 pl-10 pr-4 text-sm text-navy placeholder:text-navy/70 focus:border-buyer-300 focus:outline-none focus:ring-1 focus:ring-buyer-200"
                />
              </div>
            )}
            {showSearch && (searchResults?.data?.length ?? 0) > 0 && (
              <div className="max-h-40 overflow-y-auto rounded-lg border border-surface-border bg-white shadow-lg">
                {searchResults!.data.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setProduct({ id: p.id, name: p.name });
                      setSearch("");
                    }}
                    className="flex w-full items-center gap-3 border-b border-surface-border px-3 py-2 text-left text-sm last:border-b-0 hover:bg-surface-raised"
                  >
                    <Plus className="h-4 w-4 flex-shrink-0 text-buyer-500" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-navy">{p.name}</p>
                      <p className="text-[11px] text-navy/70">
                        {p.sku ? `SKU: ${p.sku} · ` : ""}
                        {p.unit}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}
            {showSearch && searchResults?.data?.length === 0 && (
              <p className="py-1 text-center text-xs text-navy/70">No products found</p>
            )}
            {product && (
              <label className="flex items-center gap-2 text-sm text-navy">
                Quantity
                <input
                  type="number"
                  min={1}
                  value={qty}
                  onChange={(e) => setQty(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
                  className="w-20 rounded border border-surface-border bg-white px-2 py-1 text-center text-sm text-navy"
                />
              </label>
            )}
          </div>
        )}

        {/* CHANGE_QTY / REMOVE_ITEM: pick a line */}
        {(type === "CHANGE_QTY" || type === "REMOVE_ITEM") && (
          <div className="space-y-2">
            {changeableLines.length === 0 ? (
              <p className="text-sm text-navy/70">No lines on this order can still be changed.</p>
            ) : (
              <select
                value={orderItemId}
                onChange={(e) => {
                  setOrderItemId(e.target.value);
                  const li = changeableLines.find((l) => l.id === e.target.value);
                  if (li && type === "CHANGE_QTY") setQty(Math.max(1, Number(li.qty)));
                }}
                className="w-full rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy focus:border-buyer-300 focus:outline-none"
              >
                <option value="">Select an item…</option>
                {changeableLines.map((li) => (
                  <option key={li.id} value={li.id}>
                    {lineLabel(li)} (qty {Number(li.qty)})
                  </option>
                ))}
              </select>
            )}
            {type === "CHANGE_QTY" && selectedLine && (
              <label className="flex items-center gap-2 text-sm text-navy">
                New quantity
                <input
                  type="number"
                  min={1}
                  value={qty}
                  onChange={(e) => setQty(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
                  className="w-20 rounded border border-surface-border bg-white px-2 py-1 text-center text-sm text-navy"
                />
                <span className="text-xs text-navy/60">currently {Number(selectedLine.qty)}</span>
              </label>
            )}
          </div>
        )}

        {/* Note — required for NOTE, optional context otherwise */}
        <label className="block text-sm text-navy">
          {type === "NOTE" ? "Note" : "Note (optional)"}
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            maxLength={1000}
            placeholder={type === "NOTE" ? "What should the driver know?" : "Anything else?"}
            className="mt-1 w-full rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/50 focus:border-buyer-300 focus:outline-none"
          />
        </label>

        {formError && (
          <div className="flex items-center gap-2 rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger">
            <AlertTriangle className="h-4 w-4 flex-shrink-0" />
            {formError}
          </div>
        )}
      </div>
    </Modal>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

/**
 * Label / unit for a buyer-visible order line. A staff-added custom (unlisted) line has
 * `product: null` and carries its label in `name` (B586: reading `li.product.name` unguarded
 * crashed the whole page for any order containing one).
 */
const NO_LINES: BuyerOrder["lineItems"] = [];

function lineLabel(li: BuyerOrder["lineItems"][number]): string {
  return orderLineName(li) ?? "Custom item";
}

export default function BuyerOrderDetailPage() {
  const params = useParams();
  const router = useRouter();
  const { buyer, isLoading: authLoading } = useBuyerAuth();
  const sellerSlug = params.seller as string;
  const cart = useBuyerCart(buyer?.id, sellerSlug);
  const orderId = params.id as string;

  const { data: order, isLoading, isError, refetch: refetchOrder } = useBuyerOrder(orderId);
  const capabilities = useBuyerSellerCapabilities();
  // Business profiles 1B: unset seller or unreadable capability = today's route view.
  const travel = orderTravelView(order?.fulfillPath, capabilities.data, capabilities.isLoading);
  const timelineView = travel === "loading" && order?.fulfillPath !== "SHIP" ? "route" : travel;
  const cancelOrder = useBuyerCancelOrder();
  const updateItems = useBuyerUpdateOrderItems();

  const [editMode, setEditMode] = React.useState(false);
  // Row 380: the revision the editor LOADED when edit mode opened; a background refetch never moves it.
  const openedRevision = React.useRef<number | undefined>(undefined);
  const openings = React.useRef(0);
  const openedRows = React.useRef<unknown>(null);
  const [stale, setStale] = React.useState(false);
  // B1395: the row whose count just hit the limit, so its limit line shows under the stepper.
  const [limitKey, setLimitKey] = React.useState<string | null>(null);
  const [editItems, setEditItems] = React.useState<
    Array<
      BuyerEditLine & {
        productId: string;
        name: string;
        unit: string;
      }
    >
  >([]);
  const [cancelOpen, setCancelOpen] = React.useState(false);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [addSearch, setAddSearch] = React.useState("");
  const [addSearchDebounced, setAddSearchDebounced] = React.useState("");
  const [crOpen, setCrOpen] = React.useState(false);
  const { toast } = useToast();

  // Debounce product search for adding items
  React.useEffect(() => {
    const t = setTimeout(() => setAddSearchDebounced(addSearch), 300);
    return () => clearTimeout(t);
  }, [addSearch]);

  const showProductSearch = editMode && addSearchDebounced.length >= 2;
  const { data: searchResults } = useBuyerProducts(
    showProductSearch ? { search: addSearchDebounced, limit: 6 } : { limit: 0 },
  );

  // Buyer direct edit: DRAFT/PENDING only, AND the P5-08 server edit window
  // must still be open (it closes when the run dispatches). Older API without
  // editWindow falls back to the pure status check.
  const editWindowOpen =
    !!order &&
    (order.status === "DRAFT" || order.status === "PENDING") &&
    (order.editWindow?.editable ?? true);
  // A staff-added custom (unlisted) line has no product, so the buyer editor cannot list it. The
  // server keeps it anyway: `updateOrderItems`' buyer replace only deletes rows with a product
  // and ignores product-less payload entries (REG-B51) — so edit mode lists the catalog lines
  // and the custom line is left as the seller set it.
  const hasCustomLine = !!order?.lineItems.some((li) => li.status !== "CANCELLED" && !li.productId);
  const canEdit = editWindowOpen;
  // W-1187 PR-2c: the buyer arranges their own order's lines while the edit window is open (not while editing items).
  const lineOrder = useOrderLineOrder({
    orderId,
    updatedAt: order?.updatedAt,
    lineItems: order?.lineItems ?? NO_LINES,
    enabled: editWindowOpen && !editMode,
    buyer: true,
    labelOf: lineLabel,
  });
  // P5-10: change requests exist exactly where direct editing ended — mirror
  // the server's create gate (run IN_PROGRESS + order still deliverable).
  const canRequestChange =
    !!order &&
    order.routeRun?.status === "IN_PROGRESS" &&
    ["PENDING", "CONFIRMED", "OUT_FOR_DELIVERY"].includes(order.status);
  const showDeliveryProgress =
    order &&
    (order.status === "PARTIALLY_DELIVERED" ||
      order.status === "OUT_FOR_DELIVERY" ||
      order.status === "DELIVERED");
  const canCancel = canEdit;

  // W-3129: what the save would store, asked of the server; the local formula stands in, marked, until it answers.
  const { preview, busy: previewBusy } = useBuyerEditPreview(
    sellerSlug,
    orderId,
    buyerEditPayloadItems(editItems),
    openedRevision.current,
    editMode && !stale,
    openings.current,
  );
  // the save may split a row (quantity added at a new tax rate): the row shows the parts together
  const previewLine = (i: { orderItemId?: string; productId: string }) => {
    const parts = preview?.lines.filter((l) =>
      i.orderItemId
        ? l.orderItemId === i.orderItemId
        : !l.orderItemId && l.productId === i.productId,
    );
    const sum = (of: (l: NonNullable<typeof parts>[number]) => number) =>
      roundMoney(parts!.reduce((n, l) => n + of(l), 0));
    return parts?.length
      ? {
          ...parts[0],
          subtotal: sum((l) => l.subtotal),
          promoFreeUnits: sum((l) => l.promoFreeUnits ?? 0),
        }
      : undefined;
  };

  const priced = (i: (typeof editItems)[number]) => ({
    ...i,
    unitPrice: previewLine(i)?.unitPrice ?? i.unitPrice,
  });
  const amountOf = (i: (typeof editItems)[number]) => {
    const l = previewLine(i);
    if (l) return fmt(l.subtotal);
    return i.unitPrice ? fmt(buyerLineAmount(i)) : "—";
  };

  const enterEditMode = () => {
    if (!order) return;
    // Catalog lines only — see hasCustomLine.
    const active = order.lineItems.filter(
      (li) => li.status !== "CANCELLED" && li.productId && li.product,
    );
    setActionError(null);
    setStale(false);
    openedRevision.current = order.revisionNumber;
    openings.current += 1;
    setEditItems(
      (openedRows.current = active.map((li) => ({
        orderItemId: li.id,
        productId: li.productId!,
        qty: Number(li.qty),
        name: li.product!.name,
        unit: li.product!.unit,
        unitPrice: Number(li.unitPrice),
        unitsPerBox: rowPack(li),
        boxSplit: li.boxes != null || li.pieces != null,
        editUnit: seedEditRowUnit({
          orderItemId: li.id,
          qty: Number(li.qty),
          boxes: li.boxes,
          pieces: li.pieces,
          unitsPerBox: rowPack(li),
        }),
        ...(li.unitLabel ? unitLineRow(li) : {}),
        // BUY_N_GET_M snapshot + the whole-unit count it was earned at, so the
        // preview keeps the reduced subtotal the read-only row already shows.
        promoFreeUnits: li.promoFreeUnits ?? null,
        promoBaseUnits: li.promoFreeUnits
          ? Math.trunc(Number(li.boxes != null ? li.boxes : li.qty) || 0)
          : null,
      }))),
    );
    setEditMode(true);
  };

  /** B1395: set a row's count in its OWN unit (a box on a box line); the qty sent stays pieces. Never below 1. */
  const setRowCount = (item: BuyerEditLine & { productId: string }, count: number) => {
    // W-2968: a "0 Cases + 8 pcs" line may stay at 0, so "-" never adds a Case to it.
    const floor = item.unitLine?.qty === item.unitLine?.loose && item.unitLine ? 0 : 1;
    const n = Math.max(floor, Math.trunc(Number(count)) || floor);
    setLimitKey(n > editRowMax(editRowOf(item)) ? editRowKey(item) : null);
    const qty = setEditRowCount(editRowOf(item), n) + (item.unitLine?.loose ?? 0);
    const u = item.unitLine;
    // W-2968: a Case line shows the price the save will use: the stored one until the count changes.
    const price = u && { unitPrice: qty === u.qty ? u.price : (u.changedPrice ?? u.price) };
    setEditItems((prev) =>
      prev.map((i) => (editRowKey(i) === editRowKey(item) ? { ...i, qty, ...price } : i)),
    );
  };

  const handleSaveEdit = async () => {
    if (!order) return;
    setActionError(null);
    try {
      const shown = preview?.total;
      const saved = await updateItems.mutateAsync({
        orderId: order.id,
        items: buyerEditPayloadItems(editItems),
        expectedRevisionNumber: openedRevision.current,
      });
      setEditMode(false);
      // The numbers changing was the only sign the save worked; say it, and a total that moved meanwhile.
      const moved = shown != null && saved?.total != null && Number(saved.total) !== shown;
      toast({
        title: "Changes saved",
        ...(moved ? { description: `Your total is now ${fmt(Number(saved.total))}.` } : {}),
        variant: "success",
      });
    } catch (err: any) {
      const data = err?.response?.data;
      if (err?.response?.status === 409 && data?.code === "REGULATED_AUTH_REQUIRED") {
        const names = (data.blockedCategories ?? [])
          .map((b: { categoryName: string }) => b.categoryName)
          .join(", ");
        setActionError(
          `This order includes regulated items${names ? ` (${names})` : ""} that need a verified license. Submit or renew it on the Licenses page, then try again.`,
        );
        return;
      }
      if (err?.response?.status === 409 && data?.code === API_ERROR_CODES.ORDER_REVISION_STALE) {
        // Row 380: fixed copy, never the server's sentence; Reload re-reads the order.
        setStale(true);
        setActionError(
          "Someone changed this order while you were editing, so your changes weren't saved. Reload to see the latest version, then make your changes again.",
        );
        return;
      }
      if (
        err?.response?.status === 409 &&
        data?.code === API_ERROR_CODES.ORDER_EDIT_NEEDS_LINE_IDS
      ) {
        // B297 row 352: the order has more than one line for a product and this page is out of date.
        setActionError("This order has changed since you opened it. Refresh and try again.");
        return;
      }
      if (
        err?.response?.status === 409 &&
        data?.code === API_ERROR_CODES.ORDER_EDIT_DELIVERED_LINES
      ) {
        // SA-1149: part of the order was delivered; the buyer gets the one stored sentence, never the staff wording.
        setActionError(BUYER_EDIT_DELIVERED_LINES_COPY);
        return;
      }
      if (
        err?.response?.status === 409 &&
        data?.code === API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW
      ) {
        // B1659 N4: the office's next step is not the buyer's; one fixed sentence, never the server's text.
        setActionError(BUYER_EDIT_INVOICES_NEED_REVIEW_COPY);
        return;
      }
      setActionError(data?.message ?? "Failed to update order items.");
    }
  };

  // F32: refill the cart from this order and open it; the cart's Place order is the review step.
  const handleOrderAgain = () => {
    if (!order) return;
    const lines = orderAgainCartLines(order.lineItems, order.status);
    if (lines.length === 0) {
      toast({ title: "Nothing from this order can be added to your cart.", variant: "info" });
      return;
    }
    for (const line of lines) cart.addItem(line);
    router.push(`/buyer/portal/${sellerSlug}/cart`);
  };

  const handleCancel = async () => {
    if (!order) return;
    setActionError(null);
    try {
      await cancelOrder.mutateAsync(order.id);
      setCancelOpen(false);
    } catch (err: any) {
      setCancelOpen(false);
      setActionError(err?.response?.data?.message ?? "Failed to cancel order.");
    }
  };

  if (authLoading || isLoading) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="h-8 w-8 animate-spin text-buyer-500" />
      </div>
    );
  }

  if (isError || !order) {
    return (
      <div className="p-6">
        <div className="rounded-lg bg-danger-bg px-4 py-3 text-sm text-danger">
          Failed to load order.
        </div>
      </div>
    );
  }

  const figures = !editMode
    ? {
        subtotal: Number(order.subtotal),
        tax: Number(order.tax),
        levy: orderLevyOf(order),
        discount: Number(order.discountAmount),
        total: Number(order.total),
      }
    : preview && {
        subtotal: preview.subtotal,
        tax: preview.tax,
        levy: preview.categoryTax,
        shipping: preview.shippingFee,
        discount: preview.discountAmount,
        total: preview.total,
      };

  // the badges keep the page's own rule, so no answer resizes a row; a different count is said in the card
  const freeDiffers = editItems.some((i) => {
    const l = previewLine(i);
    return l && Number(l.promoFreeUnits ?? 0) !== buyerLineAmountFreeUnits(i);
  });
  const free = preview?.lines.reduce((n, l) => n + Number(l.promoFreeUnits ?? 0), 0);
  const freeNote = freeDiffers && `Includes ${free || "no"} free ${free === 1 ? "unit" : "units"}.`;

  // without figures the same rows stand, with a placeholder
  const summaryCells = summaryRows(
    figures || { subtotal: 0, tax: 0, levy: orderLevyOf(order), discount: 0, total: 0 },
  );

  return (
    <div className="p-6 max-w-4xl">
      {/* Back + header */}
      <button
        onClick={() => router.push(`/buyer/portal/${sellerSlug}/orders`)}
        className="mb-4 flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
      >
        <ArrowLeft className="h-4 w-4" /> Back to Orders
      </button>

      <div className="mb-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="text-2xl font-bold text-navy">{order.orderNumber ?? ""}</h1>
          <span data-testid="order-status-badge">
            <Badge variant={getStatusVariant(order.status)}>
              {buyerOrderStatusLabel(order, capabilities.data, capabilities.isLoading) ??
                formatStatus(order.status)}
            </Badge>
          </span>
        </div>
        <p className="text-sm text-navy/70 mt-0.5">
          Placed {formatDate(order.createdAt)}
          {order.requestedDeliveryDate && (
            <>
              {" "}
              · {travel === "pickup" ? "Pickup" : "Delivery"} requested{" "}
              {fmtCalendarDate(order.requestedDeliveryDate)}
            </>
          )}
        </p>
      </div>

      {/* Status timeline. While the seller's capability loads, a SHIP order's timeline is held
          back (no route steps flash for a ship seller); any other order shows today's timeline,
          so an unset seller's page never has a gap. */}
      {timelineView !== "loading" && (
        <div className="mb-8 rounded-xl border border-surface-border bg-white p-6">
          <OrderTimeline order={order} view={timelineView} />
          {buyerTimelineNote(timelineView) && (
            <p className="mt-3 text-xs text-navy/70" data-testid="timeline-note">
              {buyerTimelineNote(timelineView)}
            </p>
          )}
        </div>
      )}

      {/* #2095: where this delivery stands on its route (driver, stops before you, window) */}
      {travel === "route" && <DeliveryTrackingCard order={order} />}
      {/* 1B: a SHIP order of a configured seller — carrier + tracking number instead */}
      {travel === "shipment" && <ShipmentCard order={order} />}

      {/* P5-10: change requests filed after dispatch — PENDING (amber) flips to
          Approved (green) / Declined + reason (red) once resolved. */}
      {(order.changeRequests?.length ?? 0) > 0 && (
        <div className="mb-6 overflow-hidden rounded-xl border border-surface-border bg-white">
          <div className="border-b border-surface-border bg-surface-raised px-4 py-3">
            <h2 className="text-sm font-semibold text-navy">Change requests</h2>
          </div>
          <ul className="divide-y divide-surface-border">
            {order.changeRequests!.map((cr) => {
              const { title, detail } = describeChangeRequest(cr, order.lineItems);
              const outcome = describeResolution(cr);
              return (
                <li key={cr.id} className="flex items-start justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-navy">{title}</p>
                    {detail && <p className="mt-0.5 text-xs text-navy/70">{detail}</p>}
                    <p className="mt-0.5 text-[11px] text-navy/50">
                      Requested {new Date(cr.createdAt).toLocaleString()}
                    </p>
                    {outcome && (
                      <p
                        className={`mt-1 text-xs font-medium ${
                          cr.status === "DECLINED" ? "text-danger" : "text-success"
                        }`}
                      >
                        {outcome}
                      </p>
                    )}
                  </div>
                  <Badge status={cr.status} />
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* One summary card (P31): the four figures were four cards. */}
      <div
        data-testid="order-summary"
        // no scroll anchor in here: a figure cell that comes or goes must not scroll the page under a tap
        className="mb-6 rounded-xl border border-surface-border bg-white p-4 [overflow-anchor:none]"
      >
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
          {summaryCells.map((c) => (
            <div key={c.label}>
              <dt className="text-xs text-navy/70 mb-1">{c.label}</dt>
              <dd
                aria-live={c.bold ? "polite" : undefined}
                className={`text-lg ${c.bold ? "font-bold text-navy" : "text-navy/80"}`}
              >
                {figures ? c.value : <span aria-hidden="true">—</span>}
              </dd>
            </div>
          ))}
          {/* W-3129: a tap must not move the list, so while editing the card holds six figures' room
            and the longest message's, whatever it shows */}
          {editMode &&
            Array.from({ length: 6 - summaryCells.length }, (_, n) => (
              <div key={n} aria-hidden="true" className="invisible">
                <dt className="text-xs mb-1">&nbsp;</dt>
                <dd className="text-lg">&nbsp;</dd>
              </div>
            ))}
        </dl>
        {editMode && (
          <div className="mt-3 grid text-sm text-navy/70 [&>*]:[grid-area:1/1]">
            <p
              aria-hidden="true"
              data-room={`${NOT_WORKED_OUT} ${ESTIMATES}`}
              className="invisible before:content-[attr(data-room)]"
            />
            <p role="status">
              {!preview
                ? `${previewBusy ? "Working out the total…" : NOT_WORKED_OUT} ${ESTIMATES}`
                : [
                    // the list is still the one opened (any change makes a new array) and its total already differs
                    editItems === openedRows.current &&
                      preview.total !== Number(order.total) &&
                      "Saving works the order out again, so its total differs from the one before.",
                    freeNote,
                  ]
                    .filter(Boolean)
                    .join(" ")}
            </p>
          </div>
        )}
      </div>

      {order.urgent && (
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-warning/30 bg-warning-bg px-4 py-2.5 text-sm text-warning">
          <AlertTriangle className="h-4 w-4" /> This order is marked as urgent
        </div>
      )}

      {order.notes && (
        <div className="mb-4 rounded-xl border border-surface-border bg-white p-4">
          <p className="text-xs text-navy/70 mb-1">Order notes</p>
          <p className="text-sm text-navy">{order.notes}</p>
        </div>
      )}

      {/* Action error */}
      {actionError && (
        <div
          role="alert"
          className={
            stale
              ? "mb-4 flex flex-wrap items-center gap-2 rounded-lg bg-warning-bg px-4 py-2.5 text-sm text-amber-900"
              : "mb-4 flex items-center gap-2 rounded-lg bg-danger-bg px-4 py-2.5 text-sm text-danger"
          }
        >
          <AlertTriangle className="h-4 w-4 flex-shrink-0" />
          {actionError}
          {stale && (
            <Button
              size="sm"
              variant="secondary"
              className="min-h-[44px] w-full sm:w-auto"
              onClick={() => {
                setStale(false);
                setActionError(null);
                setEditMode(false);
                void refetchOrder();
              }}
            >
              Reload order
            </Button>
          )}
        </div>
      )}

      {/* Line items */}
      <div className="rounded-xl border border-surface-border bg-white overflow-hidden mb-6">
        <div className="flex items-center justify-between border-b border-surface-border bg-surface-raised px-4 py-3">
          <h2 className="text-sm font-semibold text-navy">
            Items ({order.lineItems.filter((li) => li.status !== "CANCELLED").length})
          </h2>
          {!editMode && ORDER_AGAIN_STATUSES.includes(order.status) && (
            <Button
              variant="secondary"
              size="sm"
              className="min-h-[44px]"
              onClick={handleOrderAgain}
            >
              <Repeat className="mr-1.5 h-3.5 w-3.5" /> Order again
            </Button>
          )}
          {canEdit && !editMode && (
            <Button variant="secondary" size="sm" onClick={enterEditMode}>
              <Edit3 className="mr-1.5 h-3.5 w-3.5" /> Edit items
            </Button>
          )}
          {!canEdit && canRequestChange && !editMode && (
            <Button variant="secondary" size="sm" onClick={() => setCrOpen(true)}>
              <MessageSquarePlus className="mr-1.5 h-3.5 w-3.5" /> Request a change
            </Button>
          )}
          {editMode && !stale && (
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                className="max-lg:min-h-11"
                onClick={() => setEditMode(false)}
              >
                {/* Not "Cancel": the red "Cancel order" on this page kills the order, and the two were mixed up. */}
                Discard changes
              </Button>
              <Button
                size="sm"
                className="bg-buyer-500 hover:bg-buyer-600 focus-visible:ring-buyer-500 max-lg:min-h-11"
                onClick={handleSaveEdit}
                loading={updateItems.isPending}
              >
                Save changes
              </Button>
            </div>
          )}
        </div>

        {editMode && hasCustomLine && (
          <p
            className="border-b border-surface-border bg-surface-raised px-4 py-2 text-xs text-navy/70"
            data-testid="custom-line-edit-note"
          >
            Custom items added by the seller aren&apos;t listed here — they stay on your order as
            they are.
          </p>
        )}

        {lineOrder.canMove && (
          <div className="flex justify-end border-b border-surface-border px-2 py-1">
            <SortLinesButton onSort={() => void lineOrder.sortByName()} saving={lineOrder.saving} />
          </div>
        )}
        <SortableLines
          lines={lineOrder.lines}
          onMove={lineOrder.onMove}
          enabled={lineOrder.canMove}
        >
          <div className="overflow-x-auto">
            <table className="w-full sm:min-w-[640px]">
              <thead>
                <tr className="border-b border-surface-border text-xs text-navy/70 uppercase tracking-wider">
                  <th className="px-4 py-2.5 text-left">Product</th>
                  <th className="px-4 py-2.5 text-right w-20">
                    {showDeliveryProgress ? "Ordered" : "Qty"}
                  </th>
                  {showDeliveryProgress && (
                    <>
                      <th className="px-4 py-2.5 text-right w-20">
                        {travel === "pickup" ? "Picked up" : "Delivered"}
                      </th>
                      <th className="px-4 py-2.5 text-right w-20">Remaining</th>
                    </>
                  )}
                  <th className="px-4 py-2.5 text-right w-28 max-sm:hidden">Unit Price</th>
                  <th className="px-4 py-2.5 text-right w-28">Subtotal</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-border">
                {editMode
                  ? editItems.map(priced).map((item) => (
                      <tr key={editRowKey(item)} className="hover:bg-surface-raised/50">
                        <td className="px-4 max-sm:px-2 py-3">
                          <div className="flex items-center gap-2">
                            <button
                              onClick={() =>
                                setEditItems((prev) =>
                                  prev.filter((i) => editRowKey(i) !== editRowKey(item)),
                                )
                              }
                              className="rounded p-1 text-danger/40 hover:bg-danger-bg hover:text-danger transition-colors disabled:opacity-40"
                              title="Remove item"
                              aria-label={`Remove ${item.name}`}
                              disabled={stale}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                            <span className="text-sm font-medium text-navy">{item.name}</span>
                            {/* BUY_N_GET_M: the preview subtotal already nets these off. */}
                            {buyerLineAmountFreeUnits(item) > 0 && (
                              <span className="inline-flex items-center rounded-full bg-buyer-50 px-1.5 py-0.5 text-[10px] font-semibold text-buyer-700">
                                {buyerLineAmountFreeUnits(item)} free
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 max-sm:px-2 py-3">
                          <div className="flex items-center justify-end gap-1">
                            <button
                              onClick={() => setRowCount(item, editRowCount(editRowOf(item)) - 1)}
                              disabled={stale}
                              className="rounded p-1 text-navy/70 hover:bg-surface-raised hover:text-navy max-lg:inline-flex max-lg:min-h-11 max-lg:min-w-11 max-lg:items-center max-lg:justify-center disabled:opacity-40"
                            >
                              <Minus className="h-3.5 w-3.5" />
                            </button>
                            <input
                              type="number"
                              min={
                                item.unitLine?.qty === item.unitLine?.loose && item.unitLine ? 0 : 1
                              }
                              value={editRowCount(editRowOf(item))}
                              onChange={(e) => setRowCount(item, Number(e.target.value))}
                              disabled={stale}
                              className="w-14 rounded border border-surface-border bg-white px-2 py-1 text-center text-sm text-navy max-lg:h-11 disabled:opacity-40"
                            />
                            <button
                              onClick={() => setRowCount(item, editRowCount(editRowOf(item)) + 1)}
                              disabled={stale}
                              className="rounded p-1 text-navy/70 hover:bg-surface-raised hover:text-navy max-lg:inline-flex max-lg:min-h-11 max-lg:min-w-11 max-lg:items-center max-lg:justify-center disabled:opacity-40"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          {item.unitLine && (
                            <p className="mt-1 text-right text-xs text-navy/70">
                              {item.unitLine.label}
                              {item.unitLine.loose > 0 && ` + ${item.unitLine.loose} pcs`}
                            </p>
                          )}
                          {limitKey === editRowKey(item) && (
                            <p role="status" className="mt-1 text-right text-xs text-navy/70">
                              {editRowLimitLine(editRowOf(item), {
                                unit: item.unit,
                                packLabel: item.unitLine?.label,
                              })}
                            </p>
                          )}
                        </td>
                        <td className="px-4 max-sm:px-2 py-3 text-right text-sm text-navy/70 max-sm:hidden">
                          {item.unitPrice ? fmt(item.unitPrice) : "—"}
                        </td>
                        <td className="px-4 max-sm:px-2 py-3 text-right text-sm font-medium text-navy">
                          <span className="inline-block min-w-[5.5rem]">{amountOf(item)}</span>
                        </td>
                      </tr>
                    ))
                  : lineOrder.shown.map((li) => (
                      <LineRow
                        key={li.id}
                        id={li.id}
                        movable={lineOrder.canMove}
                        className={`hover:bg-surface-raised/50 ${li.status === "CANCELLED" ? "opacity-40 line-through" : ""}`}
                      >
                        <td className={`px-4 py-3 ${lineOrder.canMove ? "relative pl-10" : ""}`}>
                          <LineHandle />
                          <p className="text-sm font-medium text-navy">{lineLabel(li)}</p>
                          <p className="text-xs text-navy/70">
                            {li.product?.unit}
                            <span className="sm:hidden"> · {fmt(Number(li.unitPrice))} each</span>
                            {li.product && li.priceType !== "STANDARD" && (
                              <span
                                className={`ml-1.5 inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                                  li.priceType === "DISCOUNTED"
                                    ? "bg-success-bg text-success"
                                    : "bg-buyer-50 text-buyer-600"
                                }`}
                              >
                                {li.priceType === "DISCOUNTED"
                                  ? "Discounted"
                                  : li.priceType === "PROMO"
                                    ? "Promo"
                                    : "Special"}
                              </span>
                            )}
                          </p>
                          {li.notes?.trim() && (
                            <LineNote note={li.notes} className="text-xs text-navy/60" />
                          )}
                          <ComponentSubLines components={li.components} />
                        </td>
                        <td className="px-4 py-3 text-right text-sm text-navy">
                          {/* B1387: the ONE shared qty text ("3 boxes", "3 Cases"), never the raw
                              piece count beside the box price; the piece total stays as a title. */}
                          <span title={li.boxes != null ? `${Number(li.qty)} pcs` : undefined}>
                            {invoiceLineQtyText(li)}
                          </span>
                          {/* BUY_N_GET_M: without this the reduced subtotal reads as a
                          pricing error to the buyer. */}
                          {Number(li.promoFreeUnits ?? 0) > 0 && (
                            <p className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-buyer-50 px-1.5 py-0.5 text-[10px] font-semibold text-buyer-700">
                              {Number(li.promoFreeUnits)} free
                            </p>
                          )}
                        </td>
                        {showDeliveryProgress && (
                          <>
                            <td className="px-4 py-3 text-right text-sm text-success font-medium">
                              {splitProgressText(li, Number(li.deliveredQty ?? 0))}
                            </td>
                            <td className="px-4 py-3 text-right text-sm">
                              {(() => {
                                const remaining = Number(li.qty) - Number(li.deliveredQty ?? 0);
                                return remaining > 0 ? (
                                  <span className="text-warning font-medium">
                                    {splitProgressText(li, remaining)}
                                  </span>
                                ) : (
                                  <span className="text-success">0</span>
                                );
                              })()}
                            </td>
                          </>
                        )}
                        <td className="px-4 py-3 text-right text-sm text-navy/70 max-sm:hidden">
                          {fmt(Number(li.unitPrice))}
                          {li.originalPrice && Number(li.originalPrice) > Number(li.unitPrice) && (
                            <span className="ml-1 text-xs strike">
                              {fmt(Number(li.originalPrice))}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right text-sm font-medium text-navy">
                          {fmt(Number(li.subtotal))}
                        </td>
                      </LineRow>
                    ))}
              </tbody>
            </table>
          </div>
        </SortableLines>

        {/* Inline product search (edit mode only) */}
        {editMode && (
          <div className="border-t border-surface-border p-4 bg-surface-raised/30">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-navy/30" />
              <input
                type="text"
                value={addSearch}
                onChange={(e) => setAddSearch(e.target.value)}
                disabled={stale}
                placeholder="Search products to add by name, SKU or barcode…"
                className="w-full disabled:opacity-40 rounded-lg border border-surface-border bg-white py-2 pl-10 pr-4 text-sm text-navy placeholder:text-navy/70 focus:border-buyer-300 focus:outline-none focus:ring-1 focus:ring-buyer-200"
              />
            </div>
            {showProductSearch && searchResults?.data && searchResults.data.length > 0 && (
              <div className="mt-2 rounded-lg border border-surface-border bg-white shadow-lg max-h-48 overflow-y-auto">
                {searchResults.data
                  .filter((p) => !editItems.some((ei) => ei.productId === p.id))
                  .map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        setEditItems((prev) => [
                          ...prev,
                          {
                            productId: p.id,
                            qty: 1,
                            name: p.name,
                            unit: p.unit,
                            unitPrice: p.buyerPrice,
                            // a new row counts packs (SA-601); the pack bounds it. Money is unchanged: no split, so qty x price.
                            unitsPerBox: p.unitsPerBox ?? null,
                            editUnit: "PACK",
                          },
                        ]);
                        setAddSearch("");
                      }}
                      className="w-full flex items-center gap-3 px-3 py-2 text-left text-sm hover:bg-surface-raised transition-colors border-b border-surface-border last:border-b-0"
                    >
                      <Plus className="h-4 w-4 text-buyer-500 flex-shrink-0" />
                      <div className="flex-1 min-w-0">
                        <p className="font-medium text-navy truncate">{p.name}</p>
                        <p className="text-[11px] text-navy/70">
                          {p.sku ? `SKU: ${p.sku} · ` : ""}
                          {p.unit} ·{" "}
                          {new Intl.NumberFormat("en-US", {
                            style: "currency",
                            currency: "USD",
                          }).format(p.buyerPrice)}
                        </p>
                      </div>
                    </button>
                  ))}
                {searchResults.data.every((p) => editItems.some((ei) => ei.productId === p.id)) && (
                  <p className="px-3 py-2 text-xs text-navy/70 text-center">
                    All results already in order
                  </p>
                )}
              </div>
            )}
            {showProductSearch && searchResults?.data?.length === 0 && (
              <p className="mt-2 text-xs text-navy/70 text-center py-2">No products found</p>
            )}
          </div>
        )}
      </div>

      {/* Actions */}
      {/* Hidden while editing items: beside "Discard changes" a red "Cancel order" was one mis-tap from losing the order. */}
      {canCancel && !editMode && (
        <div className="flex justify-end">
          <Button
            variant="danger-outline"
            className="min-h-[44px]"
            onClick={() => setCancelOpen(true)}
          >
            Cancel order
          </Button>
        </div>
      )}

      {/* Cancel confirmation */}
      <Modal
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        title="Cancel order?"
        description={`Cancel order ${order.orderNumber ?? ""}?`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setCancelOpen(false)}>
              Keep order
            </Button>
            <Button variant="danger" onClick={handleCancel} loading={cancelOrder.isPending}>
              Cancel order
            </Button>
          </>
        }
      >
        <p className="text-sm text-navy/70">
          This will cancel your order <strong>{order.orderNumber ?? ""}</strong>. This action cannot
          be undone.
        </p>
      </Modal>

      <RequestChangeModal
        order={order}
        open={crOpen}
        onClose={() => setCrOpen(false)}
        onFiled={() =>
          toast({
            title: "Change request sent",
            description: "The seller will confirm it with your driver.",
            variant: "success",
          })
        }
      />
    </div>
  );
}
