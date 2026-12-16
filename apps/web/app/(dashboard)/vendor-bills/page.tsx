"use client";

import { API_ERROR_CODES, PREF } from "@routeflow/types";
import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Plus,
  Eye,
  Calendar,
  X,
  AlertCircle,
  Loader2,
  FileText,
  Trash2,
  Filter,
  Sparkles,
  ChevronUp,
  ChevronDown,
  ChevronsUpDown,
  ArrowUp,
  ArrowDown,
  Paperclip,
  Upload,
  ExternalLink,
  CheckSquare,
  PackageCheck,
  CheckCircle2,
} from "lucide-react";
import { Button, cn, Modal, useToast, EmptyState, Badge, Select } from "@routeflow/ui/web";
import { RecordCard, RecordCardList } from "@/components/RecordCard";
import { FiltersDisclosure, activeFilterCount } from "@/components/FiltersDisclosure";
import { SelectionBar, SelectionBarSpacer } from "@/components/SelectionBar";
import { usePageTitle } from "@/lib/page-title-context";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import { useUrlSearch } from "@/lib/hooks/useUrlSearch";
import { useUrlPage, useClampPage } from "@/lib/hooks/useUrlPage";
import {
  useVendorBills,
  useCreateVendorBill,
  useBulkDeleteVendorBills,
  getDuplicateVendorBillError,
  type VendorBill,
  type VendorBillStatus,
  type CreateVendorBillItem,
  type DuplicateVendorBillInfo,
} from "@/lib/api/vendor-bills";
import {
  useSuppliers as useInventorySuppliers,
  usePurchaseOrder,
  usePurchaseOrders,
} from "@/lib/api/inventory";
import { pickLineUpdate, scanTarget } from "@/lib/bill-case-prefill";
import { billItemFromRow, prefillBillFromPO } from "@/lib/po-prefill";
import type { POStatus, PurchaseOrder } from "../inventory/_components/purchase-orders-shared";
import { poStatusBadge } from "../inventory/_components/PurchaseOrdersTab";
import { billablePurchaseOrders, PO_STATUS_FILTERS } from "./po-status";
import { getPoBillRefusal, type PoBillRefusal } from "@/lib/po-bill-refusal";
import { ProductCombobox, type ProductOption } from "./_components/ProductCombobox";
import { CaseCostHint, caseCostHintProps } from "./_components/CaseCostHint";
import { poTotal, type PORow } from "./po-ledger-total";
import { HiddenCost } from "@/components/HiddenCost";
import { useProducts } from "@/lib/api/products";
import { displayProductName } from "@/lib/product-display";
import { sellableFlat, sellableOnly } from "@/lib/product-search-groups";
import {
  useExpenses,
  useExpenseCategories,
  useDeleteExpense,
  useUploadExpenseReceipt,
  useDeleteExpenseReceipt,
  useGetExpenseReceiptUrl,
  useExtractExpenseItems,
  useBatchUpdateExpenseStatus,
  type Expense,
  type ExpenseStatus,
} from "@/lib/api/finance";
import { usePreferences, useSavePreferences } from "@/lib/api/users";
import { BarcodeScannerButton } from "@/components/BarcodeScannerButton";
import { InlineCreateProductModal } from "@/components/InlineCreateProductModal";
import { ScanInvoiceModal } from "@/components/ScanInvoiceModal";
import { SupplierSelect } from "@/components/SupplierSelect";
import Link from "next/link";
import { fmt, fmtCalendarDate, fmtDate, todayIso } from "@/lib/formatting";
import {
  tenantTodayIso,
  useResyncOnZone,
  useTenantTimeZone,
  useTenantToday,
} from "@/lib/tenant-timezone";
import { calendarDateFromIso } from "@/lib/calendar-date";
import { daysPastDue } from "@/lib/days-past-due";
import { apiClient } from "@/lib/api-client";
import {
  SELECTABLE_PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
  paymentMethodLabel,
} from "@/lib/payment-methods";
import { DEFAULT_PACK_LABEL, addDays, billLineUnit, roundMoney } from "@routeflow/pricing";

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Both judge the due day on the business's day (`today`); unknown yet (zone loading) claims nothing.
function isOverdue(bill: VendorBill, today: string | undefined) {
  return (
    !!today &&
    bill.status !== "PAID" &&
    bill.status !== "VOID" &&
    daysPastDue(today, bill.dueDate) > 0
  );
}

/** Remaining balance on a bill — arithmetic, never status (PARTIAL is overloaded). */
function billBalance(bill: VendorBill) {
  return Math.max(0, Number(bill.totalOwed ?? 0) - Number(bill.totalPaid ?? 0));
}

function dueThisWeek(bill: VendorBill, today: string | undefined) {
  if (!today || bill.status === "PAID" || bill.status === "VOID") return false;
  const due = calendarDateFromIso(bill.dueDate);
  return !!due && due >= today && due <= addDays(today, 7);
}

// ─── Stat tile (Ledger idiom: overline · value · hint) ──────────────────────────

function StatTile({
  label,
  value,
  hint,
  money,
  ring,
}: {
  label: string;
  value: string;
  hint?: string;
  money?: boolean;
  ring?: "warning" | "danger";
}) {
  return (
    <div
      className={cn(
        "rounded-lg border border-surface-border bg-white p-3 shadow-card md:p-4",
        ring === "warning" && "border-warning",
        ring === "danger" && "border-danger",
      )}
    >
      <span className="eyebrow-label block">{label}</span>
      <span
        className={cn(
          "mt-0.5 block text-xl text-navy md:mt-1.5 md:text-2xl",
          money ? "money" : "font-semibold tracking-[-0.02em]",
          ring === "warning" && "text-[#B45309]",
          ring === "danger" && "text-danger",
        )}
      >
        {value}
      </span>
      {hint && (
        <span className="mt-1 block text-xs text-navy/70 line-clamp-2 md:line-clamp-none">
          {hint}
        </span>
      )}
    </div>
  );
}

/** One KPI tile's cell: about 46% wide below md so two tiles and the edge of the third show. */
const KPI_CELL =
  "flex w-[46%] shrink-0 snap-start flex-col md:order-none md:w-auto md:shrink [&>*]:flex-1";

// ─── Status filter options ─────────────────────────────────────────────────────

// Typed against the shared `VendorBillStatus` (same import the suppliers detail page uses for
// its STATUS_LABELS/STATUS_VARIANTS records), so a status added to the schema-pinned union can
// no longer go missing from this filter unnoticed — which is exactly how `OVERDUE` was absent
// while the table below renders an "Overdue" badge for it.
const STATUS_OPTIONS: Array<{ value: "" | VendorBillStatus; label: string }> = [
  { value: "", label: "All statuses" },
  { value: "DRAFT", label: "Draft" },
  { value: "RECEIVED", label: "Received" },
  { value: "PARTIAL", label: "Partial" },
  { value: "PAID", label: "Paid" },
  { value: "OVERDUE", label: "Overdue" },
  { value: "VOID", label: "Void" },
];

// ─── Bill terms (client-side Due Date math — bills have no server-side
// terms→dueDate machinery) — same values as invoices/new/page.tsx TERMS_OPTIONS
// and suppliers/page.tsx's defaultTerms select ────────────────────────────────

const BILL_TERMS_OPTIONS = [
  { value: "", label: "Select terms…" },
  { value: "Due on Receipt", label: "Due on Receipt" },
  { value: "Net 15", label: "Net 15" },
  { value: "Net 30", label: "Net 30" },
  { value: "Net 45", label: "Net 45" },
  { value: "Net 60", label: "Net 60" },
];

function getDaysForBillTerms(terms: string): number | null {
  switch (terms) {
    case "Due on Receipt":
      return 0;
    case "Net 15":
      return 15;
    case "Net 30":
      return 30;
    case "Net 45":
      return 45;
    case "Net 60":
      return 60;
    default:
      return null;
  }
}

/** Add calendar days to a YYYY-MM-DD date, in UTC end to end — mirrors
 *  invoices/new/page.tsx's addDaysIso (local-getter math loses a day across a
 *  DST boundary). */
function addBillDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ─── Line item row ─────────────────────────────────────────────────────────────

interface LineItemRow {
  /** The operator typed the cost or Pcs/case: a re-pick keeps both. */
  touched?: boolean;
  productId: string;
  description: string;
  unit: string;
  qty: string;
  unitCost: string;
  /** From a purchase order: the line states its own unit (SA-1207 P2b). Cleared when the product changes. */
  packSize?: number;
  unitLabel?: string;
  suspectCost?: boolean;
}

/** A case line counts boxes, so say so (a bare "piece" invites 50 cases for 10 boxes). */
const qtyUnitWord = (row: LineItemRow) => {
  const u = billLineUnit(row);
  return u.boxed && !u.stated ? DEFAULT_PACK_LABEL : row.unit;
};

const emptyLineItem = (): LineItemRow => ({
  productId: "",
  description: "",
  unit: "",
  qty: "1",
  unitCost: "",
});

// ─── Duplicate bill banner ────────────────────────────────────────────────────

/**
 * Shown when `POST /vendor-bills` answers 409 DUPLICATE_VENDOR_BILL. Two shapes,
 * because the recovery differs: a DRAFT match is resumable (finish that bill), an
 * already-received match is not (a second one would double stock). Mirrors the
 * banner in ScanInvoiceModal so both entry points read the same.
 */
