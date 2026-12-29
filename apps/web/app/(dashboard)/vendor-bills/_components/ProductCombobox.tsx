"use client";

import * as React from "react";
import { Plus } from "lucide-react";
import { AnchoredList, isInsideAnchoredList } from "@/components/AnchoredList";
import { useProducts } from "@/lib/api/products";
import { displayProductName } from "@/lib/product-display";
import { sellableFlat } from "@/lib/product-search-groups";
import { BarcodeScannerButton } from "@/components/BarcodeScannerButton";
import { useDismissOnLeave } from "@/lib/use-dismiss-on-leave";
import { useListboxNav } from "@/lib/use-listbox-nav";
import { pickLineUpdate } from "@/lib/bill-case-prefill";
import { typedInto } from "@/lib/scan-in-field";
import { useToast, cn } from "@routeflow/ui/web";
import { resolveBillScan } from "./bill-scan";
import type { Found } from "./use-bill-scans";

export interface ProductOption {
  id: string;
  name: string;
  sku?: string;
  unit: string;
  averageCost?: string;
  /** Price of one selling unit (a box when boxed); guards the case-cost prefill. */
  pricePerUnit?: string;
  unitsPerBox?: number | null;
  barcode?: string;
  kind?: string | null;
  variantName?: string | null;
  parentProductId?: string | null;
  parent?: { name: string } | null;
  variants?: ProductOption[];
}

export interface ProductComboboxValue {
  line?: number;
  productId: string;
  description: string;
  unit: string;
  unitCost: string;
  /** Pieces per case when the picked product is boxed. */
  packSize?: number;
  /** Set on a PO line that states its own unit. */
  unitLabel?: string;
  /** The 2x box-price rule left the case cost blank (CaseCostHint). */
  suspectCost?: boolean;
  /** The operator typed the cost or Pcs/case. */
  touched?: boolean;
}

/**
 * Vendor-bill line product search (W-758). Keyboard: ArrowDown/ArrowUp move the highlight, Enter picks it, Escape closes
 * the popup. All of that is the shared `useListboxNav` (scanner-safe: only an arrow key arms Enter, a mouse hover never
 * does; IME composition and an already-handled Enter are ignored); Tab/blur close is the shared `useDismissOnLeave`.
 *
 * `escapeCloseRef` lets the enclosing Radix dialog give this popup the first Escape: the dialog's `onEscapeKeyDown` calls
 * `escapeCloseRef.current?.()` and, when it ran, prevents the dialog dismiss (same shape as CreateOrderModal).
 */
