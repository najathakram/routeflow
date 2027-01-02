"use client";

import * as React from "react";
import { X, StickyNote, Pencil } from "lucide-react";
import { cn, type BadgeStatus } from "@routeflow/ui/web";
import { CasesPiecesInput } from "./CasesPiecesInput";
import { heldNote, useHeldQty, type QtyEntry } from "./use-held-qty";
import { useSumQty } from "./use-sum-qty";
import {
  computeLineSubtotal,
  isAboveListLine,
  perUnitPrice,
  pillLabel,
  unitWords,
  type UnitWords,
} from "@routeflow/pricing";
import { MarginHint } from "@/components/MarginHint";
import { MoneyInput } from "@/components/MoneyInput";
import { formatMoney } from "@/lib/format";
import { farFromListReference, farFromListText } from "@/lib/far-from-list";
import { PriceChips, PriceHistoryButton } from "@/components/PriceHistory";
import type { PackBase } from "@/lib/order-line-unit";
import type { TrackedCategory } from "@/lib/api/tracked-categories";
import { LineStockNote } from "@/components/LineStockNote";
import type { LineStockView } from "@/lib/line-stock";
import type { PriceSummaryResponse } from "@routeflow/types";
import { FlavorName } from "@/components/FlavorName";
import type { TotalsProduct } from "@/lib/totals-product";
import { useCartRowMove } from "@/components/CartRowMove";

/**
 * A single order line item, as built by `CreateOrderModal` (and, in future, the
 * scan-to-order screen — scanner-redesign-spec.md §4.1). Extracted verbatim from
 * `CreateOrderModal`'s own `LineItem` interface — kept as a standalone export so
 * every consumer of `LineItemRow` shares one shape instead of a local copy.
 */
export interface LineItemRowItem {
  tempId: string;
  /** Empty string for unlisted (ad-hoc) lines — `isUnlisted` is the real flag. */
  productId: string;
  productName: string;
  /** The product's family facts: with them the name is drawn as family and flavor. Never submitted. */
  product?: TotalsProduct;
  unit: string;
  /** U-3a: the tenant's own pack / loose-item words; null/absent = Box / Piece. */
  packLabel?: string | null;
  baseLabel?: string | null;
  listPrice: number; // standard pricePerUnit from product catalog
  specialPrice?: number; // permanent customer-specific price (from CustomerPrice)
  discountedPrice?: number; // one-time ad-hoc override (below list = discount, above = upsell)
  /** #2696(c): why the price moved — required when it moves off a special (tier) price. */
  overrideReason?: string;
  unitPrice: number; // effective price used for display totals
  priceType: "STANDARD" | "SPECIAL" | "DISCOUNTED" | "MANUAL";
  qty: number; // total pieces (authoritative)
  unitsPerBox?: number; // set when product has box packaging
  boxes?: number; // whole boxes (only when unitsPerBox is set)
  pieces?: number; // extra loose pieces (only when unitsPerBox is set)
  unitCost?: number; // Product.averageCost (per piece) — for the live margin hint
  category?: string; // for the per-category margin floor
  /** Regulated tracked-category id (null for standard products) — maps a blocked
   *  category from the 409 license guard back to the cart line. */
  trackedCategoryId?: string | null;
  /** True for a free-text, non-catalog line (sent as { name, qty, unitPrice }). */
  isUnlisted?: boolean;
  /** Optional per-line note — carried onto the invoice line (buyer-visible). */
  note?: string;
  /** Note input expanded for this row (icon toggle; note text survives collapse). */
  noteOpen?: boolean;
  /** UI-only qty entry mode for case-packed lines. NEVER submitted — the payload always
   *  carries {qty, boxes, pieces} and the per-case unitPrice. */
  sellBy?: "case" | "unit";
  /** units_v1: the non-pack unit this line sells by (`undefined` = the pack). `qty` then counts that
   *  unit and `unitPrice` is per unit — no boxes/pieces. Sent as `unitLabel`. */
  unitLabel?: string;
  /** UI-only: pieces in one `unitLabel` unit (the picked option's factor); read by the live stock note, never submitted. */
  unitFactor?: number;
  /** UI-only: the pack fields a unit switch overwrote, so choosing the pack restores them. */
  packBase?: PackBase;
}