function DuplicateBillBanner({
  duplicate,
  disabled,
  onCreateAnyway,
}: {
  duplicate: DuplicateVendorBillInfo;
  disabled?: boolean;
  onCreateAnyway: () => void;
}) {
  const resumable = duplicate.resumable;
  const seenOn = duplicate.receivedDate ?? duplicate.billDate;
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-lg border p-2.5",
        resumable ? "border-amber-200 bg-amber-50" : "border-danger/30 bg-danger-bg",
      )}
      data-testid="duplicate-banner"
    >
      <AlertCircle
        className={cn("mt-0.5 h-4 w-4 shrink-0", resumable ? "text-amber-600" : "text-danger")}
      />
      <div className="min-w-0 flex-1">
        <p className={cn("text-xs", resumable ? "text-amber-800" : "text-danger")}>
          {resumable ? (
            <>
              <span className="font-semibold">
                A draft bill for this invoice already exists — {duplicate.billNumber},{" "}
                {fmt(duplicate.totalOwed)}.
              </span>{" "}
              Finish that one instead of creating a second bill.
            </>
          ) : (
            <>
              <span className="font-semibold">
                Already recorded as {duplicate.billNumber}
                {seenOn ? ` on ${fmtCalendarDate(seenOn)}` : ""}.
              </span>{" "}
              Creating it again would double stock and the amount owed.
            </>
          )}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <a
            href={`/vendor-bills/${duplicate.billId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 rounded-lg border border-surface-border bg-white px-2.5 py-1 text-xs font-medium text-navy transition-colors hover:border-brand-300 hover:text-brand-600"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            View existing bill
          </a>
          <button
            type="button"
            onClick={onCreateAnyway}
            disabled={disabled}
            className="rounded-lg border border-surface-border bg-white px-2.5 py-1 text-xs font-medium text-navy transition-colors hover:border-brand-300 hover:text-brand-600 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Create anyway
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Create Bill Modal ────────────────────────────────────────────────────────

function CreateBillModal({
  isOpen,
  onClose,
  fromPo = null,
}: {
  isOpen: boolean;
  onClose: () => void;
  /** SA-1207 P2b: fill the bill from this purchase order (a "From PO" chip, quantities editable). */
  fromPo?: PurchaseOrder | null;
}) {
  const { toast } = useToast();
  const createBill = useCreateVendorBill();
  const { data: prefs } = usePreferences();
  const savePrefs = useSavePreferences();

  const { data: suppliersData } = useInventorySuppliers();
  // `/inventory/suppliers` selects every Supplier column (no explicit `select`),
  // so `defaultTerms` is already on the wire — widen the local type rather than
  // touching the shared inventory.ts hook (outside this package's file set).
  const suppliers: Array<{ id: string; name: string; defaultTerms?: string }> = suppliersData ?? [];

  const [supplierId, setSupplierId] = React.useState("");
  const [billDate, setBillDate] = React.useState(todayIso());
  const [dueDate, setDueDate] = React.useState("");
  const [termsLabel, setTermsLabel] = React.useState("");
  // Set when the operator types straight into the Due Date field: their exact
  // date then wins over the terms-driven recompute (mirrors invoices/new).
  const dueDateEditedRef = React.useRef(false);
  // Guards the supplier-default prefill to once per supplier selection, so
  // re-picking the same supplier doesn't clobber a term the operator changed.
  const seededSupplierRef = React.useRef<string | null>(null);
  const [notes, setNotes] = React.useState("");
  const [lineItems, setLineItems] = React.useState<LineItemRow[]>([emptyLineItem()]);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  // The bill the server matched this one against (409). Cleared on every submit so
  // an edited form is judged fresh.
  const [duplicate, setDuplicate] = React.useState<DuplicateVendorBillInfo | null>(null);
  const [createProductOpen, setCreateProductOpen] = React.useState(false);
  // W-758: an open product popup takes the dialog's first Escape (closes the popup, never the bill form)
  const productPopupEscRef = React.useRef<(() => boolean) | null>(null);
  const [createProductForIndex, setCreateProductForIndex] = React.useState<number>(-1);
  const [createProductSearch, setCreateProductSearch] = React.useState("");
  const [scanInput, setScanInput] = React.useState("");
  const scanInputRef = React.useRef<HTMLInputElement>(null);
  const lineItemsRef = React.useRef(lineItems);
  React.useEffect(() => {
    lineItemsRef.current = lineItems;
  }, [lineItems]);

  const handleBillScan = React.useCallback(
    async (code: string) => {
      if (!code.trim()) return;
      let product: ProductOption | null = null;
      // 1. barcode endpoint
      try {
        const res = await apiClient.get(`/products/barcode/${encodeURIComponent(code.trim())}`);
        if (res.data?.id) product = res.data as ProductOption;
      } catch {
        /* not found */
      }
      // 2. search by SKU
      if (!product) {
        try {
          const res = await apiClient.get("/products", {
            params: { search: code.trim(), limit: 5, isActive: true },
          });
          const results: ProductOption[] = sellableOnly<ProductOption>(res.data?.data ?? []);
          product = results.find((p) => p.sku === code.trim()) ?? results[0] ?? null;
        } catch {
          /* ignore */
        }
      }
      if (!product) {
        toast({ title: `Item not found: ${code.trim()}`, variant: "error" });
        setScanInput("");
        scheduleScannerRefocus(scanInputRef, 50);
        return;
      }
      const { existing, fresh } = scanTarget(product, lineItemsRef.current);
      if (existing >= 0) {
        setLineItems((prev) =>
          prev.map((li, i) =>
            i === existing ? { ...li, qty: String(parseFloat(li.qty || "1") + 1) } : li,
          ),
        );
      } else {
        const newItem: LineItemRow = { productId: product.id, description: product.name, ...fresh };
        setLineItems((prev) => {
          // Replace a single empty item if present
          if (prev.length === 1 && !prev[0].productId && !prev[0].description) return [newItem];
          return [...prev, newItem];
        });
      }
      setScanInput("");
      scheduleScannerRefocus(scanInputRef, 50);
    },
    [toast],
  );

  const { data: posData } = usePurchaseOrders(supplierId ? { supplierId } : undefined);
  // W-1477 S2b: a closed or cancelled PO can't be billed (the server refuses it), so the picker leaves it out.
  const purchaseOrders: Array<{ id: string; poNumber: string; status?: string }> =
    billablePurchaseOrders((posData as any)?.data ?? []);
  const [purchaseOrderId, setPurchaseOrderId] = React.useState("");
  const [poRefusal, setPoRefusal] = React.useState<PoBillRefusal | null>(null);

  React.useEffect(() => {
    if (isOpen) {
      setSupplierId("");
      setPurchaseOrderId("");
      setBillDate(todayIso());
      setDueDate("");
      setTermsLabel("");
      dueDateEditedRef.current = false;
      seededSupplierRef.current = null;
      setNotes("");
      setLineItems([emptyLineItem()]);
      setErrors({});
      setDuplicate(null);
      setPoRefusal(null);
      if (prefs?.[PREF.billLastSupplierId]) setSupplierId(prefs[PREF.billLastSupplierId]);
    }
  }, [isOpen]);

  // A purchase order the bill was opened from stays linked while its own supplier is selected.
  React.useEffect(() => {
    setPurchaseOrderId(fromPo && supplierId === fromPo.supplier?.id ? fromPo.id : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supplierId]);

  // SA-1207 P2b: fill from the PO once per open, in the PO own units. Lines it could not fill are
  // listed for hand entry (never guessed), and nothing here claims the bill equals the PO.
  const [byHand, setByHand] = React.useState<string[]>([]);
  React.useEffect(() => {
    if (!isOpen || !fromPo) return;
    const fill = prefillBillFromPO(fromPo);
    setSupplierId(fill.supplierId);
    setPurchaseOrderId(fill.poId);
    setLineItems(fill.rows.length > 0 ? fill.rows : [emptyLineItem()]);
    setByHand(fill.byHand);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, fromPo?.id]);
  React.useEffect(() => {
    if (isOpen && !fromPo) setByHand([]);
  }, [isOpen, fromPo]);

  // The refusal describes the lines as sent — once the operator edits them or re-points the PO it is stale.
  React.useEffect(() => {
    setPoRefusal(null);
  }, [purchaseOrderId, lineItems]);

  // Prefill Terms (and the Due Date it drives) from the selected supplier's
  // defaultTerms — once per supplier pick, and never over a term the operator
  // already chose or a hand-typed due date.
  React.useEffect(() => {
    if (!supplierId || seededSupplierRef.current === supplierId) return;
    seededSupplierRef.current = supplierId;
    const supplierDefault = suppliers.find((s) => s.id === supplierId)?.defaultTerms;
    if (!supplierDefault || termsLabel || dueDateEditedRef.current) return;
    const days = getDaysForBillTerms(supplierDefault);
    if (days === null) return;
    setTermsLabel(supplierDefault);
    setDueDate(addBillDaysIso(billDate, days));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supplierId, suppliers]);

  function handleTermsLabelChange(t: string) {
    setTermsLabel(t);
    const days = getDaysForBillTerms(t);
    if (days !== null) {
      dueDateEditedRef.current = false;
      setDueDate(addBillDaysIso(billDate, days));
    }
  }

  function handleBillDateChange(d: string) {
    setBillDate(d);
    if (dueDateEditedRef.current) return;
    const days = getDaysForBillTerms(termsLabel);
    if (days !== null && d) setDueDate(addBillDaysIso(d, days));
  }

  function updateLineItem(i: number, updates: Partial<LineItemRow>) {
    setLineItems((prev) =>
      prev.map((row, idx) => {
        if (idx !== i) return row;
        // A different product is a different unit: the PO line pack and label go with the old one.
        const swapped = updates.productId !== undefined && updates.productId !== row.productId;
        return {
          ...row,
          ...(swapped && row.unitLabel ? { packSize: undefined, unitLabel: undefined } : {}),
          ...updates,
        };
      }),
    );
  }
  function addLineItem() {
    setLineItems((prev) => [...prev, emptyLineItem()]);
  }
  function removeLineItem(i: number) {
    setLineItems((prev) => prev.filter((_, idx) => idx !== i));
  }

  const lineTotal = roundMoney(
    lineItems.reduce(
      (sum, row) => sum + (parseFloat(row.qty) || 0) * (parseFloat(row.unitCost) || 0),
      0,
    ),
  );

  function validate() {
    const errs: Record<string, string> = {};
    if (!supplierId) errs.supplierId = "Select a supplier.";
    if (!billDate) errs.billDate = "Bill date is required.";
    if (!dueDate) errs.dueDate = "Due date is required.";
    if (lineItems.length === 0) errs.items = "Add at least one line item.";
    lineItems.forEach((row, i) => {
      if (!row.description.trim()) errs[`desc_${i}`] = "Description is required.";
      if (!row.qty || parseFloat(row.qty) <= 0)
        errs[`qty_${i}`] = "Quantity must be greater than 0.";
      // B469: cost may be NEGATIVE (a discount/deposit line, mirroring mobile
      // scan-to-bill since #791) — only require that a number was entered.
      // The server enforces the real invariant (the bill must not NET
      // negative) via MONEY_INVARIANT on save.
      if (row.unitCost === "" || Number.isNaN(parseFloat(row.unitCost))) {
        errs[`cost_${i}`] = "Cost is required.";
      }
    });
    return errs;
  }

  function postBill(allowDuplicate: boolean) {
    const items: CreateVendorBillItem[] = lineItems.map(billItemFromRow);
    createBill.mutate(
      {
        supplierId,
        purchaseOrderId: purchaseOrderId || undefined,
        billDate,
        dueDate,
        termsLabel: termsLabel || undefined,
        items,
        notes: notes.trim() || undefined,
        ...(allowDuplicate ? { allowDuplicate: true } : {}),
      },
      {
        onSuccess: () => {
          savePrefs.mutate({ [PREF.billLastSupplierId]: supplierId });
          toast({ title: "Supplier bill created", variant: "success" });
          onClose();
        },
        onError: (err: unknown) => {
          // A match against an existing bill is recoverable in the form (open that
          // bill, or override) — everything else is the server's own explanation.
          const dup = getDuplicateVendorBillError(err);
          if (dup) {
            setDuplicate(dup.duplicate);
            return;
          }
          // Over-billing a linked PO is a refusal to fix in the form, not a passing toast.
          const refusal = getPoBillRefusal(err);
          if (refusal) {
            setPoRefusal(refusal);
            return;
          }
          const data = (
            err as { response?: { data?: { code?: string; message?: string | string[] } } }
          )?.response?.data;
          // B469: a negative-cost (discount/deposit) line is allowed, but the
          // bill as a whole still can't net negative — surface that specific
          // server refusal in plain language instead of its raw message.
          if (data?.code === "MONEY_INVARIANT") {
            toast({
              title: "Failed to create supplier bill",
              description:
                "These lines net to a negative amount — if this is a credit memo, record it as a supplier credit.",
              variant: "error",
            });
            return;
          }
          const raw = data?.message;
          toast({
            title: "Failed to create supplier bill",
            description: (Array.isArray(raw) ? raw.join(" ") : raw) || "Please try again.",
            variant: "error",
          });
        },
      },
    );
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const errs = validate();
    if (Object.keys(errs).length > 0) {
      setErrors(errs);
      return;
    }
    setErrors({});
    setDuplicate(null);
    postBill(false);
  }

  return (
    <>
      <Modal
        scroll={false} // B1444: CLIP
        open={isOpen}
        onClose={onClose}
        onEscapeKeyDown={(e) => {
          if (productPopupEscRef.current?.()) e.preventDefault();
        }}
        title="New supplier bill"
        description="Record a supplier bill for inventory received."
        footer={
          <>
            <Button variant="secondary" onClick={onClose} disabled={createBill.isPending}>
              Cancel
            </Button>
            <Button type="submit" form="create-bill-form" loading={createBill.isPending}>
              Create bill
            </Button>
          </>
        }
      >
        <form id="create-bill-form" onSubmit={handleSubmit} noValidate className="space-y-4">
          {fromPo && purchaseOrderId === fromPo.id && (
            <div className="space-y-1 text-sm text-navy/80">
              <span className="inline-flex rounded-full border border-brand-300 bg-brand-50 px-2.5 py-0.5 text-xs font-medium text-brand-600">
                From PO {fromPo.poNumber}
              </span>
              <p className="text-xs text-navy/70">
                Quantities are what arrived, or what was ordered. Check them against the supplier
                invoice.
              </p>
              {byHand.length > 0 && (
                <div
                  role="status"
                  className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
                >
                  Enter this line by hand:
                  <ul className="list-disc pl-5">
                    {byHand.map((name, k) => (
                      <li key={k}>{name}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
          {duplicate && (
            <DuplicateBillBanner
              duplicate={duplicate}
              disabled={createBill.isPending}
              onCreateAnyway={() => postBill(true)}
            />
          )}
          {poRefusal && (
            <div
              role="alert"
              className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2.5 text-sm text-navy"
            >
              <p className="font-medium text-danger">
                This bill is more than {poRefusal.poNumber} authorised
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-navy/80">
                {poRefusal.lines.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
              <p className="mt-1.5 text-navy/70">{poRefusal.advice}</p>
            </div>
          )}
          {/* ── Barcode scan strip ── */}
          <div className="flex items-center gap-2 rounded-lg border border-dashed border-brand-300 bg-brand-50 px-3 py-2">
            <span className="text-xs font-medium text-brand-600 shrink-0">Scan item:</span>
            <input
              ref={scanInputRef}
              type="text"
              placeholder="Scan barcode or enter SKU then Enter…"
              value={scanInput}
              onChange={(e) => setScanInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  handleBillScan(scanInput);
                }
              }}
              className="flex-1 bg-transparent text-sm text-navy placeholder:text-navy/30 outline-none"
            />
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy/80">Supplier</label>
            <SupplierSelect
              value={supplierId}
              onChange={setSupplierId}
              disabled={!!fromPo}
              suppliers={suppliers}
              placeholder="Select supplier…"
              className={cn("h-10", errors.supplierId ? "border-danger" : undefined)}
            />
            {errors.supplierId && <p className="mt-1 text-xs text-danger">{errors.supplierId}</p>}
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy/80">
              PO # <span className="text-navy/70 font-normal">(optional)</span>
            </label>
            <select
              value={purchaseOrderId}
              onChange={(e) => setPurchaseOrderId(e.target.value)}
              disabled={!supplierId || !!fromPo}
              className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-50"
            >
              <option value="">No linked PO</option>
              {(fromPo && !purchaseOrders.some((p) => p.id === fromPo.id)
                ? [fromPo, ...purchaseOrders]
                : purchaseOrders
              ).map((po) => (
                <option key={po.id} value={po.id}>
                  {po.poNumber}
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1.5 block text-sm font-medium text-navy/80">Bill date</label>
              <input
                type="date"
                value={billDate}
                onChange={(e) => handleBillDateChange(e.target.value)}
                className={cn(
                  "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
                  errors.billDate ? "border-danger" : "border-surface-border",
                )}
              />
              {errors.billDate && <p className="mt-1 text-xs text-danger">{errors.billDate}</p>}
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-navy/80">Terms</label>
              <select
                value={termsLabel}
                onChange={(e) => handleTermsLabelChange(e.target.value)}
                className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
              >
                {BILL_TERMS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-navy/80">Due date</label>
              <input
                type="date"
                value={dueDate}
                min={billDate || undefined}
                onChange={(e) => {
                  dueDateEditedRef.current = true;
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
          <div>
            <div className="mb-2 flex items-center justify-between">
              <label className="text-sm font-medium text-navy/80">Line items</label>
              <button
                type="button"
                onClick={addLineItem}
                className="flex items-center gap-1 rounded px-2 py-1 text-xs font-medium text-brand-500 hover:bg-brand-50 transition-colors"
              >
                <Plus className="h-3.5 w-3.5" /> Add Item
              </button>
            </div>
            {errors.items && <p className="mb-2 text-xs text-danger">{errors.items}</p>}
            <div className="space-y-3">
              {lineItems.map((row, i) => (
                <div
                  key={i}
                  className="rounded-lg border border-surface-border bg-surface-raised p-3 space-y-2"
                >
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-xs font-medium text-navy/70">Product</span>
                      {row.productId && <span className="text-xs text-brand-500">{row.unit}</span>}
                    </div>
                    <ProductCombobox
                      escapeCloseRef={productPopupEscRef}
                      value={row}
                      onChange={(updates) => updateLineItem(i, updates)}
                      onCreateNew={(search) => {
                        setCreateProductForIndex(i);
                        setCreateProductSearch(search);
                        setCreateProductOpen(true);
                      }}
                    />
                    {errors[`desc_${i}`] && (
                      <p className="mt-1 text-xs text-danger">{errors[`desc_${i}`]}</p>
                    )}
                  </div>
                  <div className="grid grid-cols-[1fr_72px_1fr_32px] gap-2 items-end">
                    <div>
                      <label className="mb-1 block text-xs text-navy/70">
                        Qty {qtyUnitWord(row) ? `(${qtyUnitWord(row)})` : ""}
                      </label>
                      <input
                        type="number"
                        placeholder="1"
                        min="0.001"
                        step="0.001"
                        value={row.qty}
                        onChange={(e) => updateLineItem(i, { qty: e.target.value })}
                        className={cn(
                          "h-9 w-full rounded border bg-white px-2.5 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
                          errors[`qty_${i}`] ? "border-danger" : "border-surface-border",
                        )}
                      />
                    </div>
                    <div>
                      <label htmlFor={`vb-pack-${i}`} className="mb-1 block text-xs text-navy/70">
                        Pcs/case
                      </label>
                      <input
                        id={`vb-pack-${i}`}
                        type="number"
                        min="1"
                        step="1"
                        placeholder="—"
                        title="Units per case. Leave blank when the line is priced per unit."
                        value={row.packSize ?? ""}
                        disabled={Boolean(row.unitLabel)}
                        onChange={(e) =>
                          updateLineItem(i, {
                            touched: true,
                            packSize:
                              Number(e.target.value) >= 1
                                ? Math.trunc(Number(e.target.value))
                                : undefined,
                          })
                        }
                        className="h-9 w-full rounded border border-surface-border bg-white px-2 text-right text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                      />
                    </div>
                    <div>
                      <label htmlFor={`vb-cost-${i}`} className="mb-1 block text-xs text-navy/70">
                        {billLineUnit(row).stated
                          ? "Price ($)"
                          : billLineUnit(row).boxed
                            ? "Case Cost ($)"
                            : "Unit Cost ($)"}
                      </label>
                      <input
                        id={`vb-cost-${i}`}
                        type="number"
                        placeholder="0.00"
                        // B469: no `min` — a negative cost is a legitimate discount/deposit
                        // line (mirrors mobile scan-to-bill since #791); the server-side
                        // MONEY_INVARIANT check catches a bill that nets negative overall.
                        step="0.0001"
                        value={row.unitCost}
                        {...caseCostHintProps(row, i)}
                        onChange={(e) =>
                          updateLineItem(i, { unitCost: e.target.value, touched: true })
                        }
                        className={cn(
                          "h-9 w-full rounded border bg-white px-2.5 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
                          errors[`cost_${i}`] ? "border-danger" : "border-surface-border",
                        )}
                      />
                      <CaseCostHint row={row} i={i} />
                    </div>
                    <button
                      type="button"
                      onClick={() => removeLineItem(i)}
                      disabled={lineItems.length === 1}
                      className="h-9 rounded p-1 text-navy/30 hover:text-danger transition-colors disabled:opacity-20"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                  {parseFloat(row.qty) > 0 &&
                    row.unitCost !== "" &&
                    !Number.isNaN(parseFloat(row.unitCost)) && (
                      <div className="text-right text-xs text-navy/70">
                        Subtotal:{" "}
                        {fmt(
                          roundMoney((parseFloat(row.qty) || 0) * (parseFloat(row.unitCost) || 0)),
                        )}
                      </div>
                    )}
                </div>
              ))}
            </div>
            {lineItems.length > 0 && (
              <div className="mt-3 flex justify-end">
                <span className="text-sm font-semibold text-navy">Total: {fmt(lineTotal)}</span>
              </div>
            )}
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy/80">
              Notes <span className="text-navy/70 font-normal">(optional)</span>
            </label>
            <textarea
              rows={3}
              placeholder="Internal notes about this purchase…"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
          </div>
        </form>
      </Modal>
      <InlineCreateProductModal
        isOpen={createProductOpen}
        onClose={() => setCreateProductOpen(false)}
        initialName={createProductSearch}
        onCreated={(product) => {
          if (createProductForIndex >= 0) {
            updateLineItem(
              createProductForIndex,
              pickLineUpdate(product, lineItemsRef.current[createProductForIndex] ?? {}),
            );
          }
          setCreateProductOpen(false);
        }}
      />
    </>
  );
}

// ─── Inventory Purchases Tab ──────────────────────────────────────────────────

function InventoryPurchasesTab() {
  const router = useRouter();
  const [statusFilter, setStatusFilter] = React.useState("");
  const [search, setSearch, debouncedSearch] = useUrlSearch();
  const [dateFrom, setDateFrom] = React.useState("");
  const [dateTo, setDateTo] = React.useState("");
  const [needsMappingOnly, setNeedsMappingOnly] = React.useState(false);
  const [page, setPage] = useUrlPage("page", debouncedSearch);
  const [sortCol, setSortCol] = React.useState("billDate");
  const [sortDir, setSortDir] = React.useState<"asc" | "desc">("desc");
  const [isCreateOpen, setIsCreateOpen] = React.useState(false);
  // SA-1207 P2b: /vendor-bills?fromPo=<id> opens the bill form filled from that purchase order.
  const searchParams = useSearchParams();
  const fromPoId = searchParams.get("fromPo");
  // W-2214 B: ?supplier=<id> shows one supplier's bills. A push, so Back restores the previous filter.
  const supplierId = searchParams.get("supplier") ?? "";
  const pathname = usePathname();
  const { data: supplierList } = useInventorySuppliers();
  const supplierOptions: Array<{ id: string; name: string }> = Array.isArray(supplierList)
    ? supplierList
    : [];
  const setSupplier = (id: string) => {
    const params = new URLSearchParams(window.location.search);
    params.delete("page");
    if (id) params.set("supplier", id);
    else params.delete("supplier");
    const qs = params.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  const { data: fromPoData } = usePurchaseOrder(fromPoId);
  const fromPo = (fromPoId ? fromPoData : null) as PurchaseOrder | null;
  React.useEffect(() => {
    if (!fromPo || fromPo.id !== fromPoId) return;
    // A PO with a live bill opens that bill instead (one bill per PO).
    if (fromPo.vendorBill && fromPo.vendorBill.status !== "VOID") {
      router.replace(`/vendor-bills/${fromPo.vendorBill.id}`);
      return;
    }
    setIsCreateOpen(true);
  }, [fromPo, fromPoId, router]);
  const [scanOpen, setScanOpen] = React.useState(false);
  // Selected bills as id → remaining balance captured at selection time. A Map rather
  // than a Set because the selection survives paging: the mark-paid preview has to cover
  // every selected id, including ones whose row is no longer on the visible page.
  const [selectedBills, setSelectedBills] = React.useState<Map<string, number>>(new Map());
  const [markPaidMethod, setMarkPaidMethod] = React.useState("ACH");
  const zone = useTenantTimeZone(); // SA-943: the paid date is the business's today, not the UTC day
  const [markPaidDate, setMarkPaidDate] = React.useState(() => tenantTodayIso(zone));
  useResyncOnZone(zone, tenantTodayIso, markPaidDate, setMarkPaidDate);
  const bulkDelete = useBulkDeleteVendorBills();
  const qc = useQueryClient();
  const bulkMarkPaid = useMutation<
    {
      paid: number;
      totalAmount: number;
      skipped: { id: string; billNumber?: string; reason: string }[];
    },
    Error,
    { ids: string[]; method: string; paidAt?: string }
  >({
    mutationFn: (body) =>
      apiClient.post("/bookkeeping/bills/bulk-mark-paid", body).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["vendor-bills"] });
    },
  });
  const { toast } = useToast();
  const LIMIT = 20;

  const toggleSort = (col: string) => {
    if (sortCol === col) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortCol(col);
      setSortDir("asc");
    }
  };
  const SortIcon = ({ col }: { col: string }) => {
    if (sortCol !== col)
      return <ChevronsUpDown className="h-3 w-3 ml-0.5 text-current/40 inline" />;
    return sortDir === "asc" ? (
      <ChevronUp className="h-3 w-3 ml-0.5 inline" />
    ) : (
      <ChevronDown className="h-3 w-3 ml-0.5 inline" />
    );
  };

  const toggleSelect = (bill: VendorBill) => {
    setSelectedBills((prev) => {
      const next = new Map(prev);
      if (next.has(bill.id)) next.delete(bill.id);
      else next.set(bill.id, billBalance(bill));
      return next;
    });
  };
  const toggleSelectAll = () => {
    const deselect = allOnPageSelected;
    setSelectedBills((prev) => {
      const next = new Map(prev);
      for (const b of sortedBills as VendorBill[]) {
        if (deselect) next.delete(b.id);
        else next.set(b.id, billBalance(b));
      }
      return next;
    });
  };
  const handleBulkDelete = async () => {
    if (selectedBills.size === 0) return;
    if (
      !confirm(
        `Delete ${selectedBills.size} selected ${selectedBills.size === 1 ? "bill" : "bills"}? Only draft and void bills can be deleted.`,
      )
    )
      return;
    try {
      const result = await bulkDelete.mutateAsync(Array.from(selectedBills.keys()));
      // Word the title from why each bill was skipped: cash payments, PO charges, or status (received/paid).
      const skippedFor = (code: string) => result.skipped.filter((b) => b.code === code).length;
      const skippedForCash = skippedFor(API_ERROR_CODES.BILL_HAS_PAYMENTS);
      const skippedForCharges = skippedFor(API_ERROR_CODES.BILL_HAS_PO_CHARGES);
      const skippedForStatus = result.skipped.length - skippedForCash - skippedForCharges;
      const skipReasons = [
        skippedForCash > 0 ? "has payments" : null,
        skippedForCharges > 0 ? "backs PO charges" : null,
        skippedForStatus > 0 ? "received/paid" : null,
      ]
        .filter(Boolean)
        .join(", ");
      toast({
        title: `${result.deleted} bill(s) deleted${result.skipped.length > 0 ? `, ${result.skipped.length} skipped (${skipReasons})` : ""}`,
        // B288: a bill with cash payments is skipped, not deleted: say how to proceed. W-1483: so is a bill that backs PO charges.
        description:
          [
            skippedForCash > 0
              ? "Some bills have payments. Open each one and move its payments to a supplier credit first."
              : null,
            skippedForCharges > 0
              ? "Some bills back purchase order charges and cannot be deleted. Void the charges, then void the bill; a voided bill is kept for the record."
              : null,
          ]
            .filter(Boolean)
            .join(" ") || undefined,
        variant: result.deleted > 0 ? "success" : "error",
      });
      setSelectedBills(new Map());
    } catch {
      toast({ title: "Failed to delete bills", variant: "error" });
    }
  };

  const handleBulkMarkPaid = async () => {
    if (selectedBills.size === 0) return;
    try {
      const result = await bulkMarkPaid.mutateAsync({
        ids: Array.from(selectedBills.keys()),
        method: markPaidMethod,
        paidAt: markPaidDate || undefined,
      });
      toast({
        title: `${result.paid} bill(s) marked paid — ${fmt(result.totalAmount)}${
          result.skipped.length > 0 ? `, ${result.skipped.length} skipped` : ""
        }`,
        variant: result.paid > 0 ? "success" : "error",
      });
      setSelectedBills(new Map());
    } catch {
      toast({ title: "Failed to mark bills paid", variant: "error" });
    }
  };

  const { data, isLoading, isError } = useVendorBills({
    supplierId: supplierId || undefined,
    status: statusFilter || undefined,
    search: debouncedSearch || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    needsMapping: needsMappingOnly || undefined,
    page,
    limit: LIMIT,
  });

  const bills = data?.data ?? [];
  const meta = data?.meta;
  useClampPage(setPage, page, meta?.totalPages);
  const needsMappingCount = meta?.needsMappingCount ?? 0;

  const { data: allData } = useVendorBills({ supplierId: supplierId || undefined, limit: 999 });
  const all = allData?.data ?? [];
  const supplierName =
    supplierOptions.find((s) => s.id === supplierId)?.name ??
    bills[0]?.supplier?.name ??
    "Supplier";

  const today = useTenantToday();
  const kpis = React.useMemo(() => {
    let outstanding = 0;
    let unpaidCount = 0;
    let dueThisWeekCount = 0;
    let dueThisWeekAmount = 0;
    let spend30d = 0;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 30);
    for (const b of all) {
      const owed = Number((b as any).totalOwed ?? (b as any).total ?? 0);
      const paid = Number((b as any).totalPaid ?? (b as any).amountPaid ?? 0);
      const bal = Math.max(0, owed - paid);
      if ((b as any).status !== "VOID") outstanding += bal;
      if (bal > 0 && (b as any).status !== "VOID") unpaidCount++;
      if (dueThisWeek(b, today)) {
        dueThisWeekCount++;
        dueThisWeekAmount += bal;
      }
      const billDate = (b as any).billDate ?? (b as any).createdAt;
      if (billDate && new Date(billDate) >= cutoff && (b as any).status !== "VOID") {
        spend30d += owed;
      }
    }
    return { outstanding, unpaidCount, dueThisWeekCount, dueThisWeekAmount, spend30d };
  }, [all, today]);

  const totalPages = meta?.totalPages ?? 1;

  const sortedBills = React.useMemo(() => {
    const dir = sortDir === "asc" ? 1 : -1;
    return [...bills].sort((a: any, b: any) => {
      if (sortCol === "supplier")
        return dir * (a.supplier?.name ?? "").localeCompare(b.supplier?.name ?? "");
      if (sortCol === "dueDate") return dir * (a.dueDate ?? "").localeCompare(b.dueDate ?? "");
      if (sortCol === "total")
        return dir * (Number(a.totalOwed ?? a.total ?? 0) - Number(b.totalOwed ?? b.total ?? 0));
      if (sortCol === "status") return dir * (a.status ?? "").localeCompare(b.status ?? "");
      return dir * (a.billDate ?? a.createdAt ?? "").localeCompare(b.billDate ?? b.createdAt ?? "");
    });
  }, [bills, sortCol, sortDir]);

  const allOnPageSelected =
    sortedBills.length > 0 && sortedBills.every((b: VendorBill) => selectedBills.has(b.id));

  // Preview total for bulk mark-paid: computed from totalOwed − totalPaid per selected
  // bill, never from status (VendorBillStatus.PARTIAL is overloaded — short-received
  // and part-paid both write it). Iterates the SELECTION, not the visible page, so it
  // still matches what the request pays after the operator has paged around; rows still
  // on screen use their live balance, off-page ones the balance captured at selection.
  const markPaidPreview = React.useMemo(() => {
    const onPage = new Map(sortedBills.map((b: VendorBill) => [b.id, billBalance(b)] as const));
    let count = 0;
    let total = 0;
    for (const [id, captured] of Array.from(selectedBills.entries())) {
      const bal = onPage.get(id) ?? captured;
      if (bal > 0.001) {
        count++;
        total += bal;
      }
    }
    return { count, total };
  }, [sortedBills, selectedBills]);

  return (
    <div className="space-y-5">
      <div className="hidden rounded-lg border border-blue-100 bg-blue-50 px-4 py-3 text-sm text-blue-700 md:block">
        Inventory purchases are recorded as supplier bills. When a bill is <strong>received</strong>
        , stock is updated and product average costs are recalculated automatically.
      </div>

      {/* Actions row */}
      <div className="flex items-center justify-end gap-2">
        <Button
          variant="secondary"
          className="min-h-[44px] md:min-h-0"
          onClick={() => setScanOpen(true)}
        >
          <Sparkles className="mr-1 h-4 w-4" /> Scan invoice
        </Button>
        <Button
          className="min-h-[44px] md:min-h-0"
          leftIcon={<Plus className="h-4 w-4" />}
          onClick={() => setIsCreateOpen(true)}
        >
          New bill
        </Button>
      </div>

      {/* Bulk action bar */}
      {selectedBills.size > 0 && (
        <SelectionBar
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-brand-300 bg-brand-50 px-4 py-3"
          selectAll={{ checked: allOnPageSelected, onChange: toggleSelectAll }}
        >
          <span className="text-sm font-medium text-navy">
            {selectedBills.size} bill{selectedBills.size !== 1 ? "s" : ""} selected
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setSelectedBills(new Map())}
              className="text-sm text-navy/70 hover:text-navy transition-colors max-md:min-h-[44px]"
            >
              Deselect all
            </button>
            <select
              value={markPaidMethod}
              onChange={(e) => setMarkPaidMethod(e.target.value)}
              title="Payment method"
              className="h-9 rounded max-md:min-h-[44px] border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
            >
              {SELECTABLE_PAYMENT_METHODS.map((m) => (
                <option key={m} value={m}>
                  {PAYMENT_METHOD_LABELS[m]}
                </option>
              ))}
            </select>
            <input
              type="date"
              value={markPaidDate}
              onChange={(e) => setMarkPaidDate(e.target.value)}
              title="Payment date"
              className="h-9 w-32 rounded max-md:min-h-[44px] border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
            <Button
              variant="danger"
              className="max-md:min-h-[44px]"
              leftIcon={<Trash2 className="h-4 w-4" />}
              loading={bulkDelete.isPending}
              onClick={() => void handleBulkDelete()}
            >
              Delete
            </Button>
            <Button
              className="max-md:min-h-[44px]"
              leftIcon={<CheckCircle2 className="h-4 w-4" />}
              loading={bulkMarkPaid.isPending}
              disabled={markPaidPreview.count === 0}
              onClick={() => void handleBulkMarkPaid()}
            >
              Mark {markPaidPreview.count} paid — {fmt(markPaidPreview.total)}
            </Button>
          </div>
        </SelectionBar>
      )}

      {/* KPI row */}
      {/* Below md the tiles are one sideways row (snap), Due This Week among the first two by order
          classes, DOM order unchanged; from md up the grid is as before. */}
      <div
        data-kpi-row
        className="flex snap-x gap-3 overflow-x-auto py-1 scrollbar-hide md:grid md:grid-cols-2 md:overflow-visible md:py-0 lg:grid-cols-4"
      >
        <div data-kpi-cell className={KPI_CELL + " order-1"}>
          <StatTile
            label="Open bills"
            value={fmt(kpis.outstanding)}
            hint={`${kpis.unpaidCount} bill${kpis.unpaidCount === 1 ? "" : "s"} unpaid`}
            money
          />
        </div>
        <div data-kpi-cell className={KPI_CELL + " order-2"}>
          <StatTile
            label="Due This Week"
            value={today ? fmt(kpis.dueThisWeekAmount) : "—"}
            hint={
              today &&
              `${kpis.dueThisWeekCount} bill${kpis.dueThisWeekCount === 1 ? "" : "s"} due in 7 days`
            }
            money
            ring={kpis.dueThisWeekCount > 0 ? "warning" : undefined}
          />
        </div>
        <div data-kpi-cell className={KPI_CELL + " order-3"}>
          <button
            type="button"
            onClick={() => {
              setNeedsMappingOnly((v) => !v);
              setPage(1);
            }}
            disabled={needsMappingCount === 0 && !needsMappingOnly}
            title="Draft bills with no items or unmapped lines — their costs won't reach inventory until items are mapped and the bill is received"
            className={cn(
              "rounded-lg border p-4 text-left shadow-card transition-colors disabled:cursor-default",
              needsMappingOnly
                ? "border-danger bg-danger-bg"
                : needsMappingCount > 0
                  ? "border-danger bg-white hover:bg-danger-bg/40"
                  : "border-surface-border bg-white",
            )}
          >
            <span className="eyebrow-label block">
              Unlinked Items{needsMappingOnly ? " ✕" : ""}
            </span>
            <span
              className={cn(
                "mt-1.5 block text-2xl font-semibold tracking-[-0.02em]",
                needsMappingCount > 0 ? "text-danger" : "text-navy",
              )}
            >
              {needsMappingCount}
            </span>
            <span className="mt-1 block text-xs text-navy/70">bills awaiting item mapping</span>
          </button>
        </div>
        <div data-kpi-cell className={KPI_CELL + " order-4"}>
          <StatTile
            label="Spend, 30d"
            value={fmt(kpis.spend30d)}
            hint="supplier bills in the last 30 days"
            money
          />
        </div>
      </div>

      {/* Filter bar: search is always visible. Below md the status and date filters open from a
          "Filters (n)" button that shares a row with the sort control, one labelled full-width
          field per row; from md up it is the same inline bar (the groups use md:contents). */}
      <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center md:gap-3">
        <input
          type="search"
          placeholder="Search by bill # or supplier…"
          aria-label="Search bills"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          className="h-11 w-full rounded border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/70 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-10 md:w-64"
        />
        <FiltersDisclosure
          layout="contents"
          count={activeFilterCount({ statusFilter, dateFrom, dateTo, supplierId })}
          toolbar={
            !isLoading && !isError && bills.length > 0 ? (
              <div className="flex min-w-0 flex-1 items-center gap-1.5 md:hidden">
                <div className="min-w-0 flex-1">
                  <Select
                    aria-label="Sort bills by"
                    options={[
                      { value: "billDate", label: "Bill date" },
                      { value: "supplier", label: "Supplier" },
                      { value: "dueDate", label: "Due date" },
                      { value: "total", label: "Total" },
                      { value: "status", label: "Status" },
                    ]}
                    value={sortCol}
                    onChange={(e) => {
                      if (e.target.value !== sortCol) toggleSort(e.target.value);
                    }}
                    className="h-11"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => toggleSort(sortCol)}
                  aria-label={sortDir === "asc" ? "Sort descending" : "Sort ascending"}
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-ctl border border-surface-border bg-white text-navy hover:bg-surface-raised"
                >
                  {sortDir === "asc" ? (
                    <ArrowUp className="h-4 w-4" />
                  ) : (
                    <ArrowDown className="h-4 w-4" />
                  )}
                </button>
              </div>
            ) : undefined
          }
        >
          <div className="flex flex-col gap-2 md:contents">
            <div className="flex flex-col gap-1 md:w-52">
              <label
                htmlFor="bills-supplier-filter"
                className="text-xs font-medium text-navy/70 md:sr-only"
              >
                Supplier
              </label>
              <SupplierSelect
                id="bills-supplier-filter"
                value={supplierId}
                onChange={setSupplier}
                suppliers={supplierOptions}
                placeholder="All suppliers"
                hideCreate
                className="h-11 md:h-10"
              />
            </div>
            <div className="flex flex-col gap-1 md:contents">
              <label
                htmlFor="bills-status-filter"
                className="text-xs font-medium text-navy/70 md:sr-only"
              >
                Status
              </label>
              <select
                id="bills-status-filter"
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setPage(1);
                }}
                className="h-11 w-full rounded border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-10 md:w-auto"
              >
                {STATUS_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-2 md:flex-row md:items-center md:gap-1.5">
              <Calendar className="hidden h-4 w-4 text-navy/70 md:block" />
              <div className="flex flex-col gap-1 md:contents">
                <label
                  htmlFor="bills-date-from"
                  className="text-xs font-medium text-navy/70 md:sr-only"
                >
                  From
                </label>
                <input
                  id="bills-date-from"
                  type="date"
                  value={dateFrom}
                  onChange={(e) => {
                    setDateFrom(e.target.value);
                    setPage(1);
                  }}
                  title="Bill date from"
                  className="h-11 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-10 md:w-32"
                />
              </div>
              <span className="hidden text-navy/70 md:inline">–</span>
              <div className="flex flex-col gap-1 md:contents">
                <label
                  htmlFor="bills-date-to"
                  className="text-xs font-medium text-navy/70 md:sr-only"
                >
                  To
                </label>
                <input
                  id="bills-date-to"
                  type="date"
                  value={dateTo}
                  min={dateFrom || undefined}
                  onChange={(e) => {
                    setDateTo(e.target.value);
                    setPage(1);
                  }}
                  title="Bill date to"
                  className="h-11 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-10 md:w-32"
                />
              </div>
              {(dateFrom || dateTo) && (
                <button
                  onClick={() => {
                    setDateFrom("");
                    setDateTo("");
                    setPage(1);
                  }}
                  className="grid min-h-[44px] place-items-center rounded border border-surface-border px-3 text-sm font-medium text-navy transition-colors hover:text-danger md:min-h-0 md:border-0 md:p-1.5 md:text-navy/70"
                  title="Clear dates"
                >
                  <span className="md:hidden">Clear dates</span>
                  <X className="hidden h-3.5 w-3.5 md:block" />
                </button>
              )}
            </div>
          </div>
        </FiltersDisclosure>
      </div>

      {supplierId && (
        <div data-supplier-chip className="flex flex-wrap items-center gap-2 text-sm">
          <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-surface-raised py-1 pl-3 pr-1 text-navy">
            <span className="min-w-0 break-words">
              Supplier: <span className="font-medium">{supplierName}</span>
            </span>
            <button
              type="button"
              onClick={() => setSupplier("")}
              aria-label="Remove supplier filter"
              className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-navy/70 hover:text-danger"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </span>
          <Link href={`/suppliers/${supplierId}`} className="text-brand-600 hover:underline">
            View supplier
          </Link>
        </div>
      )}

      {/* Phone cards below md; the table takes over from md up. Loading, error and empty keep the
          table's own state rows at every width. Same balance rule and selection as the table. */}
      {!isLoading && !isError && bills.length > 0 && (
        <>
          {/* While bills are selected the fixed bar covers the bottom of the screen: pad the list. */}
          <RecordCardList>
            {sortedBills.map((bill: VendorBill) => {
              const overdue = isOverdue(bill, today);
              const balance = billBalance(bill);
              return (
                <RecordCard
                  key={bill.id}
                  href={`/vendor-bills/${bill.id}`}
                  title={bill.billNumber}
                  amountLabel="Balance"
                  amount={fmt(balance)}
                  amountTone={balance > 0 ? "danger" : "default"}
                  subtitle={bill.supplier?.name ?? "—"}
                  badges={
                    <>
                      <Badge status={bill.status} />
                      {bill.status === "DRAFT" &&
                        ((bill.items ?? []).length === 0 ||
                          (bill.items ?? []).some((i) => !i.productId)) && (
                          <span className="inline-flex items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                            needs items
                          </span>
                        )}
                    </>
                  }
                  meta={
                    <span className="flex flex-wrap gap-x-2 gap-y-0.5">
                      <span>{fmtCalendarDate(bill.billDate ?? bill.createdAt)}</span>
                      <span className={cn(overdue && "font-medium text-red-600")}>
                        Due {fmtCalendarDate(bill.dueDate)}
                        {overdue && (
                          <span className="ml-1 text-xs font-semibold text-red-500">Overdue</span>
                        )}
                      </span>
                      <span>Total {fmt(Number(bill.totalOwed ?? 0))}</span>
                      <span>Paid {fmt(Number(bill.totalPaid ?? 0))}</span>
                      {bill.purchaseOrder?.poNumber && (
                        <span>PO {bill.purchaseOrder.poNumber}</span>
                      )}
                    </span>
                  }
                  selected={selectedBills.has(bill.id)}
                  onSelectedChange={() => toggleSelect(bill)}
                />
              );
            })}
          </RecordCardList>
        </>
      )}

      {/* Table */}
      <div
        className={cn(
          "overflow-hidden rounded-lg border border-surface-border",
          !isLoading && !isError && bills.length > 0 && "hidden md:block",
        )}
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-surface-border bg-surface-raised">
              <tr>
                <th className="w-10 px-4 py-3">
                  <input
                    type="checkbox"
                    checked={allOnPageSelected}
                    onChange={toggleSelectAll}
                    className="h-4 w-4 rounded border-surface-border text-brand-500 accent-brand-500"
                  />
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">Bill #</th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                  onClick={() => toggleSort("supplier")}
                >
                  Supplier <SortIcon col="supplier" />
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">PO #</th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                  onClick={() => toggleSort("billDate")}
                >
                  Bill date <SortIcon col="billDate" />
                </th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                  onClick={() => toggleSort("dueDate")}
                >
                  Due date <SortIcon col="dueDate" />
                </th>
                <th
                  className="px-4 py-3 text-right text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                  onClick={() => toggleSort("total")}
                >
                  Total <SortIcon col="total" />
                </th>
                <th className="px-4 py-3 text-right text-xs font-medium text-navy/70">Paid</th>
                <th className="px-4 py-3 text-right text-xs font-medium text-navy/70">Balance</th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                  onClick={() => toggleSort("status")}
                >
                  Status <SortIcon col="status" />
                </th>
                <th className="w-10 px-3 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border bg-white">
              {isLoading ? (
                <tr>
                  <td colSpan={11} className="px-4 py-12 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-navy/70" />
                  </td>
                </tr>
              ) : isError ? (
                <tr>
                  <td colSpan={11} className="px-4 py-12 text-center text-sm text-danger">
                    Failed to load. Please try again.
                  </td>
                </tr>
              ) : bills.length === 0 ? (
                <tr>
                  <td colSpan={11} className="p-0">
                    {search || statusFilter || dateFrom || dateTo || supplierId ? (
                      <EmptyState
                        variant="data"
                        title="No matching bills"
                        description="No bills match your current search and filters."
                        action={
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              setSearch("");
                              setStatusFilter("");
                              setDateFrom("");
                              setDateTo("");
                              if (supplierId) setSupplier("");
                              else setPage(1);
                            }}
                          >
                            Clear filters
                          </Button>
                        }
                      />
                    ) : (
                      <EmptyState
                        variant="data"
                        title="No supplier bills yet"
                        description="Record a supplier bill to track inventory spend."
                        action={
                          <Button size="sm" onClick={() => setIsCreateOpen(true)}>
                            New bill
                          </Button>
                        }
                      />
                    )}
                  </td>
                </tr>
              ) : (
                sortedBills.map((bill: VendorBill) => {
                  const overdue = isOverdue(bill, today);
                  return (
                    <tr
                      key={bill.id}
                      onClick={() => router.push(`/vendor-bills/${bill.id}`)}
                      className={cn(
                        "cursor-pointer transition-colors hover:bg-surface-raised",
                        overdue && "border-l-4 border-l-red-400",
                        selectedBills.has(bill.id) && "bg-brand-50",
                      )}
                    >
                      <td className="w-10 px-4 py-3" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={selectedBills.has(bill.id)}
                          onChange={() => toggleSelect(bill)}
                          className="h-4 w-4 rounded border-surface-border text-brand-500 accent-brand-500"
                        />
                      </td>
                      <td className="px-4 py-3 font-mono text-xs font-semibold text-navy">
                        {bill.billNumber}
                        {bill.status === "DRAFT" &&
                          ((bill.items ?? []).length === 0 ||
                            (bill.items ?? []).some((i) => !i.productId)) && (
                            <span
                              title="No items or unmapped lines — receiving won't update inventory costs"
                              className="ml-2 inline-flex items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800"
                            >
                              needs items
                            </span>
                          )}
                      </td>
                      <td className="px-4 py-3 font-medium text-navy">
                        {bill.supplier?.id ? (
                          <Link
                            href={`/suppliers/${bill.supplier.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className="hover:text-brand-600 hover:underline"
                          >
                            {bill.supplier.name}
                          </Link>
                        ) : (
                          (bill.supplier?.name ?? "—")
                        )}
                      </td>
                      <td className="px-4 py-3 text-navy font-mono text-xs">
                        {(bill as any).purchaseOrder?.poNumber ?? "—"}
                      </td>
                      <td className="px-4 py-3 text-navy">
                        {fmtCalendarDate(bill.billDate ?? bill.createdAt)}
                      </td>
                      <td
                        className={cn(
                          "px-4 py-3",
                          overdue ? "text-red-600 font-medium" : "text-navy",
                        )}
                      >
                        {fmtCalendarDate(bill.dueDate)}
                        {overdue && (
                          <span className="ml-1.5 text-xs font-semibold text-red-500">Overdue</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-medium text-navy">
                        {fmt(Number(bill.totalOwed ?? 0))}
                      </td>
                      <td className="px-4 py-3 text-right text-navy">
                        {fmt(Number(bill.totalPaid ?? 0))}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {(() => {
                          const bal = Math.max(
                            0,
                            Number(bill.totalOwed ?? 0) - Number(bill.totalPaid ?? 0),
                          );
                          return (
                            <span
                              className={cn("font-medium", bal > 0 ? "text-danger" : "text-navy")}
                            >
                              {fmt(bal)}
                            </span>
                          );
                        })()}
                      </td>
                      <td className="px-4 py-3">
                        <Badge status={bill.status} />
                      </td>
                      <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                        <button
                          title="View bill"
                          onClick={() => router.push(`/vendor-bills/${bill.id}`)}
                          className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
                        >
                          <Eye className="h-4 w-4" />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Pagination */}
      {meta && meta.totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-navy/70">
            Showing {(page - 1) * LIMIT + 1}–{Math.min(page * LIMIT, meta.total)} of {meta.total}{" "}
            bills
          </p>
          <div className="flex items-center gap-1">
            <button
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
              className="rounded border border-surface-border bg-white px-3 py-1.5 text-sm font-medium text-navy hover:bg-surface-raised disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              Previous
            </button>
            {Array.from({ length: Math.min(totalPages, 7) }, (_, i) => {
              const p = i + 1;
              return (
                <button
                  key={p}
                  onClick={() => setPage(p)}
                  className={cn(
                    "rounded border px-3 py-1.5 text-sm font-medium transition-colors",
                    p === page
                      ? "border-brand-500 bg-brand-500 text-white"
                      : "border-surface-border bg-white text-navy hover:bg-surface-raised",
                  )}
                >
                  {p}
                </button>
              );
            })}
            <button
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
              className="rounded border border-surface-border bg-white px-3 py-1.5 text-sm font-medium text-navy hover:bg-surface-raised disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              Next
            </button>
          </div>
        </div>
      )}

      {/* Room for the fixed bulk bar below md, after the pagination so Previous / Next stay
          reachable. h-72 covers the bar: select-all row, count, and wrapped controls. */}
      {selectedBills.size > 0 && <SelectionBarSpacer className="h-72" />}

      <CreateBillModal
        isOpen={isCreateOpen}
        fromPo={fromPo}
        onClose={() => {
          setIsCreateOpen(false);
          if (fromPoId) router.replace("/vendor-bills?tab=inventory");
        }}
      />
      <ScanInvoiceModal
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        onCreated={() => {
          setScanOpen(false);
        }}
      />
    </div>
  );
}