export function ProductCombobox({
  value,
  onChange,
  onCreateNew,
  escapeCloseRef,
  errorId,
  onBillScan,
  onScan,
}: {
  value: ProductComboboxValue;
  onChange: (update: Partial<ProductComboboxValue>) => void;
  onCreateNew: (search: string) => void;
  escapeCloseRef?: React.MutableRefObject<(() => boolean) | null>;
  /** Id of the message under the field while it is wrong. */
  errorId?: string;
  /** A code scanned while the line has a product, not emptied by hand: it counts on the bill, the line stays. */
  onBillScan?: (code: string, source?: "field") => void;
  /** A code scanned while it has none, or was emptied: the bill places it, and says a miss. */
  onScan?: (code: string, find: Promise<Found>, source?: "field") => Promise<Found | undefined>;
}) {
  const { toast } = useToast();
  const [search, setSearch] = React.useState(value.description);
  const emptied = React.useRef(false); // by hand, while the line has a product: the next code takes its place
  const asked = React.useRef<object | null>(null); // the lookup of the text in the field, while it is out
  const looked = React.useRef(""); // that text, for the next scan to take its place
  // Follow a change from outside: a scan, the create window, or a line above removed (lines are keyed by position).
  React.useEffect(() => {
    setSearch(value.description);
    emptied.current = false;
    asked.current = null;
  }, [value.line, value.productId, value.description]);
  const line = React.useRef(value);
  line.current = value;
  const [open, setOpen] = React.useState(false);
  const barcodeInputRef = React.useRef<HTMLInputElement>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);

  // includeVariants: a family's own name finds its variants; the family itself is never a line (B1215 C7).
  const { data } = useProducts({
    search: search || undefined,
    limit: 20,
    isActive: true,
    includeVariants: true,
  });
  const products: ProductOption[] = sellableFlat<ProductOption>((data as any)?.data ?? []);

  const handleSelect = (p: ProductOption) => {
    onChange({ ...pickLineUpdate(p, value), description: displayProductName(p) });
    setSearch(displayProductName(p));
    emptied.current = false;
    setOpen(false);
  };

  const nav = useListboxNav<ProductOption>({
    items: products,
    open,
    onPick: handleSelect,
    onClose: () => setOpen(false),
    resetKey: search,
    idPrefix: `vb-product-${React.useId()}`,
  });
  const leave = useDismissOnLeave(setOpen);

  // The popup takes the dialog's first Escape (closes itself, never the whole bill form).
  React.useEffect(() => {
    if (!open || !escapeCloseRef) return;
    const close = () => {
      setOpen(false);
      return true;
    };
    escapeCloseRef.current = close;
    return () => {
      if (escapeCloseRef.current === close) escapeCloseRef.current = null;
    };
  }, [open, escapeCloseRef]);

  // keep the keyboard-highlighted row in view
  React.useEffect(() => {
    if (nav.highlight < 0) return;
    document.getElementById(nav.optionId(nav.highlight))?.scrollIntoView?.({ block: "nearest" });
  }, [nav.highlight]); // eslint-disable-line react-hooks/exhaustive-deps

  React.useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node) &&
        !isInsideAnchoredList(e.target)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  const handleBarcodeScanned = async (code: string, source?: "field", byHand?: boolean) => {
    if (onBillScan && value.productId && !emptied.current) {
      setSearch(value.description);
      setOpen(false);
      return onBillScan(code, source);
    }
    const typed = barcodeInputRef.current?.value ?? "";
    // The next scan replaces this code. Words typed by hand can go on.
    looked.current = source && (!byHand || /\d/.test(code)) ? typed : "";
    const ask = source && (asked.current = {});
    const find = resolveBillScan(code).then((found) => {
      const kept = found.matches && ask && asked.current === ask && !value.productId;
      const miss = `No product found for ${code.trim()}. The line keeps the text.`;
      return kept ? { ...found, miss } : found;
    });
    const found = await (onScan ? onScan(code, find, source) : find);
    if (asked.current === ask) asked.current = null;
    if (!found) return;
    if (found.product) {
      if (!onScan) return handleSelect(found.product);
      setOpen(false);
      if (line.current.productId !== found.product.id) return;
      // An emptied field given its own product again: the line does not change, so the name is put back here.
      emptied.current = false;
      return setSearch(line.current.description);
    }
    if (!onScan) toast({ title: found.miss, variant: "error" });
    // Unknown code: list the near ones, never pick one (W-2561). Archived, or the lookup failed: nothing to choose or
    // create. Nor while the field is another line's by now, has the next code in it, or was left.
    const input = barcodeInputRef.current;
    const here = line.current.line === value.line && (!source || document.activeElement === input);
    if (!found.matches || !here || input?.value !== typed) return;
    setSearch(code);
    setOpen(true);
  };

  return (
    <div ref={containerRef} className="relative flex gap-1">
      <input
        ref={barcodeInputRef}
        type="text"
        placeholder="Search product or scan barcode…"
        value={search}
        onChange={(e) => {
          const text = typedInto(e.target, looked.current);
          asked.current = null;
          looked.current = "";
          setSearch(text);
          if (!text) emptied.current = true;
          if (!value.productId) onChange({ description: text });
          setOpen(true);
        }}
        // The focus a refused Create sets leaves the list shut, so the message under the field can be read.
        onFocus={(e) => !("revealing" in e.currentTarget.dataset) && setOpen(true)}
        onClick={() => setOpen(true)}
        aria-invalid={errorId ? true : undefined}
        aria-describedby={errorId}
        onBlur={leave.inputProps.onBlur}
        onKeyDown={(e) => {
          leave.inputProps.onKeyDown(e); // Tab closes
          if (e.key.length === 1) asked.current = null; // typed again, also a code that is one character long
          if (e.key === "ArrowDown") setOpen(true);
          // Enter in an empty box shuts the list, off any words under the field. A scan types first.
          if (nav.onKeyDown(e) || e.key !== "Enter") return;
          if (!search) return setOpen(false);
          // A scanner too slow for the button's burst, or a code typed by hand (W-3302).
          if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
          const named = value.productId && !emptied.current ? value.description : "";
          const code = typedInto(e.currentTarget, named).trim();
          if (!code) return;
          e.preventDefault();
          if (!asked.current) void handleBarcodeScanned(code, "field", true); // else a second Enter for the same scan
        }}
        {...nav.inputProps}
        className={cn(
          "h-9 w-full rounded border bg-white px-2.5 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
          errorId ? "border-danger" : "border-surface-border",
        )}
      />
      <BarcodeScannerButton
        inputRef={barcodeInputRef}
        onScan={handleBarcodeScanned}
        title="Scan product barcode"
      />
      {/* W-2971: portalled, so the bill window's scroll body cannot clip it */}
      <AnchoredList anchorRef={containerRef} open={open} maxHeight={280}>
        <div {...leave.listProps}>
          <ul
            id={nav.listId}
            role="listbox"
            aria-label="Products"
            className={products.length > 0 ? "max-h-48 overflow-y-auto py-1" : "sr-only"}
          >
            {products.map((p, i) => (
              <li key={p.id} role="presentation">
                <button
                  type="button"
                  role="option"
                  id={nav.optionId(i)}
                  aria-selected={i === nav.highlight}
                  tabIndex={-1}
                  onMouseDown={() => handleSelect(p)}
                  className="w-full px-3 py-2 text-left text-sm hover:bg-brand-50 aria-selected:bg-brand-50 flex items-center justify-between gap-2"
                >
                  <span>
                    <span className="font-medium text-navy">{displayProductName(p)}</span>
                    {p.sku && <span className="ml-2 text-xs text-navy/70">{p.sku}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-navy/70">{p.unit}</span>
                </button>
              </li>
            ))}
          </ul>
          {products.length === 0 && (
            <div className="px-3 py-2 text-xs text-navy/70">No products found</div>
          )}
          <div className="border-t border-surface-border px-3 py-2">
            <button
              type="button"
              onMouseDown={() => {
                setOpen(false);
                onCreateNew(search);
              }}
              className="flex w-full items-center gap-1.5 text-sm font-medium text-brand-500 hover:text-brand-600"
            >
              <Plus size={14} /> Create &quot;{search || "new product"}&quot;
            </button>
          </div>
        </div>
      </AnchoredList>
    </div>
  );
}
