"use client";

import * as React from "react";
import { flushSync } from "react-dom";
import { ChevronRight, Plus } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { useDismissOnLeave } from "@/lib/use-dismiss-on-leave";
import { countNoun } from "@/lib/plural";
import { useProducts } from "@/lib/api/products";
import { apiClient } from "@/lib/api-client";
import { useStaffAccess } from "@/lib/staff-access";
import { displayProductName } from "@/lib/product-display";
import {
  attachParent,
  groupSearchRows,
  isFamilyProduct,
  isGroupExpanded,
  pickerProductName,
} from "@/lib/product-search-groups";
import { BarcodeScannerButton } from "@/components/BarcodeScannerButton";
import { scanLevelForHit } from "../../invoice-scan-level";
import { useUnknownCode } from "../../use-unknown-code";
import { scanCodeIsShared } from "../../../orders/_components/scan/useScanCodeHandler";
import { fmt } from "@/lib/formatting";
import { useListboxNav } from "@/lib/use-listbox-nav";
import type { SellLevel } from "@routeflow/pricing";
import { LINE_STOCK_WORDS, stockLeftLabel } from "@/lib/line-stock";

// The line's product search (moved out of page.tsx unchanged, W-1870 PR-0 prefactor).

/** W-1870 V4: what is on hand, quietly, under the price on a picker row; red at nothing left. Nothing when the list has no figure. */
function PickerStock({ p }: { p: any }) {
  const n = p.currentStock == null ? NaN : Number(p.currentStock);
  if (!Number.isFinite(n)) return null;
  const onHand = Math.max(0, n);
  return (
    <span
      data-testid="picker-stock"
      className={cn("text-[11px]", onHand === 0 ? "text-danger" : "text-navy/50")}
    >
      {onHand === 0
        ? LINE_STOCK_WORDS.none
        : stockLeftLabel(
            { key: p.id, productId: p.id, qty: 0, unitsPerBox: p.unitsPerBox, unit: p.unit },
            onHand,
          )}
    </span>
  );
}