export interface LineItemRowProps {
  item: LineItemRowItem;
  /** The product of the line right above (see `FlavorName`); the scan screen passes none. */
  above?: TotalsProduct;
  /** `lineCategory(item)` result — the caller resolves the tracked category, the
   *  row only renders the "· regulated" tag / amber left-border off it. */
  category?: TrackedCategory | null;
  /** `floorForCategory(marginConfig, item.category)` — resolved by the caller. */
  marginFloor: number;
  floorAcked: boolean;
  priceHistoryEntry?: { lastPrice: number };
  /** New-order only: shows the customer price-history popover beside the price. Omitted by vendor
   *  bills, the scan screen and read-only rows, which therefore get no button. "Use this price" must
   *  be the line's existing price-change path (`onSetDiscountedPrice`). */
  customerPriceHistory?: {
    customerId?: string | null;
    customerName?: string | null;
    onUsePrice: (price: number) => void;
    /** The order screen's ONE batched `usePriceSummary` result; the "Recent prices" chips read their
     *  line's entry from it (no per-line request). Absent = no chips. */
    summary?: PriceSummaryResponse;
    /** The order being edited/copied: its own price is never shown as history (hunt2 F6). */
    excludeOrderId?: string | null;
  };
  /** Last-scanned highlight ring (scanner-redesign-spec.md §4.1/§5.1) — unused by
   *  `CreateOrderModal`, which never passes it; reserved for the scan screen. */
  highlighted?: boolean;
  /**
   * Q09: whether this is the line the operator is working on. Only the active line shows the "Tap to change" hint (the
   * pencil already says "editable" on every line). Omitted = always active, so a caller with no notion of an
   * active line (the scan screen, other pages) keeps the hint it always had.
   */
  active?: boolean;
  /** Q09: the operator focused or tapped this line - the caller makes it the active one. */
  onActivate?: () => void;

  onQtyDelta: (delta: number) => void;
  onSetBoxes: (value: number) => void;
  onSetPieces: (value: number) => void;
  onSetUnitQty: (value: number) => void;
  onSetSellBy: (mode: "case" | "unit") => void;
  onSetDiscountedPrice: (value: number | null) => void;
  onSetToFloor: (floorPrice: number) => void;
  onAckFloor: () => void;
  onToggleNoteOpen: () => void;
  onSetNote: (note: string) => void;
  onUpdateUnlistedName: (name: string) => void;
  onUpdateUnlistedPrice: (value: number | null) => void;
  onRemove: () => void;
  /** Scan screen only (scanner-redesign-spec.md §4.1) — `CreateOrderModal` omits
   *  this; not wired to any gesture in this extraction pass. */
  onSwipeDelete?: () => void;
  /** Opens the floating price editor (scanner-redesign-spec.md §6) instead of the
   *  inline discount input. When omitted (every current caller), the price stays
   *  inline-editable exactly as it is today — this prop only adds a click target
   *  around the existing price display, it never removes the inline input. */
  onTapPrice?: () => void;
  /** #2696 (b): a typed qty for a plain (non-case) line. When given, the qty between − / + is a
   *  tap-to-type input; when omitted (other callers), it stays the read-only count it was. */
  onSetQty?: (value: number) => void;
  /** SA-1086: live stock for this line (`lineStockViews`); omitted = nothing shown. Rendered in the info column. */
  stock?: LineStockView;
  /** Optional control rendered under the price block (the order modal's "Sell by" unit picker). */
  unitSlot?: React.ReactNode;
  /** Optional content on a line of its own under the row (the family price question). */
  below?: React.ReactNode;
  /**
   * #2865 case c (SA-632): set while this line's default selling unit is not yet resolved (a PENDING line). Every
   * quantity control is disabled (aria-busy) and the row shows the tap count with "loading units", or, when the
   * ladder failed to load, a readable error and a real Retry button. `taps` is the PENDING TAP COUNT (N taps = N
   * of the default unit once it resolves), never a quantity in a guessed unit.
   */
  pendingUnit?: {
    status: "loading" | "failed";
    taps: number;
    onRetry: () => void;
    /** A Retry is in flight: the button is disabled and says so; a failed retry returns to the failed state. */
    retrying?: boolean;
  };

  /** Registers/unregisters this row's root `<li>` with the caller (e.g.
   *  `CreateOrderModal`'s `rowRefs` map, used to scroll a just-scanned/just-added
   *  row into view). Optional — a consumer with no such need omits it. */
  rowRef?: (el: HTMLLIElement | null) => void;
  /** W-1187 PR-2b: the row's id inside a `SortableLines` list; absent = no drag handle (the scan screen). */
  moveId?: string;

