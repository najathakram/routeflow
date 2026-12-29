"use client";

import * as React from "react";
import { ChevronDown, Search, X, Check } from "lucide-react";
import { cn, mergeRefs } from "@routeflow/ui/web";
import { useListboxNav } from "@/lib/use-listbox-nav";
import { useProducts } from "@/lib/api/products";
import { displayProductName } from "@/lib/product-display";
import { AnchoredList, isInsideAnchoredList } from "./AnchoredList";
import { isFamilyProduct, sellableFlat } from "@/lib/product-search-groups";
import {
  archivedMessage,
  resolveProductByCode,
  SCAN_LOOKUP_TIMEOUT_MS,
} from "@/lib/barcode-resolve";
import { typedInto } from "@/lib/scan-in-field";

interface PickerProduct {
  id: string;
  name: string;
  sku?: string;
  isActive?: boolean;
  /** STANDARD | FAMILY | VARIANT | RECIPE: a FAMILY is a container and is never offered as a line. */
  kind?: string | null;
  /** Selling unit label (shown beside the name so two pack sizes are told apart). */
  unit?: string;
  /** Nested variants of a FAMILY row (async mode flattens them under the parent's name). */
  variants?: PickerProduct[];
  /** Optional richer fields — populated by /products rows, used by the floating preview. */
  barcode?: string;
  variantName?: string | null;
  parentProductId?: string | null;
  /** `{ name: string }` (not optional-name) so this satisfies displayProductName's DisplayProductLike. */
  parent?: { name: string } | null;
  pricePerUnit?: string | number;
  thumbnailUrl?: string | null;
  /**
   * Cost-side fields — a boxed product's invoice line is priced per CASE,
   * not per piece, so callers need `unitsPerBox` alongside `averageCost` to
   * prefill the CASE cost (avg × unitsPerBox) instead of the piece cost.
   * Populated by `/products` rows; absent from the narrow static-mode lists.
   */
  unitsPerBox?: number | null;
  averageCost?: string | number | null;
  standardCost?: string | number | null;
}

interface SearchableProductPickerProps {
  value: string;
  /** `swappedFrom`: an exact code took over from the row an Enter had picked by name. */
  onChange: (productId: string, product?: PickerProduct, swappedFrom?: PickerProduct) => void;
  /** Static mode source list. Optional so pure-async call sites can omit it. */
  products?: PickerProduct[];
  /** Product IDs to hide (e.g., the products being moved into this picker's parent) */
  excludeIds?: string[];
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  /**
   * Why the field is disabled, drawn INSIDE the field over the (empty) input: no extra line, so the row keeps its
   * height. The span is mounted whenever this prop is given (pass "" for no reason) so the DOM does not change when a
   * reason appears; the input's aria-describedby points at it only while it has text.
   */
  disabledHint?: string;
  /** Optional empty-state hint (e.g., "No standalone products yet — create one first") */
  emptyHint?: string;
  /**
   * Exposes the search <input> so a keyboard-wedge BarcodeScannerButton can
   * listen on it (its wedge mode attaches a keydown listener to this ref).
   */
  inputRef?: React.RefObject<HTMLInputElement | null>;
  /**
   * Async mode: instead of filtering the static `products` prop, debounce the
   * typed search and query the server (`GET /products`) for the whole
   * catalog — the `products` prop static list is capped (callers commonly
   * pass a 1000-row page) so a product beyond that cap is otherwise
   * unfindable. The fetch only runs while the dropdown is OPEN — a scan
   * review table can render dozens of these pickers at once, and only the
   * one the operator has open should be hitting the network.
   */
  async?: boolean;
  /**
   * Closed-state label to show for the current selection when it isn't
   * present in the static `products` prop / hasn't been fetched yet (async
   * mode) — e.g. the scanned line's OCR description or matched product name.
   */
  selectedLabel?: string;
  /**
   * Floating side panel showing the full detail (name/SKU/barcode/price/
   * thumbnail) of the highlighted option, positioned next to the popup so
   * long composed names never need truncating. Defaults to on.
   */
  preview?: boolean;
  /**
   * W-3302: an exact code this line does not take: it has a product already, or it can't be found any more (the next
   * code is in the field, the line was removed). Without it such a code changes the line, or is dropped.
   */
  onCode?: (product: PickerProduct) => void;
  /** Every lookup of an entered code. It gives the code that was not found; `said` when the note under the field says so. */
  onLookup?: (
    code: string,
    lookup: Promise<{ code: string; title: string; said: boolean } | undefined>,
  ) => void;
}

