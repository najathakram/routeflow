"use client";

import * as React from "react";
import { useBarHeight } from "./use-bar-height";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Plus,
  Pencil,
  Trash2,
  Search,
  Loader2,
  Eye,
  ChevronRight,
  Download,
  FileText,
  ShoppingCart,
  Receipt,
  Check,
} from "lucide-react";
import { Button, Card, Input, useToast, cn, badgeStatusLabel } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import { useDismissOnLeave } from "@/lib/use-dismiss-on-leave";
import { safeTextErrorCopy } from "@/lib/safe-text-error-copy";
import { countNoun } from "@/lib/plural";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import { useListboxNav } from "@/lib/use-listbox-nav";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCreateInvoice,
  useUpdateInvoice,
  useCreateInvoiceFromOrder,
  useInvoiceSettings,
  type CreateInvoiceItem,
} from "@/lib/api/invoices";
import { useCreateSale, useUninvoicedOrders, type CreateSaleDto } from "@/lib/api/orders";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import { SplitInvoiceModal } from "../../orders/_components/SplitInvoiceModal";
import { toSplitInvoiceLine, type SplitInvoiceLine } from "@/lib/split-invoice-line";
import {
  useCustomers,
  useCustomerPrices,
  type Customer,
  type CustomerPrice,
} from "@/lib/api/customers";
import { useProducts } from "@/lib/api/products";
import { useCustomerPriceLayer } from "@/lib/api/useCustomerPriceLayer";
import { ladderProductOf } from "@/lib/order-line-unit";
import { correctLayerLevelLines } from "./invoice-layer-correct";
import { usePricesV2Enabled } from "@/lib/api/units-v2";
import { PDF_PREVIEW_UNAVAILABLE, PdfPreview } from "@/components/PdfPreview";
import { PriceLayerNotice } from "@/components/PriceLayerNotice";
import { customerPricingGate, gateNoticeLayer } from "@/lib/customer-pricing-gate";
import {
  saleLineMovedOffSpecial,
  saleLineNeedsReason,
  saleLinePricing,
  type SaleLinePricing,
} from "@/lib/sale-line-pricing";
import { reasonRequiredMessage } from "@/lib/staff-price-override";
import { INVOICE_STALE_COPY, isInvoiceStale } from "@/lib/invoice-stale";
import { apiClient } from "@/lib/api-client";
import { useSaleAttemptKey } from "@/lib/use-sale-attempt-key";
import type { UnknownSale } from "@routeflow/types/sale-attempt";
import { SaleUnknownPanel } from "./_components/SaleUnknownPanel";
import { KEPT_DRAFT_TOAST, keptDraftInvoiceId } from "@/lib/kept-draft-invoice";
import { fetchPdfBlob } from "@/lib/fetch-pdf-blob";
import { displayProductName } from "@/lib/product-display";
import {
  attachParent,
  groupSearchRows,
  isFamilyProduct,
  isGroupExpanded,
  pickerProductName,
  sellableFlat,
} from "@/lib/product-search-groups";
import { BarcodeScannerButton } from "@/components/BarcodeScannerButton";
import { bumpInvoiceLine, scanLevelForHit, seedLineQty } from "../invoice-scan-level";
import { InlineCreateProductModal } from "@/components/InlineCreateProductModal";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { useTenantToday } from "@/lib/tenant-timezone";
import { dateIfNotToday } from "@/lib/counter-order-date";
import { CounterDateChip } from "../../orders/_components/CounterDateChip";
import { getDaysForTerms, addDaysIso } from "@/lib/invoice-terms";
import { PaymentTermsSelect } from "@/components/PaymentTermsSelect";
import {
  computeInvoiceLineTotal,
  computeInvoiceTotals,
  type InvoiceTotalsLine,
  customerLinePrice,
  customerTierFor,
  isAboveListLine,
  normalizeBoxesPieces,
  perUnitPrice,
  pendingScanDecision,
  pillLabel,
  plural,
  taxRowLabel,
  unitWords,
  effectiveDepositPercent,
  type CustomerLayerUnit,
  type SellLevel,
} from "@routeflow/pricing";
import { invoiceFooterTotals, newDocumentDiscountBase } from "@/lib/discount-tax-base";
import { useAuth } from "@/lib/auth-context";
import { usePriceEditAllowed } from "@/lib/api/my-permissions";
import { PRICE_RIGHTS_COPY, priceRightsRefusalCopy } from "@/lib/price-rights-copy";
import { OrderLineUnitPicker } from "@/components/OrderLineUnitPicker";
import { PendingUnitStatus } from "@/components/LineItemRow";
import { useDefaultUnitResolver } from "@/lib/hooks/useDefaultUnitResolver";
import { productUnitsKey, useProductUnits, useUnitsEnabled } from "@/lib/api/product-units";
import {
  UNITS_LOADING_SCAN_MESSAGE,
  isPendingDefaultUnit,
  isShapedLine,
  isStaffRole,
  pendingCount,
} from "@/lib/default-unit-line";
import { scanCodeIsShared } from "../../orders/_components/scan/useScanCodeHandler";
import {
  chooseUnit,
  fromUnitLine,
  matchesPackLine,
  mergeIntoPackLine,
  mergeResolvedInvoiceLines,
  hasPackSnapshot,
  pickerLayerFor,
  pickerLineOf,
  saleUnitPriceField,
  toUnitLine,
  unitPayload,
  unitProductIds,
  unitRefusalCopy,
  unitViews,
  updateViews,
  withTypedPrice,
  type InvoiceUnitFields,
} from "./invoice-line-unit-adapter";
import { useMarginConfig, floorForCategory } from "@/lib/api/margin";
import { MarginHint } from "@/components/MarginHint";
import { DecimalInput, MoneyInput } from "@/components/MoneyInput";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";
import { getTenantCookie } from "@/lib/tenant-cookie";
import { invoiceDraftKey, isPristineForm } from "@/lib/invoice-draft-storage";
import { catalogPricing } from "./invoice-catalog-price";
import { useInvoiceDraft } from "./use-invoice-draft";
import { checkDraftReferences } from "./invoice-draft-restore";
import {
  DRAFT_CANCELLED_COPY,
  InvoiceDraftBanner,
  draftNoticeCopy,
  draftSummary,
} from "./InvoiceDraftBanner";

// ─── Customer search dropdown ─────────────────────────────────────────────────