export function ProductSearchInput({
  value,
  picked,
  onChange,
  onCreateProduct: createProduct,
  onBarcodeNotFound,
}: {
  value: string;
  /** The picked product's name while its field is typed over. */
  picked?: string;
  onChange: (
    description: string,
    productId: string,
    unitPrice: string,
    avgCost?: number,
    unitsPerBox?: number,
    /** #2696(c): the picked product itself — its tier ladder prices the line (SA-558e). */
    product?: Record<string, unknown>,
    /** #2717 M4a-1: the level a SCAN resolved (undefined for a picker tap). */
    scanLevel?: SellLevel,
    /** W-3272: the scanned code belongs to more than one level. */
    shared?: boolean,
    /** W-3445: when it was scanned (undefined for a picker tap). */
    scannedAt?: number,
    /** W-745: false = the pick was refused (the customer's prices are not confirmed); the box keeps what was typed. */
  ) => boolean | void;
  onCreateProduct?: (searchTerm: string) => void;
  onBarcodeNotFound?: (barcode: string) => void;
}) {
  const { limited } = useStaffAccess(); // W-3531: new products are the admin's
  const onCreateProduct = limited ? undefined : createProduct;
  const [query, setQuery] = React.useState(value);
  React.useEffect(() => setQuery(value), [value]); // the page can put the line back
  const [debouncedQuery, setDebouncedQuery] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const [expandedParentId, setExpandedParentId] = React.useState<string | null>(null);
  const ref = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const leave = useDismissOnLeave(setOpen);
  const { before, unknownCode } = useUnknownCode(
    inputRef,
    (text) => {
      setQuery(text);
      onChange(text, "", "0"); // the old name in full is the old line again
    },
    picked,
  );

  React.useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 150);
    return () => clearTimeout(t);
  }, [query]);

  const { data } = useProducts({
    search: debouncedQuery || undefined,
    isActive: true,
    limit: 20,
    includeVariants: true,
  });
  // Top-level products (parents + standalones) with variants as children. A variant that matched on
  // its own gets its parent re-attached and opened (B1215 C6); a FAMILY is never a line (C7).
  const groups = React.useMemo(() => groupSearchRows<any>(data?.data ?? []), [data]);
  const products = groups.rows;

  // The rows the list shows, flat, so the arrow keys walk parents and their opened variants (W-1870 V7).
  const rows = React.useMemo(
    () =>
      products.flatMap((p: any) => {
        const own = [{ p, parent: undefined as any }];
        return p.variants?.length > 0 && isGroupExpanded(expandedParentId, groups.expandedIds, p.id)
          ? own.concat(p.variants.map((v: any) => ({ p: v, parent: p })))
          : own;
      }),
    [products, expandedParentId, groups.expandedIds],
  );
  const nav = useListboxNav({
    items: rows,
    open: open && debouncedQuery.length > 0,
    onPick: ({ p, parent }) => {
      if (parent) selectProduct(attachParent(p, parent));
      else if (p.variants?.length > 0) {
        setExpandedParentId(
          isGroupExpanded(expandedParentId, groups.expandedIds, p.id) ? "" : p.id,
        );
      } else selectProduct(p);
    },
    onClose: () => setOpen(false),
    resetKey: debouncedQuery,
    idPrefix: "invoice-product",
  });

  const rowOn = (id: string) => nav.highlight >= 0 && rows[nav.highlight]?.p.id === id;
  const rowProps = (id: string) => ({
    id: nav.optionId(rows.findIndex((r: any) => r.p.id === id)),
    role: "option" as const,
    "aria-selected": rowOn(id),
  });

  React.useEffect(() => {
    function handle(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, []);

  function selectProduct(p: any, scanLevel?: SellLevel, shared?: boolean, scannedAt?: number) {
    if (isFamilyProduct(p)) return; // a FAMILY is a container, never a line (B1215 C7)
    const label = displayProductName(p);
    const accepted = onChange(
      label,
      p.id,
      String(p.pricePerUnit),
      p.averageCost ? parseFloat(String(p.averageCost)) : undefined,
      p.unitsPerBox ? Number(p.unitsPerBox) : undefined,
      p,
      scanLevel,
      shared,
      scannedAt,
    );
    if (accepted !== false) setQuery((before.current = label));
    setOpen(false);
    setExpandedParentId(null);
  }

  // W-1870 F02: an open list scrolls fully into view (the page's scroll padding keeps it clear of the action bar).
  const listRef = React.useRef<HTMLDivElement>(null);
  const listOpen = open && debouncedQuery.length > 0 && (products.length > 0 || !!onCreateProduct);
  React.useEffect(() => {
    if (listOpen) listRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [listOpen, products.length]);

  return (
    <div ref={ref} className="relative flex items-center gap-1">
      <input
        ref={inputRef}
        type="text"
        placeholder="Description / product…"
        value={query}
        title={query || undefined}
        onChange={(e) => {
          setQuery(e.target.value);
          onChange(e.target.value, "", "0", undefined, undefined);
          setOpen(true);
          setExpandedParentId(null);
        }}
        onFocus={() => {
          before.current = query;
          setOpen(true);
        }}
        {...leave.inputProps} // row 446 / W-686: Tab and blur close the popup (shared hook)
        onKeyDown={(e) => {
          leave.inputProps.onKeyDown(e);
          nav.onKeyDown(e);
        }}
        {...nav.inputProps}
        className="h-9 w-full rounded border border-surface-border bg-white px-2.5 text-sm text-ellipsis text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 max-md:h-11"
      />
      <BarcodeScannerButton
        inputRef={inputRef}
        className="max-md:h-11 max-md:w-11 max-md:shrink-0"
        onScan={async (code) => {
          const at = performance.now();
          try {
            const product = await apiClient
              .get(`/products/barcode/${encodeURIComponent(code)}`)
              .then((r) => r.data);
            if (product) {
              const level = scanLevelForHit(code, product);
              // on the page before the next answer reads it
              flushSync(() => selectProduct(product, level, scanCodeIsShared(code, product), at));
              return;
            }
          } catch {
            // product not found by barcode
          }
          // Not found — open create-product modal with scanned code as SKU
          setOpen(false);
          if (limited) unknownCode(code);
          else onBarcodeNotFound?.(code);
        }}
      />
      {listOpen && (
        <div
          {...leave.listProps}
          ref={(el) => {
            (leave.listProps.ref as React.MutableRefObject<HTMLDivElement | null>).current = el;
            listRef.current = el;
          }}
          className="absolute left-0 top-full z-50 mt-1 w-full rounded-lg border border-surface-border bg-white shadow-lg"
        >
          <ul id={nav.listId} role="listbox" className="max-h-48 overflow-y-auto">
            {products.length === 0 && (
              <li className="px-3 py-2 text-sm text-navy/70">No products found.</li>
            )}
            {products.map((p: any) => {
              const hasVariants = p.variants?.length > 0;
              const isExpanded = isGroupExpanded(expandedParentId, groups.expandedIds, p.id);
              return (
                <React.Fragment key={p.id}>
                  <li {...rowProps(p.id)}>
                    <button
                      className={cn(
                        "flex w-full px-3 py-2 text-left hover:bg-surface-raised",
                        hasVariants
                          ? "items-center justify-between"
                          : "flex-col items-start gap-0.5",
                        rowOn(p.id) && "bg-surface-raised",
                      )}
                      onClick={() => {
                        if (hasVariants) {
                          setExpandedParentId(isExpanded ? "" : p.id);
                        } else {
                          selectProduct(p);
                        }
                      }}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5">
                        {hasVariants && (
                          <ChevronRight
                            className={cn(
                              "h-3.5 w-3.5 shrink-0 text-navy/70 transition-transform",
                              isExpanded && "rotate-90",
                            )}
                          />
                        )}
                        <span
                          data-testid="picker-name"
                          className="min-w-0 break-words text-sm font-medium text-navy"
                        >
                          {p.name}
                        </span>
                        {p.sku && (
                          <span className="ml-1 text-xs text-navy/70 shrink-0">{p.sku}</span>
                        )}
                        {hasVariants && (
                          <span className="text-[10px] text-navy/70 shrink-0">
                            {countNoun(p.variants.length, "variant")}
                          </span>
                        )}
                      </div>
                      {!hasVariants && (
                        <span
                          data-testid="picker-meta"
                          className="flex flex-wrap items-baseline gap-x-2 text-xs text-navy/70"
                        >
                          {fmt(Number(p.pricePerUnit))}
                          <PickerStock p={p} />
                        </span>
                      )}
                    </button>
                  </li>
                  {hasVariants &&
                    isExpanded &&
                    p.variants.map((v: any) => (
                      <li key={v.id} {...rowProps(v.id)} className="bg-surface-raised/50">
                        <button
                          className={cn(
                            "flex w-full flex-col items-start gap-0.5 pl-8 pr-3 py-2 text-left hover:bg-surface-raised",
                            rowOn(v.id) && "bg-surface-raised",
                          )}
                          onClick={() => selectProduct(attachParent(v, p))}
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5">
                            <span
                              data-testid="picker-name"
                              className="min-w-0 break-words text-sm font-medium text-navy"
                            >
                              {pickerProductName(v, p)}
                            </span>
                            {v.sku && (
                              <span className="text-xs text-navy/70 shrink-0">{v.sku}</span>
                            )}
                            {v.unit && (
                              <span className="text-xs text-navy/70 shrink-0">{v.unit}</span>
                            )}
                          </div>
                          <span
                            data-testid="picker-meta"
                            className="flex flex-wrap items-baseline gap-x-2 text-xs text-navy/70"
                          >
                            {fmt(Number(v.pricePerUnit))}
                            <PickerStock p={v} />
                          </span>
                        </button>
                      </li>
                    ))}
                </React.Fragment>
              );
            })}
            {onCreateProduct && (
              <li className="border-t border-surface-border">
                <button
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-sm text-brand-500 hover:bg-surface-raised font-medium"
                  onClick={() => {
                    onCreateProduct(debouncedQuery);
                    setOpen(false);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Create new product{debouncedQuery ? `: "${debouncedQuery}"` : ""}
                </button>
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