  // ── B1373: the counter sale lists its lines through this row. Every prop below is optional and its default is the
  // order builder's behaviour, so CreateOrderModal and vendor bills are unchanged. ──
  /** Every control on the line is disabled (the counter: an unknown sale outcome, or the sale POST in flight). */
  locked?: boolean;
  /** False = no inline "Price:" box under the price (the counter edits a price only through its own dialog). */
  inlinePrice?: boolean;
  /** Keys in the note field (the counter: Enter closes the note and hands focus back to its scan box). */
  onNoteKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  /** The note field gained focus (the counter records the text Escape puts back). */
  onNoteFocus?: () => void;
  /** The note field lost focus (the counter closes the note when focus goes nowhere, and re-arms its scan field). */
  onNoteBlur?: (e: React.FocusEvent<HTMLTextAreaElement>) => void;
  /**
   * The id of the element that says why "+" cannot add (the counter's "this line is full"): "+" is off and described by it.
   * Absent (default): "+" follows the line's lock only.
   */
  increaseBlockedBy?: string;
  /** Opening the note puts the cursor in it (the counter: the next keys are the note, never the scan box). */
  noteAutoFocus?: boolean;
  /** The note's character cap (the counter's wire note is shorter than the order's). */
  noteMaxLength?: number;
  /** The tenant hides the original (struck) price: a discounted or special line shows only the price it sells at. */
  hideOriginalPrice?: boolean;
  /**
   * Where the row turns from the two-column grid (info | actions, qty | total) into one flex line. Default `sm` (the order
   * modal); `lg` for a row that lives in a narrow column at tablet widths (the till's cart beside its payment panel).
   */
  flexFrom?: "sm" | "lg";
  /** The note and remove icons are full 44 px targets below `lg` (the counter is a touch till), like the qty steppers. */
  touchTargets?: boolean;
  /** SA-1262: the counter opts in to holding qty-box text until Enter, Tab or blur. Absent = a commit per keystroke. */
  qtyEntry?: QtyEntry;
  /** SA-1256: the quantity boxes work out a typed sum (`5*2`). The order builder's main list only; absent = number fields. */
  acceptSums?: boolean;
  /** Accessible names that say which line a control belongs to. Absent = the row's titles. */
  labels?: {
    remove?: string;
    note?: string;
    decrease?: string;
    increase?: string;
    qty?: string;
    price?: string;
  };

  // ── Read-only / order-detail variant (order-ui-redesign-spec.md §6.1) ──
  // Reserved, unused: the read-only row shipped as the sibling `LineItemRowReadOnly`
  // (this row takes 14 required edit callbacks, so a prop variant would force no-ops on
  // every read-only caller). Use that component for order-detail; these props stay only so
  // existing type imports keep compiling.
  /** When true, a future pass renders qty/price as plain text, hides the
   *  remove/note affordances and `MarginHint`, and ignores every callback above. */
  readOnly?: boolean;
  thumbnailUrl?: string | null;
  sku?: string | null;
  /** Pre-composed via `displayProductName` for the read-only path. Falls back to
   *  `item.productName` when omitted, which every current (editable) caller does. */
  displayName?: string;
  lineStatus?: BadgeStatus;
  deliveredQty?: number | null;
}

/** SA-558d: the ONE case/unit wording, shared by the row and the scan screen's PriceEditor. */
export const caseWord = (n: number | null | undefined, w: UnitWords = unitWords()) =>
  w.packFor(n ?? 0);
export const unitWord = (n: number | null | undefined, w: UnitWords = unitWords()) =>
  w.baseShortFor(n ?? 0);

/** Moved to CasesPiecesInput (O1); re-exported so existing importers (PriceEditor, CounterLinePriceEdit) are unchanged. */
export { useLooseUnitsToggle } from "./CasesPiecesInput";

/**
 * Renders one order line item: name/price display, the case/unit qty controls
 * (or a plain +/- stepper for non-boxed products), the live line total, the
 * per-line note toggle, and remove. Pure lift-and-parametrize out of
 * `CreateOrderModal.tsx`'s inline `.map()` — every branch below existed there
 * unchanged; see that file's git history for prior art. No behavior change.
 */