// A stable empty default: a fresh `[]` per render would change `sourceProducts` every render and
// (with the flattened async list now a new array too) loop the preview-position effect.
const NO_PRODUCTS: PickerProduct[] = [];
let pickersGone = 0; // lists keyed by position unmount the LAST picker, whichever line was removed
const LOOKUP_FAILED = "Couldn't look up that code. Check your connection and try again.";

/**
 * A real searchable combobox that replaces the native `<select>` for product
 * pickers. Native selects don't support type-to-search reliably across browsers
 * and clip badly inside modals — this gives us:
 *   - search input filters by name AND SKU (case-insensitive) — or, in async
 *     mode, a debounced server-side search across the whole catalog
 *   - keyboard arrow / enter / escape navigation
 *   - click outside to close
 *   - clear button when a product is selected
 *   - a floating preview panel for the highlighted option
 */
export function SearchableProductPicker({
  value,
  onChange,
  products = NO_PRODUCTS,
  excludeIds,
  placeholder = "Search products…",
  className,
  disabled,
  disabledHint,
  emptyHint,
  inputRef: externalInputRef,
  async: asyncMode,
  selectedLabel,
  preview = true,
  onCode,
  onLookup,
}: SearchableProductPickerProps) {
  const [open, setOpen] = React.useState(false);
  const [search, setSearch] = React.useState("");
  const [debouncedSearch, setDebouncedSearch] = React.useState("");
  const containerRef = React.useRef<HTMLDivElement>(null);
  const listId = React.useId();
  const hintId = React.useId();
  const showHint = !!disabled && !!disabledHint;
  const inputRef = React.useRef<HTMLInputElement>(null);

  const excludeSet = React.useMemo(() => new Set(excludeIds ?? []), [excludeIds]);

  const typing = React.useRef(false); // true until the debounce fires, even when the same code is typed again
  // Debounce the typed search so async mode doesn't fire a request per keystroke.
  React.useEffect(() => {
    const t = setTimeout(() => {
      typing.current = false;
      setDebouncedSearch(search);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  // Async mode: search the whole catalog server-side, only while this picker
  // is open (the `enabled` gate matters — a scan table can render ~50 of
  // these, only the OPEN one may fetch).
  const { data: asyncData, isLoading } = useProducts(
    {
      search: debouncedSearch || undefined,
      isActive: true,
      includeVariants: true,
      limit: 50,
    },
    { enabled: !!asyncMode && open },
  );

  // Async mode picks a sellable product: a FAMILY row is replaced by its variants (named under the
  // parent) and is never itself offered (B1215 C7). Static mode is caller-curated (it also serves
  // the "choose a parent" pickers, which need families), so it is left alone.
  const sourceProducts = React.useMemo<PickerProduct[]>(
    () => (asyncMode ? sellableFlat<PickerProduct>(asyncData?.data ?? []) : products),
    [asyncMode, asyncData, products],
  );

  const visibleProducts = React.useMemo(() => {
    if (asyncMode) {
      // The server already filtered by (debounced) search — just drop excludes.
      return sourceProducts.filter((p) => !excludeSet.has(p.id)).slice(0, 200);
    }
    const q = search.trim().toLowerCase();
    return sourceProducts
      .filter((p) => !excludeSet.has(p.id))
      .filter((p) => {
        if (!q) return true;
        if (displayProductName(p).toLowerCase().includes(q)) return true;
        if (p.sku && p.sku.toLowerCase().includes(q)) return true;
        return false;
      })
      .slice(0, 200); // safety cap so very large catalogs don't kill the DOM
  }, [asyncMode, sourceProducts, excludeSet, search]);

  const selected = React.useMemo(
    () => sourceProducts.find((p) => p.id === value),
    [sourceProducts, value],
  );

  // Async selections are often NOT in the current (debounced, 50-row) page —
  // fall back to the caller-supplied label instead of blanking the field.
  const hasSelection = asyncMode ? !!value : !!selected;
  const closedLabel = asyncMode
    ? (selectedLabel ?? (selected ? displayProductName(selected) : ""))
    : selected
      ? displayProductName(selected)
      : "";

  // Click outside to close
  React.useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node) &&
        !isInsideAnchoredList(e.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const nav = useListboxNav<PickerProduct>({
    items: visibleProducts,
    open,
    onPick: (p) => handleSelect(p),
    onClose: () => setOpen(false),
    resetKey: search,
    initial: 0,
    idPrefix: "product-picker",
  });
  const highlight = nav.highlight;
  const setHighlight = nav.setHighlight;

  // Floating preview panel position, recomputed whenever the open/highlighted
  // option changes. `position: fixed` so it escapes the `overflow-y-auto`
  // containers both scan surfaces render pickers inside (which clip absolute
  // descendants).
  const [previewPos, setPreviewPos] = React.useState<{ left: number; top: number } | null>(null);

  React.useEffect(() => {
    if (!open || !preview || !visibleProducts[highlight] || !containerRef.current) {
      setPreviewPos(null);
      return;
    }
    const rect = containerRef.current.getBoundingClientRect();
    const panelWidth = 280;
    const panelMax = 320;
    let left = rect.right + 8;
    if (left + panelWidth > window.innerWidth - 8) {
      left = rect.left - panelWidth - 8;
    }
    const top = Math.min(rect.top, window.innerHeight - panelMax - 8);
    setPreviewPos({ left, top });
  }, [open, preview, highlight, visibleProducts]);

  const arrowedRows = React.useRef<PickerProduct[] | null>(null);
  const lookup = React.useRef(0);
  const entered = React.useRef(-1); // the newest lookup, also when typing or a pick has ended it
  const dropped = React.useRef(-1); // the lookup of the text in the field, ended by a pick or Escape: it never counts
  const drop = () => void (dropped.current = lookup.current++);
  const [lookupNote, setLookupNote] = React.useState("");
  const held = React.useRef(value);
  held.current = value;

  const handleSelect = (p: PickerProduct, from?: PickerProduct) => {
    drop(); // any pick ends a pending lookup
    setLookupNote("");
    if (from) onChange(p.id, p, from);
    else onChange(p.id, p);
    setSearch("");
    setOpen(false);
  };

  // W-3265: a scan beats the debounce, and a failed lookup answers nothing: Enter looks up then.
  const unsettled = () =>
    !!asyncMode &&
    (typing.current || search !== debouncedSearch || isLoading || lookupNote === LOOKUP_FAILED);
  React.useEffect(() => () => void (pickersGone++, lookup.current++), []);
  const selectRef = React.useRef(handleSelect); // the newest onChange: the row may change while we wait
  selectRef.current = handleSelect;
  // `named`: the row this Enter already picked. Only an exact code for another product takes its place.
  const pickByCode = async (code: string, named?: PickerProduct) => {
    const asked = (entered.current = ++lookup.current);
    const expected = named ? named.id : value;
    setLookupNote("");
    const gone = pickersGone;
    const opts = { timeoutMs: SCAN_LOOKUP_TIMEOUT_MS };
    const hit = await resolveProductByCode<PickerProduct>(code, opts).catch(() => null);
    if (asked === dropped.current) return;
    const newest = asked === lookup.current;
    if (newest) lookup.current++; // it is out no more
    const one = hit?.notFound || hit?.ambiguous || hit?.archived ? undefined : hit?.product;
    const usable = one && !isFamilyProduct(one) && !excludeSet.has(one.id) && one.id !== named?.id;
    const here = newest && held.current === expected && gone === pickersGone;
    if (onCode && usable && !named && (value || !here)) {
      onCode(one);
      if (!newest) return;
      setSearch("");
      return void setOpen(false);
    }
    // Ended by typing or a pick: nothing to say. Ended by the next code: the caller names this one.
    if (!newest && (named || usable || entered.current === asked)) return;
    if (newest && hit && !hit.archived) {
      if (held.current !== expected) return; // the line moved on: never write over it
      if (usable && gone === pickersGone) return void selectRef.current(one, named);
      if (named) return;
    }
    const none = `No product was picked for "${code.trim()}".`;
    const title = !hit ? LOOKUP_FAILED : hit.archived ? archivedMessage(hit.product) : none;
    if (newest) setLookupNote(title);
    if (named) return;
    const failed = `Scan lookup failed for ${code.trim()}. Scan it again.`;
    return { code, title: hit ? title : failed, said: newest };
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // B672 audit: a wedge-scan Enter (BarcodeScannerButton, when this input carries a companion
    // scanner via `inputRef`) already called preventDefault() and handled itself — this handler
    // must not also treat it as a manual Enter (opening the dropdown / picking the highlighted
    // row), or a real scan double-fires.
    if (e.key === "Escape") drop();
    if (onCode && e.key.length === 1) lookup.current++; // typed again, also a code that is one character long
    if (e.defaultPrevented && e.key !== "Escape") return; // Escape: see use-listbox-nav (a window marks it handled)
    if (open && e.key === "Tab") {
      setOpen(false); // W-694: keyboard focus leaves the field, so the list must not stay open
      return;
    }
    if (!open && (e.key === "ArrowDown" || e.key === "Enter")) {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") arrowedRows.current = sourceProducts;
    const arrowed = arrowedRows.current === sourceProducts;
    const again = !!onCode && entered.current === lookup.current; // a second Enter for the same scan
    if (open && e.key === "Enter" && (again || unsettled()) && !arrowed && search.trim()) {
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (again) return;
      e.currentTarget.select(); // the next scan replaces this code instead of adding to it
      const row = visibleProducts[highlight];
      const text = search.trim().toLowerCase();
      const named = row && displayProductName(row).toLowerCase().includes(text) ? row : undefined;
      if (named) handleSelect(named);
      const found = pickByCode(search, named);
      onLookup?.(search, found);
      return;
    }
    if (!nav.onKeyDown(e) && e.key === "Enter") e.preventDefault(); // Enter never submits an enclosing form
  };

  const inputEl = (
    <input
      ref={mergeRefs(inputRef, externalInputRef)}
      type="text"
      value={open ? search : closedLabel}
      placeholder={hasSelection || showHint ? "" : placeholder}
      onChange={(e) => {
        // The shut field shows the product's name; a scan types behind it.
        const text = onCode && !open ? typedInto(e.target, closedLabel) : e.target.value;
        arrowedRows.current = null;
        typing.current = text !== search;
        lookup.current++;
        setLookupNote("");
        setSearch(text);
        if (!open) setOpen(true);
      }}
      onFocus={() => setOpen(true)}
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null;
        // W-694: focus moved to another control (not our own list) — close.
        if (next && !containerRef.current?.contains(next) && !isInsideAnchoredList(next)) {
          setOpen(false);
        }
      }}
      onKeyDown={handleKeyDown}
      aria-controls={open ? listId : undefined}
      aria-activedescendant={
        open && visibleProducts[highlight] ? `${listId}-${highlight}` : undefined
      }
      disabled={disabled}
      aria-describedby={showHint ? hintId : undefined}
      className="flex-1 bg-transparent text-sm text-navy placeholder:text-navy/30 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
    />
  );

  return (
    <div ref={containerRef} className={cn("relative", className)}>
      <div
        className={cn(
          "flex items-center gap-2 rounded-lg border border-surface-border bg-white px-2.5 py-1.5 transition-colors focus-within:border-transparent focus-within:ring-2 focus-within:ring-brand-500",
          disabled && "cursor-not-allowed bg-surface-raised",
          open && "ring-2 ring-brand-500",
        )}
      >
        <Search className={cn("h-3.5 w-3.5 shrink-0 text-navy/70", disabled && "opacity-60")} />
        {disabledHint === undefined ? (
          inputEl
        ) : (
          <div className="relative flex min-w-0 flex-1">
            {inputEl}
            <span
              id={hintId}
              title={showHint ? disabledHint : undefined}
              className="pointer-events-none absolute inset-x-0 top-1/2 block -translate-y-1/2 truncate text-xs text-navy/70"
            >
              {showHint ? disabledHint : ""}
            </span>
          </div>
        )}
        {hasSelection && !open ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onChange("");
            }}
            disabled={disabled}
            className="rounded p-0.5 text-navy/30 transition-colors hover:bg-surface-raised hover:text-navy"
            title="Clear selection"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : (
          <ChevronDown
            className={cn(
              "h-3.5 w-3.5 text-navy/70 transition-transform",
              open && "rotate-180",
              disabled && "opacity-60",
            )}
          />
        )}
      </div>

      {lookupNote && (
        <p role="alert" className="px-3 py-1 text-xs text-danger">
          {lookupNote}
        </p>
      )}

      {/* keyed by the note: it moves the field's lower edge, so the open list is placed again */}
      <AnchoredList
        key={lookupNote}
        anchorRef={containerRef}
        open={open}
        id={listId}
        maxHeight={288}
      >
        {visibleProducts.length === 0 ? (
          <p className="px-3 py-2 text-xs text-navy/70">
            {search.trim() ? "No matches." : (emptyHint ?? "No products yet.")}
          </p>
        ) : (
          <>
            <p className="border-b border-surface-border px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-navy/70">
              {visibleProducts.length} result{visibleProducts.length === 1 ? "" : "s"}
              {sourceProducts.length > visibleProducts.length + excludeSet.size && (
                <> of {sourceProducts.length - excludeSet.size}</>
              )}
            </p>
            <ul role="listbox">
              {visibleProducts.map((p, idx) => (
                <li
                  key={p.id}
                  id={`${listId}-${idx}`}
                  role="option"
                  aria-selected={p.id === value}
                  onMouseDown={(e) => {
                    // mousedown so it fires before the input loses focus / closes
                    e.preventDefault();
                    handleSelect(p);
                  }}
                  onMouseEnter={() => setHighlight(idx)}
                  className={cn(
                    "flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-sm transition-colors",
                    idx === highlight
                      ? "bg-brand-50 text-brand-700"
                      : "text-navy hover:bg-surface-raised",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 break-words" title={displayProductName(p)}>
                      {displayProductName(p)}
                    </p>
                    {(p.sku || p.unit) && (
                      <p className="truncate text-[11px] text-navy/70">
                        {[p.sku ? `SKU: ${p.sku}` : null, p.unit].filter(Boolean).join(" · ")}
                      </p>
                    )}
                  </div>
                  {p.isActive === false && (
                    <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-navy/70">
                      Inactive
                    </span>
                  )}
                  {p.id === value && <Check className="h-3.5 w-3.5 shrink-0 text-brand-600" />}
                </li>
              ))}
            </ul>
          </>
        )}
      </AnchoredList>

      {open && preview && previewPos && visibleProducts[highlight] && (
        <ProductPreviewPanel
          product={visibleProducts[highlight]}
          left={previewPos.left}
          top={previewPos.top}
        />
      )}
    </div>
  );
}

/**
 * Fixed-position side card showing the full detail of the highlighted
 * option — full (composed) name with no truncation, SKU, barcode, price,
 * and thumbnail. Every field is optional, so it degrades gracefully to a
 * name-only card for the narrow static-mode `PickerProduct` shapes.
 */
function ProductPreviewPanel({
  product,
  left,
  top,
}: {
  product: PickerProduct;
  left: number;
  top: number;
}) {
  const priceNum =
    product.pricePerUnit !== undefined &&
    product.pricePerUnit !== null &&
    product.pricePerUnit !== ""
      ? Number(product.pricePerUnit)
      : null;

  return (
    <div
      style={{ position: "fixed", left, top, width: 280 }}
      className="z-[300] rounded-lg border border-surface-border bg-white p-3 shadow-lg"
    >
      {product.thumbnailUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={product.thumbnailUrl} alt="" className="mb-2 h-28 w-full rounded object-cover" />
      )}
      <p className="break-words text-sm font-medium text-navy">{displayProductName(product)}</p>
      {(product.sku || product.barcode) && (
        <div className="mt-1 space-y-0.5">
          {product.sku && <p className="text-[11px] text-navy/70">SKU: {product.sku}</p>}
          {product.barcode && (
            <p className="text-[11px] text-navy/70">Barcode: {product.barcode}</p>
          )}
        </div>
      )}
      {priceNum !== null && !Number.isNaN(priceNum) && (
        <p className="mt-1.5 text-sm font-semibold text-navy">${priceNum.toFixed(2)}</p>
      )}
      {product.isActive === false && (
        <span className="mt-1.5 inline-block rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-navy/70">
          Inactive
        </span>
      )}
    </div>
  );
}