// ─── Purchase Orders Tab ──────────────────────────────────────────────────────

function PurchaseOrdersTab() {
  const [statusFilter, setStatusFilter] = React.useState("");
  const { data, isLoading, isError } = usePurchaseOrders(
    statusFilter ? { status: statusFilter } : undefined,
  );
  const orders: PORow[] = (data as any)?.data ?? [];

  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-blue-100 bg-blue-50 px-4 py-3 text-sm text-blue-700">
        Purchase orders track what&apos;s on order with suppliers. Receiving a PO updates stock. It
        does not create the supplier bill: open the PO and choose{" "}
        <strong>Create supplier bill</strong>.
      </div>

      {/* Chip-style status filters */}
      <div className="flex flex-wrap items-center gap-2">
        {PO_STATUS_FILTERS.map((f) => (
          <button
            key={f.value}
            type="button"
            onClick={() => setStatusFilter(f.value)}
            className={cn(
              "rounded-full border px-3 py-1.5 text-sm font-medium transition-colors",
              statusFilter === f.value
                ? "border-brand-500 bg-brand-500 text-white"
                : "border-surface-border bg-white text-navy hover:bg-surface-raised",
            )}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Table */}
      <div className="overflow-x-auto rounded-lg border border-surface-border">
        <table className="w-full text-sm">
          <thead className="border-b border-surface-border bg-surface-raised">
            <tr>
              <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">PO #</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">Supplier</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">Date</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">Status</th>
              <th className="px-4 py-3 text-right text-xs font-medium text-navy/70">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-surface-border bg-white">
            {isLoading ? (
              <tr>
                <td colSpan={5} className="px-4 py-12 text-center">
                  <Loader2 className="mx-auto h-6 w-6 animate-spin text-navy/70" />
                </td>
              </tr>
            ) : isError ? (
              <tr>
                <td colSpan={5} className="px-4 py-12 text-center text-sm text-danger">
                  Failed to load. Please try again.
                </td>
              </tr>
            ) : orders.length === 0 ? (
              <tr>
                <td colSpan={5} className="p-0">
                  <EmptyState
                    variant="data"
                    title="No purchase orders"
                    description={
                      statusFilter
                        ? "No purchase orders match this status."
                        : "Purchase orders you raise with suppliers will appear here."
                    }
                    action={
                      statusFilter ? (
                        <Button variant="secondary" size="sm" onClick={() => setStatusFilter("")}>
                          Clear filter
                        </Button>
                      ) : undefined
                    }
                  />
                </td>
              </tr>
            ) : (
              orders.map((po) => {
                const total = poTotal(po);
                return (
                  <tr key={po.id} className="transition-colors hover:bg-surface-raised">
                    <td className="px-4 py-3 font-mono text-xs font-semibold text-navy">
                      {po.poNumber}
                    </td>
                    <td className="px-4 py-3 font-medium text-navy">{po.supplier?.name ?? "—"}</td>
                    <td className="px-4 py-3 text-navy">
                      {fmtDate(po.createdAt ?? po.expectedDate)}
                    </td>
                    <td className="px-4 py-3">{poStatusBadge(po.status as POStatus)}</td>
                    <td className="px-4 py-3 text-right font-medium text-navy">
                      {total == null ? <HiddenCost /> : fmt(total)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Other Expenses Tab ───────────────────────────────────────────────────────

function OtherExpensesTab() {
  const { toast } = useToast();
  const [page, setPage] = useUrlPage();
  const [categoryId, setCategoryId] = React.useState("");
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  const [confirmDelete, setConfirmDelete] = React.useState<string | null>(null);
  const [uploadingFor, setUploadingFor] = React.useState<string | null>(null);
  const [selectMode, setSelectMode] = React.useState(false);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [detailExpense, setDetailExpense] = React.useState<Expense | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  const { data, isLoading } = useExpenses({
    categoryId: categoryId || undefined,
    from: from || undefined,
    to: to || undefined,
    page,
    limit: 25,
  });
  const { data: categories } = useExpenseCategories();
  const deleteExpense = useDeleteExpense();
  const uploadReceipt = useUploadExpenseReceipt();
  const deleteReceipt = useDeleteExpenseReceipt();
  const getReceiptUrl = useGetExpenseReceiptUrl();
  const extractItems = useExtractExpenseItems();
  const batchStatus = useBatchUpdateExpenseStatus();

  const expenses = (data?.data ?? []) as Expense[];
  const meta = data?.meta;
  useClampPage(setPage, page, meta?.totalPages);
  const total = expenses.reduce((s, e) => s + Number(e.amount), 0);

  const toggleSelect = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const exitSelect = () => {
    setSelectMode(false);
    setSelected(new Set());
  };
  const allChecked = expenses.length > 0 && expenses.every((e) => selected.has(e.id));

  const handleBatchStatus = async (status: ExpenseStatus) => {
    if (selected.size === 0) return;
    try {
      const res = await batchStatus.mutateAsync({ ids: Array.from(selected), status });
      toast({
        title: `${res.updated} expense${res.updated !== 1 ? "s" : ""} marked ${status.toLowerCase()}`,
        variant: "success",
      });
      exitSelect();
    } catch {
      toast({ title: "Failed to update expenses", variant: "error" });
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteExpense.mutateAsync(id);
      toast({ title: "Expense deleted", variant: "success" });
      setConfirmDelete(null);
    } catch {
      toast({ title: "Failed to delete expense", variant: "error" });
    }
  };

  const triggerUpload = (expenseId: string) => {
    setUploadingFor(expenseId);
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !uploadingFor) return;
    e.target.value = "";
    try {
      await uploadReceipt.mutateAsync({ id: uploadingFor, file });
      toast({ title: "Receipt uploaded", variant: "success" });
    } catch {
      toast({ title: "Failed to upload receipt", variant: "error" });
    } finally {
      setUploadingFor(null);
    }
  };

  const handleViewReceipt = async (expenseId: string) => {
    try {
      const { url } = await getReceiptUrl.mutateAsync(expenseId);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      toast({ title: "Failed to fetch receipt URL", variant: "error" });
    }
  };

  const handleDeleteReceipt = async (expenseId: string) => {
    try {
      await deleteReceipt.mutateAsync(expenseId);
      toast({ title: "Receipt removed", variant: "success" });
    } catch {
      toast({ title: "Failed to remove receipt", variant: "error" });
    }
  };

  const handleExtract = async (expenseId: string) => {
    try {
      await extractItems.mutateAsync(expenseId);
      toast({
        title: "Items extracted",
        description: "Line items have been populated from the receipt.",
        variant: "success",
      });
    } catch (err: any) {
      toast({
        title: "Extraction failed",
        description: err?.response?.data?.message ?? "Please check the receipt quality.",
        variant: "error",
      });
    }
  };

  return (
    <div className="space-y-5">
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,application/pdf"
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Actions row */}
      <div className="flex items-center justify-end gap-2">
        <button
          onClick={() => (selectMode ? exitSelect() : setSelectMode(true))}
          className="flex items-center gap-2 rounded-lg border border-surface-border bg-white px-3 py-2 text-sm font-medium text-navy hover:bg-surface-raised transition-colors"
        >
          {selectMode ? <X className="h-4 w-4" /> : <CheckSquare className="h-4 w-4" />}
          {selectMode ? "Cancel" : "Select"}
        </button>
        <Link
          href="/finance/expenses/new"
          className="flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 transition-colors"
        >
          <Plus className="h-4 w-4" /> New Expense
        </Link>
      </div>

      {/* Bulk action bar */}
      {selectMode && selected.size > 0 && (
        <div className="flex items-center justify-between rounded-lg border border-brand-300 bg-brand-50 px-4 py-3">
          <span className="text-sm font-medium text-navy">
            {selected.size} expense{selected.size !== 1 ? "s" : ""} selected
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setSelected(new Set())}
              className="text-sm text-navy/70 hover:text-navy transition-colors"
            >
              Deselect all
            </button>
            <Button
              variant="secondary"
              leftIcon={<PackageCheck className="h-4 w-4" />}
              loading={batchStatus.isPending}
              onClick={() => handleBatchStatus("RECEIVED")}
            >
              Mark received
            </Button>
            <Button
              leftIcon={<CheckCircle2 className="h-4 w-4" />}
              loading={batchStatus.isPending}
              onClick={() => handleBatchStatus("PAID")}
            >
              Mark paid
            </Button>
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-surface-border bg-white p-4">
        <Filter className="h-4 w-4 text-navy/70" />
        <select
          value={categoryId}
          onChange={(e) => {
            setCategoryId(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-surface-border px-3 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
        >
          <option value="">All categories</option>
          {categories?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <input
          type="date"
          value={from}
          onChange={(e) => {
            setFrom(e.target.value);
            setPage(1);
          }}
          className="h-9 w-32 rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
        />
        <input
          type="date"
          value={to}
          onChange={(e) => {
            setTo(e.target.value);
            setPage(1);
          }}
          className="h-9 w-32 rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
        />
        {(categoryId || from || to) && (
          <button
            onClick={() => {
              setCategoryId("");
              setFrom("");
              setTo("");
              setPage(1);
            }}
            className="text-xs text-navy/70 hover:text-danger transition-colors"
          >
            Clear filters
          </button>
        )}
        {!isLoading && meta && (
          <span className="ml-auto text-sm text-navy/70">
            {meta.total} expenses · {fmt(total)} total
          </span>
        )}
      </div>

      {/* Table */}
      <div className="rounded-xl border border-surface-border bg-white">
        {isLoading ? (
          <div className="flex h-64 items-center justify-center">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-500 border-t-transparent" />
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-surface-border bg-surface-raised">
                {selectMode && (
                  <th className="px-3 py-3 w-10">
                    <input
                      type="checkbox"
                      checked={allChecked}
                      onChange={() => {
                        if (allChecked) setSelected(new Set());
                        else setSelected(new Set(expenses.map((e) => e.id)));
                      }}
                      className="h-4 w-4 cursor-pointer rounded border-navy/30 accent-brand-500"
                    />
                  </th>
                )}
                <th className="px-5 py-3 text-left text-xs font-semibold uppercase tracking-wide text-navy/70">
                  Date
                </th>
                <th className="px-5 py-3 text-left text-xs font-semibold uppercase tracking-wide text-navy/70">
                  Category
                </th>
                <th className="px-5 py-3 text-left text-xs font-semibold uppercase tracking-wide text-navy/70">
                  Description
                </th>
                <th className="px-5 py-3 text-left text-xs font-semibold uppercase tracking-wide text-navy/70">
                  Supplier
                </th>
                <th className="px-5 py-3 text-left text-xs font-semibold uppercase tracking-wide text-navy/70">
                  Status
                </th>
                <th className="px-5 py-3 text-left text-xs font-semibold uppercase tracking-wide text-navy/70">
                  Receipt
                </th>
                <th className="px-5 py-3 text-right text-xs font-semibold uppercase tracking-wide text-navy/70">
                  Amount
                </th>
                <th className="px-5 py-3 w-10" />
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {expenses.length === 0 && (
                <tr>
                  <td
                    colSpan={selectMode ? 9 : 8}
                    className="px-5 py-10 text-center text-sm text-navy/70"
                  >
                    No expenses found.{" "}
                    <Link href="/finance/expenses/new" className="text-brand-500 hover:underline">
                      Record your first expense.
                    </Link>
                  </td>
                </tr>
              )}
              {expenses.map((e) => (
                <tr
                  key={e.id}
                  className="group hover:bg-surface-raised/50 transition-colors cursor-pointer"
                  onClick={(ev) => {
                    // Don't open modal when clicking on action buttons or in select mode
                    const target = ev.target as HTMLElement;
                    if (selectMode) {
                      toggleSelect(e.id);
                      return;
                    }
                    if (target.closest("button,a,input")) return;
                    setDetailExpense(e);
                  }}
                >
                  {selectMode && (
                    <td className="px-3 py-3" onClick={(ev) => ev.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={selected.has(e.id)}
                        onChange={() => toggleSelect(e.id)}
                        className="h-4 w-4 cursor-pointer rounded border-navy/30 accent-brand-500"
                      />
                    </td>
                  )}
                  <td className="px-5 py-3 text-navy/70">{fmtCalendarDate(e.date)}</td>
                  <td className="px-5 py-3 font-medium text-brand-600">
                    {e.category?.name ?? "—"}
                  </td>
                  <td className="px-5 py-3 text-navy/70 max-w-xs truncate">
                    {e.description ?? "—"}
                  </td>
                  <td className="px-5 py-3 text-navy/70">{e.supplier?.name ?? "—"}</td>
                  <td className="px-5 py-3">
                    <Badge status={e.status ?? "PENDING"} />
                  </td>
                  {/* Receipt column */}
                  <td className="px-5 py-3">
                    {!e.receiptKey ? (
                      <button
                        onClick={() => triggerUpload(e.id)}
                        disabled={uploadReceipt.isPending && uploadingFor === e.id}
                        className="flex items-center gap-1.5 rounded-full border border-dashed border-amber-400 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-700 hover:bg-amber-100 transition-colors"
                      >
                        <Paperclip className="h-3 w-3" />
                        Add receipt
                      </button>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={() => handleViewReceipt(e.id)}
                          title="View receipt"
                          className="rounded p-1 text-brand-500 hover:bg-brand-50 transition-colors"
                        >
                          <Eye className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => triggerUpload(e.id)}
                          title="Replace receipt"
                          className="rounded p-1 text-navy/70 hover:bg-surface-raised transition-colors"
                        >
                          <Upload className="h-3.5 w-3.5" />
                        </button>
                        {!e.isItemized && (
                          <button
                            onClick={() => handleExtract(e.id)}
                            title="Extract line items from receipt"
                            disabled={extractItems.isPending}
                            className="rounded p-1 text-purple-500 hover:bg-purple-50 transition-colors disabled:opacity-40"
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                          </button>
                        )}
                        {e.vendorBillId && (
                          <Link
                            href={`/vendor-bills/${e.vendorBillId}`}
                            title="View in supplier bills"
                            className="rounded p-1 text-teal-600 hover:bg-teal-50 transition-colors"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </Link>
                        )}
                        <button
                          onClick={() => handleDeleteReceipt(e.id)}
                          title="Remove receipt"
                          className="rounded p-1 text-navy/30 hover:text-danger transition-colors"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </td>
                  <td className="px-5 py-3 text-right font-semibold text-navy">
                    {fmt(Number(e.amount))}
                  </td>
                  <td className="px-5 py-3">
                    {confirmDelete === e.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => handleDelete(e.id)}
                          className="text-xs text-danger hover:underline"
                        >
                          Delete
                        </button>
                        <span className="text-navy/30">|</span>
                        <button
                          onClick={() => setConfirmDelete(null)}
                          className="text-xs text-navy/70 hover:underline"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => setConfirmDelete(e.id)}
                        className="opacity-0 group-hover:opacity-100 transition-opacity text-navy/30 hover:text-danger"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {meta && meta.totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-navy/70">
            Page {meta.page} of {meta.totalPages}
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page === 1}
              className="rounded-lg border border-surface-border px-3 py-1.5 text-sm disabled:opacity-40 hover:bg-surface-raised"
            >
              Previous
            </button>
            <button
              onClick={() => setPage((p) => Math.min(meta.totalPages, p + 1))}
              disabled={page === meta.totalPages}
              className="rounded-lg border border-surface-border px-3 py-1.5 text-sm disabled:opacity-40 hover:bg-surface-raised"
            >
              Next
            </button>
          </div>
        </div>
      )}

      <ExpenseDetailModal expense={detailExpense} onClose={() => setDetailExpense(null)} />
    </div>
  );
}

// ─── Expense Detail Modal ────────────────────────────────────────────────────

function ExpenseDetailModal({
  expense,
  onClose,
}: {
  expense: Expense | null;
  onClose: () => void;
}) {
  const getReceiptUrl = useGetExpenseReceiptUrl();
  const [receiptUrl, setReceiptUrl] = React.useState<string | null>(null);

  React.useEffect(() => {
    setReceiptUrl(null);
    if (expense?.id && expense.receiptKey) {
      getReceiptUrl
        .mutateAsync(expense.id)
        .then((r) => setReceiptUrl(r.url))
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expense?.id]);

  if (!expense) return null;
  const Field = ({ label, value }: { label: string; value: React.ReactNode }) =>
    value == null || value === "" ? null : (
      <div>
        <p className="text-xs uppercase tracking-wide text-navy/70">{label}</p>
        <p className="mt-0.5 text-sm text-navy">{value}</p>
      </div>
    );

  return (
    <Modal open={!!expense} onClose={onClose} title="Expense details">
      <div className="space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-2xl font-semibold text-navy">{fmt(Number(expense.amount))}</p>
            <p className="text-sm text-navy/70">{fmtCalendarDate(expense.date)}</p>
          </div>
          <Badge status={expense.status ?? "PENDING"} />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <Field label="Category" value={expense.category?.name} />
          <Field label="Supplier" value={expense.supplier?.name} />
          <Field label="Customer" value={expense.customer?.businessName} />
          <Field
            label="Payment Method"
            value={expense.paymentMethod ? paymentMethodLabel(expense.paymentMethod) : null}
          />
          <Field label="Reference #" value={expense.referenceNumber} />
          <Field label="Employee" value={expense.employeeName} />
          {expense.isMileage && (
            <>
              <Field
                label="Distance"
                value={
                  expense.distance != null
                    ? `${expense.distance} ${expense.mileageUnit ?? ""}`
                    : null
                }
              />
              <Field
                label="Mileage Rate"
                value={
                  expense.mileageRateSnapshot != null ? `${expense.mileageRateSnapshot}` : null
                }
              />
            </>
          )}
          <Field label="Billable" value={expense.isBillable ? "Yes" : null} />
          <Field
            label="Received At"
            value={expense.receivedAt ? fmtDate(expense.receivedAt) : null}
          />
          <Field label="Paid At" value={expense.paidAt ? fmtDate(expense.paidAt) : null} />
          <Field label="Created At" value={expense.createdAt ? fmtDate(expense.createdAt) : null} />
        </div>

        {expense.description && (
          <Field
            label="Description"
            value={<span className="whitespace-pre-wrap">{expense.description}</span>}
          />
        )}
        {expense.notes && (
          <Field
            label="Notes"
            value={<span className="whitespace-pre-wrap">{expense.notes}</span>}
          />
        )}

        {expense.lineItems && expense.lineItems.length > 0 && (
          <div>
            <p className="text-xs uppercase tracking-wide text-navy/70 mb-2">Line Items</p>
            <div className="rounded-lg border border-surface-border divide-y divide-surface-border">
              {expense.lineItems.map((li, i) => (
                <div key={i} className="flex items-center justify-between px-3 py-2 text-sm">
                  <span className="text-navy/80">{li.account || li.notes || "Item"}</span>
                  <span className="font-medium text-navy">{fmt(Number(li.amount))}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {expense.receiptKey && (
          <div>
            <p className="text-xs uppercase tracking-wide text-navy/70 mb-2">Receipt</p>
            {receiptUrl ? (
              expense.receiptMimeType === "application/pdf" ? (
                <a
                  href={receiptUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 rounded-lg border border-surface-border px-3 py-2 text-sm text-brand-600 hover:bg-brand-50"
                >
                  <FileText className="h-4 w-4" /> Open PDF (
                  {expense.receiptOriginalName ?? "receipt"})
                </a>
              ) : (
                <a href={receiptUrl} target="_blank" rel="noopener noreferrer">
                  <img
                    src={receiptUrl}
                    alt="receipt"
                    className="max-h-64 rounded-lg border border-surface-border"
                  />
                </a>
              )
            ) : (
              <p className="text-sm text-navy/70">Loading receipt…</p>
            )}
          </div>
        )}

        {expense.vendorBillId && (
          <Link
            href={`/vendor-bills/${expense.vendorBillId}`}
            className="inline-flex items-center gap-2 text-sm text-brand-600 hover:underline"
          >
            <ExternalLink className="h-4 w-4" /> View linked supplier bill
          </Link>
        )}
      </div>
    </Modal>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

type ExpensesTab = "inventory" | "pos" | "other";

function ExpensesContent() {
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    setTitle("Supplier bills");
  }, [setTitle]);

  const searchParams = useSearchParams();
  const router = useRouter();
  const activeTab = (searchParams.get("tab") ?? "inventory") as ExpensesTab;

  const setTab = (tab: ExpensesTab) => {
    router.push(`/vendor-bills?tab=${tab}`);
  };

  // Count badges for the tab strip — read-only, reuses existing list hooks.
  const { data: billsData } = useVendorBills({ limit: 999 });
  const billsCount = billsData?.meta?.total ?? billsData?.data?.length;
  const { data: posData } = usePurchaseOrders();
  const posCount = (posData as any)?.meta?.total ?? (posData as any)?.data?.length;

  const TabButton = ({
    tab,
    label,
    count,
  }: {
    tab: ExpensesTab;
    label: string;
    count?: number;
  }) => (
    <button
      onClick={() => setTab(tab)}
      className={cn(
        "flex min-h-[44px] items-center gap-2 rounded-lg px-5 py-2 text-sm font-medium transition-colors max-md:shrink-0 max-md:snap-start max-md:whitespace-nowrap md:min-h-0",
        activeTab === tab ? "bg-white text-navy shadow-sm" : "text-navy/70 hover:text-navy",
      )}
    >
      {label}
      {count != null && (
        <span className={cn("money text-xs", activeTab === tab ? "text-navy/70" : "text-navy/40")}>
          {count}
        </span>
      )}
    </button>
  );

  return (
    <div className="space-y-6 p-6">
      {/* The description is hidden below md; from md up this is the PageHeader layout. */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="shrink">
          <h2 className="whitespace-nowrap text-2xl font-bold text-navy">Supplier bills</h2>
          <p className="mt-1 hidden text-sm text-navy/70 md:block">
            One hub for supplier bills, purchase orders and inventory spend — supplier payments
            happen here.
          </p>
        </div>
      </div>

      {/* Tab switcher: one sideways-scrolling row below md */}
      <div className="flex w-fit gap-1 rounded-xl border border-surface-border bg-surface-raised p-1 max-md:max-w-full max-md:snap-x max-md:overflow-x-auto max-md:scrollbar-hide">
        <TabButton tab="inventory" label="Supplier bills" count={billsCount} />
        <TabButton tab="pos" label="Purchase orders" count={posCount} />
        <TabButton tab="other" label="Other expenses" />
      </div>

      {activeTab === "inventory" ? (
        <InventoryPurchasesTab />
      ) : activeTab === "pos" ? (
        <PurchaseOrdersTab />
      ) : (
        <OtherExpensesTab />
      )}
    </div>
  );
}

export default function ExpensesPage() {
  return (
    <React.Suspense
      fallback={
        <div className="flex h-64 items-center justify-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-500 border-t-transparent" />
        </div>
      }
    >
      <ExpensesContent />
    </React.Suspense>
  );
}