export function LineItemRow({
  item: li,
  above,
  category,
  marginFloor,
  floorAcked,
  priceHistoryEntry,
  customerPriceHistory,
  highlighted,
  active = true,
  onActivate,
  onQtyDelta,
  onSetBoxes,
  onSetPieces,
  onSetUnitQty,
  onSetSellBy,
  onSetDiscountedPrice,
  onSetToFloor,
  onAckFloor,
  onToggleNoteOpen,
  onSetNote,
  onUpdateUnlistedName,
  onUpdateUnlistedPrice,
  onRemove,
  unitSlot,
  below,
  stock,
  pendingUnit,
  onTapPrice,
  onSetQty,
  rowRef,
  moveId,
  locked = false,
  inlinePrice = true,
  noteMaxLength = 2000,
  onNoteKeyDown,
  onNoteFocus,
  onNoteBlur,
  increaseBlockedBy,
  noteAutoFocus = false,
  hideOriginalPrice = false,
  touchTargets = false,
  qtyEntry,
  acceptSums,
  flexFrom = "sm",
  labels,
}: LineItemRowProps) {
  // Unparseable text (NaN) is refused by the caller; the default mode keeps its `|| 0`.
  const heldUnit = useHeldQty(li.qty, onSetUnitQty, qtyEntry);
  const iconTarget = touchTargets
    ? "max-lg:inline-flex max-lg:min-h-11 max-lg:min-w-11 max-lg:items-center max-lg:justify-center"
    : "";
  const mv = useCartRowMove(moveId);
  const setDragNode = mv.setNodeRef;
  const rootRef = React.useCallback(
    (el: HTMLLIElement | null) => {
      rowRef?.(el);
      setDragNode?.(el);
    },
    [rowRef, setDragNode],
  );
  const qtyLocked = !!pendingUnit || locked;
  // F08: set when a typed quantity below 1 was raised to 1, so the row says so (cleared by the next valid quantity).
  const [qtyBelowMin, setQtyBelowMin] = React.useState(false);
  // held text commits at Enter, Tab or blur: F08's "raised to 1" note is set then, as the typed path sets it per keystroke
  const heldQty = useHeldQty(
    li.qty,
    (n) => {
      setQtyBelowMin(Number.isFinite(n) && n < 1);
      onSetQty?.(n);
    },
    qtyEntry,
  );
  const unitChange = (e: React.ChangeEvent<HTMLInputElement>) =>
    onSetUnitQty(parseInt(e.target.value, 10) || 0);
  const sumUnit = useSumQty(acceptSums, {
    committed: li.qty,
    commit: onSetUnitQty,
    plain: { value: li.qty, onChange: unitChange },
    min: 0,
    disabled: qtyLocked,
  });
  const qtyChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const typed = parseInt(e.target.value, 10);
    // F08: a typed 0 (or less) is raised to 1 by the order; say so. An emptied field (NaN) is mid-edit.
    setQtyBelowMin(Number.isFinite(typed) && typed < 1);
    onSetQty?.(typed);
  };
  const sumQty = useSumQty(acceptSums, {
    committed: li.qty,
    commit: (n) => {
      setQtyBelowMin(false); // a worked-out sum or a step is never below 1
      onSetQty?.(n);
    },
    plain: { value: li.qty, onChange: qtyChange },
    min: 1,
    disabled: qtyLocked,
  });
  const showQtyNote = qtyBelowMin && !li.unitsPerBox; // only the plain (unit-sold) stepper can type a 0
  const qtyNoteId = React.useId();
  const w = unitWords({ packLabel: li.packLabel, baseUnitLabel: li.baseLabel });
  // UX audit 2026-11-24 F32: a typed price far from list (60 for 6.00) had no words here; the order page's price edit
  // already says it. A customer's special price is not a typed slip, so it is left alone.
  const farFromList = farFromListText(
    li.unitPrice,
    farFromListReference(li.listPrice, li.priceType === "SPECIAL", false) ?? 0,
  );
  // F15/Q12: a pack line's price is per PACK, so its suffix is the same pack word as the toggle and the qty
  // (not the product's stored unit, e.g. "case" beside a "Box" toggle). A named-unit or single-unit line keeps its own unit.
  const priceUnit = li.unitsPerBox && li.unitsPerBox > 1 && !li.unitLabel ? w.pack.lower : li.unit;
  // a locked line's History is off too (a "Use" could not apply while the sale is in flight)
  const historyButton = customerPriceHistory && !li.isUnlisted && (
    <fieldset disabled={locked} className="contents">
      <PriceHistoryButton
        customerId={customerPriceHistory.customerId}
        customerName={customerPriceHistory.customerName}
        productId={li.productId || null}
        productName={li.productName}
        unitHint={li.unitLabel ?? (li.unitsPerBox && li.unitsPerBox > 1 ? "case" : li.unit)}
        packHint={li.unitsPerBox ?? null}
        onUsePrice={customerPriceHistory.onUsePrice}
        excludeOrderId={customerPriceHistory.excludeOrderId}
        focusSelector="[data-line-price-input]"
        label="History"
      />
    </fieldset>
  );
  return (
    <li
      ref={rootRef}
      style={mv.style}
      onFocusCapture={onActivate}
      onPointerDownCapture={onActivate}
      className={cn(
        // B565: under `sm` the row is a 2-column grid (info | actions, then qty | total) so
        // the boxed controls no longer squeeze the info column to ~40px at 390px. From `sm`
        // up it is the original single flex row — the grid-placement classes on the
        // children are inert inside a flex container.
        "grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-2 px-3 py-2.5",
        // B1373: a narrow column (the till's cart beside its payment panel at 768) keeps the grid up to lg.
        flexFrom === "lg" ? "lg:flex lg:items-start lg:gap-3" : "sm:flex sm:items-start sm:gap-3",
        // F9: the modal scrolls the added row `nearest`; this keeps it clear of the sticky footer and the docked draft bar.
        "scroll-mb-40",
        // Row 731: from `sm` the row is a flex line; while the qty-0 note shows it wraps so the note takes a line of its own.
        showQtyNote ? (flexFrom === "lg" ? "lg:flex-wrap" : "sm:flex-wrap") : "",
        below ? "sm:has-[>[data-line-below]:not(:empty)]:flex-wrap" : "",
        mv.rowClass,
        category ? "border-l-2 border-l-amber-300 bg-amber-50/30" : "",
        highlighted ? "ring-2 ring-brand-500" : "",
      )}
    >
      {mv.slot}
      {li.isUnlisted ? (
        // ── Unlisted (custom) line — editable name + price, no catalog data ──
        <div className="col-start-1 row-start-1 min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={li.productName}
              onChange={(e) => onUpdateUnlistedName(e.target.value)}
              placeholder="Item name"
              className="min-w-0 flex-1 rounded border border-surface-border bg-white px-2 py-1 text-sm font-medium text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
            />
            <span className="shrink-0 rounded-full bg-brand-50 px-1.5 py-0.5 text-[10px] font-medium text-brand-700 ring-1 ring-brand-200">
              Custom
            </span>
          </div>
          <div className="flex items-center gap-1">
            <span className="text-[10px] text-navy/70">Price:</span>
            <span className="flex items-center rounded border border-surface-border bg-white px-1.5 focus-within:ring-1 focus-within:ring-brand-500">
              <span className="text-navy/40 text-xs">$</span>
              <MoneyInput
                value={li.unitPrice}
                onChange={(v) => onUpdateUnlistedPrice(v)}
                className="w-16 rounded-none border-0 bg-transparent px-0 py-0.5 text-right text-xs focus:ring-0"
              />
            </span>
            <span className="text-[10px] text-navy/70">/ {li.unit}</span>
          </div>
          {(li.noteOpen || li.note?.trim()) && (
            <textarea
              rows={2}
              maxLength={noteMaxLength}
              disabled={locked}
              onKeyDown={onNoteKeyDown}
              onFocus={onNoteFocus}
              onBlur={onNoteBlur}
              autoFocus={noteAutoFocus && !!li.noteOpen}
              aria-label={labels?.note ? `Note for ${li.productName}` : undefined}
              value={li.note ?? ""}
              onChange={(e) => onSetNote(e.target.value)}
              placeholder="Flavor or note for this item (prints on invoice)"
              className="mt-1 w-full resize-y rounded border border-surface-border bg-white px-2 py-1 text-xs text-navy placeholder:text-navy/40 focus:outline-none focus:ring-1 focus:ring-brand-500"
            />
          )}
        </div>
      ) : (
        <div className="col-start-1 row-start-1 min-w-0 flex-1">
          <p className="break-words text-sm font-medium text-navy">
            <FlavorName name={li.productName} product={li.product} above={above} />
          </p>
          {/* Price display with special/discount indicators */}
          {/* Q09: the price, its pencil and the history icon share ONE row (history used to sit alone on the next row). The
              tap-to-edit target is only the price + pencil, so the history button (a sibling) never opens the editor. */}
          <div
            data-testid="line-price-row"
            className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5"
          >
            <div
              className={cn(
                "flex flex-wrap items-center gap-1.5",
                onTapPrice ? "cursor-pointer" : "",
              )}
              // F33: the price sheet hands focus back to this control when it closes.
              data-line-price-trigger={onTapPrice ? "" : undefined}
              onClick={qtyLocked ? undefined : onTapPrice}
              onKeyDown={
                onTapPrice
                  ? (e) => {
                      if (qtyLocked || (e.key !== "Enter" && e.key !== " ")) return;
                      e.preventDefault();
                      onTapPrice();
                    }
                  : undefined
              }
              aria-disabled={onTapPrice && qtyLocked ? true : undefined}
              aria-label={onTapPrice ? labels?.price : undefined}
              role={onTapPrice ? "button" : undefined}
              tabIndex={onTapPrice ? 0 : undefined}
            >
              {li.priceType === "SPECIAL" ? (
                <>
                  {/* above its list (a tier over Retail) the lower list is not struck; the pill stays */}
                  {!hideOriginalPrice &&
                    !isAboveListLine({ unitPrice: li.unitPrice, originalPrice: li.listPrice }) && (
                      <span className="text-xs text-navy/70 line-through">
                        {formatMoney(li.listPrice)}
                      </span>
                    )}
                  <span className="text-xs font-medium text-emerald-600">
                    {formatMoney(li.unitPrice)} / {priceUnit}
                  </span>
                  <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
                    Special price
                  </span>
                </>
              ) : li.priceType === "DISCOUNTED" ? (
                <>
                  {!hideOriginalPrice && (
                    <span className="text-xs text-navy/70 line-through">
                      {formatMoney(li.listPrice)}
                    </span>
                  )}
                  <span className="text-xs font-medium text-amber-600">
                    {formatMoney(li.unitPrice)} / {priceUnit}
                  </span>
                  <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200">
                    Discounted
                  </span>
                </>
              ) : li.priceType === "MANUAL" ? (
                <>
                  {/* Upsell (sold above list). Operator-only green badge;
                    no strikethrough — the base is never shown to the buyer. */}
                  <span className="text-xs font-medium text-emerald-600">
                    {formatMoney(li.unitPrice)} / {priceUnit}
                  </span>
                  <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
                    Upsell
                  </span>
                </>
              ) : (
                <span className="text-xs text-navy/70">
                  {formatMoney(li.unitPrice)} / {priceUnit}
                </span>
              )}
              {onTapPrice && (
                <>
                  <Pencil aria-label="Change price" className="h-3 w-3 text-navy/50" />
                  {active && (
                    <span
                      className={cn(
                        "text-[10px] text-navy/50 underline",
                        flexFrom === "lg" ? "lg:hidden" : "sm:hidden",
                      )}
                    >
                      Tap to change
                    </span>
                  )}
                </>
              )}
            </div>
            {historyButton && (
              <>
                {historyButton}
                <PriceChips
                  entry={customerPriceHistory?.summary?.[li.productId]}
                  unitHint={
                    li.unitLabel ?? (li.unitsPerBox && li.unitsPerBox > 1 ? "case" : li.unit)
                  }
                  packHint={li.unitsPerBox ?? null}
                  onUsePrice={customerPriceHistory!.onUsePrice}
                />
              </>
            )}
          </div>
          {/* Price per piece (when product has box packaging) */}
          {li.unitsPerBox && li.unitsPerBox > 1 && (
            <div className="mt-0.5 text-[10px] text-navy/70">
              {formatMoney(perUnitPrice(li.unitPrice, li.unitsPerBox))} / {w.base.lower}
            </div>
          )}
          {farFromList && (
            <div
              data-testid="line-price-far-from-list"
              className="mt-0.5 text-[11px] text-amber-700"
            >
              {farFromList}
            </div>
          )}
          {unitSlot && <div className="mt-1">{unitSlot}</div>}
          {stock && <LineStockNote stock={stock} />}
          {/* #2865 F2: the pending-unit status lives IN the info column (full width at every breakpoint). As a row child it
              became a fourth flex item at sm+ and was crushed between the qty controls and the total. */}
          {pendingUnit && <PendingUnitStatus pending={pendingUnit} />}
          {/* Regulated tag (regulated-items-spec: "{Category} · regulated"). */}
          {category && (
            <span className="mt-1 inline-flex items-center rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200">
              {category.name} · regulated
            </span>
          )}
          {/* One-time discount input (only when no special price already applied). #2696 (b): when
              the price is tap-to-edit (onTapPrice), the sheet owns the price — no inline box. */}
          {inlinePrice && li.priceType !== "SPECIAL" && !onTapPrice && (
            <div className="mt-1 flex items-center gap-1 flex-wrap">
              <span className="text-[10px] text-navy/70">
                {li.unitsPerBox && li.unitsPerBox > 1 ? `${w.pack.one} price:` : "Price:"}
              </span>
              <MoneyInput
                min={0}
                placeholder={li.listPrice.toFixed(2)}
                value={li.discountedPrice ?? null}
                onChange={(v) => onSetDiscountedPrice(v)}
                disabled={qtyLocked}
                data-line-price-input
                className="w-20 rounded border border-surface-border bg-white px-1.5 py-0.5 text-xs text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
              />
              {priceHistoryEntry && priceHistoryEntry.lastPrice !== li.listPrice && (
                <span className="text-[10px] text-navy/50">
                  Last: {formatMoney(priceHistoryEntry.lastPrice)}
                </span>
              )}
            </div>
          )}
          {/* Live cost & margin — the negotiation floor (shared
              component; tapping the cost opens cost history) */}
          <div className="mt-0.5">
            <MarginHint
              unitPrice={li.unitPrice}
              unitCost={li.unitCost}
              unitsPerBox={li.unitsPerBox}
              productId={li.productId || undefined}
              floor={marginFloor}
              acked={floorAcked}
              onSetToFloor={onSetToFloor}
              onSellAnyway={onAckFloor}
            />
          </div>
          {(li.noteOpen || li.note?.trim()) && (
            <textarea
              rows={2}
              maxLength={noteMaxLength}
              disabled={locked}
              onKeyDown={onNoteKeyDown}
              onFocus={onNoteFocus}
              onBlur={onNoteBlur}
              autoFocus={noteAutoFocus && !!li.noteOpen}
              aria-label={labels?.note ? `Note for ${li.productName}` : undefined}
              value={li.note ?? ""}
              onChange={(e) => onSetNote(e.target.value)}
              placeholder="Flavor or note for this item (prints on invoice)"
              className="mt-1 w-full resize-y rounded border border-surface-border bg-white px-2 py-1 text-xs text-navy placeholder:text-navy/40 focus:outline-none focus:ring-1 focus:ring-brand-500"
            />
          )}
        </div>
      )}
      {/* Qty controls */}
      {li.unitsPerBox ? (
        // Not #2080 — a narrower 320px glitch found alongside it: the grid's `minmax(0,1fr)`
        // track resolves to ~170-182px there, and a `min-w-[190px]` floor forced this column
        // past it. `min-w-0` below `sm` lets the column shrink; its CONTENT fits the shrunk
        // track because the cases/units row below wraps (spec 56 measures the content, not
        // this box). `sm:min-w-[190px]` keeps desktop unchanged.
        <fieldset
          data-testid="line-qty-controls"
          disabled={qtyLocked}
          aria-busy={qtyLocked}
          aria-label={
            pendingUnit
              ? "Line quantity controls, locked while the selling unit loads"
              : qtyLocked
                ? "Line quantity controls, locked"
                : "Line quantity controls"
          }
          className="col-start-1 row-start-2 m-0 flex min-w-0 flex-col gap-0.5 border-0 p-0 sm:min-w-[190px]"
        >
          {/* Case | Unit sell-by toggle — UI-only; the payload always
              carries {qty, boxes, pieces} regardless of the mode. */}
          <div className="inline-flex self-start overflow-hidden rounded border border-surface-border text-[10px] font-medium">
            <button
              type="button"
              disabled={qtyLocked}
              onClick={() => onSetSellBy("case")}
              aria-label={pillLabel(w.pack.one) === w.pack.one ? undefined : w.pack.one}
              title={pillLabel(w.pack.one) === w.pack.one ? undefined : w.pack.one}
              className={cn(
                "max-w-[104px] truncate whitespace-nowrap px-1.5 py-0.5 transition-colors",
                touchTargets && "max-lg:min-h-11",
                (li.sellBy ?? "case") === "case"
                  ? "bg-brand-500 text-white"
                  : "bg-white text-navy/70 hover:bg-surface-raised",
              )}
            >
              {pillLabel(w.pack.one)}
            </button>
            <button
              type="button"
              disabled={qtyLocked}
              onClick={() => onSetSellBy("unit")}
              aria-label={pillLabel(w.base.one) === w.base.one ? undefined : w.base.one}
              title={pillLabel(w.base.one) === w.base.one ? undefined : w.base.one}
              className={cn(
                "max-w-[104px] truncate whitespace-nowrap border-l border-surface-border px-1.5 py-0.5 transition-colors",
                touchTargets && "max-lg:min-h-11",
                li.sellBy === "unit"
                  ? "bg-brand-500 text-white"
                  : "bg-white text-navy/70 hover:bg-surface-raised",
              )}
            >
              {pillLabel(w.base.one)}
            </button>
          </div>
          {li.sellBy === "unit" ? (
            <div className="flex items-center gap-1.5">
              <input
                disabled={qtyLocked}
                type="number"
                min={0}
                value={li.qty}
                data-qty-box=""
                onChange={unitChange}
                onFocus={(e) => e.target.select()}
                className={cn(
                  "w-16 rounded border border-surface-border bg-white px-1.5 py-1 text-center text-sm font-semibold text-navy focus:outline-none focus:ring-1 focus:ring-brand-500",
                  touchTargets && "w-20 max-lg:min-h-11",
                )}
                title={`Total ${w.base.lowerOther}`}
                {...heldUnit}
                {...sumUnit.input}
              />
              <span
                className="min-w-0 truncate text-xs text-navy/70"
                title={w.isDefaultBase ? undefined : w.base.other}
              >
                {w.base.short.other}
              </span>
            </div>
          ) : (
            <CasesPiecesInput
              boxes={li.boxes}
              pieces={li.pieces}
              unitsPerBox={li.unitsPerBox}
              words={w}
              disabled={qtyLocked}
              touchTargets={touchTargets}
              qtyEntry={qtyEntry}
              acceptSums={acceptSums}
              onSetBoxes={onSetBoxes}
              onSetPieces={onSetPieces}
            />
          )}
          {heldNote(heldUnit)}
          {sumUnit.note}
          <span className="text-[10px] text-navy/30">
            1 {w.pack.lower} = {li.unitsPerBox} {w.base.short.other}
            {li.qty > 0 && (
              <>
                {" "}
                ·{" "}
                <span className="font-medium text-navy/70">
                  {li.qty} {w.baseShortFor(li.qty)} total
                </span>
              </>
            )}
          </span>
        </fieldset>
      ) : (
        <fieldset
          disabled={qtyLocked}
          aria-busy={qtyLocked}
          aria-label={
            pendingUnit
              ? "Line quantity controls, locked while the selling unit loads"
              : qtyLocked
                ? "Line quantity controls, locked"
                : "Line quantity controls"
          }
          className="col-start-1 row-start-2 m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0"
        >
          {/* Q13: 24 px at lg+ (a pointer), 44 px below lg (390 phone and 768 tablet are touch). */}
          <button
            type="button"
            onClick={() => {
              setQtyBelowMin(false);
              onQtyDelta(-1);
            }}
            disabled={li.qty <= 1 || qtyLocked}
            aria-label={labels?.decrease}
            className="flex h-6 w-6 items-center justify-center rounded border border-surface-border text-sm text-navy/70 hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-30 transition-colors max-lg:h-11 max-lg:w-11 max-lg:text-lg"
          >
            −
          </button>
          {onSetQty ? (
            <input
              disabled={qtyLocked}
              type="number"
              inputMode="numeric"
              data-qty-box=""
              min={1}
              value={li.qty}
              onChange={qtyChange}
              onFocus={(e) => e.target.select()}
              // pinned KEEP literal (unit-vocabulary.pins): the order path's name; the till names its own line
              aria-label="Quantity"
              {...(labels?.qty ? { "aria-label": labels.qty } : null)}
              aria-describedby={qtyBelowMin ? qtyNoteId : undefined}
              {...heldQty}
              {...sumQty.input}
              className={cn(
                "h-6 w-10 max-lg:h-11 max-lg:w-14 max-lg:text-base rounded border border-surface-border bg-white px-1 text-center text-sm font-semibold text-navy [appearance:textfield] focus:outline-none focus:ring-1 focus:ring-brand-500 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none",
                // the till caps a line at 100,000 pieces: a six-digit count must fit
                touchTargets && "w-20 max-lg:w-20",
              )}
            />
          ) : (
            <span className="w-8 text-center text-sm font-semibold text-navy">{li.qty}</span>
          )}
          <button
            type="button"
            disabled={qtyLocked || !!increaseBlockedBy}
            aria-label={labels?.increase}
            aria-describedby={increaseBlockedBy}
            onClick={() => {
              setQtyBelowMin(false);
              onQtyDelta(1);
            }}
            className="flex h-6 w-6 items-center justify-center rounded border border-surface-border text-sm text-navy/70 hover:bg-surface-raised transition-colors max-lg:h-11 max-lg:w-11 max-lg:text-lg"
          >
            +
          </button>
          {heldNote(heldQty)}
          {sumQty.note}
        </fieldset>
      )}
      {/* Line total */}
      <span
        data-testid="line-total"
        className="col-start-2 row-start-2 self-center text-right text-sm font-semibold text-navy sm:w-16 sm:self-auto"
      >
        {formatMoney(
          computeLineSubtotal({
            unitPrice: li.unitPrice,
            qty: li.qty,
            boxes: li.boxes ?? null,
            pieces: li.pieces ?? null,
            unitsPerBox: li.unitsPerBox ?? null,
          }),
        )}
      </span>
      <div
        data-testid="line-actions-column"
        className="col-start-2 row-start-1 flex shrink-0 items-start gap-2 sm:gap-3"
      >
        <button
          type="button"
          onClick={onToggleNoteOpen}
          disabled={locked}
          aria-label={labels?.note}
          aria-expanded={labels?.note ? !!(li.noteOpen || li.note?.trim()) : undefined}
          className={cn(
            "shrink-0 rounded p-1 transition-colors hover:bg-surface-raised disabled:opacity-40",
            iconTarget,
            li.note?.trim() ? "text-brand-500" : "text-navy/30 hover:text-navy",
          )}
          title="Add flavor / note"
        >
          <StickyNote className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onRemove}
          disabled={locked}
          aria-label={labels?.remove}
          className={cn(
            "shrink-0 rounded p-1 text-navy/30 hover:bg-surface-raised hover:text-danger transition-colors disabled:opacity-40",
            iconTarget,
          )}
          title="Remove"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {/* Row 731 (F08): the qty-0 note is a full-row sibling of the qty controls, NOT inside the qty fieldset: its
          max-content width inside that flex-wrap box widened the qty column and collapsed the name/price column. Last in
          the DOM so it takes its own line (grid: row 3 across both columns; flex from sm: a full-basis wrapped line). */}
      {showQtyNote && (
        <p
          id={qtyNoteId}
          role="status"
          className="col-span-full row-start-3 text-[11px] leading-snug text-amber-700 sm:basis-full"
        >
          Quantity must be at least 1. Remove the line to drop it.
        </p>
      )}
      {below && (
        <div
          data-line-below
          className="col-span-full empty:hidden sm:basis-full"
          // The order form's keydown rule cancels Enter, a button's own press too: keep a plain Enter here.
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) e.stopPropagation();
          }}
        >
          {below}
        </div>
      )}
    </li>
  );
}

