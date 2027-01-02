"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2, Search, Loader2 } from "lucide-react";
import { Button, Card, useToast, cn } from "@routeflow/ui/web";
import { OldBoxNote } from "@/components/OldBoxNote";
import { creditMovedWords } from "@/lib/credit-moved-words";
import { fmtCalendarDate } from "@/lib/formatting";
import { useOrder } from "@/lib/api/orders";
import { usePageTitle } from "@/lib/page-title-context";
import { useDismissOnLeave } from "@/lib/use-dismiss-on-leave";
import { codedToastCopy, genericToastCopy } from "@/lib/generic-toast-copy";
import { useInvoice, useUpdateInvoice, type Invoice } from "@/lib/api/invoices";
import { rebaseInvoiceEdit, type RebaseServer, type SameChange } from "@/lib/invoice-edit-rebase";
import { API_ERROR_CODES } from "@routeflow/types";
import { emailedOf } from "@routeflow/types/invoice-send-state";
import { billsPaidOutCredit, PAID_OUT_GOODS_COPY } from "@routeflow/types/payment-void-reason-copy";
import { paidOutGoodsDoneCopy } from "@routeflow/types/payment-void-reason-copy";
import { useInvoiceEditPreview } from "@/lib/api/invoice-issued-edit";
import { invoiceEditRefusalCopy } from "@/lib/invoice-edit-refusal-copy";
import { IssuedEditReview, type OpenReview } from "./_components/IssuedEditReview";
import {
  nothingSurprising,
  soldAs,
  soldQty,
  stockWords,
  type SoldLine,
} from "./_components/nothing-surprising";
import { HANDLED_CODES } from "@/lib/mutation-error-toast";
import { paidCutAskOf } from "@/lib/paid-cut";
import type { MemoHold } from "./_components/CreditMemoForDifference";
import { InvoiceNotEditable } from "./_components/InvoiceNotEditable";
import { EmptyDraftNotice, LastLineNotice } from "./_components/LastLineNotice";
import { DOOR_LINK } from "./_components/RefusalNotice";
import { EditOnOrderLink } from "../_components/EditOnOrder";
import { useStartCarry } from "./_components/useStartCarry";
import { lineChangesOf, lineWords } from "./_components/line-changes";
import { ChargeNameField, LineWording, fixedWhy, orderPart } from "./_components/LineWording";
import { UnitLineQty } from "./_components/UnitLineQty";
import { NewLineUnit, pickedUnitFields, withChosenUnit } from "./_components/NewLineUnit";
import { StoredLineUnit } from "./_components/StoredLineUnit";
import { isCharge, saleLineMessage } from "../../new/_components/use-sale-submit";
import { usePriceEditAllowed } from "@/lib/api/my-permissions";
import { AdvanceIds } from "../_components/CreditBackButton";
import { useMayRefundMoney } from "@/lib/api/refunds";
import { rememberSavedCredit } from "@/lib/credit-back";
import { EditPriceAids, EditStockNote, useEditLineAids } from "./_components/EditLineAids";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import { STAYS, storedFamilyLine, useFamilyPriceOffer } from "@/lib/hooks/useFamilyPriceOffer";
import { INVOICE_STALE_COPY } from "@/lib/invoice-stale";
import { isIssuedEditLocalRefusal } from "@/lib/issued-edit-local-refusal";
import {
  headerOnlyBody,
  isBare400,
  isEditStale,
  mirrorLines,
  mirrorRefusalWords,
  mirrorStopOfAnswer,
  mirrorStopOfError,
  OWN_INVOICE_WORDS,
  type MirrorStop,
  mirrorState,
} from "./_components/mirror-edit";
import { hasUnitLine, isUnitLine, unitLabelsOf, unitLinesOpen } from "@/lib/invoice-line-unit";
import {
  useCustomers,
  useCustomer,
  useCustomerPrices,
  type CustomerPrice,
} from "@/lib/api/customers";
import { useProducts } from "@/lib/api/products";
import { useCustomerPriceLayer } from "@/lib/api/useCustomerPriceLayer";
import { CostEye } from "@/components/cost/CostDisplay";
import { PriceReason } from "@/components/PriceReason";
import { PRICE_LAYER_FAILED_COPY, PriceLayerNotice } from "@/components/PriceLayerNotice";
import { customerPricingGate, gateNoticeLayer } from "@/lib/customer-pricing-gate";
import { apiClient } from "@/lib/api-client";
import { InlineCreateProductModal } from "@/components/InlineCreateProductModal";
import { BarcodeScannerButton } from "@/components/BarcodeScannerButton";
import { scanRowQty } from "../../invoice-scan-level";
import { useUnknownCode } from "../../use-unknown-code";
import { EDIT_LINE_GRID, EDIT_LINE_GRID_SHORT } from "../../new/row-grid";
import { useFocusNewLine } from "../../new/use-focus-new-line";
import { DecimalInput, MoneyInput } from "@/components/MoneyInput";
import { SoldUnitQty } from "./SoldUnitQty";
import { LockedPackInput } from "./LockedPackInput";
import { DiscountUsed } from "@/components/DiscountUsed";
import { editTotalsLines } from "./_components/edit-totals-lines";
import { lineTotal, overDiscounted, takenBack, toTotalsLine } from "./_components/totals-line";
import { withoutEnded } from "./_components/without-ended";
import { EditedTotals } from "@/components/ProductTotals";
import { useMainScrollPadding } from "@/lib/use-main-scroll-padding";

import { AddLineRow } from "./_components/AddLineRow";
import { EditSaveBar } from "./_components/EditSaveBar";
import {
  editBody,
  createEmptyItem,
  isUntouched,
  servedOnly,
  lineSplit,
  offersReason,
  carryReason,
  priceMoved,
  type LineItemState,
} from "./_components/edit-body";
import { undoOffer } from "./_components/undo-save";
import { useLineLevy } from "./_components/line-levy";
import { useMovedPrices } from "./_components/useMovedPrices";
import { useBarHeightWithInset } from "../../new/use-bar-height";
import { invoiceFooterTotals, wireDiscountBase } from "@/lib/discount-tax-base";
import { displayProductName } from "@/lib/product-display";
import { sellableFlat } from "@/lib/product-search-groups";
import { safeTextErrorCopy } from "@/lib/safe-text-error-copy";
import { getDaysForTerms, addDaysIso } from "@/lib/invoice-terms";
import { PaymentTermsSelect } from "@/components/PaymentTermsSelect";
import { STAFF_ACCESS_COPY, usePriceFixed, useStaffAccess } from "@/lib/staff-access";
import { FreeLineNote } from "@/app/(dashboard)/_components/staff-access/FreeLineNote";
import { ChangeCustomerCard } from "@/components/invoices/ChangeCustomerDialog";
import { useRecordLeaveGuard } from "@/components/record-kit/record-leave-guard";
import {
  isSpecialTier,
  normalizeBoxesPieces,
  packFromOwnSplit,
  customerLinePrice,
  customerTierFor,
  isNsfLine,
  perUnitPrice,
  unitWords,
  roundMoney,
  storedUnitSplit,
  TAX_PERCENT_DECIMALS,
  taxFractionToPercent,
  taxPercentToFraction,
  taxPercentRangeError,
} from "@routeflow/pricing";

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** W-1752: under the line Tax % field: the range sentence above 100, else a non-blocking hint below 1%. */
function TaxPercentNote({ fraction }: { fraction: number }) {
  const percent = taxFractionToPercent(fraction);
  const range = taxPercentRangeError(percent);
  if (range) {
    return (
      <p role="alert" className="mt-1 text-xs text-danger">
        {range}
      </p>
    );
  }
  if (percent > 0 && percent < 1) {
    return (
      <p className="mt-1 text-xs text-navy/60">{`That's ${percent}%. For 8.25%, type 8.25.`}</p>
    );
  }
  return null;
}

const oneBox = (unitsPerBox: number) =>
  normalizeBoxesPieces({ boxes: 1, pieces: 0, unitsPerBox }).qty;

/** W-2583: why a field is read-only on a sent sale. */
const ReadOnlyWhy = ({ children }: { children: React.ReactNode }) => (
  <p className="mt-1 text-xs text-navy/60">{children}</p>
);

const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Shape needed to resolve this customer's tier price for a product — mirrors
 *  invoices/new's `getTierPrice` callers. */
interface TierPriceableProduct {
  id: string;
  pricePerUnit: number | string;
  priceTier2?: number | string | null;
  priceTier3?: number | string | null;
  priceTier4?: number | string | null;
  priceTier5?: number | string | null;
}

// ─── Product search dropdown (inline) ────────────────────────────────────────