function CustomerSearch({
  value,
  onSelect,
  error,
}: {
  value: Customer | null;
  onSelect: (c: Customer | null) => void;
  error?: string;
}) {
  const [query, setQuery] = React.useState("");
  const [debouncedQuery, setDebouncedQuery] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  const { data } = useCustomers({ search: debouncedQuery || undefined });
  const customers: Customer[] = data?.data ?? [];

  // Close on outside click
  React.useEffect(() => {
    function handle(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, []);

  if (value) {
    return (
      <div
        className={cn(
          "flex items-center justify-between rounded-lg border px-3 py-2.5",
          error ? "border-danger" : "border-surface-border",
        )}
      >
        <div>
          <p className="text-sm font-semibold text-navy">{value.businessName}</p>
          {value.contactName && <p className="text-xs text-navy/70">{value.contactName}</p>}
        </div>
        <button
          onClick={() => onSelect(null)}
          className="rounded p-1 text-navy/70 hover:text-danger transition-colors"
          title="Remove customer"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>
    );
  }

  return (
    <div ref={ref} className="relative">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy/30" />
        <input
          type="text"
          placeholder="Search customers…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          className={cn(
            "h-10 w-full rounded-lg border bg-white pl-9 pr-3 text-sm text-navy placeholder:text-navy/70 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
            error ? "border-danger" : "border-surface-border",
          )}
        />
      </div>
      {error && <p className="mt-1 text-xs text-danger">{error}</p>}
      {open && (
        <div className="absolute z-10 mt-1 w-full rounded-lg border border-surface-border bg-white shadow-lg">
          {customers.length === 0 ? (
            <p className="px-3 py-2 text-sm text-navy/70">No customers found.</p>
          ) : (
            <ul className="max-h-48 overflow-y-auto">
              {customers.map((c) => (
                <li key={c.id}>
                  <button
                    className="flex w-full flex-col px-3 py-2 text-left hover:bg-surface-raised"
                    onClick={() => {
                      onSelect(c);
                      setOpen(false);
                      setQuery("");
                    }}
                  >
                    <span className="text-sm font-medium text-navy">{c.businessName}</span>
                    {c.contactName && <span className="text-xs text-navy/70">{c.contactName}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Product search dropdown (inline) ────────────────────────────────────────

function ProductSearchInput({
  value,
  onChange,
  onCreateProduct,
  onBarcodeNotFound,
}: {
  value: string;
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
    /** W-745: false = the pick was refused (the customer's prices are not confirmed); the box keeps what was typed. */
  ) => boolean | void;
  onCreateProduct?: (searchTerm: string) => void;
  onBarcodeNotFound?: (barcode: string) => void;
}) {
  const [query, setQuery] = React.useState(value);
  const [debouncedQuery, setDebouncedQuery] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const [expandedParentId, setExpandedParentId] = React.useState<string | null>(null);
  const ref = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const leave = useDismissOnLeave(setOpen);

  React.useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 300);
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

  React.useEffect(() => {
    function handle(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, []);

  function selectProduct(p: any, scanLevel?: SellLevel) {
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
    );
    if (accepted !== false) setQuery(label);
    setOpen(false);
    setExpandedParentId(null);
  }

  return (
    <div ref={ref} className="relative flex items-center gap-1">
      <input
        ref={inputRef}
        type="text"
        placeholder="Description / product…"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          onChange(e.target.value, "", "0", undefined, undefined);
          setOpen(true);
          setExpandedParentId(null);
        }}
        onFocus={() => setOpen(true)}
        {...leave.inputProps} // row 446 / W-686: Tab and blur close the popup (shared hook)
        className="h-9 w-full rounded border border-surface-border bg-white px-2.5 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 max-md:h-11"
      />
      <BarcodeScannerButton
        inputRef={inputRef}
        className="max-md:h-11 max-md:w-11 max-md:shrink-0"
        onScan={async (code) => {
          try {
            const product = await apiClient
              .get(`/products/barcode/${encodeURIComponent(code)}`)
              .then((r) => r.data);
            if (product) {
              selectProduct(product, scanLevelForHit(code, product));
              return;
            }
          } catch {
            // product not found by barcode
          }
          // Not found — open create-product modal with scanned code as SKU
          if (onBarcodeNotFound) {
            onBarcodeNotFound(code);
          }
        }}
      />
      {open && debouncedQuery.length > 0 && (products.length > 0 || onCreateProduct) && (
        <div
          {...leave.listProps}
          className="absolute left-0 top-full z-10 mt-1 w-full rounded-lg border border-surface-border bg-white shadow-lg"
        >
          <ul className="max-h-48 overflow-y-auto">
            {products.length === 0 && (
              <li className="px-3 py-2 text-sm text-navy/70">No products found.</li>
            )}
            {products.map((p: any) => {
              const hasVariants = p.variants?.length > 0;
              const isExpanded = isGroupExpanded(expandedParentId, groups.expandedIds, p.id);
              return (
                <React.Fragment key={p.id}>
                  <li>
                    <button
                      className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-surface-raised"
                      onClick={() => {
                        if (hasVariants) {
                          setExpandedParentId(isExpanded ? "" : p.id);
                        } else {
                          selectProduct(p);
                        }
                      }}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        {hasVariants && (
                          <ChevronRight
                            className={cn(
                              "h-3.5 w-3.5 shrink-0 text-navy/70 transition-transform",
                              isExpanded && "rotate-90",
                            )}
                          />
                        )}
                        <span className="text-sm font-medium text-navy truncate">{p.name}</span>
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
                        <span className="text-xs text-navy/70 shrink-0 ml-2">
                          {fmt(Number(p.pricePerUnit))}
                        </span>
                      )}
                    </button>
                  </li>
                  {hasVariants &&
                    isExpanded &&
                    p.variants.map((v: any) => (
                      <li key={v.id} className="bg-surface-raised/50">
                        <button
                          className="flex w-full items-center justify-between pl-8 pr-3 py-2 text-left hover:bg-surface-raised"
                          onClick={() => selectProduct(attachParent(v, p))}
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-sm font-medium text-navy truncate">
                              {pickerProductName(v, p)}
                            </span>
                            {v.sku && (
                              <span className="text-xs text-navy/70 shrink-0">{v.sku}</span>
                            )}
                            {v.unit && (
                              <span className="text-xs text-navy/70 shrink-0">{v.unit}</span>
                            )}
                          </div>
                          <span className="text-xs text-navy/70 shrink-0 ml-2">
                            {fmt(Number(v.pricePerUnit))}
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

// ─── Line item row ────────────────────────────────────────────────────────────

interface LineItemState extends InvoiceUnitFields {
  discount: number;
  taxable: boolean;
  category?: string; // product category — for the per-category margin floor
}

/** Visible per-field label of the stacked (below md) line card; the table header carries them from md up. */
const MOBILE_FIELD_LABEL = "mb-1 block text-xs font-medium text-navy/70 md:hidden";

function createEmptyItem(): LineItemState {
  return {
    key: Math.random().toString(36).slice(2),
    productId: undefined,
    description: "",
    qty: 1,
    unitPrice: 0,
    discount: 0,
    taxable: false,
  };
}

/**
 * B664: only unitsPerBox > 1 is real box packaging. A product can carry unitsPerBox = 1
 * (the DTO has no minimum), and a truthy check alone (`upb ? … : undefined`) seeds a line
 * with boxes:1/pieces:0/unitsPerBox:1 for it — on the server, `manual-invoice-lines.ts`
 * re-derives quantity from those boxes/pieces via `normalizeBoxesPieces` and, because
 * `pricing.ts`'s own `hasBoxPackaging` is also `upb > 1`, stores the line at qty 0 / $0.
 * The edit form's hydrate already guards with `> 1` (see its onChange callback); this
 * mirrors that so the new-invoice form never sends boxes/pieces for a degenerate upb.
 */
function boxedUnitsPerBox(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 1 ? n : undefined;
}

function toTotalsLine(item: LineItemState): InvoiceTotalsLine {
  // Boxed lines go through the shared pricing helper (same as the backend + order builder).
  // A plain qty*unitPrice OVER-charges boxed lines by unitsPerBox, because qty is
  // total pieces while unitPrice is the box price (money-discipline rule).
  return {
    unitPrice: Number(item.unitPrice),
    qty: Number(item.qty),
    boxes: item.boxes ?? null,
    pieces: item.pieces ?? null,
    unitsPerBox: item.unitsPerBox ?? null,
    discount: Number(item.discount),
    taxable: item.taxable,
  };
}

/** One line's post-discount, boxed-aware, rounded total. */
function lineTotal(item: LineItemState): number {
  return computeInvoiceLineTotal(toTotalsLine(item));
}

// ─── Basis chooser ────────────────────────────────────────────────────────────
// Every invoice should sit on top of an order. The chooser makes the operator
// pick the basis up front so an order always exists (except the explicit "other
// charge" exception).

function InvoiceBasisChooser({
  onPick,
}: {
  onPick: (basis: "existing" | "newSale" | "standalone") => void;
}) {
  const options = [
    {
      key: "existing" as const,
      icon: FileText,
      title: "Bill an existing order",
      desc: "Pick an order you already took for this customer.",
    },
    {
      key: "newSale" as const,
      icon: ShoppingCart,
      title: "New sale",
      desc: "Add products now — delivered today, or billed before delivery.",
    },
  ];
  return (
    <div className="pb-24">
      <div className="mx-auto max-w-2xl space-y-5 p-6">
        <Link
          href="/invoices"
          className="flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
        >
          <ArrowLeft className="h-4 w-4" /> Invoices
        </Link>
        <div>
          <h1 className="text-2xl font-bold text-navy">Create an invoice</h1>
          <p className="mt-1 text-sm text-navy/70">What is this invoice for?</p>
        </div>
        <div className="space-y-3">
          {options.map((o) => (
            <button
              key={o.key}
              type="button"
              onClick={() => onPick(o.key)}
              className="flex w-full items-center gap-4 rounded-xl border border-surface-border bg-white p-4 text-left transition-colors hover:border-brand-400 hover:bg-brand-50/40"
            >
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600">
                <o.icon className="h-5 w-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-navy">{o.title}</span>
                <span className="block text-sm text-navy/70">{o.desc}</span>
              </span>
              <ChevronRight className="h-5 w-5 shrink-0 text-navy/40" />
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => onPick("standalone")}
          className="flex items-center gap-2 pt-1 text-sm text-navy/70 hover:text-navy transition-colors"
        >
          <Receipt className="h-4 w-4" />
          Other charge (a fee or correction with no order)
        </button>
      </div>
    </div>
  );
}

// ─── Bill an existing order ─────────────────────────────────────────────────────

function ExistingOrderInvoiceFlow({ onBack }: { onBack: () => void }) {
  const router = useRouter();
  const { toast } = useToast();
  const [customer, setCustomer] = React.useState<Customer | null>(null);
  const { orders, isLoading } = useUninvoicedOrders(customer?.id);
  const createFromOrder = useCreateInvoiceFromOrder();
  const [splitOrder, setSplitOrder] = React.useState<{
    id: string;
    orderNumber: string | null;
    items: SplitInvoiceLine[];
  } | null>(null);

  const billWhole = (orderId: string) => {
    createFromOrder.mutate(orderId, {
      // W4: createInvoiceFromOrder returns Invoice[] (a mixed regulated order splits
      // into siblings). Open the primary (standard/first) invoice.
      onSuccess: (invoices: any) => {
        const inv = Array.isArray(invoices) ? invoices[0] : invoices;
        if (!inv) return;
        toast({ title: "Invoice created", variant: "success" });
        router.push(`/invoices/${inv.id}`);
      },
      onError: (err: any) => {
        // The invoice-time license backstop blocks a regulated line with an
        // unverified/expired license. This page has no inline guard, so point the
        // operator to the order where they can capture the license / override.
        const data = err?.response?.data;
        if (err?.response?.status === 409 && data?.code === "REGULATED_AUTH_REQUIRED") {
          toast({
            title: "License required for a regulated line",
            description:
              "Open the order to capture the customer's license or record a responsibility override, then invoice it.",
            variant: "error",
          });
          return;
        }
        toast({ title: "Could not create the invoice", variant: "error" });
      },
    });
  };

  return (
    <div className="pb-24">
      <div className="mx-auto max-w-2xl space-y-5 p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
        >
          <ArrowLeft className="h-4 w-4" /> Back
        </button>
        <h1 className="text-2xl font-bold text-navy">Bill an existing order</h1>
        <Card title="Customer *">
          <CustomerSearch value={customer} onSelect={setCustomer} />
        </Card>
        {customer && (
          <Card title="Open orders ready to bill">
            {isLoading ? (
              <div className="flex justify-center py-8">
                <Loader2 className="h-5 w-5 animate-spin text-brand-500" />
              </div>
            ) : orders.length === 0 ? (
              <p className="py-6 text-center text-sm text-navy/70">
                No un-invoiced orders for this customer. Use “New sale” to add products.
              </p>
            ) : (
              <ul className="divide-y divide-surface-border">
                {orders.map((o) => (
                  <li key={o.id} className="flex flex-wrap items-center gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-navy">{o.orderNumber}</p>
                      <p className="text-xs text-navy/70">
                        {o.lineItems.length} item{o.lineItems.length !== 1 ? "s" : ""} ·{" "}
                        {fmt(o.total)} · {badgeStatusLabel(o.status)}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        setSplitOrder({
                          id: o.id,
                          orderNumber: o.orderNumber,
                          items: (o.lineItems ?? []).map((li) =>
                            toSplitInvoiceLine(li, li.product?.name ?? "Item"),
                          ),
                        })
                      }
                    >
                      Choose items…
                    </Button>
                    <Button
                      size="sm"
                      loading={createFromOrder.isPending}
                      onClick={() => billWhole(o.id)}
                    >
                      Bill whole order
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
      </div>
      {splitOrder && (
        <SplitInvoiceModal
          isOpen={!!splitOrder}
          orderId={splitOrder.id}
          orderNumber={splitOrder.orderNumber}
          items={splitOrder.items}
          onClose={() => setSplitOrder(null)}
          onCreated={(invoiceId: string) => {
            setSplitOrder(null);
            router.push(`/invoices/${invoiceId}`);
          }}
        />
      )}
    </div>
  );
}

// ─── Selling unit controls (VU-4a, B1218) ────────────────────────────────────────

/**
 * The "Sell {product} by" picker for one line: the SHARED OrderLineUnitPicker, in the slot the Case | Unit switch
 * used. It owns the row's hooks so the page's `.map()` never calls one. A line that has no picker (units off, not
 * staff, no ladder) renders `legacy`: today's switch, untouched.
 */
function LineUnitControl({
  item,
  enabled,
  tier,
  layer,
  onChoose,
  legacy,
}: {
  item: LineItemState;
  enabled: boolean;
  tier: number;
  /** S19b: the customer's layer rows for this product (priceLayer.layerOf); undefined = master's ladder. */
  layer?: readonly CustomerLayerUnit[] | null;
  onChoose: (key: string, option: Parameters<typeof chooseUnit>[2], refresh: boolean) => void;
  legacy: React.ReactNode;
}) {
  const units = useProductUnits(item.productId ?? "", enabled && !!item.productId);
  const hasPicker = enabled && !!item.productId && (units.data?.length ?? 0) > 0;
  if (!hasPicker) return <>{legacy}</>;
  return (
    <div className="mt-1 [&_select]:h-8 max-md:[&_select]:h-11">
      <OrderLineUnitPicker
        line={pickerLineOf(item, layer)}
        tier={tier}
        layer={pickerLayerFor(item, layer)}
        startOnDefaultUnit={!!item.startOnDefaultUnit}
        onChange={(option, refresh) => onChoose(item.key, option, refresh)}
      />
    </div>
  );
}

/** A level line's quantity: a whole count of the unit, with the piece total under it (none at factor 1). */
function LevelCount({
  item,
  enabled,
  locked,
  onCount,
}: {
  item: LineItemState;
  enabled: boolean;
  locked: boolean;
  onCount: (n: number) => void;
}) {
  const units = useProductUnits(item.productId ?? "", enabled && !!item.productId);
  const factor = units.data?.find((u) => u.label === item.unitLabel)?.factorToBase ?? 0;
  return (
    <div className="flex flex-col gap-0.5" data-testid="level-count">
      <div className="flex items-center gap-1">
        <DecimalInput
          decimals={0}
          min={0}
          readOnly={locked}
          aria-disabled={locked || undefined}
          aria-label={`${item.unitLabel} count`}
          value={item.qty}
          onChange={(v) => onCount(Math.max(0, Math.trunc(v ?? 0)))}
          className="h-9 min-w-0 flex-1 rounded border border-surface-border bg-white px-2 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 aria-disabled:opacity-60 max-md:h-11"
        />
        {/* The unit the count is in, worded by the vocabulary helper (apple-ux 2026-10-13: Qty never said "Case"). */}
        <span className="shrink-0 text-xs text-navy/70">
          {plural(item.unitLabel ?? "", item.qty)}
        </span>
      </div>
      {factor > 1 && (
        <span className="text-right text-xs text-navy/70">
          {item.qty * factor} {unitWords().baseShortFor(item.qty * factor)}
        </span>
      )}
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function NewInvoicePage() {
  const w = unitWords();
  const [actionBarH, actionBarRef] = useBarHeight();
  const router = useRouter();
  const { setTitle } = usePageTitle();
  const { toast } = useToast();
  const createInvoice = useCreateInvoice();
  const updateInvoice = useUpdateInvoice();
  const createSale = useCreateSale();
  const rw = useRestrictionWarningRetry(); // row 510: staff warning + override dialog
  const saleKey = useSaleAttemptKey(); // row 485: one Idempotency-Key per sale attempt
  // Row 485: set while the outcome of a sale is UNKNOWN; the cart is locked behind it.
  const [saleUnknown, setSaleUnknown] = React.useState<UnknownSale | null>(null);
  const saleLocked = saleUnknown !== null;
  const lastSaleRef = React.useRef<{
    saleDto: CreateSaleDto & { paymentTermsLabel?: string };
    saleLines: LineItemState[];
    send: boolean;
  } | null>(null);

  // Which kind of invoice the operator is creating, chosen on the basis screen.
  const [basis, setBasis] = React.useState<"existing" | "newSale" | "standalone" | null>(null);
  // New-sale only: are the goods going out today? Yes = van/cash sale (order
  // delivered + invoice sent now); No = bill before delivery (PENDING order + draft).
  const [deliveredNow, setDeliveredNow] = React.useState(true);
  // Delivery-date picker (replaces the old delivered-today binary): past/today ⇒
  // delivered semantics (deliveredAt = that date, backdated when before today);
  // future ⇒ scheduled deliver-later with that requested date. Defaults to today,
  // same as the "Yes, delivered today" starting state.
  // Row 750 (SA-964 §6): "today" for this picker is the TENANT's day (the server judges it there). The hook's contract
  // forbids the browser's day as a stand-in: until the zone resolves the date stays EMPTY (nothing shown, nothing sent),
  // and the effect below seeds it once if nobody has picked a date yet.
  const saleToday = useTenantToday();
  const [deliveredOn, setDeliveredOn] = React.useState("");
  const deliveredOnPicked = React.useRef(false);
  React.useEffect(() => {
    if (saleToday && !deliveredOnPicked.current) setDeliveredOn(saleToday);
  }, [saleToday]);

  // Track the draft id we've previewed so subsequent "Preview" clicks update
  // the same draft instead of creating a new one each time.
  const [currentDraftId, setCurrentDraftId] = React.useState<string | null>(null);
  // H4: the composer's own draft token: the updatedAt of the last create / update / read of THAT draft, sent as
  // expectedUpdatedAt on the next PATCH (a 409 INVOICE_STALE then means someone else changed it).
  const draftToken = React.useRef<string | undefined>(undefined);
  /** Creates the preview draft, or saves the dto onto it; returns its id and keeps the token current. */
  async function upsertDraft(dto: unknown): Promise<string> {
    if (currentDraftId) {
      const saved: any = await updateInvoice.mutateAsync(
        rw.attach({
          id: currentDraftId,
          ...(dto as object),
          expectedUpdatedAt: draftToken.current,
        }) as any, // row 510: the ack, after a restriction warning
      );
      draftToken.current = saved?.updatedAt;
      return currentDraftId;
    }
    const created: any = await createInvoice.mutateAsync(
      rw.attach(dto as object) as Parameters<typeof createInvoice.mutate>[0],
    );
    draftToken.current = created?.updatedAt;
    setCurrentDraftId(created.id);
    draft.clear(); // the invoice now exists as a server draft (ROW 447)
    return created.id;
  }
  /** H4: someone else changed this draft since the composer last saw it: fixed copy, never the server's. */
  const staleCopy = (err: unknown) => (isInvoiceStale(err) ? INVOICE_STALE_COPY : undefined);
  /** The first PDF render writes the draft's pdfUrl (a new updatedAt): re-read the token after it. */
  async function refreshDraftToken(id: string) {
    const fresh = await apiClient.get<{ updatedAt?: string }>(`/invoices/${id}`);
    draftToken.current = fresh.data?.updatedAt;
  }
  const [previewUrl, setPreviewUrl] = React.useState<string | null>(null);
  const previewBlobRef = React.useRef<Blob | null>(null);
  const [previewLoading, setPreviewLoading] = React.useState(false);

  React.useEffect(() => {
    setTitle("New Invoice");
  }, [setTitle]);

  const [customer, setCustomer] = React.useState<Customer | null>(null);
  const [reference, setReference] = React.useState("");
  const [subject, setSubject] = React.useState("");
  const [terms, setTerms] = React.useState("");
  // Row 750 (class fold): the issue and due dates are the TENANT's days. Both start empty and are seeded when the zone
  // resolves (the browser's day is never a stand-in); the due date follows the term, else the tenant default, else 30.
  const [issueDate, setIssueDate] = React.useState("");
  React.useEffect(() => {
    if (saleToday) setIssueDate((cur) => cur || saleToday);
  }, [saleToday]);
  // Provisional only — the seeding effects below replace it with the tenant's configured default term as soon as
  // /settings/invoice resolves, and submit refuses to post a due date that no term ever backed.
  const [dueDate, setDueDate] = React.useState("");
  // Set when the operator types straight into the Due Date field: their exact
  // date then wins over the tenant-default seed and over an issue-date change.
  const dueDateEditedRef = React.useRef(false);
  const [items, setItems] = React.useState<LineItemState[]>([createEmptyItem()]);
  // Live cost/margin — the negotiation floor (pos-cost-roles-spec §1).
  const { data: marginConfig } = useMarginConfig();
  const [floorAcked, setFloorAcked] = React.useState<Set<string>>(new Set());
  // Scroll the just-scanned invoice line into view so rapid scanning stays visible.
  const rowRefs = React.useRef<Map<string, HTMLDivElement>>(new Map());
  const [scrollToKey, setScrollToKey] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!scrollToKey) return;
    rowRefs.current.get(scrollToKey)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    setScrollToKey(null);
  }, [scrollToKey, items]);
  const [notes, setNotes] = React.useState("");
  const [termsText, setTermsText] = React.useState("");
  // Deposit schedule — deliberately minimal (Tier 1), standalone invoices only:
  // CreateSaleDto has no deposit fields, so this never applies to a "new sale".
  const [depositOpen, setDepositOpen] = React.useState(false);
  const [depositPercent, setDepositPercent] = React.useState<number | null>(null);
  const [depositDueDate, setDepositDueDate] = React.useState("");
  const [adjustment, setAdjustment] = React.useState(0);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [showAvgCost, setShowAvgCost] = React.useState(false);

  // Create-product modal state
  const [createProductOpen, setCreateProductOpen] = React.useState(false);
  const [createProductInitialName, setCreateProductInitialName] = React.useState("");
  const [createProductInitialSku, setCreateProductInitialSku] = React.useState("");
  const [createProductTargetIdx, setCreateProductTargetIdx] = React.useState<number | null>(null);

  const { data: settings } = useQuery<{
    taxRate?: number;
    invoiceNotes?: string;
    invoiceTerms?: string;
  }>({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
  });
  const taxRate = (settings?.taxRate ?? 0) / 100;

  // Prefill customer-facing Notes & Terms from the tenant's Invoicing
  // settings the first time they arrive. Don't overwrite any edits the
  // operator has already made — only fill when the field is still empty.
  const didPrefillRef = React.useRef(false);
  React.useEffect(() => {
    if (didPrefillRef.current) return;
    if (!settings) return;
    didPrefillRef.current = true;
    if (settings.invoiceNotes && !notes) setNotes(settings.invoiceNotes);
    if (settings.invoiceTerms && !termsText) setTermsText(settings.invoiceTerms);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);

  // Seed the Payment Terms dropdown — and the due date it drives — from the
  // tenant's configured default (Settings → Invoicing, the same value the
  // server's resolveDefaultTerms() applies). The composer posts its due date,
  // so leaving this at the page's hardcoded +30 silently overrode a tenant
  // configured for Net 15 / Due on Receipt on every sale. Seeds once, and
  // never over a choice the operator already made.
  const { data: invoiceSettings } = useInvoiceSettings();
  // Once the issue date is known (the zone resolved) and nothing has set a due date, derive it from the term in effect.
  React.useEffect(() => {
    if (!issueDate || dueDate || dueDateEditedRef.current) return;
    const days = getDaysForTerms(terms || (invoiceSettings?.defaultTerms ?? "")) ?? 30;
    setDueDate(addDaysIso(issueDate, days));
  }, [issueDate, dueDate, terms, invoiceSettings]);
  const didSeedTermsRef = React.useRef(false);
  // Tracks WHO last auto-seeded `terms`, so a later, more specific seed can
  // still replace an earlier auto-seed (customer default beats tenant default,
  // whichever fires first) without ever overriding the operator's own pick.
  const termsSourceRef = React.useRef<"tenant" | "customer" | "manual" | null>(null);
  React.useEffect(() => {
    const configured = invoiceSettings?.defaultTerms;
    if (didSeedTermsRef.current || !configured) return;
    didSeedTermsRef.current = true;
    if (termsSourceRef.current || dueDateEditedRef.current) return;
    const days = getDaysForTerms(configured);
    if (days === null) return; // a term this page can't price — leave it to the server
    termsSourceRef.current = "tenant";
    setTerms(configured);
    if (issueDate) setDueDate(addDaysIso(issueDate, days));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoiceSettings]);

  // Seed Payment Terms from the selected customer's defaultPaymentTerms
  // ("this customer is always Net 60") — beats the tenant default above even
  // if that one already fired, but never overrides a term the operator
  // explicitly picked or a hand-typed due date. Once per customer selection,
  // so switching customers before choosing a term re-prefills for the new one.
  const seededCustomerIdRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!customer || seededCustomerIdRef.current === customer.id) return;
    seededCustomerIdRef.current = customer.id;
    const customerDefault = customer.defaultPaymentTerms;
    if (!customerDefault) return;
    if (termsSourceRef.current === "manual" || dueDateEditedRef.current) return;
    const days = getDaysForTerms(customerDefault);
    if (days === null) return;
    termsSourceRef.current = "customer";
    setTerms(customerDefault);
    if (issueDate) setDueDate(addDaysIso(issueDate, days));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customer]);

  // C-3 (owner box 2 = A): prefill the deposit from the customer's deposit, else the business default — the same fold
  // the server applies when the field is left empty — due on the issue date. Once per customer pick (and default),
  // never over a deposit staff touched; a touched-then-empty deposit posts null so the server leaves it off.
  const depositHandRef = React.useRef(false);
  const depositSeedKeyRef = React.useRef<string | null>(null);
  const tenantDepositDefault = invoiceSettings?.depositDefaultPercent ?? null;
  React.useEffect(() => {
    if (!customer || depositHandRef.current) return;
    const pct = effectiveDepositPercent(customer.defaultDepositPercent, tenantDepositDefault);
    const key = `${customer.id}|${pct}`;
    if (depositSeedKeyRef.current === key) return;
    depositSeedKeyRef.current = key;
    setDepositOpen(pct != null);
    setDepositPercent(pct);
    setDepositDueDate(pct != null ? issueDate : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customer, tenantDepositDefault]);
  // A prefilled (untouched) deposit stays due on the issue date, also when the tenant's day resolves after the pick.
  React.useEffect(() => {
    if (!depositHandRef.current && depositPercent != null && issueDate)
      setDepositDueDate(issueDate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issueDate]);

  const customerPricesQuery = useCustomerPrices(customer?.id);
  const { data: customerPricesData } = customerPricesQuery;
  // Per-product PRICE resolved from the CustomerPrice TIER override through
  // the product's tier ladder. The old code read a nonexistent `specialPrice`
  // column — `parseFloat("undefined")` — so EVERY product with a CustomerPrice
  // row landed on the invoice with unitPrice NaN.
  const priceMap = React.useMemo(() => {
    const map: Record<string, number> = {};
    for (const cp of (customerPricesData ?? []) as CustomerPrice[]) {
      if (!cp.product) continue;
      // An msrp-only override row has pricingTier null — price at the customer's default tier.
      // No layer row: customerLinePrice returns master's getTierPrice number exactly.
      const price = customerLinePrice({
        product: cp.product as unknown as Record<string, unknown>,
        tier: customerTierFor(cp.pricingTier, customer?.pricingTier),
      }).price;
      if (Number.isFinite(price)) map[cp.productId] = price;
    }
    return map;
  }, [customerPricesData, customer]);
  // #2696(c): the tier the server prices each product at (CustomerPrice row, else the default).
  const tierFor = (productId: string): number => {
    const cp = ((customerPricesData ?? []) as CustomerPrice[]).find(
      (c) => c.productId === productId,
    );
    return customerTierFor(cp?.pricingTier, customer?.pricingTier);
  };
  // S19b (SA-811a/813): flag-on, billing's own resolved customer layer. Flag off = no request and master's numbers.
  const pricesV2 = usePricesV2Enabled();
  const priceLayer = useCustomerPriceLayer(customer?.id);
  /** The customer-layer line for a product's PACK (R2/R3), or undefined when there is no layer row (master's chain). */
  const layerLineFor = (product: any) => {
    if (!product?.id) return undefined;
    const l = priceLayer.layerOf(product.id);
    if (!l) return undefined;
    const r = customerLinePrice({ product, tier: tierFor(product.id), layer: l, unitLabel: null });
    return r.layered ? r : undefined;
  };
  // W-745 (SA-868/884): the one shared gate. The customer is the picked row (its tier is read); a customer-price read that
  // failed with no data blocks every pick (it would drop the per-product overrides); a PLAN_GATE 403 is an empty read.
  // Save/Send: pending, an unconfirmed layer price, or a failed read while a picked line's price is not typed.
  const pricingGate = customerPricingGate({
    customerQuery: customer ? { data: customer } : {},
    customerPricesQuery: customer ? customerPricesQuery : {},
    priceLayer,
    productIds: items.map((i) => i.productId),
    openSuggestions: items.some((i) => !!i.productId && !i.priceEdited),
  });
  const priceBlocked = pricingGate.blockSave;
  // R-345 F6: a custom days box showing an error holds every save (mobile parity).
  const [termsInvalid, setTermsInvalid] = React.useState(false);
  const saveBlocked = priceBlocked || termsInvalid;
  // SA-890 (the recurring form's SA-856 rule 2): the products picked on THIS form, so a customer switch can re-suggest them.
  const pickedProducts = React.useRef(new Map<string, any>());
  // A customer switch re-suggests ONLY pack lines picked here whose price the operator has not typed, once the new customer's
  // prices are confirmed (the gate is open); a typed price, a unit line and a restored line keep theirs.
  React.useEffect(() => {
    if (!customer || pricingGate.blockPick) return;
    setItems((prev) => {
      let changed = false;
      const next = prev.map((it) => {
        const product = it.productId ? pickedProducts.current.get(it.productId) : undefined;
        if (!product || it.priceEdited || it.unitLabel) return it;
        const fresh = catalogPricing(product, {
          customerTier: customerTierFor(undefined, customer.pricingTier),
          customerPrice: priceMap[product.id],
          lineTier: tierFor(product.id),
          layerLine: layerLineFor(product),
        });
        if (fresh.effectivePrice === it.unitPrice) return it;
        changed = true;
        const special = fresh.effectivePrice !== fresh.listPrice;
        return {
          ...it,
          unitPrice: fresh.effectivePrice,
          regularPrice: special ? fresh.listPrice : undefined,
          isSpecialPrice: special,
          pricing: fresh.pricing,
          listPrice: fresh.listPrice,
          priceType: fresh.priceType,
          tierPrices: fresh.tierPrices,
          overrideReason: undefined,
        };
      });
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a customer switch, or its prices arriving (blockPick flips open)
  }, [customer?.id, pricingGate.blockPick]);

  // ── Selling units (VU-4a, B1218) ────────────────────────────────────────────
  // Staff only, and only under flag.units_v1: everyone else keeps today's row byte for byte.
  const queryClient = useQueryClient();
  const { user: authUser } = useAuth();
  // SA-1034 rule 10: the server's answer decides whether a custom (typed-price) line may be added.
  const priceEditAllowed = usePriceEditAllowed();
  const staff = isStaffRole(authUser?.role);
  const unitsOn = useUnitsEnabled({ enabled: staff }) && staff;
  const unitLines = React.useMemo(() => unitViews(items), [items]);
  const {
    resolveBeforeSubmit,
    retry: retryUnits,
    retrying,
    statusFor,
  } = useDefaultUnitResolver(
    unitLines,
    (fn) => setItems((prev) => updateViews(prev, fn, tierFor)),
    tierFor,
    staff,
    () => undefined, // SA-1068 M25: a manual invoice carries its price as typed
  );
  const resolvingRef = React.useRef(false);
  // S19b MUST-1: a level pick is priced from the customer layer when its row is there (else the ladder, as master).
  const layerLevelLine = (it: LineItemState, unitLabel: string, tierPrice?: number) => {
    if (!it.productId) return undefined;
    // A unit line with no pack snapshot (an old or corrupt draft) cannot be matched to a layer row safely: its own
    // unit would read as the pack.
    if (!hasPackSnapshot(it)) return undefined;
    const rows = priceLayer.layerOf(it.productId);
    if (!rows) return undefined;
    const r = customerLinePrice({
      product: ladderProductOf({
        ...it,
        unit: it.unit ?? "each",
        listPrice: it.listPrice ?? it.unitPrice,
      }) as unknown as Record<string, unknown>,
      tier: tierFor(it.productId),
      layer: rows,
      unitLabel,
      tierPrice,
    });
    return r.layered ? r : undefined;
  };
  const setLineUnit = (key: string, option: Parameters<typeof chooseUnit>[2], refresh: boolean) =>
    setItems((prev) => {
      let opt = option;
      const target = prev.find((i) => i.key === key);
      if (option.kind === "level" && target) {
        const r = layerLevelLine(target, option.value, option.price);
        if (r) opt = { ...option, price: r.price, listPrice: r.listPrice ?? option.listPrice };
      }
      return chooseUnit(prev, key, opt, refresh, tierFor);
    });
  // Any other path that lands a unit line on the ladder price (the default-unit resolver, a restore, the layer arriving
  // after the pick) is corrected here, idempotently: a typed price stands.
  React.useEffect(() => {
    if (!priceLayer.enabled || !priceLayer.ready) return;
    setItems((prev) =>
      correctLayerLevelLines(prev, (it) => layerLevelLine(it, it.unitLabel ?? "")),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- layerLevelLine reads the current layer; items is the trigger
  }, [items, priceLayer.ready, priceLayer.enabled]);
  /** The row's pending-unit state: qty locked, the tap count, loading / failed + Retry. */
  const pendingUnitOf = (it: LineItemState) => {
    const status = statusFor(toUnitLine(it));
    return status
      ? {
          status,
          taps: pendingCount(toUnitLine(it)),
          onRetry: () => void retryUnits(),
          retrying,
        }
      : undefined;
  };
  /**
   * Every submit path (Save, Save draft, Preview, Download, Create sale) resolves a line still waiting for its
   * default unit FIRST. Nothing pending = the synchronous path, unchanged. Blocked = nothing is sent.
   */
  function withResolvedItems(run: (lines: LineItemState[]) => unknown) {
    if (!items.some((i) => isPendingDefaultUnit(toUnitLine(i)))) return void run(items);
    if (resolvingRef.current) return;
    resolvingRef.current = true;
    const before = items;
    void resolveBeforeSubmit(unitViews(before))
      .then(({ lines, blocked, folds }) => {
        if (blocked.length) {
          toast({
            title: "Couldn't load the selling units. Check your connection and try again.",
            variant: "error",
          });
          return;
        }
        const byKey = new Map(before.map((i) => [i.key, i]));
        setItems((cur) => mergeResolvedInvoiceLines(cur, before, lines, folds, tierFor));
        // The resolver priced the default unit from the ladder: put the customer layer's price on it before it is sent.
        const resolved = lines.map((v) => fromUnitLine(byKey.get(v.tempId)!, v, tierFor));
        return run(
          correctLayerLevelLines(resolved, (it) => layerLevelLine(it, it.unitLabel ?? "")),
        );
      })
      .finally(() => {
        resolvingRef.current = false;
      });
  }
  /**
   * A refused unit (UNIT_NOT_OFFERED): the coded copy, and the stale ladder cache is dropped. A
   * formula-led text refusal (e.g. an override reason starting with "-") gets its fixed copy first.
   */
  function unitRefusal(err: unknown, lines: LineItemState[]): string | null {
    const textCopy = safeTextErrorCopy(err);
    if (textCopy) return textCopy;
    const copy = unitRefusalCopy(err);
    if (copy)
      for (const id of unitProductIds(lines))
        void queryClient.invalidateQueries({ queryKey: productUnitsKey(id) });
    return copy;
  }

  // ── Unsaved-draft persistence (ROW 447) ─────────────────────────────────────
  // Inputs only (never a total): the footer totals below are recomputed from the lines on every render, including
  // right after a restore. Offered, never applied silently; this page has no URL prefill to collide with.
  const draftKey = invoiceDraftKey(authUser?.tenantSlug ?? getTenantCookie(), authUser?.id);
  const draftForm = React.useMemo(
    () =>
      basis === "newSale" || basis === "standalone"
        ? {
            basis,
            customer: customer && {
              id: customer.id,
              businessName: customer.businessName,
              pricingTier: customer.pricingTier,
              defaultPaymentTerms: customer.defaultPaymentTerms,
            },
            reference,
            subject,
            terms,
            issueDate,
            dueDate,
            dueDateEdited: dueDateEditedRef.current,
            termsText,
            notes,
            deliveredNow,
            deliveredOn,
            depositOpen,
            depositPercent,
            depositDueDate,
            adjustment,
            lines: items,
          }
        : null,
    [
      basis,
      customer,
      reference,
      subject,
      terms,
      issueDate,
      dueDate,
      termsText,
      notes,
      deliveredNow,
      deliveredOn,
      depositOpen,
      depositPercent,
      depositDueDate,
      adjustment,
      items,
    ],
  );
  const draft = useInvoiceDraft(draftKey, draftForm);
  const [draftBusy, setDraftBusy] = React.useState(false);
  const [draftNotice, setDraftNotice] = React.useState<string | null>(null);
  const [draftRestored, setDraftRestored] = React.useState(false);
  // A ref, not state: two quick clicks must not both start a restore before a re-render shows the busy flag.
  const draftBusyRef = React.useRef(false);
  const draftFormRef = React.useRef(draftForm);
  draftFormRef.current = draftForm;
  async function restoreDraft() {
    if (!draft.offer || draftBusyRef.current) return;
    draftBusyRef.current = true;
    setDraftBusy(true);
    const formAtStart = draftFormRef.current;
    try {
      const r = await checkDraftReferences(draft.offer.snapshot, (u) => apiClient.get(u), {
        pricesV2,
      });
      // The form stays usable while the checks run. If it changed meanwhile, applying would overwrite what was typed.
      if (draftFormRef.current !== formAtStart) {
        setDraftNotice(DRAFT_CANCELLED_COPY);
        return;
      }
      setDraftNotice(null);
      const s = r.snapshot;
      // The seeding effects above must not overwrite what the user had chosen.
      didPrefillRef.current = true;
      didSeedTermsRef.current = true;
      seededCustomerIdRef.current = s.customer?.id ?? null;
      // Terms that are just the customer's (or tenant's) default stay re-seedable; only a different pick is manual.
      if (s.terms) {
        termsSourceRef.current =
          s.terms === s.customer?.defaultPaymentTerms
            ? "customer"
            : s.terms === invoiceSettings?.defaultTerms
              ? "tenant"
              : "manual";
      }
      dueDateEditedRef.current = s.dueDateEdited;
      setBasis(s.basis);
      setCustomer((s.customer as Customer | null) ?? null);
      setReference(s.reference);
      setSubject(s.subject);
      setTerms(s.terms);
      const restoredIssue = s.issueDate || saleToday || "";
      setIssueDate(restoredIssue);
      setDueDate(s.dueDate || (restoredIssue ? addDaysIso(restoredIssue, 30) : ""));
      setTermsText(s.termsText);
      setNotes(s.notes);
      setDeliveredNow(s.deliveredNow);
      if (s.deliveredOn) deliveredOnPicked.current = true; // a restored draft keeps its own date
      setDeliveredOn(s.deliveredOn || saleToday || "");
      depositHandRef.current = !!s.customer; // C-3: a restored draft keeps its own deposit, cleared or not
      setDepositOpen(s.depositOpen);
      setDepositPercent(s.depositPercent);
      setDepositDueDate(s.depositDueDate);
      setAdjustment(s.adjustment);
      setItems(
        s.lines.length
          ? s.lines.map((l) => ({ ...createEmptyItem(), ...l }) as LineItemState)
          : [createEmptyItem()],
      );
      setErrors({});
      setDraftNotice(
        draftNoticeCopy(
          r.droppedLines,
          r.customerCleared,
          r.pricesUpdated,
          r.unitsDropped,
          r.pricesUnchecked,
        ),
      );
      setDraftRestored(true);
      draft.resolveOffer();
    } finally {
      draftBusyRef.current = false;
      setDraftBusy(false);
    }
  }
  const draftBanner = (
    <InvoiceDraftBanner
      summary={draft.offer ? draftSummary(draft.offer.snapshot, draft.offer.savedAt) : null}
      notice={draftNotice}
      restored={draftRestored}
      warning={!!draft.offer && !isPristineForm(draftForm)}
      busy={draftBusy}
      onRestore={() => void restoreDraft()}
      onDiscard={() => {
        setDraftNotice(null);
        draft.discard();
      }}
      onDismissNotice={() => {
        setDraftNotice(null);
        setDraftRestored(false);
      }}
    />
  );

  // ── Auto-update due date when terms change ────────────────────────────────

  function handleTermsChange(t: string) {
    // Picking a REAL term re-derives the due date, superseding any hand-typed
    // one. Reverting to the "Select terms…" placeholder (value "") must keep
    // the screen honest about what will be SAVED: a hand-typed date (edited
    // ref) stays and keeps being posted; otherwise the display re-syncs to the
    // tenant default the server will apply (`?? 30` mirrors the server's
    // TERM_DAYS fallback), instead of showing a stale date from the previous
    // pick that would silently not be saved.
    // Any deliberate dropdown pick — including reverting to the placeholder —
    // is the operator's own choice: it must never be overwritten by a later
    // tenant/customer auto-seed.
    termsSourceRef.current = "manual";
    setTerms(t);
    const days = getDaysForTerms(t);
    if (days !== null) {
      dueDateEditedRef.current = false;
      if (issueDate) setDueDate(addDaysIso(issueDate, days));
    } else if (!dueDateEditedRef.current && issueDate) {
      const defaultDays = getDaysForTerms(invoiceSettings?.defaultTerms ?? "") ?? 30;
      setDueDate(addDaysIso(issueDate, defaultDays));
    }
  }

  function handleIssueDateChange(d: string) {
    setIssueDate(d);
    // Keep the due date anchored to the ISSUE date — a backdated sale runs its
    // payment term from the sale date, not from today. A hand-typed due date is
    // the operator's explicit choice, so it survives an issue-date change; when
    // the dropdown is untouched, fall back to the tenant's configured default so
    // a backdate still moves the due date (it used to keep the mount-time today+30).
    if (dueDateEditedRef.current) return;
    const days = getDaysForTerms(terms || (invoiceSettings?.defaultTerms ?? ""));
    if (days !== null && d) setDueDate(addDaysIso(d, days));
  }

  // ── Calculations ────────────────────────────────────────────────────────────

  // The builder's "Adjustment" is signed: negative is an invoice discount, positive a surcharge
  // (the same mapping the submit handlers send). All footer money is rounded once, in pricing.
  const { subtotal, tax, total } = invoiceFooterTotals(items.map(toTotalsLine), {
    discount: adjustment < 0 ? Math.abs(adjustment) : 0,
    shipping: adjustment > 0 ? adjustment : 0,
    taxRate,
    discountBase: newDocumentDiscountBase(), // SA-1141 R7: a new invoice is stamped 'now'
  });
  // BF-9: the seeded blank row (qty 1) is not a line; count only rows the cashier has filled.
  const totalQty = items.reduce(
    (s, it) =>
      it.productId || it.description.trim() || Number(it.unitPrice) > 0 ? s + Number(it.qty) : s,
    0,
  );

  // ── Item helpers ────────────────────────────────────────────────────────────

  function updateItem(key: string, patch: Partial<LineItemState>) {
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, ...patch } : it)));
  }

  function removeItem(key: string) {
    setItems((prev) => prev.filter((it) => it.key !== key));
  }

  function addItem() {
    setItems((prev) => [...prev, createEmptyItem()]);
  }

  function setLineSellBy(key: string, sellBy: "case" | "unit") {
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, sellBy } : it)));
  }

  function setLinePrice(key: string, unitPrice: number) {
    setItems((prev) => prev.map((it) => (it.key === key ? withTypedPrice(it, unitPrice) : it)));
  }

  /** Unit mode: the operator types a TOTAL unit count; normalize it back into cases + loose.
   *  7 units of a 6-pack -> {boxes:1, pieces:1, qty:7}. Price is unchanged either way because
   *  computeLineSubtotal's proration is linear. */
  function setLineUnitQty(key: string, value: number) {
    setItems((prev) =>
      prev.map((it) => {
        if (it.key !== key) return it;
        const n = normalizeBoxesPieces({ qty: value, unitsPerBox: it.unitsPerBox });
        return { ...it, boxes: n.boxes ?? 0, pieces: n.pieces ?? 0, qty: n.qty };
      }),
    );
  }

  /**
   * Add a product from the catalog as a new line item, mirroring the order
   * modal's flow. If the only existing row is the seeded blank row, replace
   * it instead of appending so the table doesn't grow a stray empty line.
   * If the product is already on the invoice, just bump its qty by one box
   * (or 1 unit) — same ergonomics as the order scan flow.
   */
  function addProductFromCatalog(
    product: any,
    scanLevel?: SellLevel,
    opts?: { startOnDefaultUnit?: boolean },
  ) {
    // The customer's prices or (flag on) the layer not read yet, or failed: a pick would mis-price, so wait (the notice says why).
    if (pricingGate.blockPick) return;
    const dflt = unitsOn && !!opts?.startOnDefaultUnit;
    const upb = boxedUnitsPerBox(product.unitsPerBox);
    const fresh = catalogPricing(product, {
      customerTier: customerTierFor(undefined, customer?.pricingTier),
      customerPrice: priceMap[product.id],
      lineTier: tierFor(product.id),
      layerLine: layerLineFor(product),
    });
    const { listPrice, effectivePrice } = fresh;
    pickedProducts.current.set(product.id, product);

    const seed = seedLineQty(upb, scanLevel);
    const lineItem: LineItemState = {
      key: Math.random().toString(36).slice(2),
      productId: product.id,
      // Variants store just the variant name in `product.name` (PR #44).
      // Compose "<Parent> - <Variant>" so the invoice line is meaningful
      // standalone — "Strawberry" by itself doesn't tell the customer
      // which product family it came from.
      description: displayProductName(product),
      qty: seed.qty ?? 1,
      unitPrice: effectivePrice,
      discount: 0,
      taxable: false,
      regularPrice: effectivePrice !== listPrice ? listPrice : undefined,
      isSpecialPrice: effectivePrice !== listPrice,
      pricing: fresh.pricing,
      avgCost: product.averageCost ? parseFloat(String(product.averageCost)) : undefined,
      category: product.category ?? undefined,
      unitsPerBox: upb,
      boxes: seed.boxes,
      pieces: seed.pieces,
      unit: product.unit ?? "each",
      listPrice,
      priceType: fresh.priceType,
      tierPrices: fresh.tierPrices,
      startOnDefaultUnit: dflt || undefined,
      pendingTaps: dflt ? 1 : undefined,
    };

    // With units on a re-add matches the PACK line of the product (a Case line is a different line); a unit line
    // the default start resolves to folds into its twin later. Units off: today's match by product.
    const matches = (it: LineItemState) =>
      unitsOn ? matchesPackLine(it, product.id) : it.productId === product.id;
    const existing = items.find(matches);
    if (
      existing &&
      unitsOn &&
      pendingScanDecision(
        { startOnDefaultUnit: existing.startOnDefaultUnit, shaped: isShapedLine(existing) },
        { mapsToDefault: dflt },
      ) === "refuse"
    ) {
      // a scan of a different level while this line's default unit is still loading: refused, not counted
      toast({ title: UNITS_LOADING_SCAN_MESSAGE, variant: "info" });
      return;
    }
    setItems((prev) => {
      // If product is already on the invoice, increment its qty instead of duplicating.
      const existingIdx = prev.findIndex(matches);
      if (existingIdx >= 0) {
        return prev.map((it, idx) =>
          idx !== existingIdx
            ? it
            : unitsOn
              ? mergeIntoPackLine(it, scanLevel, dflt)
              : bumpInvoiceLine(it, scanLevel),
        );
      }
      // Replace the seeded blank row if it's the only one and is empty.
      const onlyBlank =
        prev.length === 1 &&
        !prev[0].productId &&
        !prev[0].description &&
        Number(prev[0].qty) <= 1 &&
        Number(prev[0].unitPrice) === 0;
      return onlyBlank ? [lineItem] : [...prev, lineItem];
    });
    setScrollToKey(existing ? existing.key : lineItem.key);
    setErrors((e) => ({ ...e, items: "" }));
    // Refocus the scanner input so a sequence of scans is uninterrupted.
    scheduleScannerRefocus(scanInputRef, 30);
  }

  // ── Top-of-table scan/search input ───────────────────────────────────────────

  const scanInputRef = React.useRef<HTMLInputElement>(null);
  const [scanQuery, setScanQuery] = React.useState("");
  const [debouncedScanQuery, setDebouncedScanQuery] = React.useState("");
  React.useEffect(() => {
    const t = setTimeout(() => setDebouncedScanQuery(scanQuery), 200);
    return () => clearTimeout(t);
  }, [scanQuery]);

  const { data: scanProductsData } = useProducts({
    search: debouncedScanQuery || undefined,
    isActive: true,
    limit: 10,
    includeVariants: true,
  });
  // Flat typeahead: variants (named under their parent) and standalones, never a FAMILY (B1215).
  const scanFlat = React.useMemo(() => {
    if (!debouncedScanQuery.trim()) return [] as any[];
    return sellableFlat<any>((scanProductsData?.data as any[]) ?? []);
  }, [scanProductsData, debouncedScanQuery]);
  // The rows the dropdown shows, in order — the ONE list both the dropdown and Enter read (M3).
  const scanSuggestions = React.useMemo(() => scanFlat.slice(0, 8), [scanFlat]);
  const scanListOpen = !!scanQuery.trim() && scanSuggestions.length > 0;

  /** Add a dropdown row (click, or Enter on an arrow-highlighted row). */
  function pickScanSuggestion(p: any) {
    addProductFromCatalog(p, undefined, { startOnDefaultUnit: true });
    setScanQuery("");
    setDebouncedScanQuery("");
  }

  // Arrow keys move the highlight (clamped); -1 = untouched, which Enter treats as the first shown
  // row after the exact barcode/SKU check, so a wedge scanner never lands on a different product.
  const scanNav = useListboxNav({
    items: scanSuggestions,
    open: scanListOpen,
    onPick: pickScanSuggestion,
    resetKey: scanQuery,
    idPrefix: "invoice-scan",
  });
  const scanHighlight = scanNav.highlight >= 0 ? scanNav.highlight : 0;

  /**
   * Resolve a scanned/typed code to a product and add it to the invoice.
   * Mirrors the order modal's flow: barcode endpoint → product search by
   * SKU/name → create-product modal as last resort.
   */
  async function handleScanCode(
    rawCode: string,
    /** The dropdown rows currently shown for this exact text: the search fallback reads these. */
    shown?: { all: any[]; first: any },
  ) {
    const code = rawCode.trim();
    if (!code || saleLocked) return;
    setScanQuery("");
    setDebouncedScanQuery("");
    // 1) Dedicated barcode field
    try {
      const product = await apiClient
        .get(`/products/barcode/${encodeURIComponent(code)}`)
        .then((r) => r.data);
      if (product?.id) {
        addProductFromCatalog(product, scanLevelForHit(code, product), {
          startOnDefaultUnit: scanCodeIsShared(code, product),
        });
        return;
      }
    } catch {
      // not found by barcode — fall through to SKU/name search
    }
    // 2) SKU / name search; prefer exact SKU, else the first row the operator was shown (M3).
    // Without a shown list (a scan sent before the dropdown rendered) fetch the search instead:
    // only an exact SKU is added from it (row 671).
    try {
      let matches: any[];
      if (shown) {
        matches = shown.all;
      } else {
        const res = await apiClient
          .get("/products", {
            params: { search: code, limit: 10, isActive: true, includeVariants: true },
          })
          .then((r) => r.data);
        // The same flattening the dropdown uses, so Enter adds what it WILL show first (M3 review).
        matches = sellableFlat<any>(res?.data ?? []);
      }
      // Identity, not ranking: a full-string SKU / barcode match, case-insensitive.
      const lc = code.toLowerCase();
      const isCodeOf = (p: any) =>
        [
          p.sku,
          p.barcode,
          p.unitSku,
          ...((p.barcodes as { code?: string }[] | undefined) ?? []).map((b) => b?.code),
        ]
          .filter((c): c is string => typeof c === "string" && c !== "")
          .some((c) => c.toLowerCase() === lc);
      const codeMatches = matches.filter(isCodeOf);
      // A settled list keeps the old rule (an exact SKU among the shown rows wins, else the first shown).
      // A PENDING answer is added only when exactly ONE product owns the code (SA, row 671).
      const skuExact = shown
        ? codeMatches[0]
        : codeMatches.length === 1
          ? codeMatches[0]
          : undefined;
      // Row 671: with no settled list (shown undefined) the fetched answer is PENDING - never on
      // screen - so only a code-exact identity (ONE product) may be added from it. Anything else keeps
      // the typed text and waits for the dropdown to settle, so Enter can only ever add a row that was
      // on screen.
      if (!shown && !skuExact && matches.length > 0) {
        setScanQuery(code);
        setDebouncedScanQuery(code);
        scheduleScannerRefocus(scanInputRef, 30);
        return;
      }
      const toAdd = skuExact ?? (shown ? shown.first : undefined);
      if (toAdd) {
        addProductFromCatalog(toAdd, scanLevelForHit(code, toAdd), {
          startOnDefaultUnit: matches.length > 1 || scanCodeIsShared(code, toAdd),
        });
        return;
      }
    } catch {
      // fall through to create-product modal
    }
    // 3) Nothing matched — open create-product pre-filled with this code as SKU
    setCreateProductInitialName("");
    setCreateProductInitialSku(code);
    setCreateProductTargetIdx(null);
    setCreateProductOpen(true);
  }

  // ── Validation ──────────────────────────────────────────────────────────────

  function validate() {
    const errs: Record<string, string> = {};
    if (!customer) errs.customer = "Please select a customer.";
    // Empty only while the tenant's day is unknown (nothing was seeded): the server then dates the document on the
    // tenant's own day, so that is not an error; a date the user cleared once the zone is known still is.
    if (!issueDate && saleToday) errs.issueDate = "Issue date is required.";
    if (!dueDate && saleToday) errs.dueDate = "Due date is required.";
    if (items.length === 0) errs.items = "Add at least one line item.";
    for (const it of items) {
      if (!it.description.trim()) {
        errs.items = "All line items must have a description.";
        break;
      }
      if (Number(it.qty) <= 0) {
        errs.items = "All quantities must be greater than 0.";
        break;
      }
      // The server refuses a negative line; refuse it here, before the footer shows a total the
      // saved invoice can never have.
      if (lineTotal(it) < 0) {
        errs.items = "Line discount cannot exceed the line total.";
        break;
      }
      // H3b: the server judges a typed price on an invoice line exactly as on a sale — a special price
      // moves only with a reason. Never send what it refuses.
      if (saleLineNeedsReason(it)) {
        errs.items = reasonRequiredMessage(it.description);
        break;
      }
    }
    if (depositOpen) {
      if (depositPercent != null && depositPercent > 0 && !depositDueDate) {
        errs.depositDueDate = "Deposit due date is required.";
      }
      if (depositDueDate && !(depositPercent != null && depositPercent > 0)) {
        errs.depositPercent = "Enter a deposit percentage.";
      }
    }
    setErrors(errs);
    return Object.keys(errs).length === 0;
  }

  /**
   * Lenient validation for Preview / mid-flight Download. The operator
   * almost always wants to see what the invoice looks like before they
   * have entered every field, so we only insist on the things the PDF
   * literally cannot render without:
   *   - a customer (the "Bill To" block has no fallback)
   *   - issue + due dates (default to today / today+30 — already pre-filled)
   *
   * Empty / partial line items are filtered out at submit time below.
   */
  function validateForPreview() {
    const errs: Record<string, string> = {};
    if (!customer) errs.customer = "Please select a customer.";
    // Empty only while the tenant's day is unknown (nothing was seeded): the server then dates the document on the
    // tenant's own day, so that is not an error; a date the user cleared once the zone is known still is.
    if (!issueDate && saleToday) errs.issueDate = "Issue date is required.";
    if (!dueDate && saleToday) errs.dueDate = "Due date is required.";
    // H3b: the preview saves a draft through the same server rule (a special price needs its reason).
    const needsReason = items.find((it) => Number(it.qty) > 0 && saleLineNeedsReason(it));
    if (needsReason) errs.items = reasonRequiredMessage(needsReason.description);
    setErrors(errs);
    return Object.keys(errs).length === 0;
  }

  // ── Submit ──────────────────────────────────────────────────────────────────

  function buildInvoiceDto(sendNow: boolean, lines: LineItemState[] = items) {
    return {
      customerId: customer!.id,
      dueDate: dueDate || undefined,
      issueDate: issueDate || undefined,
      // The form has two separate fields:
      //   - `terms` = the Payment Terms dropdown ("Net 30" / "Due on Receipt"
      //      etc.) which is used purely to drive the due-date calculator.
      //   - `termsText` = the Terms & Conditions long-form textarea, which
      //     is what the tenant configures in Settings → Invoicing → "Terms
      //     & Conditions" and what gets pre-filled on this page.
      // The invoice schema has a single `terms` column that we render under
      // the "Terms & Conditions" section of the invoice and PDF — so we
      // need to send the LONG text, not the dropdown selection. Sending the
      // dropdown value here was overwriting tenant defaults with "Net 30",
      // making the configured Terms & Conditions invisible on every new
      // invoice. The dropdown's effect is preserved via dueDate above.
      terms: termsText.trim() || undefined,
      // The structured "Net 30"-style label — distinct from `terms` above.
      // Always agrees with the dueDate above: picking a term derives the date,
      // and hand-typing a date clears the term, so the two can never disagree.
      paymentTermsLabel: terms || undefined,
      items: lines.map((it): CreateInvoiceItem => ({
        productId: it.productId,
        description: it.description,
        qty: Number(it.qty),
        unitPrice: Number(it.unitPrice),
        discount: Number(it.discount) || undefined,
        // Map the taxable checkbox to an actual tax rate sent to the API
        taxRate: it.taxable ? taxRate : 0,
        // Defense in depth (#1176 review): boxedUnitsPerBox() already keeps unitsPerBox out of
        // item state for upb<=1, but a read site should never trust a single write-side guard.
        ...((it.unitsPerBox ?? 0) > 1 ? { boxes: it.boxes ?? 0, pieces: it.pieces ?? 0 } : {}),
        // A unit line (Case...) sends its count + per-unit price + label; never boxes/pieces.
        ...unitPayload(it),
        // H3b: the reason a special price moved (the same field the sale path sends)
        ...(saleLineMovedOffSpecial(it) && it.overrideReason?.trim()
          ? { overrideReason: it.overrideReason.trim() }
          : {}),
      })),
      notes: notes.trim() || undefined,
      referenceNumber: reference.trim() || undefined,
      subject: subject.trim() || undefined,
      // Map adjustment to discount (negative = reduce price) or shippingFee (positive = surcharge)
      ...(adjustment < 0 ? { discount: Math.abs(adjustment) } : {}),
      ...(adjustment > 0 ? { shippingFee: adjustment } : {}),
      // Deposit is deliberately all-or-nothing here: a percent with no due date
      // (or vice versa) isn't a usable schedule, so validate() already blocks
      // submit on that combination — this mirrors the same completeness check
      // rather than silently sending a half-set deposit.
      // C-3: a deposit staff touched and left empty posts null, so the server does not apply the default.
      ...(depositOpen && depositPercent != null && depositPercent > 0 && depositDueDate
        ? { depositPercent, depositDueDate }
        : depositHandRef.current
          ? { depositPercent: null }
          : {}),
      ...(sendNow ? { send: true } : {}),
    };
  }

  /**
   * Build a partial DTO suitable for preview / mid-flight save: empty-row
   * line items are stripped so the PDF doesn't render junk lines while the
   * operator is still typing. Wraps `buildInvoiceDto` so all the existing
   * field-mapping logic stays in one place.
   */
  function buildPartialInvoiceDto(
    lines: LineItemState[] = items,
  ): ReturnType<typeof buildInvoiceDto> {
    const dto = buildInvoiceDto(false, lines) as ReturnType<typeof buildInvoiceDto> & {
      items?: CreateInvoiceItem[];
    };
    return {
      ...dto,
      items: (dto.items ?? []).filter(
        (it) => it.description.trim().length > 0 && Number(it.qty) > 0,
      ),
    };
  }

  async function handlePreview(lines: LineItemState[] = items) {
    if (priceBlocked) return;
    // Lenient check — only customer + dates required. Empty rows are dropped.
    if (!validateForPreview()) return;
    setPreviewLoading(true);
    try {
      // Create the draft, or update it so the preview reflects edits (H4: with its token).
      const invoiceId = await upsertDraft(buildPartialInvoiceDto(lines));
      // Two-step: render PDF on the API, then fetch its bytes through the
      // authenticated apiClient. The raw URL points at the storage uploads
      // endpoint which requires a JWT (RF-075); embedding it directly in an
      // <iframe> fails because the iframe request has no token. A blob URL
      // built from the auth-fetched bytes works in any <iframe>/new tab.
      const meta = await apiClient.get<{ url: string }>(`/invoices/${invoiceId}/pdf`, {
        params: { refresh: 1 },
      });
      await refreshDraftToken(invoiceId);
      if (!meta.data?.url) {
        setPreviewUrl(null);
      } else {
        const blob = await fetchPdfBlob(meta.data.url, apiClient);
        previewBlobRef.current = blob;
        // Replace any previous preview blob URL to avoid memory leaks.
        setPreviewUrl((prev) => {
          if (prev && prev.startsWith("blob:")) URL.revokeObjectURL(prev);
          return URL.createObjectURL(blob);
        });
      }
    } catch (err) {
      if (rw.handle(err, () => handlePreview(lines))) return; // row 510
      toast({
        title: "Couldn't build preview",
        description:
          staleCopy(err) ?? unitRefusal(err, lines) ?? "Check your inputs and try again.",
        variant: "error",
      });
    } finally {
      setPreviewLoading(false);
    }
  }

  /**
   * Download the invoice PDF without sending it. Mirrors handlePreview
   * (saves a draft so the PDF reflects current edits) but writes the
   * bytes to a file via a blob URL instead of stuffing them into the
   * preview iframe. Useful when the operator wants a printable copy
   * before finalising / emailing.
   */
  const [downloadLoading, setDownloadLoading] = React.useState(false);
  async function handleDownload(lines: LineItemState[] = items) {
    if (priceBlocked) return;
    if (!validateForPreview()) return;
    setDownloadLoading(true);
    try {
      const invoiceId = await upsertDraft(buildPartialInvoiceDto(lines));
      const meta = await apiClient.get<{ url: string; invoiceNumber?: string }>(
        `/invoices/${invoiceId}/pdf`,
        { params: { refresh: 1 } },
      );
      await refreshDraftToken(invoiceId);
      if (!meta.data?.url) throw new Error("No PDF URL returned");
      const blob = await fetchPdfBlob(meta.data.url, apiClient);
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `invoice-${meta.data.invoiceNumber ?? invoiceId}.pdf`;
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
      toast({ title: "Invoice downloaded", variant: "success" });
    } catch (err) {
      if (rw.handle(err, () => handleDownload(lines))) return; // row 510
      toast({
        title: "Couldn't generate PDF",
        description: staleCopy(err) ?? unitRefusal(err, lines) ?? "Please try again.",
        variant: "error",
      });
    } finally {
      setDownloadLoading(false);
    }
  }

  async function handleSendFromPreview() {
    if (!currentDraftId || priceBlocked) return;
    try {
      await apiClient.post(`/invoices/${currentDraftId}/send`);
      draft.clear();
      toast({
        title: "Invoice sent",
        description: "The draft has been sent.",
        variant: "success",
      });
      router.push(`/invoices/${currentDraftId}`);
    } catch {
      toast({
        title: "Send failed",
        description: "Please try again from the invoice detail page.",
        variant: "error",
      });
    }
  }

  /**
   * "New sale" submit — creates an order AND its invoice (POST /orders/sell) so the
   * invoice is always tied to an order. deliveredNow=true issues it immediately (van sale);
   * otherwise a PENDING order + DRAFT invoice is created (sent now only when `send`).
   */
  function handleSubmitSale(send: boolean, lines: LineItemState[] = items) {
    if (saleLocked || priceBlocked) return;
    const saleLines = lines.filter((it) => it.productId && Number(it.qty) > 0);
    // #2696(c) SA-558e: never send what the server refuses — a special price needs its reason.
    const needsReason = saleLines.find(saleLineNeedsReason);
    if (needsReason) {
      toast({ title: reasonRequiredMessage(needsReason.description), variant: "error" });
      return;
    }
    // A sale must be made of real products (an order needs products).
    const saleItems = saleLines.map((it) => ({
      productId: it.productId as string,
      qty: Number(it.qty),
      // A unit line omits unitPrice unless the operator moved it off the picked unit's price (the server
      // prices it from the ladder; a typed price off it is a one-time DISCOUNTED / MANUAL price).
      ...saleUnitPriceField(it),
      ...unitPayload(it),
      ...(saleLineMovedOffSpecial(it) && it.overrideReason?.trim()
        ? { overrideReason: it.overrideReason.trim() }
        : {}),
      // Defense in depth (#1176 review): boxedUnitsPerBox() already keeps unitsPerBox out of
      // item state for upb<=1, but a read site should never trust a single write-side guard.
      ...((it.unitsPerBox ?? 0) > 1 ? { boxes: it.boxes ?? 0, pieces: it.pieces ?? 0 } : {}),
    }));

    const errs: Record<string, string> = {};
    if (!customer) errs.customer = "Please select a customer.";
    if (saleItems.length === 0)
      errs.items =
        "Add at least one product. (For a fee or charge with no products, go back and choose “Other charge”.)";
    if (Object.keys(errs).length > 0) {
      setErrors(errs);
      toast({ title: errs.customer ?? errs.items, variant: "error" });
      return;
    }

    // Only a genuinely backdated sale carries orderDate: on a deliveredNow sale the
    // server uses it as deliveredAt, so an untouched date must stay unsent to keep
    // deliveredAt at the full current timestamp rather than midnight UTC.
    const backdatedTo = issueDate && issueDate !== saleToday ? issueDate : undefined;

    const saleDto = {
      customerId: customer!.id,
      items: saleItems,
      deliveredNow,
      // The delivery-date picker: replaces deliveredNow's binary on the server
      // (deliveredNow above is still sent for backward compat with older callers).
      ...(deliveredOn ? { deliveredOn } : {}), // empty until the tenant's day is known: then nothing is sent
      notes: notes.trim() || undefined,
      ...(adjustment < 0 ? { discountAmount: Math.abs(adjustment) } : {}),
      ...(backdatedTo ? { orderDate: backdatedTo } : {}),
      // Only post a due date some term actually produced: the operator's
      // pick, their hand-typed date, or the tenant default once it seeded.
      // Otherwise this page's provisional +30 would override the server's
      // resolveDefaultTerms() with a date nobody chose.
      ...((terms || dueDateEditedRef.current) && dueDate ? { dueDate } : {}),
      ...(termsText.trim() ? { terms: termsText.trim() } : {}),
      // Structured "Net 30"-style label — orders.ts's CreateSaleDto isn't
      // part of this package's file set, so the API-supported field is sent
      // via a local cast rather than widening that shared type here.
      ...(terms ? { paymentTermsLabel: terms } : {}),
      send,
    } as CreateSaleDto & { paymentTermsLabel?: string };
    lastSaleRef.current = { saleDto, saleLines, send };
    postSale(saleDto, saleLines, send);
  }

  /**
   * Posts the sale under its Idempotency-Key (row 485). The same cart retried sends the SAME key, so the
   * server resumes the stored sale. An UNKNOWN outcome (a 5xx, a dropped connection, an error that names a
   * committed order or invoice) locks the cart behind SaleUnknownPanel; a success or a definitive refusal
   * unlocks it.
   */
  function postSale(
    saleDto: CreateSaleDto & { paymentTermsLabel?: string },
    saleLines: LineItemState[],
    send: boolean,
  ) {
    // Row 510: a resubmit after the restriction warning carries the ack, so it is a new payload (a new key).
    const body = rw.attach(saleDto) as CreateSaleDto & { paymentTermsLabel?: string };
    // Try again after an unknown outcome must resend exactly what was sent (the ack included), under the held key.
    if (lastSaleRef.current) lastSaleRef.current = { ...lastSaleRef.current, saleDto: body };
    const idempotencyKey = saleKey.keyFor(JSON.stringify(body));
    createSale.mutate(
      { ...body, idempotencyKey },
      {
        onSuccess: (inv) => {
          saleKey.settle({ ok: true });
          setSaleUnknown(null);
          draft.clear(); // the sale exists now (ROW 447)
          toast({
            title: deliveredNow ? "Sale recorded" : send ? "Invoice sent" : "Invoice saved",
            variant: "success",
          });
          router.push(`/invoices/${inv.id}`);
        },
        onError: (err: unknown) => {
          saleKey.settle({ ok: false, error: err });
          const unknown = saleKey.unknown();
          setSaleUnknown(unknown);
          if (unknown) {
            // SA ruling (train S2): the outcome is unknown, so the sale may be committed. Drop the local draft:
            // the in-memory locked cart keeps "Try again" with the held key, while a restore on a fresh page
            // would mint a new key and could duplicate a committed sale.
            draft.clear();
            return; // locked: the panel offers Try again / Open / Start a new sale
          }
          if (rw.handle(err, () => postSale(saleDto, saleLines, send))) return; // row 510
          toast({
            title: "Could not create the sale",
            description:
              priceRightsRefusalCopy(err) ??
              unitRefusal(err, saleLines) ??
              "Please check your inputs and try again.",
            variant: "error",
          });
        },
      },
    );
  }

  function handleSubmit(sendNow: boolean, lines: LineItemState[] = items) {
    if (saveBlocked) return;
    if (!validate()) return;

    // If we already have a preview draft, just update it and optionally send.
    if (currentDraftId) {
      const dto = buildInvoiceDto(false, lines);
      updateInvoice.mutate(
        rw.attach({ id: currentDraftId, ...dto, expectedUpdatedAt: draftToken.current }) as any,
        {
          onSuccess: async () => {
            draft.clear(); // saved to the server draft (ROW 447)
            let sendFailed = false;
            if (sendNow) {
              try {
                await apiClient.post(`/invoices/${currentDraftId}/send`);
              } catch {
                // Row 466: never say "sent" when it was not. The draft is kept; open it.
                sendFailed = true;
              }
            }
            if (sendFailed) toast({ ...KEPT_DRAFT_TOAST, variant: "warning" });
            else
              toast({
                title: sendNow ? "Invoice sent" : "Draft saved",
                variant: "success",
              });
            router.push(`/invoices/${currentDraftId}`);
          },
          onError: (err: unknown) => {
            if (rw.handle(err, () => handleSubmit(sendNow, lines))) return; // row 510
            toast({
              title: "Failed to save invoice",
              description:
                staleCopy(err) ??
                unitRefusal(err, lines) ??
                "Please check your inputs and try again.",
              variant: "error",
            });
          },
        },
      );
      return;
    }

    const dto = buildInvoiceDto(sendNow, lines);

    createInvoice.mutate(rw.attach(dto) as Parameters<typeof createInvoice.mutate>[0], {
      onSuccess: (invoice) => {
        draft.clear();
        toast({
          title: sendNow ? "Invoice sent" : "Draft saved",
          description: sendNow
            ? `Invoice ${invoice.invoiceNumber} has been sent.`
            : `Invoice ${invoice.invoiceNumber} saved as draft.`,
          variant: "success",
        });
        router.push(`/invoices/${invoice.id}`);
      },
      onError: (err: unknown) => {
        if (rw.handle(err, () => handleSubmit(sendNow, lines))) return; // row 510
        // Row 466: the draft was committed and only the send failed. Open it; never offer a
        // second create (a retry here would duplicate the invoice).
        const keptId = keptDraftInvoiceId(err);
        if (keptId) {
          // Train S2 (SA): the server holds this invoice now; a restore + submit would create a SECOND one.
          draft.clear();
          toast({ ...KEPT_DRAFT_TOAST, variant: "warning" });
          router.push(`/invoices/${keptId}`);
          return;
        }
        toast({
          title: "Failed to create invoice",
          description:
            priceRightsRefusalCopy(err) ??
            unitRefusal(err, lines) ??
            "Please check your inputs and try again.",
          variant: "error",
        });
      },
    });
  }

  // Pick the basis first so every invoice (except the explicit exception) is tied to an order.
  if (basis === null)
    return (
      <>
        <div className="mx-auto max-w-2xl px-6 pt-6">{draftBanner}</div>
        <InvoiceBasisChooser onPick={setBasis} />
      </>
    );
  if (basis === "existing") return <ExistingOrderInvoiceFlow onBack={() => setBasis(null)} />;

  // basis === "newSale" | "standalone" — both share the customer + line-item form below.
  const isSale = basis === "newSale";

  return (
    <div
      className="pb-24 max-md:pb-[calc(var(--invoice-bar-h,11rem)+1rem)]"
      style={
        { "--invoice-bar-h": actionBarH ? `${actionBarH}px` : undefined } as React.CSSProperties
      }
    >
      {saleUnknown ? (
        <SaleUnknownPanel
          unknown={saleUnknown}
          busy={createSale.isPending}
          onTryAgain={() => {
            const last = lastSaleRef.current;
            if (last) postSale(last.saleDto, last.saleLines, last.send);
          }}
          onStartNew={() => {
            saleKey.startNew();
            lastSaleRef.current = null;
            setSaleUnknown(null);
          }}
        />
      ) : null}
      {/* Row 485: a sale with an unknown outcome locks every control behind the panel above. */}
      <fieldset
        disabled={saleLocked}
        data-locked={saleLocked ? "true" : undefined}
        className={cn(
          "m-0 min-w-0 space-y-5 border-0 p-6",
          // locked behind the panel: visibly inert (the mobile composer dims to the same 0.45)
          saleLocked && "cursor-not-allowed opacity-[0.45]",
        )}
      >
        {draftBanner}
        {/* Back to the basis chooser */}
        <button
          onClick={() => setBasis(null)}
          className="flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
        >
          <ArrowLeft className="h-4 w-4" />
          Change
        </button>

        <h1 className="text-2xl font-bold text-navy">{isSale ? "New sale" : "Other charge"}</h1>

        {isSale ? (
          <div className="flex flex-col gap-3 rounded-xl border border-surface-border bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-sm font-semibold text-navy">Going out today?</p>
              <p className="text-sm text-navy/70">
                {!deliveredOn || !saleToday
                  ? ""
                  : deliveredOn > saleToday
                    ? `Scheduled — the order is created and delivers on ${fmtCalendarDate(deliveredOn)}.`
                    : deliveredOn === saleToday
                      ? "Delivered today — the order is marked delivered and the invoice is issued now."
                      : `Delivered — the order is marked delivered on ${fmtCalendarDate(deliveredOn)} and the invoice is issued now.`}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setDeliveredNow(true);
                  if (saleToday) {
                    deliveredOnPicked.current = true;
                    setDeliveredOn(saleToday);
                  }
                }}
                className={cn(
                  "flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm font-medium transition-colors",
                  deliveredNow
                    ? "border-brand-500 bg-brand-50 text-brand-700"
                    : "border-surface-border bg-white text-navy/70 hover:text-navy",
                )}
              >
                {deliveredNow && <Check className="h-4 w-4" />} Yes, delivered today
              </button>
              <button
                type="button"
                onClick={() => {
                  setDeliveredNow(false);
                  // Deliver-later defaults to tomorrow, but only if the field isn't
                  // already scheduled in the future — don't clobber a chosen date.
                  if (saleToday) {
                    setDeliveredOn((prev) => (prev > saleToday ? prev : addDaysIso(saleToday, 1)));
                    deliveredOnPicked.current = true;
                  }
                }}
                className={cn(
                  "flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm font-medium transition-colors",
                  !deliveredNow
                    ? "border-brand-500 bg-brand-50 text-brand-700"
                    : "border-surface-border bg-white text-navy/70 hover:text-navy",
                )}
              >
                {!deliveredNow && <Check className="h-4 w-4" />} No, deliver later
              </button>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-navy/60">
                  Delivery date
                </label>
                <input
                  type="date"
                  value={deliveredOn}
                  onChange={(e) => {
                    const value = e.target.value;
                    if (!value) return;
                    // The date drives the semantics: a future pick auto-switches to
                    // deliver-later, and stepping it back to today/the past switches
                    // back to delivered (possibly backdated) — the two buttons above
                    // just reflect this, they don't independently gate it.
                    deliveredOnPicked.current = true;
                    setDeliveredOn(value);
                    if (saleToday) setDeliveredNow(value <= saleToday);
                  }}
                  className="h-9 w-32 rounded-lg border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-warning/30 bg-warning-bg/40 px-4 py-3 text-sm text-navy/80">
            This invoice won’t be linked to an order. Use it only for one-off charges — a fee, a
            correction, or a charge with no products.
          </div>
        )}

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-5">
          {/* ── Left column (3/5) ── */}
          <div className="space-y-5 lg:col-span-3">
            {/* Customer */}
            <Card title="Customer *">
              <CustomerSearch value={customer} onSelect={setCustomer} error={errors.customer} />
            </Card>

            {/* Invoice details */}
            <Card title="Invoice details">
              <div className="space-y-4">
                {/* Order Number + Subject */}
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-navy/80">
                      Reference / PO Number{" "}
                      <span className="text-navy/70 font-normal">(optional)</span>
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. PO-1234, contract ref, etc."
                      value={reference}
                      onChange={(e) => setReference(e.target.value)}
                      className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-navy/80">
                      Subject <span className="text-navy/70 font-normal">(optional)</span>
                    </label>
                    <input
                      type="text"
                      placeholder="What is this invoice for?"
                      value={subject}
                      onChange={(e) => setSubject(e.target.value)}
                      className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                    />
                  </div>
                </div>

                {/* Dates + Terms */}
                <div className="grid grid-cols-3 gap-4">
                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-navy/80">
                      {isSale ? "Sale date" : "Issue Date *"}
                    </label>
                    {isSale ? (
                      // W-1188: the New sale's date is the same chip as the order's, past-only (OFFICE). The form keeps a
                      // concrete day (Today = the tenant's day), so the chip's "" (Today) maps to saleToday; the single
                      // onChange path stays handleIssueDateChange, which re-anchors the due date.
                      <CounterDateChip
                        noun="sale"
                        policy="OFFICE"
                        today={saleToday}
                        value={dateIfNotToday(issueDate, saleToday)}
                        onChange={(d) => handleIssueDateChange(d || saleToday || "")}
                        refused={!!errors.issueDate}
                      />
                    ) : (
                      <input
                        type="date"
                        value={issueDate}
                        onChange={(e) => handleIssueDateChange(e.target.value)}
                        className={cn(
                          "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
                          errors.issueDate ? "border-danger" : "border-surface-border",
                        )}
                      />
                    )}
                    {errors.issueDate && (
                      <p className="mt-1 text-xs text-danger">{errors.issueDate}</p>
                    )}
                    {isSale && !errors.issueDate && (
                      <p className="mt-1 text-xs text-navy/70">
                        The day the sale happened. Defaults to today.
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-navy/80">Terms</label>
                    <PaymentTermsSelect
                      value={terms}
                      emptyLabel="Select terms…"
                      onChange={handleTermsChange}
                      onInvalidChange={setTermsInvalid}
                      className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-navy/80">
                      Due Date *
                    </label>
                    <input
                      type="date"
                      value={dueDate}
                      min={issueDate || undefined}
                      onChange={(e) => {
                        dueDateEditedRef.current = true;
                        // A hand-typed due date supersedes the term that derived it, so
                        // drop the stale selection: posting `paymentTermsLabel: "Net 30"`
                        // alongside a due date that is not issue+30 is exactly the
                        // label/due-date disagreement this model exists to eliminate.
                        setTerms("");
                        setDueDate(e.target.value);
                      }}
                      className={cn(
                        "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
                        errors.dueDate ? "border-danger" : "border-surface-border",
                      )}
                    />
                    {errors.dueDate && <p className="mt-1 text-xs text-danger">{errors.dueDate}</p>}
                  </div>
                </div>

                {/* Deposit schedule — deliberately minimal (Tier 1): a percent
                    of the total due by a separate date, e.g. "50% up front,
                    50% after Net 60". The dollar amount is always derived
                    server-side from depositPercent × total, never stored.
                    Standalone invoices only — a "new sale" posts through
                    CreateSaleDto, which has no deposit fields. */}
                {!isSale &&
                  (depositOpen ? (
                    <div className="space-y-2 rounded-lg border border-surface-border bg-surface-raised p-3">
                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="mb-1.5 block text-sm font-medium text-navy/80">
                            Deposit %
                          </label>
                          <DecimalInput
                            decimals={2}
                            min={0.01}
                            max={99.99}
                            value={depositPercent}
                            onChange={(v) => {
                              depositHandRef.current = true;
                              setDepositPercent(v);
                            }}
                            className={cn(
                              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
                              errors.depositPercent ? "border-danger" : "border-surface-border",
                            )}
                          />
                          {errors.depositPercent && (
                            <p className="mt-1 text-xs text-danger">{errors.depositPercent}</p>
                          )}
                        </div>
                        <div>
                          <label className="mb-1.5 block text-sm font-medium text-navy/80">
                            Deposit due date
                          </label>
                          <input
                            type="date"
                            value={depositDueDate}
                            onChange={(e) => {
                              depositHandRef.current = true;
                              setDepositDueDate(e.target.value);
                            }}
                            className={cn(
                              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
                              errors.depositDueDate ? "border-danger" : "border-surface-border",
                            )}
                          />
                          {errors.depositDueDate && (
                            <p className="mt-1 text-xs text-danger">{errors.depositDueDate}</p>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          depositHandRef.current = true;
                          setDepositOpen(false);
                          setDepositPercent(null);
                          setDepositDueDate("");
                        }}
                        className="text-xs font-medium text-navy/50 hover:text-danger transition-colors"
                      >
                        Remove deposit
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        depositHandRef.current = true;
                        setDepositOpen(true);
                      }}
                      className="flex items-center gap-1.5 text-sm font-medium text-brand-500 hover:text-brand-600 transition-colors"
                    >
                      <Plus className="h-4 w-4" />
                      Add deposit
                    </button>
                  ))}
              </div>
            </Card>

            {/* Line items */}
            <Card title="Item table">
              <div className="space-y-2">
                {errors.items && <p className="text-xs text-danger">{errors.items}</p>}

                {/* Top-level scan/search — mirrors the order modal's flow.
                    Scan a barcode (or type a name/SKU and press Enter) and the
                    matched product is added as a new line item, then the input
                    re-focuses so the operator can keep scanning. */}
                <div className="relative mb-3">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-navy/70" />
                  <input
                    ref={scanInputRef}
                    type="search"
                    value={scanQuery}
                    onChange={(e) => setScanQuery(e.target.value)}
                    onKeyDown={(e) => {
                      // ArrowDown from the untouched first-row highlight must land on row 2.
                      if (e.key === "ArrowDown" && scanListOpen && scanNav.highlight < 0) {
                        scanNav.setHighlight(0);
                      }
                      // An arrow-highlighted row is picked here and the key is consumed.
                      if (scanNav.onKeyDown(e)) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        // Treat the typed text as a scan code (exact barcode / SKU wins); with
                        // nothing exact, add the first row the dropdown shows. The shown list is
                        // only trusted once it was built from this exact text (debounce settled).
                        const settled = scanListOpen && debouncedScanQuery === scanQuery;
                        void handleScanCode(
                          scanQuery,
                          settled ? { all: scanFlat, first: scanSuggestions[0] } : undefined,
                        );
                      }
                    }}
                    {...scanNav.inputProps}
                    aria-activedescendant={
                      scanListOpen ? scanNav.optionId(scanHighlight) : undefined
                    }
                    placeholder="Scan barcode, or type product name / SKU and press Enter…"
                    className="h-10 w-full rounded-lg border border-surface-border bg-white pl-9 pr-9 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                  />
                  {scanQuery && (
                    <button
                      type="button"
                      onClick={() => setScanQuery("")}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-navy/30 transition-colors hover:bg-surface-raised hover:text-navy"
                      aria-label="Clear"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {/* Live suggestion dropdown */}
                  {scanQuery.trim() && scanSuggestions.length > 0 && (
                    <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-lg border border-surface-border bg-white shadow-lg">
                      <p className="border-b border-surface-border px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-navy/70">
                        {scanSuggestions.length} suggestion{scanSuggestions.length === 1 ? "" : "s"}
                        <span className="ml-2 normal-case text-navy/30">
                          (Enter or click to add)
                        </span>
                      </p>
                      <ul
                        id={scanNav.listId}
                        role="listbox"
                        aria-label="Product suggestions"
                        className="py-1"
                      >
                        {scanSuggestions.map((p: any, i: number) => {
                          const alreadyAdded = items.some((it) => it.productId === p.id);
                          return (
                            <li key={p.id} role="presentation">
                              <button
                                type="button"
                                role="option"
                                id={scanNav.optionId(i)}
                                aria-selected={i === scanHighlight}
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  pickScanSuggestion(p);
                                }}
                                className={cn(
                                  "flex w-full items-center gap-3 px-3 py-2 text-left text-sm text-navy transition-colors hover:bg-brand-50",
                                  i === scanHighlight && "bg-brand-50",
                                )}
                              >
                                <div className="min-w-0 flex-1">
                                  {(() => {
                                    const display = displayProductName(p);
                                    return (
                                      <p className="truncate font-medium" title={display}>
                                        {display}
                                      </p>
                                    );
                                  })()}
                                  <p className="truncate text-[11px] text-navy/70">
                                    {p.sku ? (
                                      <span className="font-mono">{p.sku}</span>
                                    ) : (
                                      <span className="italic">no SKU</span>
                                    )}
                                    {Number(p.unitsPerBox ?? 0) > 1 ? (
                                      <span>
                                        {" "}
                                        · {p.unitsPerBox} {w.base.short.other} per {w.pack.lower}
                                      </span>
                                    ) : null}
                                  </p>
                                </div>
                                <div className="text-right">
                                  <p className="text-xs font-medium text-navy/70 tabular-nums">
                                    ${parseFloat(String(p.pricePerUnit ?? 0)).toFixed(2)}
                                  </p>
                                  <p
                                    className={cn(
                                      "text-[10px]",
                                      alreadyAdded ? "text-amber-600" : "text-brand-600",
                                    )}
                                  >
                                    {alreadyAdded ? "Already added · +1" : "Add →"}
                                  </p>
                                </div>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </div>

                {/* Avg cost toggle */}
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-medium text-navy/70">Line items</span>
                  <button
                    type="button"
                    onClick={() => setShowAvgCost((v) => !v)}
                    className={cn(
                      "flex items-center gap-1.5 rounded px-2 py-1 text-xs transition-colors",
                      showAvgCost
                        ? "bg-brand-500/10 text-brand-500"
                        : "text-navy/70 hover:text-navy",
                    )}
                    title="Toggle average cost column (not included in invoice)"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    {showAvgCost ? "Hide avg. cost" : "Show avg. cost"}
                  </button>
                </div>
                {/* Table header */}
                <div
                  className={cn(
                    // Below md the labels sit on each field of the stacked card, so the header hides.
                    "hidden gap-2 rounded-t bg-gray-50 px-1 py-2 text-xs font-semibold uppercase tracking-wider text-gray-500 md:grid",
                    showAvgCost
                      ? "md:grid-cols-[1fr_70px_100px_90px_72px_44px_32px]"
                      : "md:grid-cols-[1fr_70px_100px_90px_44px_32px]",
                  )}
                >
                  <span>Item details</span>
                  <span className="text-right">Qty</span>
                  <span className="text-right">Rate</span>
                  <span className="text-right">Discount</span>
                  {showAvgCost && <span className="text-right text-navy/70">Avg. cost</span>}
                  <span className="text-center">Tax</span>
                  <span />
                </div>

                {items.map((item) => (
                  <div
                    key={item.key}
                    ref={(el) => {
                      if (el) rowRefs.current.set(item.key, el);
                      else rowRefs.current.delete(item.key);
                    }}
                    className={cn(
                      // Below md: a 4-column stacked card (item + delete / qty + rate / discount + tax
                      // / total). From md up: the table row it always was.
                      "grid grid-cols-4 items-start gap-x-2 gap-y-3 border-surface-border max-md:mb-3 max-md:rounded-lg max-md:border max-md:bg-white max-md:p-3 md:items-center md:gap-y-2 md:border-b md:pb-2",
                      showAvgCost
                        ? "md:grid-cols-[1fr_70px_100px_90px_72px_44px_32px]"
                        : "md:grid-cols-[1fr_70px_100px_90px_44px_32px]",
                    )}
                  >
                    {/* Description / product search */}
                    <div className="min-w-0 max-md:col-span-3 max-md:col-start-1 max-md:row-start-1">
                      <ProductSearchInput
                        value={item.description}
                        onCreateProduct={(searchTerm) => {
                          const idx = items.findIndex((it) => it.key === item.key);
                          const looksLikeSku = /^\d{6,}$/.test(searchTerm.trim());
                          setCreateProductInitialName(looksLikeSku ? "" : searchTerm);
                          setCreateProductInitialSku(looksLikeSku ? searchTerm.trim() : "");
                          setCreateProductTargetIdx(idx);
                          setCreateProductOpen(true);
                        }}
                        onBarcodeNotFound={(barcode) => {
                          const idx = items.findIndex((it) => it.key === item.key);
                          setCreateProductInitialName("");
                          setCreateProductInitialSku(barcode);
                          setCreateProductTargetIdx(idx);
                          setCreateProductOpen(true);
                        }}
                        onChange={(desc, pid, price, avgCost, unitsPerBox, product, scanLevel) => {
                          // #2696(c) SA-558e: a picked product prices at the customer's TIER (the
                          // server's own baseline) — list for a tier customer would be refused.
                          if (pid && pricingGate.blockPick) return false;
                          if (pid && product) pickedProducts.current.set(pid, product);
                          const layerLine = pid && product ? layerLineFor(product) : undefined;
                          const pricing = layerLine
                            ? {
                                tierPrice: layerLine.price,
                                listPrice: layerLine.listPrice ?? parseFloat(price),
                                isSpecialTier: layerLine.isSpecial,
                              }
                            : pid && product
                              ? saleLinePricing(product, tierFor(pid))
                              : undefined;
                          const specialPrice = layerLine
                            ? layerLine.price !== layerLine.listPrice
                              ? layerLine.price
                              : undefined
                            : pricing && pricing.tierPrice !== pricing.listPrice
                              ? pricing.tierPrice
                              : pid
                                ? priceMap[pid]
                                : undefined;
                          const effectivePrice = layerLine
                            ? layerLine.price
                            : (specialPrice ?? (price ? parseFloat(price) : item.unitPrice));
                          const upb = boxedUnitsPerBox(unitsPerBox);
                          updateItem(item.key, {
                            description: desc,
                            productId: pid || undefined,
                            unitPrice: effectivePrice,
                            pricing,
                            overrideReason: undefined,
                            regularPrice:
                              specialPrice !== undefined
                                ? (layerLine?.listPrice ?? parseFloat(price))
                                : undefined,
                            isSpecialPrice: specialPrice !== undefined,
                            avgCost,
                            unitsPerBox: upb,
                            // a new product: the unit state of the old one is gone; staff start on the default unit
                            unit: (product as any)?.unit ?? "each",
                            listPrice: layerLine
                              ? (layerLine.listPrice ?? (price ? parseFloat(price) : undefined))
                              : price
                                ? parseFloat(price)
                                : undefined,
                            priceType:
                              layerLine?.priceType ??
                              (specialPrice !== undefined ? "SPECIAL" : "STANDARD"),
                            tierPrices: product
                              ? {
                                  pricePerUnit: (product as any).pricePerUnit,
                                  priceTier2: (product as any).priceTier2,
                                  priceTier3: (product as any).priceTier3,
                                  priceTier4: (product as any).priceTier4,
                                  priceTier5: (product as any).priceTier5,
                                }
                              : undefined,
                            unitLabel: undefined,
                            packBase: undefined,
                            packDisplay: undefined,
                            pieceUnit: undefined,
                            pieceUnitPrice: undefined,
                            sellBy: undefined,
                            priceEdited: false,
                            startOnDefaultUnit: unitsOn && !!pid ? true : undefined,
                            pendingTaps: unitsOn && !!pid ? 1 : undefined,
                            ...(upb
                              ? seedLineQty(upb, scanLevel)
                              : { boxes: undefined, pieces: undefined, qty: item.qty || 1 }),
                          });
                        }}
                      />
                      {/* Sell-by picker (VU-4a): replaces the Case | Unit switch on a line that has a ladder
                          (Box = Case mode, Piece = Unit mode). Everyone else keeps the switch. */}
                      <LineUnitControl
                        item={item}
                        enabled={unitsOn}
                        tier={tierFor(item.productId ?? "")}
                        layer={priceLayer.layerOf(item.productId)}
                        onChoose={setLineUnit}
                        legacy={
                          <>
                            {/* {Pack} | {Base} sell-by toggle — UI-only; the payload always
                                carries {qty, boxes, pieces} regardless of the mode. */}
                            {item.unitsPerBox && item.unitsPerBox > 1 && (
                              <div className="mt-1 inline-flex overflow-hidden rounded border border-surface-border text-[10px] font-medium">
                                <button
                                  type="button"
                                  onClick={() => setLineSellBy(item.key, "case")}
                                  className={cn(
                                    "max-w-[104px] truncate whitespace-nowrap px-1.5 py-0.5 transition-colors max-md:min-h-11",
                                    (item.sellBy ?? "case") === "case"
                                      ? "bg-brand-500 text-white"
                                      : "bg-white text-navy/70 hover:bg-surface-raised",
                                  )}
                                >
                                  {pillLabel(w.pack.one)}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setLineSellBy(item.key, "unit")}
                                  className={cn(
                                    "max-w-[104px] truncate whitespace-nowrap border-l border-surface-border px-1.5 py-0.5 transition-colors max-md:min-h-11",
                                    item.sellBy === "unit"
                                      ? "bg-brand-500 text-white"
                                      : "bg-white text-navy/70 hover:bg-surface-raised",
                                  )}
                                >
                                  {pillLabel(w.base.one)}
                                </button>
                              </div>
                            )}
                          </>
                        }
                      />
                      {pendingUnitOf(item) && <PendingUnitStatus pending={pendingUnitOf(item)!} />}
                    </div>

                    {/* Qty — box/piece mode if unitsPerBox set, otherwise plain number */}
                    <div className="min-w-0 max-md:col-span-2 md:contents">
                      <span className={MOBILE_FIELD_LABEL}>Qty</span>
                      {item.unitLabel ? (
                        <LevelCount
                          item={item}
                          enabled={unitsOn}
                          locked={!!pendingUnitOf(item)}
                          onCount={(n) => updateItem(item.key, { qty: n })}
                        />
                      ) : (item.unitsPerBox ?? 0) > 1 ? (
                        item.sellBy === "unit" ? (
                          <div className="flex flex-col gap-0.5">
                            <input
                              type="number"
                              min={0}
                              value={item.qty}
                              onChange={(e) =>
                                setLineUnitQty(item.key, parseInt(e.target.value, 10) || 0)
                              }
                              onFocus={(e) => e.target.select()}
                              className="aria-disabled:opacity-60 w-full rounded border border-surface-border bg-white px-1 py-1 text-center text-xs font-semibold text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 max-md:h-11"
                              readOnly={!!pendingUnitOf(item)}
                              aria-disabled={!!pendingUnitOf(item) || undefined}
                              title={`Total ${w.base.lowerOther}`}
                            />
                            <span className="text-xs text-navy/70 text-right">
                              {w.base.short.other}
                            </span>
                          </div>
                        ) : (
                          <div className="flex flex-col gap-0.5">
                            <div className="flex items-center gap-0.5 max-md:flex-wrap [@media(hover:none)_and_(pointer:coarse)]:flex-wrap">
                              <input
                                type="number"
                                min={0}
                                value={item.boxes ?? 0}
                                onChange={(e) => {
                                  const boxes = Math.max(0, parseInt(e.target.value, 10) || 0);
                                  const pieces = item.pieces ?? 0;
                                  updateItem(item.key, {
                                    boxes,
                                    qty: boxes * item.unitsPerBox! + pieces,
                                  });
                                }}
                                onFocus={(e) => e.target.select()}
                                className="aria-disabled:opacity-60 w-8 rounded border border-surface-border bg-white px-1 py-1 text-center text-xs font-semibold text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 max-md:h-11 max-md:w-11 [@media(hover:none)_and_(pointer:coarse)]:w-11"
                                readOnly={!!pendingUnitOf(item)}
                                aria-disabled={!!pendingUnitOf(item) || undefined}
                                title={w.pack.other}
                              />
                              <span className="text-[10px] text-navy/70">{w.pack.lower} +</span>
                              <input
                                type="number"
                                min={0}
                                max={(item.unitsPerBox ?? 0) - 1}
                                value={item.pieces ?? 0}
                                onChange={(e) => {
                                  const pieces = Math.max(0, parseInt(e.target.value, 10) || 0);
                                  const boxes = item.boxes ?? 0;
                                  updateItem(item.key, {
                                    pieces,
                                    qty: boxes * item.unitsPerBox! + pieces,
                                  });
                                }}
                                onFocus={(e) => e.target.select()}
                                className="aria-disabled:opacity-60 w-8 rounded border border-surface-border bg-white px-1 py-1 text-center text-xs font-semibold text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 max-md:h-11 max-md:w-11 [@media(hover:none)_and_(pointer:coarse)]:w-11"
                                readOnly={!!pendingUnitOf(item)}
                                aria-disabled={!!pendingUnitOf(item) || undefined}
                                title={`Extra ${w.base.lowerOther}`}
                              />
                            </div>
                            <span className="text-xs text-navy/70 text-right">
                              {item.qty} {w.baseShortFor(item.qty)}
                            </span>
                          </div>
                        )
                      ) : (
                        <DecimalInput
                          decimals={3}
                          min={0}
                          readOnly={!!pendingUnitOf(item)}
                          aria-disabled={!!pendingUnitOf(item) || undefined}
                          value={item.qty}
                          onChange={(v) => updateItem(item.key, { qty: v ?? 0 })}
                          aria-label="Qty"
                          className="h-9 rounded border border-surface-border bg-white px-2 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 aria-disabled:opacity-60 max-md:h-11 max-md:w-full"
                        />
                      )}
                    </div>

                    {/* Unit price */}
                    <div className="max-md:col-span-2">
                      <span className={MOBILE_FIELD_LABEL}>Rate</span>
                      {item.isSpecialPrice &&
                        item.regularPrice !== undefined &&
                        !isAboveListLine({
                          unitPrice: item.unitPrice,
                          originalPrice: item.regularPrice,
                        }) && (
                          <p className="text-xs line-through text-navy/70 mb-0.5 text-right">
                            ${item.regularPrice.toFixed(2)}
                          </p>
                        )}
                      <MoneyInput
                        min={0}
                        value={item.unitPrice}
                        onChange={(v) => setLinePrice(item.key, v ?? 0)}
                        readOnly={!!pendingUnitOf(item)}
                        aria-disabled={!!pendingUnitOf(item) || undefined}
                        aria-label="Unit price"
                        className="h-9 w-full rounded border border-surface-border bg-white px-2 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 aria-disabled:opacity-60 max-md:h-11"
                      />
                      {/* #2696(c) SA-558e / H3b: off the customer's special price ⇒ a reason, as the
                          server requires on a sale AND on an invoice (pricing's decideStaffOverride). */}
                      {saleLineMovedOffSpecial(item) && (
                        <input
                          type="text"
                          maxLength={200}
                          value={item.overrideReason ?? ""}
                          onChange={(e) => updateItem(item.key, { overrideReason: e.target.value })}
                          aria-label="Reason (required)"
                          aria-invalid={saleLineNeedsReason(item)}
                          placeholder="Reason (required)"
                          className={cn(
                            "mt-1 h-8 w-full rounded border bg-white px-2 text-xs max-md:h-11 max-md:text-sm text-navy placeholder:text-navy/40 focus:outline-none focus:ring-1 focus:ring-brand-500",
                            saleLineNeedsReason(item) ? "border-danger" : "border-surface-border",
                          )}
                        />
                      )}
                      {item.unitsPerBox && item.unitsPerBox > 1 && item.unitPrice > 0 && (
                        <p className="text-[9px] text-navy/70 text-right mt-0.5">
                          ${perUnitPrice(item.unitPrice, item.unitsPerBox)?.toFixed(2)}/
                          {w.base.short.one}
                        </p>
                      )}
                      {/* Live cost & margin — the negotiation floor (shared component) */}
                      {item.productId && (
                        <div className="mt-0.5 max-md:[&_button]:min-h-11">
                          <MarginHint
                            unitPrice={item.unitPrice}
                            unitCost={item.avgCost}
                            unitsPerBox={item.unitsPerBox}
                            productId={item.productId}
                            floor={floorForCategory(marginConfig, item.category)}
                            acked={floorAcked.has(item.key)}
                            onSetToFloor={(fp) => setLinePrice(item.key, fp)}
                            onSellAnyway={() =>
                              setFloorAcked((prev) => new Set(prev).add(item.key))
                            }
                          />
                        </div>
                      )}
                    </div>

                    {/* Discount */}
                    <div className="max-md:col-span-2 md:contents">
                      <span className={MOBILE_FIELD_LABEL}>Discount</span>
                      <MoneyInput
                        aria-label="Line discount"
                        min={0}
                        placeholder="0.00"
                        value={item.discount || null}
                        onChange={(v) => updateItem(item.key, { discount: v ?? 0 })}
                        className="h-9 rounded border border-surface-border bg-white px-2 text-right text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 max-md:h-11 max-md:w-full"
                      />
                    </div>

                    {/* Avg cost (optional column) */}
                    {showAvgCost && (
                      <div className="max-md:col-span-2 md:contents">
                        <span className={MOBILE_FIELD_LABEL}>Avg. cost</span>
                        <span className="text-right text-xs text-navy/70 max-md:block max-md:text-sm">
                          {item.avgCost ? "$" + item.avgCost.toFixed(2) : "—"}
                        </span>
                      </div>
                    )}

                    {/* Taxable checkbox */}
                    <label className="flex cursor-pointer items-center justify-center max-md:col-span-2 max-md:min-h-11 max-md:justify-start max-md:gap-2">
                      <input
                        type="checkbox"
                        checked={item.taxable}
                        onChange={(e) => updateItem(item.key, { taxable: e.target.checked })}
                        className="h-4 w-4 rounded border-surface-border text-brand-500 focus:ring-brand-500 max-md:h-5 max-md:w-5"
                      />
                      <span className="text-sm font-medium text-navy/70 md:hidden">Tax</span>
                    </label>

                    {/* Remove */}
                    <button
                      onClick={() => removeItem(item.key)}
                      disabled={items.length === 1}
                      className="flex items-center justify-center rounded p-1 text-navy/30 hover:text-danger transition-colors disabled:opacity-30 disabled:cursor-not-allowed max-md:col-start-4 max-md:row-start-1 max-md:h-11 max-md:w-11 max-md:justify-self-end"
                      title="Remove item"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>

                    {/* Line total — inside the card below md (the desktop strip below is md-only) */}
                    <div
                      data-testid="line-total-mobile"
                      className="flex items-center justify-end gap-2 text-sm font-semibold text-navy max-md:col-span-2 md:hidden"
                    >
                      <span className="text-xs font-medium text-navy/70">Line total</span>
                      {fmt(lineTotal(item))}
                    </div>
                  </div>
                ))}

                {/* Row totals strip */}
                {items.map((item) => (
                  <div
                    key={item.key + "-total"}
                    className={cn(
                      "hidden gap-2 px-1 md:grid",
                      showAvgCost
                        ? "md:grid-cols-[1fr_70px_100px_90px_72px_44px_32px]"
                        : "md:grid-cols-[1fr_70px_100px_90px_44px_32px]",
                    )}
                  >
                    <span />
                    <span />
                    <span />
                    <span className="col-span-1 text-right text-xs font-medium text-navy/70">
                      = {fmt(lineTotal(item))}
                    </span>
                    {showAvgCost && <span />}
                    <span />
                    <span />
                  </div>
                ))}

                <div className="mt-2 flex flex-wrap items-center gap-4">
                  <button
                    type="button"
                    onClick={addItem}
                    className="flex items-center gap-1.5 text-sm font-medium text-brand-500 hover:text-brand-600 transition-colors"
                  >
                    <Plus className="h-4 w-4" />
                    Add line item
                  </button>
                  {/* Unlisted/custom line: invoice lines accept a free-text description
                      with no productId, so this just adds a blank row to type into. */}
                  <button
                    type="button"
                    onClick={addItem}
                    disabled={!priceEditAllowed}
                    title={
                      priceEditAllowed
                        ? "Add a free-text line that isn't in your product catalog"
                        : PRICE_RIGHTS_COPY
                    }
                    className="flex items-center gap-1.5 text-sm font-medium text-navy/70 hover:text-navy transition-colors disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:text-navy/70"
                  >
                    <Pencil className="h-4 w-4" />
                    Add custom item
                  </button>
                  {!priceEditAllowed && <p className="text-xs text-navy/60">{PRICE_RIGHTS_COPY}</p>}
                </div>
              </div>

              {/* Totals section */}
              <div className="mt-4 border-t border-surface-border pt-4">
                <div className="ml-auto w-64 space-y-2 text-sm">
                  <div className="flex justify-between text-navy/70">
                    <span>Subtotal</span>
                    <span>{fmt(subtotal)}</span>
                  </div>
                  {tax > 0 && (
                    <div className="flex justify-between text-navy/70">
                      <span>{taxRowLabel(settings?.taxRate)}</span>
                      <span>{fmt(tax)}</span>
                    </div>
                  )}
                  {/* Adjustment row (may be negative) */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-navy/70">Adjustment</span>
                    <MoneyInput
                      allowNegative
                      placeholder="0.00"
                      value={adjustment || null}
                      onChange={(v) => setAdjustment(v ?? 0)}
                      className="w-28 rounded border border-surface-border bg-white px-2 py-1 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500"
                    />
                  </div>
                  <div className="flex justify-between border-t border-surface-border pt-2 text-base font-bold text-navy">
                    <span>Total</span>
                    <span>{fmt(total)}</span>
                  </div>
                </div>
              </div>
            </Card>

            {/* Notes */}
            <Card title="Customer notes">
              <textarea
                rows={3}
                placeholder="Add any notes visible to the customer…"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
            </Card>

            {/* Terms & Conditions */}
            <Card title="Terms & Conditions">
              <textarea
                rows={3}
                placeholder="Terms and conditions for this invoice…"
                value={termsText}
                onChange={(e) => setTermsText(e.target.value)}
                className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
            </Card>
          </div>

          {/* ── Right column (2/5) ── */}
          <div className="space-y-4 lg:col-span-2">
            <Card title="Invoice summary">
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <dt className="text-navy/70">Subtotal</dt>
                  <dd className="font-medium text-navy">{fmt(subtotal)}</dd>
                </div>
                {tax > 0 && (
                  <div className="flex justify-between">
                    <dt className="text-navy/70">{taxRowLabel(settings?.taxRate)}</dt>
                    <dd className="font-medium text-navy">{fmt(tax)}</dd>
                  </div>
                )}
                {adjustment !== 0 && (
                  <div className="flex justify-between">
                    <dt className="text-navy/70">Adjustment</dt>
                    <dd
                      className={cn("font-medium", adjustment < 0 ? "text-success" : "text-navy")}
                    >
                      {adjustment < 0 ? "-" : "+"}
                      {fmt(Math.abs(adjustment))}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between border-t border-surface-border pt-2">
                  <dt className="font-semibold text-navy">Total</dt>
                  <dd className="text-base font-bold text-navy">{fmt(total)}</dd>
                </div>
                <div className="flex justify-between pt-1 text-xs text-navy/70">
                  <dt>Total quantity</dt>
                  <dd>{totalQty}</dd>
                </div>
              </dl>
            </Card>
          </div>
        </div>
      </fieldset>

      <InlineCreateProductModal
        isOpen={createProductOpen}
        onClose={() => {
          setCreateProductOpen(false);
          setCreateProductTargetIdx(null);
        }}
        onCreated={(product) => {
          if (createProductTargetIdx !== null) {
            // Real box size so a just-created boxed product gets the Boxes+Pcs
            // editor — mirrors the ProductSearchInput onChange handler above.
            const upb = boxedUnitsPerBox(product.unitsPerBox);
            setItems((prev) =>
              prev.map((item, i) =>
                i === createProductTargetIdx
                  ? {
                      ...item,
                      description: displayProductName(product),
                      productId: product.id,
                      unitPrice: parseFloat(product.pricePerUnit) || 0,
                      unitsPerBox: upb,
                      boxes: upb ? 1 : undefined,
                      pieces: upb ? 0 : undefined,
                      qty: upb ? upb : item.qty || 1,
                    }
                  : item,
              ),
            );
          }
          setCreateProductOpen(false);
          setCreateProductTargetIdx(null);
        }}
        initialName={createProductInitialName}
        initialSku={createProductInitialSku}
      />

      {/* Sticky bottom bar (Zoho-style) */}
      <div
        data-testid="invoice-action-bar"
        ref={actionBarRef}
        className="fixed inset-x-0 bottom-0 z-40 border-t border-surface-border bg-white px-4 py-3 shadow-[0_-2px_8px_0_rgb(0,0,0,0.06)] md:px-6"
      >
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {isSale ? (
              deliveredNow ? (
                <WriteButton
                  className="min-h-11"
                  onClick={() => withResolvedItems((l) => handleSubmitSale(true, l))}
                  loading={createSale.isPending}
                  disabled={createSale.isPending || saleLocked || priceBlocked}
                >
                  Create sale &amp; invoice
                </WriteButton>
              ) : (
                // Deliver later → only create the draft. It mirrors the order and
                // becomes sendable after the order is delivered (never sent here).
                <WriteButton
                  className="min-h-11"
                  onClick={() => withResolvedItems((l) => handleSubmitSale(false, l))}
                  loading={createSale.isPending}
                  disabled={createSale.isPending || saleLocked || priceBlocked}
                >
                  Save draft invoice
                </WriteButton>
              )
            ) : (
              <>
                <Button
                  variant="secondary"
                  className="min-h-11"
                  leftIcon={<Eye className="h-4 w-4" />}
                  onClick={() => withResolvedItems((l) => handlePreview(l))}
                  loading={previewLoading}
                  disabled={previewLoading || createInvoice.isPending || priceBlocked}
                >
                  Preview
                </Button>
                <WriteButton
                  variant="secondary"
                  className="min-h-11"
                  leftIcon={<Download className="h-4 w-4" />}
                  onClick={() => withResolvedItems((l) => handleDownload(l))}
                  loading={downloadLoading}
                  disabled={
                    downloadLoading ||
                    createInvoice.isPending ||
                    updateInvoice.isPending ||
                    saveBlocked
                  }
                  title="Save as draft and download the PDF without sending"
                >
                  Download
                </WriteButton>
                <WriteButton
                  variant="secondary"
                  className="min-h-11"
                  onClick={() => withResolvedItems((l) => handleSubmit(false, l))}
                  loading={createInvoice.isPending || updateInvoice.isPending}
                  disabled={createInvoice.isPending || updateInvoice.isPending || saveBlocked}
                >
                  Save as draft
                </WriteButton>
                <WriteButton
                  className="min-h-11"
                  onClick={() => withResolvedItems((l) => handleSubmit(true, l))}
                  loading={createInvoice.isPending || updateInvoice.isPending}
                  disabled={createInvoice.isPending || updateInvoice.isPending || saveBlocked}
                >
                  Save and send
                </WriteButton>
              </>
            )}
            <PriceLayerNotice
              layer={gateNoticeLayer(
                pricingGate,
                priceLayer,
                () => void customerPricesQuery.refetch(),
              )}
              unconfirmed={priceBlocked || pricingGate.blockPick}
              className="ml-2 text-xs text-amber-700"
            />
            <ReadOnlyHint className="ml-2 text-xs text-slate-600" />
            <button
              onClick={() => router.push("/invoices")}
              className="min-h-11 px-3 py-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
            >
              Cancel
            </button>
          </div>
          <div className="text-right">
            <p className="text-xs text-navy/70">Total amount</p>
            <p className="text-lg font-bold text-navy">{fmt(total)}</p>
          </div>
        </div>
      </div>

      {/* Print-ready preview modal */}
      {previewUrl ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 sm:p-6"
          onClick={() => setPreviewUrl(null)}
        >
          <div
            data-testid="invoice-preview-modal"
            className="flex h-screen w-full max-w-4xl flex-col overflow-hidden bg-white shadow-2xl supports-[height:100dvh]:h-dvh sm:h-[90vh] sm:rounded-xl sm:supports-[height:100dvh]:h-[90vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 border-b border-surface-border px-3 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-5 sm:pt-3">
              <h2 className="min-w-0 truncate text-base font-semibold text-navy">
                Invoice preview
              </h2>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  variant="secondary"
                  className="shrink-0 max-sm:h-11"
                  onClick={() => setPreviewUrl(null)}
                  disabled={previewLoading}
                >
                  Close
                </Button>
                <Button
                  className="shrink-0 max-sm:h-11"
                  onClick={handleSendFromPreview}
                  disabled={previewLoading || priceBlocked}
                >
                  Send invoice
                </Button>
              </div>
            </div>
            <PdfPreview
              src={previewUrl}
              title="Invoice preview"
              className="h-full w-full min-h-0 flex-1"
              getBytes={async () => {
                if (!previewBlobRef.current) throw new Error("No preview bytes");
                return previewBlobRef.current;
              }}
              fallback={
                <div className="space-y-3 text-center">
                  <p className="text-sm text-navy/70">{PDF_PREVIEW_UNAVAILABLE}</p>
                  <Button variant="secondary" onClick={() => void handleDownload()}>
                    Download
                  </Button>
                </div>
              }
            />
          </div>
        </div>
      ) : null}
      {rw.dialog}
    </div>
  );
}