/** The pending-unit status under a locked quantity: the tap count + "loading units", or the failure + a real Retry button. */
export function PendingUnitStatus({
  pending,
}: {
  pending: NonNullable<LineItemRowProps["pendingUnit"]>;
}) {
  return pending.status === "failed" ? (
    <div
      role="alert"
      data-testid="pending-unit-status"
      className="mt-1 flex w-full flex-wrap items-center gap-2 text-xs text-danger"
    >
      <span>{pending.taps} added · Couldn&apos;t load the selling units.</span>
      <button
        type="button"
        onClick={pending.onRetry}
        // #2865 F2: the order form's keydown rule preventDefaults Enter (no implicit submit), which also cancels a
        // button's native Enter activation. Stop only THIS button's Enter from reaching it; every other control keeps it.
        onKeyDown={(e) => {
          if (e.key === "Enter") e.stopPropagation();
        }}
        disabled={pending.retrying}
        aria-busy={pending.retrying || undefined}
        className="rounded border border-danger/40 px-2 py-0.5 font-medium hover:bg-danger/10 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-60"
      >
        {pending.retrying ? "Retrying…" : "Retry"}
      </button>
    </div>
  ) : (
    <div
      role="status"
      aria-live="polite"
      data-testid="pending-unit-status"
      className="mt-1 w-full text-xs text-navy/60"
    >
      {pending.taps} · loading units
    </div>
  );
}
