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
import { useToast, cn } from "@routeflow/ui/web";
import { resolveBillScan } from "./bill-scan";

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
  onScan,
  escapeCloseRef,
  errorId,
}: {
  value: ProductComboboxValue;
  onChange: (update: Partial<ProductComboboxValue>) => void;
  onCreateNew: (search: string) => void;
  /**
   * A code scanned into this field is done with it (no product: archived, or the lookup failed).
   * True: the page placed the product itself. Not called while near matches are left to choose.
   */
  onScan?: (
    product: ProductOption | undefined,
    field: React.RefObject<HTMLInputElement | null>,
  ) => boolean;
  escapeCloseRef?: React.MutableRefObject<(() => boolean) | null>;
  /** Id of the message under the field while it is wrong. */
  errorId?: string;
}) {
  const { toast } = useToast();
  const [search, setSearch] = React.useState(value.description);
  // Follow a change from outside: a scan, the create window, or a line above removed (lines are keyed by position).
  React.useEffect(() => {
    setSearch(value.description);
  }, [value.productId, value.description]);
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

  const handleBarcodeScanned = async (code: string) => {
    const text = barcodeInputRef.current?.value;
    const { product, matches, miss } = await resolveBillScan(code);
    // The next code is already being typed here: its text stays.
    const typing = barcodeInputRef.current?.value !== text;
    if (product) {
      if (!onScan?.(product, barcodeInputRef)) return handleSelect(product);
      if (typing) return;
      // Placed by the page: the field drops the code and shows its own line again.
      setSearch(value.productId ? value.description : "");
      setOpen(false);
      return;
    }
    toast({ title: miss, variant: "error" });
    if (!matches) {
      // archived, or the lookup failed: nothing to choose or create
      if (!typing) {
        if (value.productId) setSearch(value.description);
        setOpen(false);
      }
      onScan?.(undefined, barcodeInputRef);
      return;
    }
    // Unknown code: list the near ones, never pick one (W-2561)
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
          setSearch(e.target.value);
          if (!value.productId) onChange({ description: e.target.value });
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
          if (e.key === "ArrowDown") setOpen(true);
          // Enter in an empty box shuts the list, off any words under the field. A scan types first.
          // Typed or short-code text + Enter must not create the bill.
          if (!nav.onKeyDown(e) && e.key === "Enter") {
            if (search) e.preventDefault();
            else setOpen(false);
          }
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