function ProductSearchInput({
  value,
  onChange,
  onCreateProduct: createProduct,
  onBarcodeNotFound,
  tierPriceFor,
  pricingPending,
  pricingFailed = false,
  keepWording = false,
  fixedText = false,
  charge = false,
}: {
  value: string;
  onChange: (
    description: string,
    productId?: string,
    unitPrice?: number,
    unitsPerBox?: number,
    /** #2717 M4a-1: the qty a SCAN put on the row (undefined = a tap / shared code: another boxed product is 1 box). */
    scanQty?: number,
    /** W-1870: the picked catalog product (a fresh pick may start at the customer's last price). */
    product?: any,
  ) => void;
  onCreateProduct?: (searchTerm: string) => void;
  onBarcodeNotFound?: (barcode: string) => void;
  /** This customer's price for a product (per-product tier override, else the
   *  customer's tier ladder) — used instead of catalog list price whenever a
   *  product is selected here (scan or dropdown pick). */
  tierPriceFor: (product: TierPriceableProduct) => number;
  /** True until the customer + customer-prices queries settle. `tierPriceFor`
   *  would resolve to LIST until then, so no product may be picked yet. */
  pricingPending: boolean;
  /** S19b: the customer's price layer failed to load (flag on). Selection stays held, but it is a failure, not a spinner. */
  pricingFailed?: boolean;
  /** W-2583/W-2680: typing only searches (sent sale, mirror, any line with a product); wording changes by a pick. */
  keepWording?: boolean;
  /** W-2583: a unit line keeps its product and unit: text only, no search or scan. */
  fixedText?: boolean;
  /** W-2653: a new charge: a typed name, no product search. */
  charge?: boolean;
}) {
  const { limited } = useStaffAccess(); // W-3531: new products are the admin's
  const onCreateProduct = limited ? undefined : createProduct;
  const [query, setQuery] = React.useState(value);
  const [debouncedQuery, setDebouncedQuery] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const leave = useDismissOnLeave(setOpen);
  const { before, unknownCode } = useUnknownCode(inputRef, (text) => {
    setOpen(false);
    setQuery(text);
    if (!keepWording) onChange(text);
  });

  React.useEffect(() => {
    if (keepWording && !open) setQuery(value);
  }, [keepWording, open, value]);

  React.useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 150);
    return () => clearTimeout(t);
  }, [query]);

  // includeVariants: a family's own name finds its variants; the family itself is never a line (B1215 C7).
  const { data } = useProducts({
    search: debouncedQuery || undefined,
    isActive: true,
    includeVariants: true,
  });
  const products = sellableFlat<any>(data?.data ?? []);

  React.useEffect(() => {
    function handle(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, []);

  if (fixedText) return <p className="py-2 text-sm text-navy">{value}</p>;
  if (charge) return <ChargeNameField value={value} onChange={(name) => onChange(name)} />;

  return (
    <div ref={ref} className="relative flex items-center gap-1">
      <input
        ref={inputRef}
        type="text"
        disabled={pricingPending}
        placeholder={
          pricingFailed
            ? PRICE_LAYER_FAILED_COPY
            : pricingPending
              ? "Loading customer pricing…"
              : keepWording
                ? "Search for a product"
                : "Description / product…"
        }
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          if (!keepWording) onChange(e.target.value, undefined, undefined);
          setOpen(true);
          e.target.scrollIntoView?.({ block: "nearest" }); // a mouse press scrolls nothing
        }}
        onFocus={() => {
          before.current = query;
          setOpen(true);
        }}
        {...leave.inputProps} // row 446 / W-686: Tab and blur close the popup (shared hook)
        // room above the Save bar for its list, which opens below, and for the rest of a phone line
        className="!scroll-mb-[min(20rem,45dvh)] h-9 w-full rounded border border-surface-border bg-white px-2.5 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 disabled:cursor-not-allowed disabled:bg-surface-raised"
      />
      {/* Hold every product-selection path until the tier data lands: picking or
          scanning earlier resolves `tierPriceFor` to the catalog LIST price, so a
          tiered customer is silently over-charged and nothing re-resolves the line
          afterwards. Disabling the input also silences the USB-scanner keydown
          listener that BarcodeScannerButton attaches to it. */}
      {pricingPending ? (
        <span
          title={pricingFailed ? PRICE_LAYER_FAILED_COPY : "Loading customer pricing…"}
          className="inline-flex items-center justify-center rounded border border-surface-border bg-white p-1.5 text-navy/30"
        >
          <Loader2 className={pricingFailed ? "h-4 w-4" : "h-4 w-4 animate-spin"} />
        </span>
      ) : (
        <BarcodeScannerButton
          inputRef={inputRef}
          onScan={async (code) => {
            try {
              const product = await apiClient
                .get(`/products/barcode/${encodeURIComponent(code)}`)
                .then((r) => r.data);
              if (product) {
                setQuery(product.name);
                onChange(
                  product.name,
                  product.id,
                  tierPriceFor(product),
                  product.unitsPerBox,
                  scanRowQty(code, product),
                  product,
                );
                setOpen(false);
                return;
              }
            } catch {
              // product not found by barcode
            }
            if (limited) unknownCode(code);
            else onBarcodeNotFound?.(code);
          }}
        />
      )}
      {!pricingPending &&
        open &&
        debouncedQuery.length > 0 &&
        (products.length > 0 || onCreateProduct) && (
          <div
            {...leave.listProps}
            className="absolute top-full z-20 mt-1 w-full rounded-lg border border-surface-border bg-white shadow-lg"
          >
            <ul className="max-h-36 overflow-y-auto">
              {products.length === 0 && (
                <li className="px-3 py-2 text-sm text-navy/70">No products found.</li>
              )}
              {products.map(
                (p: {
                  id: string;
                  name: string;
                  pricePerUnit: number;
                  sku?: string;
                  unitsPerBox?: number | null;
                  priceTier2?: number | string | null;
                  priceTier3?: number | string | null;
                  priceTier4?: number | string | null;
                  priceTier5?: number | string | null;
                }) => (
                  <li key={p.id}>
                    <button
                      className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-surface-raised"
                      onClick={() => {
                        const label = displayProductName(p as any);
                        setQuery(label);
                        onChange(
                          label,
                          p.id,
                          tierPriceFor(p),
                          p.unitsPerBox ?? undefined,
                          undefined,
                          p,
                        );
                        setOpen(false);
                      }}
                    >
                      <div>
                        <span className="text-sm font-medium text-navy">
                          {displayProductName(p as any)}
                        </span>
                        {p.sku && <span className="ml-2 text-xs text-navy/70">{p.sku}</span>}
                        {(p as any).unit && (
                          <span className="ml-2 text-xs text-navy/70">{(p as any).unit}</span>
                        )}
                      </div>
                      <span className="text-xs text-navy/70">
                        {fmt.format(Number(p.pricePerUnit))}
                      </span>
                    </button>
                  </li>
                ),
              )}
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

/** W-2705: a form line in words; a locked line keeps its stored split. */
const formWords = (it: LineItemState) => {
  const split = it.locked ? { boxes: it.storedBoxes, pieces: it.storedPieces } : lineSplit(it);
  return lineWords({ ...it, ...split }, lineTotal(it));
};

/** One stored row as the form edits it. */
function hydrateLine(
  stored: NonNullable<Invoice["items"]>[number],
  sale: boolean,
  keeps = sale,
): LineItemState {
  // W-2583: a sent sale's unit line reads as a plain count of its unit (2 Cases = 2, never its pieces).
  const unitLabel = sale && isUnitLine(stored) ? stored.unitLabel!.trim() : undefined;
  const it = unitLabel
    ? { ...stored, qty: Number(stored.boxes ?? stored.qty), boxes: null, pieces: null }
    : stored;
  // Treat a line as box-split ONLY if it was STORED with a split, and
  // use the sale-time snapshot upb — never the live product (which, if
  // the product's packaging changed since, would re-price the line and
  // show the per-box price as the whole line total). Selling-unit lines
  // (boxes == null) stay non-boxed so qty × unitPrice is preserved.
  // B674/SA-144: a legacy line (boxes stored, unitsPerBox never
  // snapshotted) recovers its pack from its OWN split via
  // packFromOwnSplit — never the live product, which is what silently
  // re-split a repacked line's pieces on the next save.
  const isBoxSplit = it.boxes != null;
  const upb = Number(
    it.unitsPerBox ?? packFromOwnSplit({ qty: it.qty, boxes: it.boxes, pieces: it.pieces }) ?? 0,
  );
  const locked = isBoxSplit && !(upb > 1);
  const keepsDiscount = keeps && !!it.orderItemId; // W-3647
  const discount = Number(it.lineDiscount ?? it.discount ?? 0);
  return {
    key: it.id,
    id: it.id,
    orderItemId: it.orderItemId,
    unitLabel,
    storedLine: unitLabel ? stored : undefined,
    locked: locked || undefined,
    storedBoxes: locked ? Number(it.boxes ?? 0) : undefined,
    storedPieces: locked ? Number(it.pieces ?? 0) : undefined,
    productId: it.productId,
    description: it.description,
    systemKind: it.systemKind ?? null,
    qty: Number(it.qty),
    unitPrice: Number(it.unitPrice),
    offeredPrice: Number(it.unitPrice),
    priceType: it.priceType,
    overrideReason: it.overrideReason ?? undefined,
    storedReason: it.overrideReason ?? undefined,
    // #2656: the NSF fee line is never taxed — a legacy stored rate loads (and saves) as 0.
    taxRate: isNsfLine(it) ? 0 : Number(it.taxRate ?? 0),
    discount,
    keepsDiscount,
    fullDiscount: it.orderItemId ? discount : undefined,
    savedBelow: Number(it.subtotal) < 0 ? discount : undefined,
    unitsPerBox: isBoxSplit && upb > 1 ? upb : undefined,
    storedPack: upb > 1 ? upb : undefined,
    notes: it.notes ?? undefined,
    // BUY_N_GET_M snapshot + the whole-unit count it was earned at.
    promoFreeUnits: it.promoFreeUnits ?? undefined,
    promoBaseUnits: it.promoFreeUnits
      ? Math.trunc(Number(isBoxSplit ? (it.boxes ?? 0) : it.qty) || 0)
      : undefined,
    promoProductId: it.promoFreeUnits ? it.productId : undefined,
  };
}

/** An amount as the form first shows it, so a typed 4 is the stored 4.00 (W-3150). */
const cents = (v: unknown) => roundMoney(Number(v) || 0).toFixed(2);
/** The stored invoice as the form first shows it. */
const hydrateForm = (invoice: Invoice, sale: boolean, keeps = sale) => ({
  header: {
    issueDate: invoice.issueDate
      ? invoice.issueDate.slice(0, 10)
      : new Date().toISOString().slice(0, 10),
    dueDate: invoice.dueDate ? invoice.dueDate.slice(0, 10) : "",
    discount: cents(invoice.discount),
    shippingFee: cents(invoice.shippingFee),
    notes: invoice.notes ?? "",
    terms: invoice.terms ?? "",
    paymentTermsLabel: invoice.paymentTermsLabel ?? "",
    referenceNumber: invoice.referenceNumber ?? "",
    subject: invoice.subject ?? "",
  },
  lines: (invoice.items ?? []).map((it) => hydrateLine(it, sale, keeps)),
});

const serverState = (invoice: Invoice): RebaseServer<LineItemState> => ({
  ...hydrateForm(invoice, true),
  updatedAt: invoice.updatedAt,
  payments: invoice.payments ?? [],
});

/** W-2583: an issued, order-linked invoice the server lets you EDIT (the server sends no flag of its own). */
const isSentSale = (i: Invoice) =>
  i.status !== "DRAFT" && !!i.orderId && !!i.issuedEditOn && i.editAction === "EDIT";

/** W-2583: what the page says after a failed save; it stays until the next press. */
const CHECKING = "Checking if your changes were saved. Keep this page open.";
const CHECKING_REVIEW = "Checking this invoice for changes. Keep this page open.";
const UNKNOWN_SAVE =
  "We couldn't tell if this was saved. Check your connection, then press Save changes again. It won't save twice.";
const NOT_SAVED = "Nothing was saved. Check your connection, then try again.";
const BACK_TO_DRAFT =
  "This invoice went back to draft while you were editing. Check it, then save.";
const NOT_EDITABLE = "This invoice can't be changed any more. Your changes were not saved.";
const DRAFT_NOT_SAVED =
  "This invoice went back to draft while you were editing. Your changes were not saved.";
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const listed = (names: string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
/** W-2602: a coded refusal the app-wide handler already put on screen; the page adds no second message. */
const uncoded = (err: unknown) =>
  !(err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
const noAnswer = (err: unknown) =>
  uncoded(err) && !((err as { response?: { status?: number } }).response?.status! < 500);
const appSaid = (err: unknown) => {
  const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return (
    typeof code === "string" && !HANDLED_CODES.includes(code) && !isIssuedEditLocalRefusal(err)
  );
};
/** W-2583: what to say after a merge, never who did it: after an unanswered save it may have been this person. */
function changedNotice(
  o: { clash: string[]; same: SameChange[] },
  asked: Set<string>, // the lines whose shelf question the refused save asked
  count: (same: SameChange) => string | number, // W-2602: the way the line is sold
): string {
  const cuts = o.same.filter((s) => s.lowered && asked.has(s.orderItemId ?? ""));
  const gone = o.same.filter((s) => s.lowered && !s.qty && !cuts.includes(s));
  const rest = o.same
    .filter((s) => !cuts.includes(s) && !gone.includes(s) && !s.clashed)
    .map((s) => s.name);
  const plural = rest.length > 1 || /^the .*(notes|terms)$/.test(rest[0] ?? "");
  const said = [
    o.clash.length &&
      `${capital(listed(o.clash))} changed while you were editing. Yours is kept. Check the new total, then save again.`,
    ...cuts.map(
      (s) =>
        `${s.name} is already ${s.qty ? `lowered to ${count(s)}` : "taken off"}, and what went back on the shelf is already chosen.`,
    ),
    gone.length &&
      `${capital(listed(gone.map((s) => s.name)))} ${gone.length > 1 ? "are" : "is"} already taken off. Check the new total, then save again.`,
    rest.length &&
      `${capital(listed(rest))} already ${plural ? "have" : "has"} this change. Check the new total, then save again.`,
  ].filter(Boolean);
  return (
    said.join(" ") ||
    "This invoice changed while you were editing. You see the newest version, with what you typed."
  );
}
/** W-3148: the dates this save moves, old to new. */
const movedDates = (dates: [string, string | null | undefined, string][]) =>
  dates
    .filter(([, was, is]) => (was?.slice(0, 10) ?? "") !== is)
    .map(([label, was, is]) => [label, `${fmtCalendarDate(was)} → ${fmtCalendarDate(is)}`]);

/** A stable ref: each new notice is mounted afresh (keyed by its words) and takes focus. */
const focusOnMount = (el: HTMLElement | null) => el?.focus();

// ─── Page ─────────────────────────────────────────────────────────────────────

/** W-3149: a boxed product sold by the piece: its price is still per box, so both fields say so (as New sale). */
const byPiece = (it: LineItemState) =>
  it.sellBy === "unit" && Number(it.unitsPerBox) > 1 && !it.unitLabel;

/** B890: a line field with its own label below sm (the column header row is sm+ only). The input
 *  carries the same name as its aria-label, so it is named at every width. */
function MobileField({
  label,
  children,
  className,
  title,
  onFocus,
}: {
  onFocus?: () => void;
  label: string;
  children: React.ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <div onFocus={onFocus} title={title} className={cn("flex min-w-0 flex-col gap-0.5", className)}>
      <span aria-hidden="true" className="text-[11px] font-medium text-navy/60 md:hidden">
        {label}
      </span>
      {children}
    </div>
  );
}

export default function EditInvoicePage() {
  const params = useParams();
  const id = params.id as string;
  const router = useRouter();
  const { setTitle } = usePageTitle();
  const { toast } = useToast();

  const { data: invoice, isLoading, refetch } = useInvoice(id);
  const queryClient = useQueryClient();
  // H4: the updatedAt the form was SEEDED from (a background refetch never moves it) and the 409 notice.
  const openedUpdatedAt = React.useRef<string | undefined>(undefined);
  // W-1722: the credit memo prompt's key and "made" state outlive the review step (Back unmounts it).
  const memoHold = React.useRef<MemoHold>({});
  const [stale, setStale] = React.useState(false);
  const saleEdit = !!invoice && isSentSale(invoice);
  // W-3531: a ready-made access never reads the order, refunds or costs (`limited`). W-3599: with the admin's switch it
  // edits every field an admin does; without it (`short`) products, quantities, notes, terms and due date.
  const { limited, pricesOpen } = useStaffAccess();
  const short = limited && !pricesOpen;
  const priceFixed = usePriceFixed();
  const mayPrice = usePriceEditAllowed();
  const priceEditAllowed = mayPrice && !short;
  // A sent sale words its own lost save (it may have landed), so the app-wide toast stays off for it.
  const pendingDraft = !!invoice && mirrorState(invoice).mirror;
  // on a pending draft this page words a bare 400 itself; no answer keeps the app-wide toast
  const bare400 = (err: unknown) => pendingDraft && isBare400(err);
  const updateInvoice = useUpdateInvoice({ ownsLostSave: saleEdit, muted: bare400 });
  // W-2603: the advance ids from before the save, read only for someone who may give money back.
  const mayRefund = useMayRefundMoney();
  const advanceIds = React.useRef<string[] | null>(null);
  // IF-2.13: an issued edit asks the server what changes (nothing written), shows it, then saves.
  // A sent sale's check that gets no answer is worded here: the app-wide "refresh and check" would lose the typing.
  const previewEdit = useInvoiceEditPreview(
    (err) => isIssuedEditLocalRefusal(err) || bare400(err) || (saleEdit && noAnswer(err)),
  );
  const recheckPreview = useInvoiceEditPreview(() => true);
  const [review, setReview] = React.useState<OpenReview | null>(null);
  const [consent, setConsent] = React.useState<{
    storedTotal: number;
    newTotal: number;
    storedTax: number;
    newTax: number;
    cause?: string;
  } | null>(null);
  const rw = useRestrictionWarningRetry(); // row 510: staff warning + override dialog
  // W-2602: a plain change saves without the review step; any save error turns this off first.
  const [quiet, setQuiet] = React.useState(false);
  const stockRows = React.useRef<Array<{ productId: string; pieces: number }>>([]);

  // W-2593: the draft of an order not yet delivered. Taken when the form opens (or reloads), never from a later
  // refetch: what is sent, and the order revision it was read at, must be what the person has been looking at.
  const live = invoice && mirrorState(invoice);
  const [seeded, setSeeded] = React.useState<typeof live>();
  const mirror = !!(seeded ?? live)?.mirror;
  const mirrorEdit = !!(seeded ?? live)?.lines;
  const savedDraft = !!(seeded ?? live)?.draft; // W-2672
  // Its lines read and lock as a sent sale's do (unit lines count their unit).
  const orderLines = saleEdit || mirror;
  const unitRefused =
    !!invoice && !orderLines && hasUnitLine(invoice.items) && !unitLinesOpen(invoice);
  const orderNo = invoice?.order?.orderNumber ?? "";
  // A credit memo picked on the order settles after the save: the dry run's balance can't count it.
  const { data: order } = useOrder(orderLines && !limited ? (invoice?.orderId ?? "") : "");
  const hideBalance = mirror && !(order && !order.orderCreditNotes?.length);
  // A pickup order is handed over, never delivered (SA-1066 M3).
  const untilMoment = savedDraft
    ? "on a draft"
    : `until the order is ${invoice?.order?.fulfillPath === "PICKUP" ? "handed over" : "delivered"}`;

  // Customer tier pricing (mirrors invoices/new): every product-selection path
  // below should price at this customer's tier, not the raw catalog price.
  const customerQuery = useCustomer(invoice?.customerId ?? "");
  const customerPricesQuery = useCustomerPrices(invoice?.customerId);
  const { data: customer } = customerQuery;
  const { data: customerPricesData } = customerPricesQuery;
  // Unlike invoices/new, this page auto-loads with the line rows already usable,
  // so both requests are still in flight when the operator can first scan/pick —
  // and `tierPriceFor` would answer LIST. Block selection until they settle.
  // (v5 `isLoading` is false while a query is disabled or after it errors, so an
  // invoice with no customer, or a failed fetch, never leaves the rows stuck.)
  // S19b (SA-811a/813): flag-on, billing's own customer layer. Flag off = no request, master's chain below. Until it is read
  // (or after it failed) a pick would price at the tier, so selection waits and Save stays disabled with the M3 copy.
  const priceLayer = useCustomerPriceLayer(invoice?.customerId);
  // W-725: the one shared gate (money fails closed). A read that FAILED with no data, or was PAUSED offline, blocks the pick
  // too; with only `isLoading` a failed customer read left the scanner open and every pick priced at LIST. No pick can
  // land while a read has failed, and the edited lines are the operator's own, so no `openSuggestions` here.
  const pickGate = customerPricingGate({ customerQuery, customerPricesQuery, priceLayer });
  const tierPricingPending = pickGate.blockPick;
  // Per-product PRICE resolved from the CustomerPrice TIER override through the
  // product's tier ladder. An msrp-only override row has pricingTier null —
  // price at the customer's default tier (Post-MSRP hazard).
  const priceMap = React.useMemo(() => {
    const map: Record<string, number> = {};
    for (const cp of (customerPricesData ?? []) as CustomerPrice[]) {
      if (!cp.product) continue;
      // No layer row: customerLinePrice returns master's getTierPrice number exactly.
      const price = customerLinePrice({
        product: cp.product as unknown as Record<string, unknown>,
        tier: customerTierFor(cp.pricingTier, customer?.pricingTier),
      }).price;
      if (Number.isFinite(price)) map[cp.productId] = price;
    }
    return map;
  }, [customerPricesData, customer]);
  /** This customer's price for `product` — the per-product CustomerPrice
   *  override first, else this customer's own tier ladder; falls back to list
   *  for Tier 1 / no override (mirrors invoices/new's addProductFromCatalog). */
  const layerOfRef = React.useRef(priceLayer.layerOf);
  layerOfRef.current = priceLayer.layerOf;
  const tierPriceFor = React.useCallback(
    (product: TierPriceableProduct) => {
      const listPrice = parseFloat(String(product.pricePerUnit ?? 0)) || 0;
      const customerTier = customerTierFor(undefined, customer?.pricingTier);
      const layer = layerOfRef.current(product.id);
      if (layer) {
        // The layer row, when this product has one for its pack (R3); otherwise master's chain below.
        const cp = ((customerPricesData ?? []) as CustomerPrice[]).find(
          (c) => c.productId === product.id,
        );
        const r = customerLinePrice({
          product: product as unknown as Record<string, unknown>,
          tier: customerTierFor(cp?.pricingTier, customerTier),
          layer,
          unitLabel: null,
        });
        if (r.layered) return r.price;
      }
      const tierLadderPrice = isSpecialTier(customerTier)
        ? customerLinePrice({
            product: product as unknown as Record<string, unknown>,
            tier: customerTier,
          }).price
        : undefined;
      const specialPrice = priceMap[product.id] ?? tierLadderPrice;
      return specialPrice != null && Number.isFinite(specialPrice) ? specialPrice : listPrice;
    },
    [customer, priceMap, priceLayer.ready, customerPricesData],
  );

  /** W-3149: the tier this product is priced at for this customer. */
  const tierOfProduct = (productId: string) =>
    customerTierFor(
      ((customerPricesData ?? []) as CustomerPrice[]).find((c) => c.productId === productId)
        ?.pricingTier,
      customer?.pricingTier,
    );

  const [initialized, setInitialized] = React.useState(false);
  const [issueDate, setIssueDate] = React.useState("");
  const [dueDate, setDueDate] = React.useState("");
  const [discount, setDiscount] = React.useState("0");
  const [shippingFee, setShippingFee] = React.useState("0");
  const [notes, setNotes] = React.useState("");
  const [terms, setTerms] = React.useState("");
  const [paymentTermsLabel, setPaymentTermsLabel] = React.useState("");
  const [referenceNumber, setReferenceNumber] = React.useState("");
  const [subject, setSubject] = React.useState("");
  const [items, setItems] = React.useState<LineItemState[]>([createEmptyItem()]);
  const rowRefs = React.useRef<Map<string, HTMLDivElement>>(new Map());
  const focusNewLine = useFocusNewLine(rowRefs, items);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  // W-1870: the order-create aids (history, stock, cost) and the start rule; this invoice is never its own history.
  const aids = useEditLineAids({ invoiceId: id, customerId: invoice?.customerId, items });
  const [saveBarH, saveBarRef] = useBarHeightWithInset(true);
  // The bar floats over the page scroller: scroll-padding keeps a focused field or the last line's product dropdown clear of it.
  useMainScrollPadding(saveBarH > 0 ? saveBarH + 16 : 0);
  const aidsCustomer = customer ? { id: customer.id, businessName: customer.businessName } : null;

  // Create-product modal state
  const [createProductOpen, setCreateProductOpen] = React.useState(false);
  const [createProductInitialName, setCreateProductInitialName] = React.useState("");
  const [createProductInitialSku, setCreateProductInitialSku] = React.useState("");
  const [createProductTargetIdx, setCreateProductTargetIdx] = React.useState<number | null>(null);

  // W-2583: what the form was seeded from, to tell "their change" from "my typing" after a refused save.
  const opened = React.useRef<RebaseServer<LineItemState>>(undefined);
  const [reviewAgain, setReviewAgain] = React.useState(false);
  const [checking, setChecking] = React.useState(""); // the words shown while reading again
  /** W-2583: a save on this page got no answer, and the invoice has not moved since. */
  const unanswered = React.useRef(false);
  /** W-2602: a save was refused and no check has answered since, so nothing saves quietly. */
  const reviewNext = React.useRef(false);
  const reviewReason = React.useRef("");
  // The shelf picks outlive a second review, never the page.
  React.useEffect(
    () => () => queryClient.removeQueries({ queryKey: ["invoice-edit-picks", id] }),
    [queryClient, id],
  );
  const [notice, setNotice] = React.useState("");
  // The lines the server said would empty the draft; its notice goes once they change.
  const [emptiedBy, setEmptiedBy] = React.useState<LineItemState[] | null>(null);

  function applyForm({ header, lines }: ReturnType<typeof hydrateForm>) {
    const set = {
      issueDate: setIssueDate,
      dueDate: setDueDate,
      discount: setDiscount,
      shippingFee: setShippingFee,
      notes: setNotes,
      terms: setTerms,
      paymentTermsLabel: setPaymentTermsLabel,
      referenceNumber: setReferenceNumber,
      subject: setSubject,
    };
    for (const k of Object.keys(set) as (keyof typeof set)[]) set[k](header[k]);
    setItems(lines);
    fam.reset();
  }

  React.useEffect(() => {
    if (invoice && !initialized) {
      openedUpdatedAt.current = invoice.updatedAt;
      opened.current = serverState(invoice);
      setSeeded(mirrorState(invoice));
      const form = hydrateForm(invoice, orderLines || unitLinesOpen(invoice), orderLines);
      applyForm(form.lines.length > 0 ? form : { ...form, lines: [createEmptyItem()] });
      setInitialized(true);
    }
  }, [invoice, initialized, orderLines, setTitle]); // eslint-disable-line react-hooks/exhaustive-deps -- once per read of the invoice

  // W-2602: the sale's lines as sold, plus products added here.
  const soldLines: SoldLine[] = [
    ...(invoice?.items ?? []),
    // W-3149: an added unit line's pack is its unit's size, so stock reads "2 Cases", not the pieces.
    ...items
      .filter((it) => !it.id)
      .map((it) => (it.unitLabel ? { ...it, unitsPerBox: it.unitFactor } : it)),
  ];
  // The server bills a line added here like the rest of the sale, so the footer does too (when one rate is on record).
  const billedRates = new Set(
    (invoice?.items ?? []).filter((it) => !isNsfLine(it)).map((it) => Number(it.taxRate ?? 0)),
  );
  const shownRate = (it: LineItemState) =>
    orderLines && !it.id && !isNsfLine(it) && billedRates.size === 1
      ? [...billedRates][0]!
      : it.taxRate;

  // ── Calculations ─────────────────────────────────────────────────────────────

  // Boxed lines prorate via the pricing helpers (unitPrice is the BOX price); a
  // plain qty*unitPrice would over-charge by unitsPerBox. Matches server pricing.
  const invDiscount = parseFloat(discount) || 0;
  const shipping = parseFloat(shippingFee) || 0;
  const levyOf = useLineLevy(items, invoice?.items); // W-3746
  // One rounded footer, as the server stores it: an order line's discount gives way to the invoice's own (W-3164).
  const footerOf = (typed: LineItemState[]) => {
    const lines = withoutEnded(typed, invDiscount, invoice);
    const ofOrder = (it: LineItemState) => it.orderItemId || (orderLines && !it.id);
    const back = takenBack(lines, invDiscount, ofOrder, invoice);
    const sum = invoiceFooterTotals(
      lines.map((it, i) => {
        const shown = toTotalsLine({ ...it, taxRate: shownRate(it) });
        const priced = { ...shown, discount: Number(shown.discount) - back[i]! };
        return { ...priced, categoryTaxAmount: levyOf(it, priced) };
      }),
      {
        discount: invDiscount,
        shipping,
        isTaxExempt: customer?.isTaxExempt === true,
        discountBase: wireDiscountBase(invoice?.discountTaxBase), // SA-1141 R7: the document's own mode
      },
    );
    const given = back.reduce((n, b) => n + b, 0); // the lines don't show it
    const less = (n: number) => roundMoney(n - Math.max(0, given));
    return { ...sum, subtotal: less(sum.subtotal), discount: less(sum.discount) };
  };
  const { subtotal, tax: taxTotal, total, discount: counted } = footerOf(items);
  const due = withoutEnded(items, invDiscount, invoice);
  const amounts = due.map(lineTotal);

  // W-1502 item 37: typed edits are never lost to a link, Back or a tab close without a question.
  const formValue = {
    issueDate,
    dueDate,
    discount,
    shippingFee,
    notes,
    terms,
    paymentTermsLabel,
    referenceNumber,
    subject,
    items,
  };
  const formRef = React.useRef(formValue);
  formRef.current = formValue; // read after an await, so typing made meanwhile is kept
  const leave = useRecordLeaveGuard({ what: "invoice", ready: initialized, value: formValue });
  // W-1870 E6: unsaved STARTED lines ride across a customer change and are re-priced for the new customer.
  const carry = useStartCarry({
    initialized,
    formValue,
    setItems,
    ready: !tierPricingPending && !!customer && customer.id === invoice?.customerId,
    // The record: a switch drops a started line to the NEW customer's price and never re-starts it.
    reprice: (line) => {
      const tier = tierPriceFor(line.startedFrom!.picked);
      return { unitPrice: tier, offeredPrice: tier, startedFrom: undefined };
    },
  });

  // ── Item helpers ──────────────────────────────────────────────────────────────

  function updateItem(key: string, patch: Partial<LineItemState>) {
    // W-3149, as New sale: a typed quantity or price keeps the unit it was typed against.
    const typed = "qty" in patch || "unitPrice" in patch;
    setItems((prev) =>
      prev.map((it) => {
        if (it.key !== key) return it;
        const kept = typed && it.startOnDefaultUnit ? { startOnDefaultUnit: false } : {};
        return carryReason(it, { ...it, ...kept, ...patch });
      }),
    );
  }

  function removeItem(key: string) {
    setItems((prev) => prev.filter((it) => it.key !== key));
  }

  function addItem(extra?: Partial<LineItemState>) {
    const item = { ...createEmptyItem(), ...extra };
    focusNewLine(item.key);
    setItems((prev) => [...prev, item]);
  }

  // ── Payment Terms → Due Date recompute (mirrors invoices/new/page.tsx) ───────

  function handleTermsChange(t: string) {
    setPaymentTermsLabel(t);
    const days = getDaysForTerms(t);
    if (days !== null && issueDate) setDueDate(addDaysIso(issueDate, days));
  }

  // W-3148: on a sent sale a due date counted by its term follows the invoice date, as the server counts it.
  function handleIssueDateChange(v: string) {
    setIssueDate(v);
    const days = getDaysForTerms(paymentTermsLabel);
    if (!saleEdit || !v || days === null || !invoice?.issueDate) return;
    const stored = addDaysIso(invoice.issueDate.slice(0, 10), days);
    const typed =
      paymentTermsLabel === (invoice.paymentTermsLabel ?? "") &&
      invoice.dueDate?.slice(0, 10) !== stored;
    if (!typed) setDueDate(addDaysIso(v, days));
  }

  // W-3415: an invoice with no lines (a shipping fee alone) shows a blank row; untouched, it is not a line to save.
  const noLines = !orderLines && !invoice?.items?.length && isUntouched(items);

  // W-2583: a sent sale with only its fee line (or nothing) left has no goods to save.
  const noGoods = saleEdit && items.every((it) => isNsfLine(it));
  // W-2593: an empty list never reaches the server, so a pending mirror says its own way out and holds Save.
  // W-2672: not a saved draft, whose order nobody sees: it gets "Add at least one line item."
  const emptied = mirrorEdit && !savedDraft && items.length === 0;
  const itemsErrorRef = React.useRef<HTMLParagraphElement>(null);
  const issueRef = React.useRef<HTMLInputElement>(null);
  // a refused Review must not look dead
  React.useEffect(() => (errors.issueDate ? issueRef : itemsErrorRef).current?.focus(), [errors]);

  /** W-3150: a line, the discount or the shipping is not as opened, so the order changes too. */
  function saleMoved() {
    const { lines, header } = opened.current ?? {};
    const was = [orderPart(lines), header?.discount, header?.shippingFee];
    return JSON.stringify([orderPart(items), discount, shippingFee]) !== JSON.stringify(was);
  }

  // ── Validation ────────────────────────────────────────────────────────────────

  function validate() {
    const errs: Record<string, string> = {};
    if (mirror && !mirrorEdit) return true; // only the invoice's own details are sent
    if (!issueDate) errs.issueDate = "Issue date is required.";
    // W-2583: a sent sale with no goods lines shows its own notice (LastLineNotice) instead.
    if (noGoods || emptied) return false;
    if (items.length === 0) errs.items = "Add at least one line item.";
    for (const it of noLines ? [] : items) {
      // W-2653: a new line of a sent sale with no product is a charge, or refused in New invoice's words. A blank row is
      // sent too, so it reads as a typed one.
      const unlisted =
        saleEdit && !it.id && !it.productId
          ? saleLineMessage(isCharge(it) ? it : { ...it, description: "-" }, priceEditAllowed)
          : null;
      if (unlisted) {
        errs.items = unlisted;
        break;
      }
      if (!it.description.trim()) {
        errs.items = short
          ? STAFF_ACCESS_COPY.pickProduct(items.indexOf(it) + 1)
          : saleEdit || mirrorEdit
            ? "Pick a product from the list for every line."
            : "All line items must have a description.";
        break;
      }
      // W-2871: "0 Cases + 8 pcs" counts 0 and still holds its pieces
      if (Number(it.qty) <= 0 && !storedUnitSplit(it, it.storedLine)) {
        errs.items = "All quantities must be greater than 0.";
        break;
      }
      // The server refuses a negative line; refuse it here, before the footer shows a total the
      // saved invoice can never have.
      if (overDiscounted(it)) {
        errs.items = "Line discount cannot exceed the line total.";
        break;
      }
    }
    for (const it of items) {
      const range = taxPercentRangeError(taxFractionToPercent(it.taxRate));
      if (range) {
        errs.items = range;
        // The sentence sits under its field: take the person there (a refused Review must not look dead).
        const el = document.querySelector<HTMLInputElement>(`[data-tax-key="${it.key}"]`);
        el?.focus();
        el?.scrollIntoView?.({ block: "center" });
        // Select-on-focus left the value selected and scrolled to its end ("25.0000" beside the sentence): show its start.
        el?.setSelectionRange(0, 0);
        if (el) el.scrollLeft = 0;
        break;
      }
    }
    setErrors(errs);
    return Object.keys(errs).length === 0;
  }

  // ── Submit ────────────────────────────────────────────────────────────────────

  const priceBlocked = customerPricingGate({
    customerQuery,
    customerPricesQuery,
    priceLayer,
    productIds: items.map((i) => i.productId),
  }).blockSave;
  // W-3138: one price for a family; this page's own writers move it.
  const typePrice = (key: string, unitPrice: number) =>
    updateItem(key, { unitPrice, startedFrom: undefined, priceEdited: true });
  // The order as read when the price was typed: an answer that comes later changes nothing in an open question.
  const [asked, setAsked] = React.useState<typeof order>();
  const fam = useFamilyPriceOffer({
    lines: items.map((it) =>
      storedFamilyLine({
        key: it.key,
        productId: it.productId,
        product:
          aids.productOf.get(it.productId!) ??
          invoice?.items?.find((x) => x.product?.id === it.productId)?.product,
        description: it.description,
        price: Number(it.unitPrice),
        list: it.unitLabel ? undefined : Number(aids.productOf.get(it.productId!)?.pricePerUnit),
        // a unit chosen here has no stored row yet: size it by that unit, never as a single
        stored: it.unitFactor
          ? { unitLabel: it.unitLabel, unitsPerBox: it.unitFactor }
          : it.storedLine,
        pack: it.unitsPerBox ?? (it.id ? it.storedPack : undefined),
        saved: !!it.id, // a swapped row is not the stored line
        moved: priceMoved(it),
        locked: isNsfLine(it) || !!it.charge,
        stays: it.locked
          ? STAYS.unreadable
          : orderLines && it.startOnDefaultUnit
            ? STAYS.waiting
            : undefined,
        amount: invoice?.items
          ?.filter((x) => x.id === it.id)
          .map((x) => ({
            ...x,
            // W-3670: a sale's line keeps what the server said its order line keeps
            kept: orderLines
              ? asked?.lineItems?.find((l) => l.id === x.orderItemId)?.lineDiscount
              : (x.lineDiscount ?? x.discount),
          }))[0],
        credited: !!invoice?.creditedLineIds?.includes(it.id!),
        layerOf: priceLayer.layerOf,
        customerPrices: customerPricesData,
        item: it,
      }),
    ),
    hold: priceBlocked || tierPricingPending || !mayPrice || (mirror && !mirrorEdit),
    customerId: invoice?.customerId,
    write: {
      typed: (key, unitPrice) => {
        setAsked(order);
        typePrice(key, unitPrice);
      },
      move: (keys, unitPrice) => keys.forEach((key) => typePrice(key, unitPrice)),
      restore: (was) =>
        setItems((prev) =>
          prev.map((it) => {
            const old = was.get(it.key);
            if (!old) return it;
            const { unitPrice, startedFrom, offeredPrice, overrideReason, priceEdited } = old;
            return { ...it, unitPrice, startedFrom, offeredPrice, overrideReason, priceEdited };
          }),
        ),
    },
  });
  // W-3621: after a customer change, this customer's prices by one press, each or all.
  const moved = useMovedPrices({
    items,
    stored: invoice?.items,
    moved: priceEditAllowed && (!mirror || mirrorEdit) ? invoice?.movedPrices : undefined,
    who: invoice?.customer?.businessName ?? "this customer",
    updateItem,
    totalOf: (lines) => footerOf(lines).total,
  });
  // R-345 F6: a custom days box showing an error holds the save (mobile parity).
  const [termsInvalid, setTermsInvalid] = React.useState(false);

  /** `again`: this Review follows a re-read, so a refusal does not read once more. */
  function handleSubmit(again = false) {
    if (priceBlocked || termsInvalid) return;
    // W-3149: what the row shows is what is saved: a default unit that arrives from here on changes nothing.
    if (items.some((it) => it.startOnDefaultUnit))
      setItems((prev) =>
        prev.map((it) => (it.startOnDefaultUnit ? { ...it, startOnDefaultUnit: false } : it)),
      );
    if (!validate()) return;

    const input = {
      id,
      expectedUpdatedAt: openedUpdatedAt.current,
      header: formValue,
      lines: items,
      current: invoice,
      saleEdit,
      orderLines,
    };
    const typed = limited ? servedOnly(input, short) : editBody(input);
    const dto = noLines ? { ...typed, items: undefined } : typed;

    if (mirror) {
      // W-2672: issued since this page opened: reload, never save the sent invoice unreviewed
      if (savedDraft && invoice?.status !== "DRAFT") return setStale(true);
      // Lines, discount and shipping untouched (or not editable here): the invoice's own details save alone, with no review.
      if (!mirrorEdit || !saleMoved()) {
        return saveDto(headerOnlyBody(dto));
      }
      const body = { ...dto, expectedOrderRevisionNumber: seeded?.revision };
      if (savedDraft) return saveDto(body); // W-2672: nothing has moved, so nothing to review
      previewEdit.mutate(body, {
        onSuccess: (p) => {
          const stop = mirrorStopOfAnswer(p);
          return stop ? stopMirror(stop) : setReview({ dto: body, preview: p });
        },
        onError: (err: unknown) => {
          if (!isBare400(err)) return issuedError(err);
          void refetch().then((r) =>
            r.data && !mirrorLines(r.data) ? setStale(true) : issuedError(err),
          );
        },
      });
      return;
    }

    if (invoice && invoice.status !== "DRAFT") {
      const asked = leave.asks();
      previewEdit.mutate(dto, {
        onSuccess: (p) => {
          stockRows.current = [];
          // Never after a re-read (`again`): the page does not save by itself.
          // Never with an order still to be handed over (the save can send it back to Pending), nor once the
          // "Discard your changes?" question came up during the check.
          if (
            saleEdit &&
            !again &&
            !reviewNext.current &&
            !consent &&
            !stale &&
            leave.asks() === asked &&
            ["DELIVERED", "PARTIALLY_DELIVERED"].includes(invoice.order?.status ?? "") &&
            // W-2653: a charge added, taken off or lowered in quantity is money the server's shipped cuts never name.
            items.every((i) => i.id || i.productId) &&
            opened.current?.lines.every(
              (l) => l.productId || items.some((i) => i.id === l.id && i.qty >= l.qty),
            ) &&
            nothingSurprising(
              p,
              total,
              customer?.isTaxExempt === true && Number(invoice.taxAmount) > 0,
            )
          ) {
            stockRows.current = p.saleEdit!.byAnswer.KEPT.stock ?? [];
            setQuiet(true);
          }
          reviewNext.current = false;
          setReview({ dto, preview: p });
        },
        onError: (err: any) => {
          if (!saleEdit) return issuedError(err);
          // No answer or a 5xx: a check writes nothing, so say that. An uncoded 4xx is the app-wide toast's alone.
          const failed = () => {
            if (!uncoded(err)) issuedError(err);
            else if (noAnswer(err)) {
              // Added to what a re-read said; after a lost save, "nothing was saved" may be untrue.
              const words = unanswered.current ? UNKNOWN_SAVE : NOT_SAVED;
              setNotice((n) => (n.includes(words) ? n : [n, words].filter(Boolean).join(" ")));
            }
          };
          if (again) return void failed();
          void recoverSave(false, CHECKING_REVIEW).then((ok) => ok || failed());
        },
      });
      return;
    }
    saveDto(dto);
  }

  function stopMirror(stop: MirrorStop) {
    if (stop === "stale") return setStale(true);
    setReview(null);
    if (stop === "ownInvoice") return setNotice(OWN_INVOICE_WORDS);
    setEmptiedBy(items);
  }

  /** True when a pending mirror's thrown refusal has its own way on. */
  function stoppedMirror(err: unknown): boolean {
    const stop = mirror && mirrorStopOfError(err);
    if (stop) stopMirror(stop);
    return !!stop;
  }

  // IF-2.13: a refused issued save keeps the input; the sentence is ours, from the reason, never the server's message.
  function issuedError(err: any) {
    if (stoppedMirror(err)) return;
    const body = err?.response?.data;
    if (body?.code === API_ERROR_CODES.INVOICE_EDIT_REFUSED) {
      if (body.reason === "TOTAL_NOT_FROM_LINES" && body.storedTotal != null) {
        setConsent({
          storedTotal: body.storedTotal,
          newTotal: body.newTotal,
          storedTax: body.storedTax,
          newTax: body.newTax,
          cause: body.cause,
        });
        return;
      }
      // W-1757: with the review open, the reason sits in the review (its alert slot) and Save goes away; the person
      // keeps their input and the one way forward. Without a review (the preview itself failed) the toast stays.
      if (review) {
        setReview({
          ...review,
          preview: {
            ...review.preview,
            wouldRefuse: body.reason,
            refusal: { reason: body.reason, creditedTotal: body.creditedTotal },
          },
        });
        return;
      }
      toast({
        title: "Can't save this change",
        description: invoiceEditRefusalCopy(body.reason, body),
        variant: "error",
      });
      return;
    }
    if (review && body?.code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED) {
      setReview({
        ...review,
        preview: {
          ...review.preview,
          wouldRefuse: body.code,
          refusal: { reason: body.code, limit: body.limit, exposure: body.exposure },
        },
      });
      return;
    }
    // The save found what the preview could not: show the step's own "add a credit note" / "filed month" text from the body.
    if (review && body?.code === API_ERROR_CODES.INVOICE_TOTAL_BELOW_PAID) {
      setReview({
        ...review,
        preview: {
          ...review.preview,
          route: "credit_note",
          paid: body.paid,
          totalAfter: body.newTotal,
          excess: body.excess,
        },
      });
      return;
    }
    if (review && body?.code === API_ERROR_CODES.FILED_PERIOD_LOCKED) {
      setReview({
        ...review,
        preview: { ...review.preview, route: "dated_note", periodKey: body.periodKey },
      });
      return;
    }
    if (isEditStale(err)) {
      setStale(true);
      return;
    }
    if (appSaid(err)) return;
    toast({
      title: "Failed to update invoice",
      description:
        safeTextErrorCopy(err) ??
        mirrorRefusalWords(err, mirror) ??
        (codedToastCopy(err) || "Please try again."),
      variant: "error",
    });
  }

  function saveDto(dto: any) {
    const issued = !!invoice && invoice.status !== "DRAFT";
    const before = advanceIds.current;
    updateInvoice.mutate(
      rw.attach(
        consent && issued
          ? {
              ...dto,
              acceptLineTotal: {
                storedTotal: consent.storedTotal,
                newTotal: consent.newTotal,
                storedTax: consent.storedTax,
                newTax: consent.newTax,
              },
            }
          : dto,
      ),
      {
        onSuccess: (saved) => {
          if (invoice) rememberSavedCredit(id, invoice.customerId, before, saved);
          // only a mirror's line save carries the order's revision
          const orderToo = !savedDraft && dto.expectedOrderRevisionNumber !== undefined;
          const status = String(saved?.status ?? "");
          const own = saved?.goodsInvoice;
          const added = own && paidOutGoodsDoneCopy(own.invoiceNumber, fmt.format(own.total));
          const said = [
            status && status !== invoice?.status
              ? `Saved. The invoice is now ${status.toLowerCase().replace("partial", "part paid")}.`
              : "Saved.",
            creditMovedWords(saved?.invoicesRestated ?? []),
            stockWords(stockRows.current, soldLines),
            saved?.notice,
            added,
          ];
          const done = {
            title: orderToo
              ? "Saved. The order changed too."
              : saleEdit && saleMoved()
                ? "Invoice updated. The order changed too."
                : "Invoice updated",
            description: orderToo
              ? undefined
              : issued
                ? said.filter(Boolean).join(" ")
                : ["Draft invoice has been saved.", saved?.notice, added].filter(Boolean).join(" "),
            variant: "success" as const,
          };
          // W-2604: the one success path of a quiet and a reviewed save.
          const offer =
            saleEdit &&
            undoOffer({
              id,
              opened: opened.current,
              orderStatus: invoice?.order?.status,
              saved,
              sent: dto,
              check: review?.preview,
              queryClient,
              toast,
              open: (path) => router.push(path),
            });
          if (offer) void offer.then((undo) => toast({ ...done, ...undo }));
          else toast(done);
          leave.leaveWithoutAsking(() =>
            router.push(issued ? `/invoices/${id}?saved=issued` : `/invoices/${id}`),
          );
        },
        onError: function failed(err: any, again?: unknown) {
          setQuiet(false); // W-2602: the review opens, with today's handling
          reviewNext.current = true;
          // W-2583: a sent sale reads the invoice again FIRST; only an unexplained failure carries on below.
          if (saleEdit && again !== false) {
            // lost, 502, 503, 504; an unreadable switch is refused before any write
            const noAnswer =
              !(err?.response?.status < 500) &&
              err?.response?.data?.code !== API_ERROR_CODES.INVOICE_SWITCH_UNREADABLE;
            if (noAnswer) unanswered.current = true;
            return void recoverSave(noAnswer).then((ok) => ok || failed(err, false));
          }
          if (stoppedMirror(err)) return;
          const asked = paidCutAskOf(err);
          if (review && asked) return setReview({ ...review, asked });
          // Delivered between the check and "Save both": the same reread as at the check.
          if (
            mirror &&
            again !== false &&
            dto.expectedOrderRevisionNumber !== undefined &&
            isBare400(err)
          )
            return void refetch().then((r) =>
              r.data && !mirrorLines(r.data) ? setStale(true) : failed(err, false),
            );
          const c = err?.response?.data?.code;
          if (
            (issued || mirror) &&
            (c === API_ERROR_CODES.INVOICE_EDIT_REFUSED ||
              c === API_ERROR_CODES.INVOICE_TOTAL_BELOW_PAID ||
              c === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED ||
              c === API_ERROR_CODES.FILED_PERIOD_LOCKED)
          )
            return issuedError(err);
          if (rw.handle(err, () => saveDto(dto))) return; // row 510
          if (isEditStale(err)) {
            setStale(true); // H4: the notice owns it; no toast
            return;
          }
          if ((issued || mirror) && appSaid(err)) return;
          // a pending draft, no code, no answer or a 5xx: the app-wide toast already says it
          if (mirror && !c && !(err?.response?.status < 500)) return;
          toast({
            title: "Failed to update invoice",
            description:
              safeTextErrorCopy(err) ??
              mirrorRefusalWords(err, mirror) ??
              genericToastCopy(err, "This wasn't saved. Check what you changed, then save again."),
            variant: "error",
          });
        },
      },
    );
  }

  /** W-2583: true when a fresh read explains the failure. Never saves by itself. */
  async function recoverSave(noAnswer = false, words = CHECKING): Promise<boolean> {
    setNotice("");
    setStale(false);
    setChecking(words);
    const read = await Promise.race([
      refetch(),
      new Promise<null>((done) => setTimeout(done, 10_000, null)),
    ]);
    setChecking("");
    const fresh = read && !read.isError ? read.data : undefined;
    if (!fresh || !opened.current) {
      if (noAnswer) setNotice(UNKNOWN_SAVE);
      return noAnswer;
    }
    const now = serverState(fresh);
    const { items: lines, ...header } = formRef.current;
    header.discount = cents(header.discount);
    header.shippingFee = cents(header.shippingFee);
    const outcome = rebaseInvoiceEdit(opened.current, { header, lines }, now, unanswered.current);
    const unsaved = noAnswer || unanswered.current ? "" : "Nothing was saved yet. ";
    // Once the invoice has moved, a request still on its way can no longer land.
    if (now.updatedAt !== opened.current.updatedAt) unanswered.current = false;
    if (outcome.kind === "unchanged") {
      if (noAnswer) setNotice(UNKNOWN_SAVE);
      return noAnswer;
    }
    if (outcome.kind === "saved") {
      // W-2603: this path skips onSuccess, so forget any earlier give-back figure here too.
      rememberSavedCredit(id, fresh.customerId, null, undefined);
      toast({ title: "Saved", variant: "success" });
      leave.leaveWithoutAsking(() => router.push(`/invoices/${id}?saved=issued`));
      return true;
    }
    openedUpdatedAt.current = fresh.updatedAt;
    opened.current = now;
    if (outcome.kind === "changed") applyForm(outcome.state as ReturnType<typeof hydrateForm>);
    setConsent(null);
    setReview(null);
    if (fresh.status === "DRAFT")
      setNotice(hasUnitLine(fresh.items) ? DRAFT_NOT_SAVED : BACK_TO_DRAFT);
    else if (!isSentSale(fresh)) setNotice(NOT_EDITABLE);
    else {
      reviewNext.current = true;
      setReviewAgain(true);
      if (outcome.kind === "changed") {
        const cuts = review?.preview.saleEdit?.shippedCuts ?? [];
        const count = (s: SameChange) => {
          const line = opened.current?.lines.find((l) => l.orderItemId === s.orderItemId);
          const sold = soldAs(fresh.items ?? [], (l) => l.orderItemId === s.orderItemId);
          // A unit line's form quantity counts its unit, not pieces.
          return sold ? soldQty(s.qty! * (line?.unitLabel ? sold.pack : 1), sold) : s.qty!;
        };
        setNotice(unsaved + changedNotice(outcome, new Set(cuts.map((c) => c.orderItemId)), count));
      } else {
        const named = [
          outcome.paid && `A payment of ${fmt.format(outcome.paid)} came in.`,
          outcome.credit &&
            `Customer credit of ${fmt.format(outcome.credit)} was used on this invoice.`,
        ].filter(Boolean);
        setNotice(`${unsaved}${named.join(" ")} Your changes are kept. Check them and save again.`);
      }
    }
    return true;
  }

  // W-2583: once the merged form has rendered, ask for the review again (an issued invoice only previews here).
  const submitRef = React.useRef(handleSubmit);
  submitRef.current = handleSubmit;
  React.useEffect(() => {
    if (!reviewAgain) return;
    setReviewAgain(false);
    if (saleEdit) submitRef.current(true); // a draft would SAVE from here
  }, [reviewAgain, saleEdit]);

  // W-2602: saved from here, not inside the preview's onSuccess, whose error handler could not see `review`.
  const saveRef = React.useRef(saveDto);
  saveRef.current = saveDto;
  React.useEffect(() => {
    if (quiet && review) saveRef.current(review.dto);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per check, never on a later change of `review`
  }, [quiet]);

  // H4: Reload refetches the invoice, then re-seeds the form from it (and its updatedAt) for the user to re-apply.
  async function reloadStale() {
    await queryClient.invalidateQueries({ queryKey: ["invoices", id] });
    setStale(false);
    setInitialized(false);
  }

  // W-1870 PR-8 (OB-13): the form below renders its own h1, so the top bar's sr-only one steps aside there; every
  // other state (loading, refusals) has no h1 of its own and keeps the top bar's.
  const formHasH1 =
    !isLoading &&
    !!invoice &&
    (invoice.status === "DRAFT" || (!!invoice.issuedEditOn && invoice.editAction === "EDIT")) &&
    !unitRefused &&
    (!review || quiet);
  const invoiceNumber = invoice?.invoiceNumber ?? "Edit invoice";
  React.useEffect(() => {
    setTitle(invoiceNumber, { pageHasH1: formHasH1 });
  }, [invoiceNumber, formHasH1, setTitle]);

  // ── Guards ────────────────────────────────────────────────────────────────────

  if (isLoading) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="h-8 w-8 animate-spin text-navy/70" />
      </div>
    );
  }

  const shown = checking || notice;
  // Keys pressed after focus jumps to the notice must not be typed into fields that are about to change.
  const held = orderLines && (previewEdit.isPending || !!checking || quiet);
  const noticeBox = shown ? (
    <p
      key={shown}
      ref={focusOnMount}
      tabIndex={-1}
      role="alert"
      className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
    >
      {shown}
    </p>
  ) : null;
  // Above a step or a locked page, which bring no padding of their own.
  const noticeAbove = noticeBox && <div className="mx-auto max-w-xl px-6 pt-6">{noticeBox}</div>;

  // A failed RE-read keeps the form: only an invoice that was never read is "not found".
  if (!invoice) {
    return (
      <div className="flex flex-col items-center gap-4 p-12 text-center">
        <p className="text-base font-medium text-navy">Invoice not found.</p>
        <Button variant="secondary" href="/invoices">
          Back to invoices
        </Button>
      </div>
    );
  }

  if (invoice.status !== "DRAFT" && !(invoice.issuedEditOn && invoice.editAction === "EDIT")) {
    return (
      <>
        {noticeAbove}
        <InvoiceNotEditable
          invoiceId={id}
          reason={invoice.issuedEditOn ? invoice.editBlocked?.reason : null}
          orderId={invoice.editBlocked?.orderId ?? invoice.orderId}
        />
      </>
    );
  }

  // W-3623: what the server refuses, or the count alone would change, is said before anything is typed.
  if (unitRefused) {
    return (
      <div className="mx-auto flex max-w-xl flex-col items-center gap-4 p-12 text-center">
        {noticeBox}
        <p className="text-base font-medium text-navy">
          This invoice has a line sold by the {unitLabelsOf(invoice.items).join(" / ")} and
          can&apos;t be edited here yet.
        </p>
        <p className="text-sm text-navy/70">
          {invoice.status === "DRAFT"
            ? "Saving from this form would turn that line into a pack line and change its quantity. Open the invoice to review it, or delete this draft and create it again."
            : `${invoiceEditRefusalCopy("UNIT_LINE")} Add a credit memo or a new invoice to change what is owed.`}
        </p>
        <Button variant="secondary" href={`/invoices/${id}`}>
          Back to invoice
        </Button>
      </div>
    );
  }

  if (review && !quiet) {
    const reviewStep = (
      <IssuedEditReview
        preview={review.preview}
        asked={review.asked}
        orderWay={<EditOnOrderLink invoice={invoice} />}
        emailed={emailedOf(invoice.sendState)}
        body={review.dto}
        orderNumber={orderNo}
        mirror={mirror}
        soldAs={soldLines}
        onStock={(rows) => (stockRows.current = rows)}
        hideBalance={hideBalance}
        dates={movedDates([
          ["Invoice date", invoice.issueDate, issueDate],
          ["Due date", invoice.dueDate, dueDate],
        ])}
        saving={updateInvoice.isPending || !!checking}
        saveFailed={updateInvoice.isError}
        lineChanges={
          invoice.orderId
            ? undefined
            : lineChangesOf(
                (invoice.items ?? []).map((it) => lineWords(it, it.subtotal)),
                items.map(formWords),
              )
        }
        initialReason={reviewReason.current}
        onReason={(v) => (reviewReason.current = v)}
        consent={consent}
        stale={stale}
        creditMemo={
          invoice.customer && !limited
            ? {
                customer: {
                  id: invoice.customer.id,
                  businessName: invoice.customer.businessName,
                  isWalkIn: invoice.customer.isWalkIn,
                },
                invoice: {
                  id: invoice.id,
                  invoiceNumber: invoice.invoiceNumber,
                  orderId: invoice.orderId ?? null,
                  status: invoice.status,
                },
                invoiceUpdatedAt: openedUpdatedAt.current,
                hold: memoHold.current,
                nonCashPaid: roundMoney(
                  Number(invoice.creditApplied ?? 0) + Number(invoice.advanceApplied ?? 0),
                ),
              }
            : undefined
        }
        walkIn={invoice.customer?.isWalkIn}
        onReload={() => {
          setReview(null);
          setConsent(null);
          void reloadStale();
        }}
        onRerunPreview={async () => {
          // W-1884: the server said less is left to credit than the review showed; ask the same preview again on the same body.
          // A failure rejects: the review says so itself, and no save toast shows, as nothing was saved.
          const dto = review.dto;
          const preview = await recheckPreview.mutateAsync(dto);
          // "Back to editing" may have closed the review meanwhile; a late answer must not reopen it.
          setReview((r) => (r?.dto === dto ? { dto, preview } : r));
        }}
        onSave={(answers) => {
          setNotice("");
          saveDto({ ...review.dto, ...answers });
        }}
        onBack={() => {
          setNotice("");
          setReview(null);
          setConsent(null);
        }}
      />
    );
    return (
      <>
        {noticeAbove}
        {reviewStep}
        {rw.dialog}
      </>
    );
  }

  const lineGrid = short ? EDIT_LINE_GRID_SHORT : EDIT_LINE_GRID;
  return (
    <div
      data-testid="edit-page-root"
      className="space-y-5 p-6"
      style={{ paddingBottom: saveBarH ? saveBarH + 24 : undefined }}
    >
      <h1 className="text-2xl font-bold text-navy">
        {invoice?.invoiceNumber ? `Edit invoice ${invoice.invoiceNumber}` : "Edit invoice"}
      </h1>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-4">
        {/* ── Left column (3/4, from xl) ── */}
        <div className="space-y-5 xl:col-span-3">
          {!mirror && !limited && (
            <ChangeCustomerCard
              invoice={invoice}
              dirty={carry.dirtyBesidesStarts}
              onNextStep={() => router.push(`/invoices/${id}`)}
              onMoved={() => {
                carry.carryNow();
                void reloadStale();
              }} // H4: re-seed the form and its token from the moved invoice
            />
          )}
          {/* Dates */}
          <Card title="Invoice dates" inert={held}>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
              {!short && (
                <div>
                  <label className="mb-1.5 block text-sm font-medium text-navy/80">
                    Issue date
                  </label>
                  <input
                    type="date"
                    aria-label="Issue date"
                    ref={issueRef}
                    disabled={mirror}
                    value={issueDate}
                    onChange={(e) => handleIssueDateChange(e.target.value)}
                    className={cn(
                      "h-11 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 sm:h-10",
                      errors.issueDate ? "border-danger" : "border-surface-border",
                    )}
                  />
                  {errors.issueDate && (
                    <p role="alert" className="mt-1 text-xs text-danger">
                      {errors.issueDate}
                    </p>
                  )}
                  {mirror && (
                    <ReadOnlyWhy>The issue date can&apos;t be changed {untilMoment}.</ReadOnlyWhy>
                  )}
                </div>
              )}
              <div className="order-last col-span-2 sm:order-none sm:col-span-1">
                <label className="mb-1.5 block text-sm font-medium text-navy/80">
                  Payment terms
                </label>
                <PaymentTermsSelect
                  value={paymentTermsLabel}
                  emptyLabel="Select terms…"
                  onChange={handleTermsChange}
                  onInvalidChange={setTermsInvalid}
                  className="h-11 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 sm:h-10"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-medium text-navy/80">Due date</label>
                <input
                  type="date"
                  aria-label="Due date"
                  value={dueDate}
                  min={issueDate || undefined}
                  onChange={(e) => {
                    // A hand-typed due date supersedes the term that derived it — clear
                    // the label so we never save "Net 30" next to a date that isn't
                    // issue+30 (mirrors invoices/new/page.tsx).
                    setPaymentTermsLabel("");
                    setDueDate(e.target.value);
                  }}
                  className="h-11 sm:h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                />
                {initialized && !dueDate && (
                  <p className="mt-1 text-xs text-navy/60">
                    No due date yet. Pick terms or a date.
                  </p>
                )}
              </div>
            </div>
          </Card>

          {/* Line items */}
          <Card title="Line items" inert={held}>
            <div className="space-y-2">
              {moved.sentence()}
              {errors.items && (
                <p
                  ref={orderLines ? itemsErrorRef : undefined}
                  role={orderLines ? "alert" : undefined}
                  tabIndex={-1}
                  className="text-xs text-danger"
                >
                  {errors.items}
                </p>
              )}
              {(saleEdit || (mirrorEdit && !short)) && (
                <ReadOnlyWhy>{fixedWhy(saleEdit)}</ReadOnlyWhy>
              )}
              {!orderLines && items.some((it) => it.productId) && (
                <ReadOnlyWhy>
                  Typing in a product line only searches. For your own wording, add a line without a
                  product.
                </ReadOnlyWhy>
              )}
              {mirror && !mirrorEdit && limited && (
                <p className="text-sm text-navy/80">{STAFF_ACCESS_COPY.followsOrder}</p>
              )}
              {mirror && !mirrorEdit && !limited && (
                <p className="text-sm text-navy/80">
                  The items on this invoice follow its order. Change them on the order.{" "}
                  <Link className={DOOR_LINK} href={`/orders/${invoice.orderId}`}>
                    Open order #{orderNo}
                  </Link>
                </p>
              )}
              {!limited && aids.hasCost && (
                <div className="flex justify-end">
                  <CostEye />
                </div>
              )}
              {/* A disabled fieldset switches off every field and button of the lines at once. */}
              <fieldset disabled={mirror && !mirrorEdit} className="min-w-0 space-y-2">
                {/* Table header */}
                {/* B890: the column header is sm+ only; below sm each field carries its own label. */}
                <div className={cn("hidden gap-2 px-1 md:grid", lineGrid)}>
                  <span className="text-xs font-medium text-navy/70">Description</span>
                  <span className="text-xs font-medium text-navy/70 text-right">Qty</span>
                  <span className="text-xs font-medium text-navy/70 text-right">Unit price</span>
                  {!short && (
                    <>
                      <span className="text-xs font-medium text-navy/70 text-right">Disc. $</span>
                      <span className="text-xs font-medium text-navy/70 text-right">Tax %</span>
                    </>
                  )}
                  <span className="text-xs font-medium text-navy/70 text-right">Amount</span>
                  <span />
                </div>

                {items.map((item, at) => (
                  <div
                    key={item.key}
                    ref={(el) =>
                      void (el
                        ? rowRefs.current.set(item.key, el)
                        : rowRefs.current.delete(item.key))
                    }
                    onBlur={fam.leave}
                    // B890: below sm a line wraps — description + delete, then Qty / Unit Price / Disc. $ /
                    // Tax % — so nothing is clipped inside the overflow-x-hidden main at 390px; the fixed
                    // six-column grid applies from sm up.
                    className={cn(
                      "grid grid-cols-4 items-start gap-2 border-b border-surface-border pb-3 md:items-start md:border-0 md:pb-0",
                      // W-4026: a field reached by Tab stops above the add row
                      "[&_:is(input,button,select,textarea)]:scroll-mb-14",
                      lineGrid,
                    )}
                  >
                    <div className="col-span-3 row-start-1 min-w-0 md:col-span-1 md:row-start-auto">
                      <ProductSearchInput
                        keepWording={orderLines || !!item.productId}
                        charge={item.charge || (saleEdit && !item.productId && !!item.orderItemId)}
                        fixedText={
                          (!!item.unitLabel && !!item.id) ||
                          (orderLines && isNsfLine(item)) ||
                          (saleEdit && !!item.id && !item.productId && !item.orderItemId) // the invoice's own fee
                        }
                        value={item.description}
                        tierPriceFor={tierPriceFor}
                        pricingPending={tierPricingPending}
                        pricingFailed={pickGate.failed}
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
                        onChange={(description, productId, unitPrice, upb, scanQty, picked) => {
                          // Re-picking the SAME product keeps the row's own pack (never the live one); a real swap is a
                          // NEW line (SA-186): no stored id, and the picker's pack.
                          const swapped = (productId ?? null) !== (item.productId ?? null);
                          // W-1870: only a fresh pick may start at the last price; a saved line's price is never replaced.
                          const begin =
                            swapped && picked
                              ? aids.beginPick({
                                  picked,
                                  tierPrice: unitPrice,
                                  layered: !!layerOfRef.current(picked.id),
                                  tier: customerTierFor(
                                    ((customerPricesData ?? []) as CustomerPrice[]).find(
                                      (c) => c.productId === picked.id,
                                    )?.pricingTier,
                                    customer?.pricingTier,
                                  ),
                                  customerId: invoice?.customerId,
                                })
                              : null;
                          updateItem(item.key, {
                            startedFrom: begin?.startedFrom,
                            ...(swapped ? pickedUnitFields(picked, scanQty, item.qty) : {}),
                            // W-3149: a line already on the invoice keeps its count when its product
                            // changes; only a person's own choice sells it by another unit.
                            ...(swapped && invoice.items?.some((l) => l.id === item.key)
                              ? { startOnDefaultUnit: false }
                              : {}),
                            ...(swapped
                              ? { id: undefined, locked: undefined, attestedPack: undefined }
                              : {}),
                            // W-3531, W-3647: the discount goes with the old product
                            ...(swapped && (short || item.keepsDiscount)
                              ? { discount: 0, keepsDiscount: false }
                              : {}),
                            // H3b: a picked product is offered at the tier price; a new sale, a new reason
                            ...(swapped
                              ? {
                                  offeredPrice: begin?.unitPrice ?? unitPrice,
                                  overrideReason: undefined,
                                  storedReason: undefined,
                                }
                              : {}),
                            description,
                            productId,
                            unitPrice:
                              begin?.unitPrice ??
                              (swapped && unitPrice !== undefined ? unitPrice : item.unitPrice),
                            unitsPerBox: swapped
                              ? upb && upb > 1
                                ? upb
                                : undefined
                              : item.unitsPerBox,
                            // A scanned distinct UNIT / BOX code sets the qty (one piece / a case).
                            ...(swapped && scanQty !== undefined ? { qty: scanQty } : {}),
                            // W-2583/W-2562: picking a boxed product means 1 box, not 1 piece.
                            ...(swapped && scanQty === undefined && upb && upb > 1
                              ? { qty: oneBox(upb) }
                              : {}),
                          });
                        }}
                      />
                      {saleEdit && <LineWording item={item} onChange={updateItem} />}
                      {saleEdit &&
                        !item.locked &&
                        !!item.orderItemId &&
                        !!item.productId &&
                        item.id &&
                        // A save rewrites rows under new ids: no stored row, no picker.
                        [
                          invoice.items!.find((l) => l.id === item.id) ??
                            invoice.items!.find((l) => l.orderItemId === item.orderItemId),
                        ].map(
                          (row) =>
                            row && (
                              <StoredLineUnit
                                key="unit"
                                item={item}
                                stored={hydrateLine(row, true)}
                                tier={tierOfProduct(item.productId!)}
                                layer={priceLayer.layerOf(item.productId!)}
                                packPriceFor={tierPriceFor}
                                hold={
                                  !tierPricingPending
                                    ? undefined
                                    : pickGate.failed
                                      ? PRICE_LAYER_FAILED_COPY
                                      : "Loading customer pricing…"
                                }
                                onReplace={(next) =>
                                  setItems((prev) =>
                                    prev.map((it) =>
                                      it.key === item.key ? { ...next, key: it.key } : it,
                                    ),
                                  )
                                }
                              />
                            ),
                        )}
                      {(short || orderLines) &&
                        !item.id &&
                        invoice.items?.some(
                          (l) => l.id === item.key && hydrateLine(l, orderLines).discount > 0,
                        ) && <ReadOnlyWhy>{STAFF_ACCESS_COPY.discountGone}</ReadOnlyWhy>}
                      {orderLines && !item.id && item.productId && (
                        <NewLineUnit
                          key={item.productId}
                          item={item}
                          tier={tierOfProduct(item.productId)}
                          layer={priceLayer.layerOf(item.productId)}
                          onSettled={() => updateItem(item.key, { startOnDefaultUnit: false })}
                          onChoose={(key, option, refresh) => {
                            const tier = tierOfProduct(item.productId!);
                            setItems((prev) =>
                              prev.map((it) =>
                                it.key === key ? withChosenUnit(it, option, refresh, tier) : it,
                              ),
                            );
                          }}
                        />
                      )}
                      {orderLines && isNsfLine(item) && (
                        <ReadOnlyWhy>
                          The returned-check fee can&apos;t be changed here.
                        </ReadOnlyWhy>
                      )}
                    </div>
                    {/* Editable while typing — commit numbers live, format on blur only
                      (the old parseFloat(...) || 0 bindings collapsed "2." and turned
                      a cleared field into 0). */}
                    {item.locked ? (
                      <div
                        data-testid="locked-line"
                        className="col-span-3 flex items-center justify-between gap-2 text-xs text-navy/60"
                      >
                        <span>
                          {item.storedBoxes} box · {item.storedPieces} pcs · $
                          {Number(item.unitPrice).toFixed(2)} — set the box and piece count for this
                          line to edit it.
                        </span>
                        <LockedPackInput
                          onCommit={(v) => {
                            if (Number.isInteger(v) && v >= 2) {
                              updateItem(item.key, {
                                locked: false,
                                unitsPerBox: v,
                                attestedPack: v,
                                qty: item.storedBoxes! * v + item.storedPieces!,
                              });
                            }
                          }}
                        />
                      </div>
                    ) : (
                      <>
                        <MobileField
                          label="Qty"
                          className="col-span-2 md:col-span-1"
                          // W-3149: a unit list that arrives now must not redraw the field under the cursor.
                          onFocus={() =>
                            item.startOnDefaultUnit &&
                            updateItem(item.key, { startOnDefaultUnit: false })
                          }
                        >
                          {Number(item.unitsPerBox ?? 0) > 1 && item.sellBy !== "unit" ? (
                            // Row 688: a boxed line edits in its sold unit (boxes + pieces), not total pieces.
                            <SoldUnitQty
                              qty={item.qty}
                              unitsPerBox={Number(item.unitsPerBox)}
                              onQtyChange={(qty) => updateItem(item.key, { qty })}
                              inputClassName="h-11 w-full min-w-[36px] rounded border border-surface-border bg-white px-1.5 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500"
                            />
                          ) : item.unitLabel ? (
                            <UnitLineQty
                              item={item}
                              onChange={(qty) => updateItem(item.key, { qty })}
                            />
                          ) : (
                            <DecimalInput
                              aria-label="Qty"
                              aria-describedby={byPiece(item) ? `${item.key}-pcs` : undefined}
                              disabled={orderLines && isNsfLine(item)}
                              decimals={item.sellBy === "unit" ? 0 : 3}
                              min={0}
                              value={item.qty}
                              onChange={(v) => updateItem(item.key, { qty: v ?? 0 })}
                              className="h-9 rounded border border-surface-border bg-white px-2 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500"
                            />
                          )}
                          {byPiece(item) && (
                            <span
                              id={`${item.key}-pcs`}
                              className="text-right text-xs text-navy/70"
                            >
                              {unitWords().base.short.other}
                            </span>
                          )}
                          {!item.unitLabel && <EditStockNote aids={aids} itemKey={item.key} />}
                        </MobileField>
                        <MobileField
                          label="Unit price"
                          title={moved.mark(item.key)?.title}
                          className={cn(
                            "col-span-2 md:col-span-1",
                            moved.mark(item.key)?.className,
                          )}
                          onFocus={() =>
                            item.startOnDefaultUnit &&
                            updateItem(item.key, { startOnDefaultUnit: false })
                          }
                        >
                          <MoneyInput
                            aria-label="Unit price"
                            aria-describedby={
                              byPiece(item) && item.unitPrice > 0 ? `${item.key}-each` : undefined
                            }
                            disabled={
                              (orderLines && isNsfLine(item)) || (short && priceFixed(item))
                            }
                            min={0}
                            value={item.unitPrice}
                            onChange={(v) => fam.typed(item.key, v ?? 0)}
                            className="h-9 rounded border border-surface-border bg-white px-2 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500"
                          />
                          {byPiece(item) && item.unitPrice > 0 && (
                            <p
                              id={`${item.key}-each`}
                              className="text-right text-[11px] text-navy/70"
                            >
                              ${perUnitPrice(item.unitPrice, item.unitsPerBox)?.toFixed(2)}/
                              {unitWords().base.short.one}
                            </p>
                          )}
                          <OldBoxNote
                            line={invoice.items?.find((x) => x.id === item.id && !item.unitLabel)}
                          />
                          <FreeLineNote item={item} waiting={!!item.startOnDefaultUnit} />
                          {/* Price history and cost are per piece or box, so they would mislead on a unit price. */}
                          {!item.unitLabel && (
                            <EditPriceAids
                              aids={aids}
                              item={item}
                              customer={aidsCustomer}
                              invoiceId={id}
                              onPatch={(key, patch) => {
                                fam.used(key, patch.unitPrice);
                                updateItem(key, patch);
                              }}
                            />
                          )}
                          {/* W-2854: an optional reason, only beside a staff price or a saved one. */}
                          {!short && offersReason(item) && (
                            <PriceReason
                              key={item.key}
                              value={item.overrideReason}
                              productName={item.description}
                              onChange={(v) => updateItem(item.key, { overrideReason: v })}
                            />
                          )}
                        </MobileField>
                        {!short && (
                          <MobileField label="Disc. $" className="col-span-2 md:col-span-1">
                            <MoneyInput
                              aria-label="Disc. $"
                              // W-3164: a stored order line's discount is changed by whoever may change its price
                              disabled={
                                orderLines &&
                                !(
                                  item.keepsDiscount &&
                                  priceEditAllowed &&
                                  (saleEdit || mirrorEdit)
                                )
                              }
                              min={0}
                              value={item.discount}
                              onChange={(v) => updateItem(item.key, { discount: v ?? 0 })}
                              className="h-9 rounded border border-surface-border bg-white px-2 md:px-1.5 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500"
                            />
                            <DiscountUsed
                              discount={item.discount === item.fullDiscount ? due[at]!.discount : 0}
                              worth={lineTotal({ ...item, discount: 0 })}
                              over={overDiscounted(item)}
                            />
                          </MobileField>
                        )}
                      </>
                    )}
                    {!short && (
                      <MobileField label="Tax %" className="col-span-2 md:col-span-1">
                        <DecimalInput
                          decimals={TAX_PERCENT_DECIMALS}
                          trimZeros
                          min={0}
                          value={isNsfLine(item) ? 0 : taxFractionToPercent(shownRate(item))}
                          placeholder="8.25"
                          data-tax-key={item.key}
                          // #2656: the NSF fee line is never taxed — locked at 0 (the API refuses > 0).
                          disabled={orderLines || isNsfLine(item)}
                          title={isNsfLine(item) ? "This line is never taxed." : undefined}
                          aria-label={
                            isNsfLine(item) ? "Tax rate (this line is never taxed)" : "Tax %"
                          }
                          // W-1752: the field is a percent; the line keeps the stored fraction. No max: a clamp would
                          // quietly turn 825 into 100%, so a percent over 100 gets a sentence and holds the save.
                          onChange={(v) =>
                            updateItem(item.key, { taxRate: taxPercentToFraction(v ?? 0) })
                          }
                          className="h-9 rounded border border-surface-border bg-white px-2 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500"
                        />
                        {!isNsfLine(item) && <TaxPercentNote fraction={shownRate(item)} />}
                      </MobileField>
                    )}
                    <div
                      data-testid="line-amount"
                      className="hidden text-right text-sm font-medium text-navy md:block md:self-start md:pt-2"
                    >
                      {fmt.format(amounts[at]!)}
                    </div>
                    <button
                      onClick={() => removeItem(item.key)}
                      disabled={orderLines ? isNsfLine(item) : items.length === 1}
                      aria-label="Remove line"
                      className="col-start-4 row-start-1 flex items-center justify-end self-center md:self-start md:mt-1.5 rounded p-1 text-navy/30 transition-colors hover:text-danger disabled:cursor-not-allowed disabled:opacity-30 md:col-start-auto md:row-start-auto md:justify-center"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                    <div className="col-span-4 flex items-center justify-between text-sm md:hidden">
                      <span className="text-[11px] font-medium text-navy/60">Line total</span>
                      <span className="font-medium text-navy">{fmt.format(amounts[at]!)}</span>
                    </div>
                    {!fam.was(item.key) && moved.under(item.key)}
                    {fam.under(item.key)}
                  </div>
                ))}

                {(emptied || emptiedBy === items) && (
                  <EmptyDraftNotice
                    invoice={invoice}
                    onDone={() =>
                      leave.leaveWithoutAsking(() => router.push(`/orders/${invoice.orderId}`))
                    }
                  />
                )}

                {noGoods && (
                  <LastLineNotice
                    invoice={invoice}
                    onDone={() => leave.leaveWithoutAsking(() => router.push(`/invoices/${id}`))}
                  />
                )}

                <AddLineRow onAdd={addItem} withCharge={saleEdit && priceEditAllowed} />
                <EditedTotals
                  place="invoices"
                  lines={editTotalsLines(items, invoice.items ?? [])}
                  stored={invoice.items ?? []}
                />
              </fieldset>
            </div>
          </Card>

          <EditSaveBar
            barRef={saveBarRef}
            totalLabel={fmt.format(total)}
            primaryLabel={
              invoice.status === "DRAFT" || saleEdit ? "Save changes" : "Review changes"
            }
            onPrimary={() => {
              setNotice("");
              setEmptiedBy(null);
              handleSubmit();
            }}
            primaryLoading={updateInvoice.isPending || previewEdit.isPending || !!checking || quiet}
            primaryDisabled={
              updateInvoice.isPending ||
              previewEdit.isPending ||
              !!checking ||
              priceBlocked ||
              termsInvalid ||
              emptied ||
              quiet
            }
            cancelHref={`/invoices/${id}`}
            cancelDisabled={updateInvoice.isPending || previewEdit.isPending || !!checking || quiet}
            notices={
              <>
                {noticeBox}
                {billsPaidOutCredit(invoice) && (
                  <p className="text-xs text-navy/70">{PAID_OUT_GOODS_COPY}</p>
                )}
                {termsInvalid && (
                  <p className="text-xs text-amber-700">Fix the payment terms to save.</p>
                )}
                {stale && (
                  <div
                    role="alert"
                    data-testid="invoice-stale-notice"
                    className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
                  >
                    <p>{INVOICE_STALE_COPY}</p>
                    <Button
                      className="mt-2"
                      variant="secondary"
                      size="sm"
                      onClick={() => void reloadStale()}
                    >
                      Reload
                    </Button>
                  </div>
                )}
                <PriceLayerNotice
                  layer={gateNoticeLayer(pickGate, priceLayer, () => {
                    void customerQuery.refetch();
                    void customerPricesQuery.refetch();
                  })}
                  unconfirmed={priceBlocked || pickGate.readFailed}
                  className="block text-xs text-amber-700"
                />
              </>
            }
          />

          {/* Notes & Terms */}
          <Card title="Notes and terms" inert={held}>
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="mb-1.5 block text-sm font-medium text-navy/80">
                    Reference / PO Number{" "}
                    <span className="text-navy/70 font-normal">(optional)</span>
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. PO-1234"
                    value={referenceNumber}
                    onChange={(e) => setReferenceNumber(e.target.value)}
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
              <div>
                <label className="mb-1.5 block text-sm font-medium text-navy/80">
                  Customer notes
                </label>
                <textarea
                  rows={3}
                  aria-label="Customer notes"
                  placeholder="Add any notes for the customer…"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-medium text-navy/80">
                  Terms &amp; Conditions
                </label>
                <textarea
                  rows={2}
                  placeholder="e.g. Net 30, payment due within 30 days…"
                  value={terms}
                  onChange={(e) => setTerms(e.target.value)}
                  className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                />
              </div>
            </div>
          </Card>
        </div>

        {/* ── Right column (1/4, from xl) ── */}
        <div className="space-y-4 xl:col-span-1">
          {/* Adjustments */}
          {!short && (
            <Card title="Adjustments" inert={held}>
              <div className="space-y-3">
                {(
                  [
                    ["Invoice discount ($)", discount, setDiscount, "The discount"],
                    ["Shipping fee ($)", shippingFee, setShippingFee, "Shipping"],
                  ] as const
                ).map(([label, value, setValue, what]) => (
                  <div key={label}>
                    <label className="mb-1.5 block text-sm font-medium text-navy/80">{label}</label>
                    <input
                      aria-label={label}
                      disabled={mirror && !mirrorEdit}
                      type="number"
                      min={0}
                      step={0.01}
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                      className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                    />
                    {mirror && !mirrorEdit && (
                      <ReadOnlyWhy>
                        {what} can&apos;t be changed {untilMoment}.
                      </ReadOnlyWhy>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )}

          {/* Summary */}
          <div data-testid="invoice-summary-card" className="xl:sticky xl:top-4 xl:self-start">
            <Card title="Invoice summary">
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <dt className="text-navy/70">Subtotal</dt>
                  <dd className="font-medium text-navy">{fmt.format(subtotal)}</dd>
                </div>
                {counted > 0 && (
                  <div className="flex justify-between text-success">
                    <dt>Discount</dt>
                    <dd>-{fmt.format(counted)}</dd>
                  </div>
                )}
                {taxTotal > 0 && (
                  <div className="flex justify-between text-navy/70">
                    <dt>Tax</dt>
                    <dd className="font-medium text-navy">{fmt.format(taxTotal)}</dd>
                  </div>
                )}
                {shipping > 0 && (
                  <div className="flex justify-between text-navy/70">
                    <dt>Shipping</dt>
                    <dd className="font-medium text-navy">{fmt.format(shipping)}</dd>
                  </div>
                )}
                <div className="flex justify-between border-t border-surface-border pt-2">
                  <dt className="font-semibold text-navy">Total</dt>
                  <dd className="text-base font-bold text-navy">{fmt.format(total)}</dd>
                </div>
              </dl>
            </Card>
          </div>
        </div>
      </div>

      <InlineCreateProductModal
        isOpen={createProductOpen}
        onClose={() => {
          setCreateProductOpen(false);
          setCreateProductTargetIdx(null);
        }}
        onCreated={(product) => {
          if (createProductTargetIdx !== null) {
            setItems((prev) =>
              prev.map((item, i) =>
                i === createProductTargetIdx
                  ? {
                      ...item,
                      ...pickedUnitFields(product, undefined, item.qty),
                      description: displayProductName(product),
                      productId: product.id,
                      unitPrice: tierPriceFor(product),
                      offeredPrice: tierPriceFor(product),
                      startedFrom: undefined,
                      ...(item.keepsDiscount ? { discount: 0, keepsDiscount: false } : {}),
                      // W-2680/W-2785: a created product is always a new line: no stored id, only its own pack.
                      id: undefined,
                      unitsPerBox: undefined,
                      locked: undefined,
                      attestedPack: undefined,
                      ...(Number(product.unitsPerBox ?? 0) > 1
                        ? {
                            unitsPerBox: Number(product.unitsPerBox),
                            qty: oneBox(Number(product.unitsPerBox)),
                          }
                        : {}),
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
      {rw.dialog}
      {leave.dialog}
      {mayRefund && !limited && invoice?.customerId && (
        <AdvanceIds key={invoice.customerId} customerId={invoice.customerId} into={advanceIds} />
      )}
    </div>
  );
}
