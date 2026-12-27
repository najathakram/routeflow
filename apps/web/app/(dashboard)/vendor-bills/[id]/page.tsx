"use client";

import { PREF } from "@routeflow/types";
import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  CreditCard,
  Ban,
  CheckCircle2,
  Loader2,
  PackageCheck,
  RotateCcw,
  Pencil,
  X,
  Plus,
  Trash2,
  Save,
  AlertTriangle,
} from "lucide-react";
import { Button, Card, Modal, cn, TAP_TARGET, useToast, Badge } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import { useTenantToday } from "@/lib/tenant-timezone";
import { calendarDateFromIso } from "@/lib/calendar-date";
import { codedToastCopy, genericToastCopy } from "@/lib/generic-toast-copy";
import { editItemsField } from "@/lib/vendor-bill-edit-items";
import {
  useVendorBill,
  useReceiveVendorBill,
  useVoidVendorBill,
  useRecordVendorBillPayment,
  useRevertVendorBillToDraft,
  useMoveVendorBillPaymentToCredit,
  isMovableBillPayment,
  useUpdateVendorBill,
  getDuplicateVendorBillError,
  type DuplicateVendorBillInfo,
  useSaveProductMapping,
  getUnlinkedItemsError,
  isAlreadyReceived,
  type UnlinkedItemsError,
  getPackSizeUnknownError,
  type PackSizeUnknownError,
  costHistoryGapToast,
  voidFailureToast,
  voidSuccessToast,
  type VendorBill,
  type VendorBillItem,
  type VendorBillStatus,
  type VendorBillPayment,
  type CreateVendorBillItem,
  type ReceiveVendorBillLine,
} from "@/lib/api/vendor-bills";
import { DuplicateBillBanner } from "../_components/DuplicateBillBanner";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { useSuppliers } from "@/lib/api/inventory";
import { alreadySaved, paymentFailureToast } from "@/lib/api/supplier-payments";
import { isSpentKey } from "@/lib/create-key";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { AuditHistoryPanel } from "@/components/audit/AuditHistoryPanel";
import { ReasonField, useReasonText } from "@/components/audit/ReasonField";
import { SupplierSelect } from "@/components/SupplierSelect";
import { InlineCreateProductModal } from "@/components/InlineCreateProductModal";
import { SearchableProductPicker } from "@/components/SearchableProductPicker";
import { VariantSplitModal } from "@/components/VariantSplitModal";
import { PackSizeUnknownModal } from "@/components/PackSizeUnknownModal";
import { useProduct, useLineProducts } from "@/lib/api/products";
import { billLineLocked, billLineUnit, roundMoney } from "@routeflow/pricing";
import { displayProductName } from "@/lib/product-display";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import {
  countLeaves,
  idleField,
  nextLineKey,
  packText,
  placeScan,
  rowsForScan,
  scannedUnit,
  useSaveAfterScans,
} from "../_components/bill-scan";
import { BillScanBox, useScrollToScanned } from "../_components/BillScanBox";
import type { ProductOption } from "../_components/ProductCombobox";
import {
  linePrefillFor,
  packToSend,
  savedPackBox,
  scanTarget,
  swapPrefill,
} from "@/lib/bill-case-prefill";
import { CaseCostHint, caseCostHintProps } from "../_components/CaseCostHint";
import {
  CasePackHint,
  tappedPackLeaves,
  useOrderItems,
  type CaseRow,
} from "../_components/CasePackHint";
import { fmt, fmtCalendarDate, fmtDate } from "@/lib/formatting";
import { usePreferences, useSavePreferences } from "@/lib/api/users";
import {
  SELECTABLE_PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
  paymentMethodLabel,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";

/**
 * Extra fields the API additively includes on a bill's `findOne` mapped-
 * product select (PR-D WP2: `parentProductId` + `_count.variants`) so the
 * line-item table can show a "split into variants" hint. The shared
 * `VendorBillItem["product"]` type isn't widened for this (out of scope for
 * this change) — narrowed locally instead.
 */
type MappedProductVariantHint = {
  parentProductId?: string | null;
  _count?: { variants: number };
};

// ─── Record Payment Modal ─────────────────────────────────────────────────────

interface PaymentFormState {
  method: SelectablePaymentMethod;
  amount: string;
  reference: string;
  notes: string;
}

function RecordPaymentModal({
  isOpen,
  onClose,
  onRecord,
  balance,
  isPending,
  defaultMethod,
}: {
  isOpen: boolean;
  onClose: () => void;
  /** Resolves to true when the answer was lost: the form then stays as sent. */
  onRecord: (data: PaymentFormState) => Promise<boolean | void>;
  balance: number;
  isPending: boolean;
  defaultMethod?: PaymentFormState["method"];
}) {
  const [form, setForm] = React.useState<PaymentFormState>({
    method: defaultMethod ?? "ACH",
    amount: "",
    reference: "",
    notes: "",
  });
  const [amountError, setAmountError] = React.useState("");

  // Follows the bill and the usual method until the person types, or a press loses its answer: then it
  // stays until the form is opened again. A refused press changes nothing.
  const touched = React.useRef(false);
  React.useEffect(() => {
    if (!isOpen) touched.current = false;
    else if (!touched.current && !isPending) {
      setForm({
        method: defaultMethod ?? "ACH",
        amount: balance > 0 ? balance.toFixed(2) : "",
        reference: "",
        notes: "",
      });
      setAmountError("");
    }
  }, [isOpen, balance, defaultMethod, isPending]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const amt = parseFloat(form.amount);
    if (!form.amount || isNaN(amt) || amt <= 0) {
      setAmountError("Enter an amount greater than 0.");
      return;
    }
    setAmountError("");
    void onRecord(form).then((lost) => {
      if (lost) touched.current = true;
    });
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Record payment"
      description="Log a payment made against this supplier bill."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button type="submit" form="bill-payment-form" loading={isPending}>
            Record payment
          </Button>
        </>
      }
    >
      <form
        id="bill-payment-form"
        onSubmit={handleSubmit}
        onChange={() => (touched.current = true)}
        noValidate
        className="space-y-4"
      >
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Payment method</label>
          <select
            value={form.method}
            onChange={(e) =>
              setForm((f) => ({ ...f, method: e.target.value as PaymentFormState["method"] }))
            }
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          >
            {SELECTABLE_PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>
                {PAYMENT_METHOD_LABELS[m]}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Amount ($)</label>
          <input
            type="number"
            step="0.01"
            min="0.01"
            placeholder="0.00"
            value={form.amount}
            onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              amountError ? "border-danger" : "border-surface-border",
            )}
          />
          {amountError && <p className="mt-1 text-xs text-danger">{amountError}</p>}
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            Reference # <span className="text-navy/70 font-normal">(optional)</span>
          </label>
          <input
            type="text"
            placeholder="Check number, ACH ID…"
            value={form.reference}
            onChange={(e) => setForm((f) => ({ ...f, reference: e.target.value }))}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            Notes <span className="text-navy/70 font-normal">(optional)</span>
          </label>
          <textarea
            rows={2}
            placeholder="Additional payment notes…"
            value={form.notes}
            onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
            className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
      </form>
    </Modal>
  );
}

// ─── Void Confirm Modal ───────────────────────────────────────────────────────

function VoidConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  billNumber,
  isPending,
  received,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => void;
  billNumber: string;
  isPending: boolean;
  received?: boolean;
}) {
  const [reason, setReason] = useReasonText(isOpen);
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Void bill?"
      description={`Bill ${billNumber} will be marked as void. This action cannot be undone.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={() => onConfirm(reason.trim())}
            loading={isPending}
            disabled={!reason.trim()}
          >
            Void bill
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">
        Voiding this bill will mark it as cancelled. No further payments can be recorded on it.
      </p>
      {received && (
        <p className="mt-2 text-sm text-navy/70">
          The stock this bill added comes back out. Any supplier credit stays on the supplier&apos;s
          account for the next bill.
        </p>
      )}
      <div className="mt-3">
        <ReasonField
          question="Why are you voiding this bill?"
          value={reason}
          onChange={setReason}
          disabled={isPending}
          required
        />
      </div>
    </Modal>
  );
}

// ─── Move Payment To Supplier Credit Modal (B288) ─────────────────────────────

function MovePaymentModal({
  payment,
  billStatus,
  onClose,
  onConfirm,
  isPending,
}: {
  payment: VendorBillPayment | null;
  billStatus: string;
  onClose: () => void;
  onConfirm: () => void;
  isPending: boolean;
}) {
  return (
    <Modal
      open={!!payment}
      onClose={onClose}
      title="Move to supplier credit?"
      description={
        payment
          ? `${fmt(Number(payment.amount))} paid on ${fmtDate(payment.paidAt ?? payment.createdAt)} comes off this bill and becomes credit with the supplier, dated the same day.`
          : ""
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button onClick={onConfirm} loading={isPending}>
            Move to credit
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">
        {billStatus === "VOID"
          ? "The credit goes to the next bill from this supplier."
          : "This bill owes that amount again. The credit goes to the next bill from this supplier."}
      </p>
    </Modal>
  );
}

// ─── Unlinked Items Confirm Modal ─────────────────────────────────────────────

function UnlinkedItemsModal({
  payload,
  onClose,
  onConfirm,
  isPending,
}: {
  payload: UnlinkedItemsError | null;
  onClose: () => void;
  onConfirm: () => void;
  isPending: boolean;
}) {
  return (
    <Modal
      open={!!payload}
      onClose={onClose}
      title="Some lines won't update costs"
      description={payload?.message ?? ""}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Go back and map items
          </Button>
          <Button onClick={onConfirm} loading={isPending}>
            Receive anyway
          </Button>
        </>
      }
    >
      {payload && payload.unlinkedItems.length > 0 ? (
        <div className="space-y-2">
          <p className="text-sm text-navy/70">
            These lines are not linked to a product, so they will NOT update inventory quantities or
            average costs:
          </p>
          <ul className="max-h-48 space-y-1 overflow-y-auto rounded-md bg-amber-50 p-3 text-sm text-navy">
            {payload.unlinkedItems.map((item) => (
              <li key={item.id} className="flex justify-between gap-3">
                <span className="truncate">{item.description || "(no description)"}</span>
                <span className="shrink-0 tabular-nums text-navy/70">
                  {item.qty} × {fmt(item.unitCost)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-sm text-navy/70">
          This bill has no line items at all — receiving it records the expense but changes no
          inventory quantities or costs. Add items (or scan the invoice) to keep costs accurate.
        </p>
      )}
    </Modal>
  );
}

// ─── Receive Modal (per-line quantities — partial receiving) ──────────────────

/**
 * How much of a line is still outstanding. Bills received before per-line
 * tracking (receivedDate set, every qtyReceived null) were fully received.
 */
function lineRemaining(bill: VendorBill, item: VendorBillItem): number {
  const tracked = (bill.items ?? []).some((i) => i.qtyReceived != null);
  const received =
    item.qtyReceived != null
      ? Number(item.qtyReceived)
      : bill.receivedDate && !tracked
        ? Number(item.qty)
        : 0;
  return Math.max(0, Number(item.qty) - received);
}

/** W-2018: the message for a delivery that had already been saved. */
function alreadyIn(bill: VendorBill, billNumber: string) {
  const linked = (bill.items ?? []).filter((i) => i.productId);
  const sum = (of: (i: VendorBillItem) => number) =>
    Number(linked.reduce((n, i) => n + of(i), 0).toFixed(3));
  const total = sum((i) => Number(i.qty));
  const left = sum((i) => lineRemaining(bill, i));
  return {
    title: `Already received on ${billNumber}${left > 0 ? `: ${Number((total - left).toFixed(3))} of ${total}` : ""}`,
    description:
      left > 0
        ? `Nothing was added again. If this is a new delivery, press ${receiveLabelOf(bill)} and enter what arrived.`
        : "All goods on this bill are in. Nothing was added again.",
    variant: "success" as const,
  };
}

const receiveLabelOf = (bill: VendorBill) =>
  bill.receivedDate ? "Receive remaining" : "Mark received";

/**
 * How much of a line has been received so far, converted from the bill's own
 * denomination (cases, when `packSize > 1`) into `Product.currentStock`'s
 * PIECE denomination — mirrors the API's `lineInventoryDelta` (PR-D WP4).
 * Used as the default pool for a generic→variant split started from this
 * line: assigning cases as though they were loose pieces would move the
 * wrong quantity entirely.
 */
function lineReceivedBaseUnits(bill: VendorBill, item: VendorBillItem): number {
  const receivedInBillDenom = Number(item.qty) - lineRemaining(bill, item);
  return receivedInBillDenom * billLineUnit(item).factor;
}

function ReceiveBillModal({
  bill,
  isOpen,
  onClose,
  onConfirm,
  isPending,
  answerLost,
}: {
  bill: VendorBill;
  isOpen: boolean;
  onClose: () => void;
  /** undefined = no linked lines to quantify (expense-only bill). */
  onConfirm: (items: ReceiveVendorBillLine[] | undefined) => void;
  isPending: boolean;
  answerLost: boolean;
}) {
  const linked = (bill.items ?? []).filter((i) => i.productId);
  const unlinkedCount = (bill.items ?? []).length - linked.length;
  const [qtys, setQtys] = React.useState<Record<string, string>>({});

  // "Everything outstanding", following the bill until the person types, or a press loses its answer: then it
  // stays until the window is opened again. A refused press changes nothing.
  const touched = React.useRef(false);
  React.useEffect(() => {
    if (answerLost) touched.current = true;
  }, [answerLost]);
  React.useEffect(() => {
    if (!isOpen) touched.current = false;
    if (!isOpen || touched.current || isPending) return;
    setQtys(Object.fromEntries(linked.map((i) => [i.id, String(lineRemaining(bill, i))])));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, bill, isPending]);

  const entered = linked.map((item) => {
    const raw = qtys[item.id] ?? "";
    return { item, qty: raw.trim() === "" ? 0 : Number(raw) };
  });
  // By id: a re-read can list the lines in another order, and the same delivery must compare as the same.
  const toSend = entered
    .filter((p) => p.qty > 0)
    .map((p) => ({ itemId: p.item.id, qty: p.qty }))
    .sort((a, b) => a.itemId.localeCompare(b.itemId));
  // W-2018: what was sent can always be sent again (while it is out, or after a lost or refused answer), also
  // when a re-read already counts it; the server decides.
  const sent = React.useRef("");
  const resend = JSON.stringify(toSend) === sent.current;
  const parsed = entered.map(({ item, qty }) => {
    const remaining = lineRemaining(bill, item);
    const invalid = !Number.isFinite(qty) || qty < 0 || (!resend && qty > remaining);
    return { item, remaining, qty, invalid };
  });
  const anyInvalid = parsed.some((p) => p.invalid);
  const totalEntered = parsed.reduce((s, p) => s + (p.invalid ? 0 : p.qty), 0);
  const isTopUp = bill.receivedDate != null;

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title={isTopUp ? "Receive remaining stock" : "Receive stock"}
      description="Adjust quantities if only part of the delivery arrived — the rest stays outstanding to receive later."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            onClick={() => {
              sent.current = JSON.stringify(toSend);
              onConfirm(linked.length === 0 ? undefined : toSend);
            }}
            loading={isPending}
            disabled={anyInvalid || (linked.length > 0 && totalEntered <= 0)}
            data-testid="receive-confirm"
          >
            {isTopUp ? "Receive" : "Mark received"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {linked.length === 0 ? (
          <p className="text-sm text-navy/70">
            No lines on this bill are linked to a product — receiving it records the bill but
            changes no stock or costs.
          </p>
        ) : (
          <ul className="max-h-64 space-y-2 overflow-y-auto">
            {parsed.map(({ item, remaining, invalid }) => {
              const received = Number(item.qty) - remaining;
              const unit = billLineUnit(item);
              return (
                <li key={item.id} className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm text-navy">
                      {item.product?.name ?? item.description}
                    </p>
                    <p className="text-xs text-navy/60">
                      {received > 0 && `${received} of ${item.qty} already received · `}
                      {unit.boxed && `${unit.label ?? `case of ${unit.factor} pcs`} · `}
                      {remaining} outstanding
                    </p>
                  </div>
                  <input
                    type="number"
                    min="0"
                    max={resend ? undefined : remaining}
                    step="0.001"
                    value={qtys[item.id] ?? ""}
                    onChange={(e) => {
                      touched.current = true;
                      setQtys((q) => ({ ...q, [item.id]: e.target.value }));
                    }}
                    className={cn(
                      "h-9 w-24 shrink-0 rounded border bg-white px-2 text-sm text-right text-navy focus:outline-none focus:ring-1 focus:ring-brand-500",
                      invalid ? "border-red-400" : "border-surface-border",
                    )}
                    aria-label={`Quantity to receive for ${item.product?.name ?? item.description}`}
                  />
                </li>
              );
            })}
          </ul>
        )}
        {unlinkedCount > 0 && (
          <p className="rounded-md bg-amber-50 p-2.5 text-xs text-amber-800">
            {unlinkedCount} unlinked {unlinkedCount === 1 ? "line" : "lines"} (freight, deposits, …)
            won&apos;t update stock or costs.
          </p>
        )}
      </div>
    </Modal>
  );
}

// ─── Revert to Draft Confirm Modal ────────────────────────────────────────────

function RevertToDraftModal({
  isOpen,
  onClose,
  onConfirm,
  billNumber,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  billNumber: string;
  isPending: boolean;
}) {
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Revert to draft?"
      description={`Bill ${billNumber} will be reverted to Draft status.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onConfirm} loading={isPending}>
            Revert to draft
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-sm text-navy/70">
        <p>
          This will reverse the inventory update that was applied when the bill was received. You
          can then edit the bill and mark it as received again.
        </p>
        <p className="rounded-lg border border-yellow-200 bg-yellow-50 p-3 text-yellow-700">
          <strong>Note:</strong> Stock quantities are decremented and product average costs are
          reversed to their pre-receipt values, exactly undoing the original receive.
        </p>
      </div>
    </Modal>
  );
}

// ─── Edit Line Item Row ───────────────────────────────────────────────────────

interface EditLineItemRow extends CaseRow {
  productId: string;
  description: string;
  qty: string;
  unitCost: string;
  /** Units per box/case — when set (>1), unitCost is the CASE cost and the
   *  receive converts to pieces + per-piece cost. */
  packSize: string;
  /** Typed by the operator, or loaded from the saved bill: a re-pick keeps the cost and pack. */
  touched?: boolean;
  /** The 2x box-price rule left the case cost blank (CaseCostHint). */
  suspectCost?: boolean;
  /** Pcs/case came from the case hint's tap, not from typing: it leaves with its product (W-2347). */
  packTapped?: boolean;
  /** Screen-only: which row this is, whatever its position (a lookup can answer after rows moved). */
  key?: string;
  /** A pick filled cost and pack (the line had none of its own): a swap may fill them again. */
  filled?: boolean;
  /** The stored line this row edits; echoed on save so the server pairs rows by id (SA-1207 S2b). */
  id?: string;
  /** The line's own unit, if it states one; a lot or split child edits its price only. */
  unitLabel?: string | null;
  locked?: boolean;
  /** Scan-captured fields carried through the edit so saving doesn't drop them. */
  sku?: string | null;
  lineTotal?: number | null;
}

const emptyRow = (): EditLineItemRow => ({
  key: nextLineKey(),
  productId: "",
  description: "",
  qty: "1",
  unitCost: "",
  packSize: "",
});

/** The unit an edit row is in, read the one way (`billLineUnit`). */
const rowUnit = (row: EditLineItemRow) =>
  billLineUnit({ packSize: parseInt(row.packSize, 10), unitLabel: row.unitLabel });

/** A line that will be saved (named, qty above 0) but has no cost: Save refuses it, as New bill does. */
const costMissing = (row: EditLineItemRow) =>
  row.description.trim() !== "" &&
  parseFloat(row.qty) > 0 &&
  (row.unitCost === "" || Number.isNaN(parseFloat(row.unitCost)));

function EditLineItems({
  items,
  onChange,
  supplierName,
  costRequired,
  orderId,
  onLookup,
}: {
  items: EditLineItemRow[];
  onLookup: React.ComponentProps<typeof BillScanBox>["onLookup"];
  onChange: React.Dispatch<React.SetStateAction<EditLineItemRow[]>>;
  /** Bill supplier — used to teach the scan matcher when a product is created/linked here. */
  supplierName?: string;
  /** Save was refused for a blank cost: show it under each such line. */
  costRequired?: boolean;
  /** The linked purchase order: what it allows decides whether cases are asked (W-3181). */
  orderId?: string;
}) {
  const orderItems = useOrderItems(orderId);
  const saveMapping = useSaveProductMapping();
  const [createFromRow, setCreateFromRow] = React.useState<number | null>(null);
  // One read for every line: the case hint needs each product's pieces per box.
  const { data: lineProducts } = useLineProducts(items.map((r) => r.productId));

  const patched = (row: EditLineItemRow, patch: Partial<EditLineItemRow>) => ({
    ...row,
    ...tappedPackLeaves(row, patch, ""),
    ...countLeaves(patch),
    ...patch,
  });
  // By the row's key and from the current rows: a picker's lookup can answer after rows moved.
  const update = (
    i: number,
    patch: Partial<EditLineItemRow> | ((row: EditLineItemRow) => Partial<EditLineItemRow>),
  ) => {
    const key = items[i]?.key;
    onChange((prev) =>
      prev.map((row) =>
        row.key === key ? patched(row, typeof patch === "function" ? patch(row) : patch) : row,
      ),
    );
  };

  const scanInputRef = React.useRef<HTMLInputElement>(null);
  const scannedAt = useScrollToScanned(items, "vb-edit-pack");

  // Matched against the rows of the same update, so two lookups answering together both count.
  const addScanned = (product: ProductOption, intoKey?: string) => {
    onChange((prev) => {
      const at = prev.findIndex((r) => r.key === intoKey);
      // Its line was removed while the lookup ran: nothing happens.
      if (intoKey !== undefined && at < 0) return prev;
      const target = prev[at];
      // An empty line takes the product, another product replaces the one there (as on New invoice; never in a
      // locked line): a pick, so a typed quantity and all that was saved stay.
      if (target && !target.locked && target.productId !== product.id) {
        const pick = linePrefillFor(product, target);
        const unit = scannedUnit(product);
        const filled = "unitCost" in pick ? { ...unit, packSize: packText(unit) } : {};
        const description = displayProductName(product);
        const line = { ...pick, ...filled, description, ...target.beforeScans };
        return prev.map((r) => (r === target ? patched(r, line) : r));
      }
      // An order's or lot's `unitLabel` line is skipped by scanTarget.
      const seen = rowsForScan(prev);
      const { existing, fresh } = scanTarget(product, seen);
      const own = target && scanTarget(product, [seen[at]]).existing === 0;
      const line: EditLineItemRow = {
        key: nextLineKey(),
        productId: product.id,
        description: displayProductName(product),
        qty: fresh.qty,
        unitCost: fresh.unitCost,
        packSize: packText(fresh),
        suspectCost: fresh.suspectCost,
      };
      // The stored line total is sent back on save, so it follows the new count.
      const countUp = (row: EditLineItemRow, qty: string) => ({
        ...row,
        qty,
        ...(row.lineTotal != null && row.unitCost !== ""
          ? { lineTotal: roundMoney(Number(qty) * Number(row.unitCost)) }
          : {}),
      });
      const placed = placeScan(prev, own ? at : existing, line, countUp);
      scannedAt.current = placed.at;
      return placed.rows;
    });
  };

  const remove = (i: number) => onChange((prev) => prev.filter((r) => r.key !== items[i]?.key));
  const add = () => onChange((prev) => [...prev, emptyRow()]);

  return (
    <div className="space-y-2">
      <BillScanBox inputRef={scanInputRef} onProduct={addScanned} onLookup={onLookup} />
      {items.map((row, i) => (
        <div
          key={row.key}
          data-bill-line={row.key}
          className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[1fr_72px_72px_100px_32px]"
        >
          <div>
            <SearchableProductPicker
              async
              keyedRows
              value={row.productId}
              selectedLabel={row.description}
              placeholder="Search products… (or leave as custom item)"
              onChange={(id, product, from) => {
                if (!product) return update(i, { productId: "" });
                if (from) {
                  const own = document.querySelector<HTMLInputElement>(
                    `[data-bill-line="${row.key}"] input`,
                  );
                  if (!own) return; // the line was removed
                  // A scan goes back to the scan box, unless the person is typing somewhere.
                  scheduleScannerRefocus(scanInputRef, 50, {
                    yieldFrom: [idleField(own)],
                    preventScroll: true,
                  });
                  if (from === true) return addScanned(product as ProductOption, row.key);
                  // A swap never counts, and only replaces the row that Enter picked.
                  return update(i, (r) =>
                    r.productId === from.id ? swapPrefill(product, from, r) : {},
                  );
                }
                update(i, (r) => ({ ...linePrefillFor(product, r), filled: !r.touched }));
              }}
            />
            {!row.productId && (
              <>
                <input
                  type="text"
                  value={row.description}
                  onChange={(e) => update(i, { description: e.target.value })}
                  placeholder="Description"
                  className="h-9 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy placeholder:text-navy/30 focus:outline-none focus:ring-1 focus:ring-brand-500"
                />
                <button
                  type="button"
                  onClick={() => setCreateFromRow(i)}
                  className="mt-1 flex items-center gap-1 text-xs font-medium text-brand-600 hover:text-brand-700 hover:underline"
                >
                  <Plus className="h-3 w-3" />
                  Create product from this line
                </button>
              </>
            )}
          </div>
          <div>
            <label className="mb-0.5 block text-[10px] text-navy/70">Qty</label>
            <input
              type="number"
              min="0.001"
              step="0.001"
              value={row.qty}
              disabled={row.locked}
              onChange={(e) => update(i, { qty: e.target.value })}
              className="h-9 w-full rounded border border-surface-border bg-white px-2 text-sm text-right text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
            />
          </div>
          <div>
            <label className="mb-0.5 block text-[10px] text-navy/70">Pcs/case</label>
            <input
              id={`vb-edit-pack-${i}`}
              type="number"
              min="1"
              step="1"
              value={row.packSize}
              disabled={row.locked}
              onChange={(e) =>
                update(i, { packSize: e.target.value, touched: true, packTapped: false })
              }
              placeholder="—"
              title="Units per case. Leave blank when the line is priced per unit."
              className="h-9 w-full rounded border border-surface-border bg-white px-2 text-sm text-right text-navy placeholder:text-navy/30 focus:outline-none focus:ring-1 focus:ring-brand-500"
            />
          </div>
          <div>
            <label className="mb-0.5 block text-[10px] text-navy/70">
              {rowUnit(row).stated
                ? "Price ($)"
                : rowUnit(row).boxed
                  ? "Case Cost ($)"
                  : "Unit Cost ($)"}
            </label>
            <input
              type="number"
              // B469: no `min` — a negative cost is a legitimate discount/deposit
              // line (mirrors mobile scan-to-bill since #791); the server-side
              // MONEY_INVARIANT check catches a bill that nets negative overall.
              step="0.0001"
              value={row.unitCost}
              {...caseCostHintProps(row, i)}
              onChange={(e) =>
                update(i, { unitCost: e.target.value, touched: true, costTyped: true })
              }
              className="h-9 w-full rounded border border-surface-border bg-white px-2 text-sm text-right text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
            />
            <CaseCostHint row={row} i={i} />
            {costRequired && costMissing(row) && (
              <p role="alert" className="mt-1 text-xs text-danger">
                Cost is required.
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => remove(i)}
            disabled={items.length === 1}
            title="Remove line"
            className={cn(
              TAP_TARGET,
              "mt-1 justify-self-end rounded p-1 text-navy/30 transition-colors hover:text-danger disabled:opacity-20 sm:mt-6 sm:justify-self-auto",
            )}
          >
            <Trash2 className="h-4 w-4" />
          </button>
          <CasePackHint
            row={row}
            rows={items}
            orderItems={orderItems}
            products={lineProducts}
            inputId={`vb-edit-pack-${i}`}
            onUse={(patch) => update(i, { ...patch, packSize: String(patch.packSize) })}
            className="sm:col-span-5"
          />
        </div>
      ))}
      <button
        type="button"
        onClick={add}
        className="flex items-center gap-1 text-xs font-medium text-brand-500 hover:text-brand-600 transition-colors"
      >
        <Plus className="h-3.5 w-3.5" /> Add item
      </button>

      {/* Quick-create a product from an unlinked line (finish setup later). */}
      {createFromRow != null && items[createFromRow] && (
        <InlineCreateProductModal
          isOpen
          onClose={() => setCreateFromRow(null)}
          initialName={items[createFromRow].description}
          // Case-priced lines seed the product with PER-PIECE numbers — the
          // product contract is per piece (costPerSellingUnit multiplies back).
          initialPrice={
            parseFloat(items[createFromRow].unitCost) > 0
              ? roundMoney(
                  (parseFloat(items[createFromRow].unitCost) /
                    rowUnit(items[createFromRow]).factor) *
                    1.3,
                )
              : undefined
          }
          initialCost={
            parseFloat(items[createFromRow].unitCost) > 0
              ? parseFloat(items[createFromRow].unitCost) / rowUnit(items[createFromRow]).factor
              : undefined
          }
          onCreated={(product) => {
            const i = createFromRow;
            const rawDescription = items[i].description;
            update(i, { productId: product.id, description: product.name });
            if (supplierName && rawDescription) {
              saveMapping.mutate({ supplierName, rawDescription, productId: product.id });
            }
            setCreateFromRow(null);
          }}
        />
      )}
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function VendorBillDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const { setTitle } = usePageTitle();
  const { toast, dismiss } = useToast();
  const receiveErrors = React.useRef<string[]>([]); // W-2018: old messages go when a receive goes through

  const tenantToday = useTenantToday(); // SA-964 §4
  const { data: bill, isLoading, error: readError } = useVendorBill(id);
  const receiveBill = useReceiveVendorBill(true);
  const onPage = React.useRef(true); // after it is left: toasts, no dialogs, the bill named
  React.useEffect(() => {
    onPage.current = true;
    return () => void (onPage.current = false);
  }, []);
  const voidBill = useVoidVendorBill();
  const recordPayment = useRecordVendorBillPayment();
  const revertToDraft = useRevertVendorBillToDraft();
  const movePaymentToCredit = useMoveVendorBillPaymentToCredit();
  const updateBill = useUpdateVendorBill();

  const { data: suppliersData } = useSuppliers();
  const suppliers: Array<{ id: string; name: string }> = suppliersData ?? [];

  const { data: prefs } = usePreferences();
  const savePrefs = useSavePreferences();

  const [isPaymentOpen, setIsPaymentOpen] = React.useState(false);
  const [isVoidOpen, setIsVoidOpen] = React.useState(false);
  const [isRevertOpen, setIsRevertOpen] = React.useState(false);
  const [movingPayment, setMovingPayment] = React.useState<VendorBillPayment | null>(null);
  const [isReceiveOpen, setIsReceiveOpen] = React.useState(false);
  // Variant-split modal (PR-D) — set from a line's "Generic — split into
  // variants?" badge. The badge only carries the product id + this line's
  // received qty; the full product (currentStock/averageCost/unitsPerBox/
  // costingMethod) is fetched on demand once a target is picked, same as the
  // product detail page does for itself.
  const [variantSplitProductId, setVariantSplitProductId] = React.useState<string | null>(null);
  const [variantSplitPool, setVariantSplitPool] = React.useState(0);
  const { data: variantSplitProduct } = useProduct(variantSplitProductId ?? "");
  const [unlinkedConfirm, setUnlinkedConfirm] = React.useState<UnlinkedItemsError | null>(null);
  // B743: the PACK_SIZE_UNKNOWN refusal, and whether the attempt it refused had already
  // acknowledged unlinked lines (the loose-pieces retry must keep that acknowledgement).
  const [packSizeConfirm, setPackSizeConfirm] = React.useState<PackSizeUnknownError | null>(null);
  const [lastAckUnlinked, setLastAckUnlinked] = React.useState(false);
  // The per-line quantities chosen in the receive modal — kept so the
  // UNLINKED_ITEMS confirm retry re-sends the same partial plan.
  const [pendingReceiveItems, setPendingReceiveItems] = React.useState<
    ReceiveVendorBillLine[] | undefined
  >(undefined);

  // Edit mode state
  const [isEditing, setIsEditing] = React.useState(false);
  const [costRequired, setCostRequired] = React.useState(false);
  const saveEdit = React.useRef<(anyway: boolean) => void>(() => {});
  const saving = useSaveAfterScans(isEditing, (anyway) => saveEdit.current(anyway));
  const [editSupplierId, setEditSupplierId] = React.useState("");
  const [editBillDate, setEditBillDate] = React.useState("");
  const [editDueDate, setEditDueDate] = React.useState("");
  const [editNotes, setEditNotes] = React.useState("");
  // W-2214: the supplier's invoice no. — edited with the rest on a DRAFT, on its own once posted.
  const [editInvoiceNo, setEditInvoiceNo] = React.useState("");
  const [isEditingNumber, setIsEditingNumber] = React.useState(false);
  const [duplicate, setDuplicate] = React.useState<DuplicateVendorBillInfo | null>(null);
  const [editItems, setEditItems] = React.useState<EditLineItemRow[]>([]);

  React.useEffect(() => {
    if (bill) setTitle(bill.billNumber);
  }, [bill, setTitle]);

  // Initialise edit form from bill data
  const startEditing = React.useCallback(() => {
    if (!bill) return;
    setEditSupplierId(bill.supplierId);
    setEditBillDate(bill.billDate ? bill.billDate.slice(0, 10) : "");
    setEditDueDate(bill.dueDate ? bill.dueDate.slice(0, 10) : "");
    setEditNotes(bill.notes ?? "");
    setEditInvoiceNo(bill.supplierInvoiceNumber ?? "");
    setDuplicate(null);
    setEditItems(
      (bill.items ?? []).map((item) => ({
        key: item.id,
        id: item.id,
        unitLabel: item.unitLabel ?? null,
        locked: billLineLocked(item),
        productId: item.productId ?? "",
        description: item.description,
        touched: true,
        // On an order's bill the saved cost is the order's price: no "pieces" button until the person types one.
        ...(bill.purchaseOrder ? { orderCost: true } : { costTyped: true }),
        qty: String(item.qty),
        unitCost: String(item.unitCost),
        // A saved 1 is the "by the piece" answer: keep it, or the reopened line asks again and saves none.
        packSize: savedPackBox(item),
        sku: item.sku ?? null,
        lineTotal: item.lineTotal != null ? Number(item.lineTotal) : null,
      })),
    );
    setCostRequired(false);
    setIsEditing(true);
  }, [bill]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="h-8 w-8 animate-spin text-navy/70" />
      </div>
    );
  }

  // A failed re-read keeps the bill on screen, except when the server says it is gone.
  if (!bill || (readError as { response?: { status?: number } } | null)?.response?.status === 404) {
    return (
      <div className="flex flex-col items-center gap-4 p-12 text-center">
        <p className="text-base font-medium text-navy">Supplier bill not found.</p>
        <Button variant="secondary" href="/vendor-bills">
          Back to supplier bills
        </Button>
      </div>
    );
  }

  const total = Number(bill.totalOwed ?? 0);
  const amountPaid = Number(bill.totalPaid ?? 0);
  const balance = Math.max(0, total - amountPaid);
  const payments: VendorBillPayment[] = bill.payments ?? [];
  const status = bill.status;

  const isOverdue =
    !!bill.dueDate &&
    status !== "PAID" &&
    status !== "VOID" &&
    !!tenantToday &&
    calendarDateFromIso(bill.dueDate) < tenantToday; // SA-964 §4: the tenant's day; unknown zone claims nothing

  // Lines not linked to a product don't update stock or average costs when received.
  const billItems = bill.items ?? [];
  const unlinkedCount = billItems.filter((i) => !i.productId).length;

  // Receive affordance: DRAFT bills, paid-first bills that were never received
  // (recordPayment overwrites status — receipt truth is receivedDate), and
  // partially received bills with quantity still outstanding. Legacy received
  // bills (no per-line tracking) count as fully received.
  const outstandingQty = billItems
    .filter((i) => i.productId)
    .reduce((sum, i) => sum + lineRemaining(bill, i), 0);
  const canReceive =
    status !== "VOID" && (bill.receivedDate == null ? status !== "RECEIVED" : outstandingQty > 0);
  const receiveLabel = receiveLabelOf(bill);

  // ── Action handlers ──────────────────────────────────────────────────────────

  const handleReceive = (
    acknowledgeUnlinked = false,
    items?: ReceiveVendorBillLine[],
    acknowledgePackSizeUnknown = false,
  ) => {
    setLastAckUnlinked(acknowledgeUnlinked);
    // Not per-call mutate callbacks: those never run once the page is left.
    const done = {
      onSuccess: (updated: Awaited<ReturnType<typeof receiveBill.mutateAsync>>) => {
        receiveErrors.current.splice(0).forEach((t) => dismiss(t));
        setUnlinkedConfirm(null);
        setPackSizeConfirm(null);
        setIsReceiveOpen(false);
        setPendingReceiveItems(undefined);
        const partial = updated?.status === "PARTIAL";
        const saved = {
          title: partial ? "Partial delivery received" : "Bill marked as received",
          description: bill.purchaseOrder
            ? // A PO-linked bill is money only — the purchase order moves the stock (guard e).
              `Recorded on the bill only — stock is moved by purchase order ${bill.purchaseOrder.poNumber}, not by this bill.${
                partial ? ` The rest of bill ${bill.billNumber} stays outstanding.` : ""
              }`
            : partial
              ? `Stock updated for what arrived — the rest of bill ${bill.billNumber} stays outstanding.`
              : `Bill ${bill.billNumber} is now in Received status.`,
          variant: "success" as const,
        };
        toast(updated?.replayed ? alreadyIn(updated, bill.billNumber) : saved);
        // B562: quantity was still received for every line and costed
        // normally (the weighted-average bump uses the real currentStock,
        // independent of this) — this only flags that a product's
        // HISTORICAL cost snapshots weren't recomputed because its stock
        // ledger has a gap (usually past sales). The copy must not imply
        // the cost wasn't updated — that reads as an invitation to hand-fix
        // a value that is already correct.
        // This receive-time toast says "Ask an admin" (nothing is blocked; the cost history
        // just needs a look). The revert path's INVENTORY_LEDGER_GAP conflict is different: it
        // refuses, so its text says to void the bill and enter it again. Neither says "No
        // action needed" any more — it is one ledger gap, told honestly per surface.
        const gapsToast = costHistoryGapToast(updated?.gapsDetected, "received");
        if (gapsToast) toast(gapsToast);
      },
      onError: (err: any) => {
        // B743: lines of a case-sold product with no units per case → an explicit choice.
        const packUnknown = getPackSizeUnknownError(err);
        if (packUnknown && onPage.current) {
          setUnlinkedConfirm(null);
          setPackSizeConfirm(packUnknown);
          return;
        }
        // Unmapped lines → show the confirm dialog listing what gets skipped
        const unlinked = getUnlinkedItemsError(err);
        if (unlinked && onPage.current) {
          setUnlinkedConfirm(unlinked);
          return;
        }
        // The goods are in, or this window's delivery is out of date: close it, the bill has re-read.
        if (isSpentKey(err) || isAlreadyReceived(err)) {
          setUnlinkedConfirm(null);
          setPackSizeConfirm(null);
          setIsReceiveOpen(false);
        }
        ownedErrorToast(
          (o) => receiveErrors.current.push(toast(o)),
          err,
          () =>
            outcomeUnknown(err)
              ? {
                  title: `We don't know if the goods on ${bill.billNumber} were received`,
                  description:
                    "Press the button again to find out. The same delivery is not counted twice.",
                  variant: "error",
                }
              : {
                  title: `Failed to mark ${bill.billNumber} received`,
                  description: genericToastCopy(err),
                  variant: "error",
                },
        );
      },
    };
    receiveBill
      .mutateAsync({ id: bill.id, acknowledgeUnlinked, acknowledgePackSizeUnknown, items })
      .then(done.onSuccess, done.onError);
  };

  const handleVoid = (reason: string) => {
    voidBill.mutate(
      { id: bill.id, reason },
      {
        onSuccess: (updated) => {
          setIsVoidOpen(false);
          toast(voidSuccessToast(bill.billNumber, updated?.gapsDetected));
          // B846 sibling: a void's backdated reversal replays the product like receive does.
          const gapsToast = costHistoryGapToast(updated?.gapsDetected, "voided");
          if (gapsToast) toast(gapsToast);
        },
        onError: (err: any) => {
          // A coded refusal (e.g. INVENTORY_LEDGER_GAP) shows fixed copy that says what happened; "try again" would not help.
          setIsVoidOpen(false);
          toast(voidFailureToast(err));
        },
      },
    );
  };

  const handleRevertToDraft = () => {
    revertToDraft.mutate(bill.id, {
      onSuccess: () => {
        setIsRevertOpen(false);
        toast({
          title: "Bill reverted to draft",
          description: `Bill ${bill.billNumber} is now in Draft status. Inventory has been reversed.`,
          variant: "success",
        });
      },
      onError: (err: any) => {
        setIsRevertOpen(false);
        toast({
          title: "Failed to revert bill",
          description: genericToastCopy(err),
          variant: "error",
        });
      },
    });
  };

  const handleMovePaymentToCredit = () => {
    if (!movingPayment) return;
    movePaymentToCredit.mutate(
      { billId: bill.id, paymentId: movingPayment.id },
      {
        onSuccess: () => {
          setMovingPayment(null);
          toast({
            title: "Payment moved to supplier credit",
            description: `${fmt(Number(movingPayment.amount))} is now credit with the supplier.`,
            variant: "success",
          });
        },
        onError: (err: any) => {
          setMovingPayment(null);
          toast({
            title: "Failed to move payment",
            description: codedToastCopy(err) ?? genericToastCopy(err),
            variant: "error",
          });
        },
      },
    );
  };

  // The duplicate 409 is recoverable on the page (open that bill, or save anyway); other errors toast.
  const onNumberError = (err: any) => {
    const dup = getDuplicateVendorBillError(err);
    if (dup) {
      setDuplicate(dup.duplicate);
      return;
    }
    ownedErrorToast(toast, err, () => ({
      title: "Failed to update bill",
      description: genericToastCopy(err),
      variant: "error",
    }));
  };

  const handleSaveNumber = (allowDuplicate = false) => {
    const typed = editInvoiceNo.trim();
    // Nothing changed: close without a request or a "saved" toast.
    if (typed === (bill.supplierInvoiceNumber ?? "")) {
      setIsEditingNumber(false);
      setDuplicate(null);
      return;
    }
    updateBill.mutate(
      {
        id: bill.id,
        supplierInvoiceNumber: editInvoiceNo.trim(),
        ...(allowDuplicate ? { allowDuplicate: true } : {}),
      },
      {
        onSuccess: (saved) => {
          setIsEditingNumber(false);
          setDuplicate(null);
          // A number that only lives in Notes can't be cleared here: the bill still shows it, so say nothing.
          if ((saved?.supplierInvoiceNumber ?? "") === typed.toUpperCase().replace(/\s+/g, "")) {
            toast({ title: "Supplier's invoice no. saved", variant: "success" });
          }
        },
        onError: onNumberError,
      },
    );
  };

  const handleSaveEdit = (allowDuplicate = false) => {
    // Nothing is sent while a saved line has no cost: a blank is never booked as 0.
    if (editItems.some(costMissing)) {
      setCostRequired(true);
      return;
    }
    const items: CreateVendorBillItem[] = editItems
      .filter((row) => row.description.trim() && parseFloat(row.qty) > 0)
      .map((row) => {
        const pack = rowUnit(row).factor;
        return {
          // The server pairs rows by id and carries a lot's label and family from the stored row.
          ...(row.id ? { id: row.id } : {}),
          productId: row.productId || undefined,
          description: row.description.trim(),
          qty: parseFloat(row.qty),
          unitCost: parseFloat(row.unitCost) || 0,
          // Preserve the scan-captured fields — the server recreates lines on
          // every edit, so anything not resent is lost.
          // A stated 1 is "by the piece": send it, or the answer is gone on reopening.
          ...packToSend(pack, row),
          ...(row.sku ? { sku: row.sku } : {}),
          ...(row.lineTotal != null ? { lineTotal: row.lineTotal } : {}),
        };
      });

    updateBill.mutate(
      {
        id: bill.id,
        supplierId: editSupplierId,
        billDate: editBillDate || undefined,
        dueDate: editDueDate || undefined,
        notes: editNotes.trim() || undefined,
        supplierInvoiceNumber: editInvoiceNo.trim(),
        ...(allowDuplicate ? { allowDuplicate: true } : {}),
        // B292: a header-only bill with no added line leaves `items` out (an empty list is refused).
        ...editItemsField(items, (bill.items ?? []).length),
      },
      {
        onSuccess: () => {
          setIsEditing(false);
          toast({ title: "Bill updated", variant: "success" });
        },
        onError: (err: any) => {
          if (getDuplicateVendorBillError(err)) return onNumberError(err);
          // B469: a negative-cost (discount/deposit) line is allowed, but the
          // bill as a whole still can't net negative — surface that specific
          // server refusal in plain language instead of its raw message.
          const description =
            err?.response?.data?.code === "MONEY_INVARIANT"
              ? "These lines net to a negative amount — if this is a credit memo, record it as a supplier credit."
              : genericToastCopy(err);
          toast({ title: "Failed to update bill", description, variant: "error" });
        },
      },
    );
  };

  saveEdit.current = handleSaveEdit;

  // mutateAsync, not per-call callbacks: those never run once the page is left.
  const handleRecordPayment = async (data: PaymentFormState) => {
    const amount = parseFloat(data.amount);
    try {
      const saved = await recordPayment.mutateAsync({
        id: bill.id,
        method: data.method,
        amount,
        reference: data.reference.trim() || undefined,
        notes: data.notes.trim() || undefined,
      });
      setIsPaymentOpen(false);
      savePrefs.mutate({ [PREF.paymentLastMethod]: data.method });
      const said = saved.replayed
        ? alreadySaved(fmt(amount))
        : { title: "Payment recorded", description: `Payment of ${fmt(amount)} recorded.` };
      toast({
        ...said,
        title: onPage.current ? said.title : `${said.title} on ${bill.billNumber}`,
        variant: "success",
      });
    } catch (err) {
      if (isSpentKey(err)) setIsPaymentOpen(false); // the first try is saved: look first
      ownedErrorToast(toast, err, () =>
        paymentFailureToast(
          err,
          `Check the payments on bill ${bill.billNumber} before you pay again.`,
          bill.billNumber,
        ),
      );
      return outcomeUnknown(err);
    }
  };

  // ── Computed edit total ───────────────────────────────────────────────────────
  const editTotal = roundMoney(
    editItems.reduce(
      (s, row) => s + (parseFloat(row.qty) || 0) * (parseFloat(row.unitCost) || 0),
      0,
    ),
  );

  return (
    <div className="space-y-5 p-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="mono text-2xl font-bold text-navy">{bill.billNumber}</h2>
            {status === "DRAFT" && unlinkedCount > 0 && (
              <span className="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-800">
                {unlinkedCount} unlinked {unlinkedCount === 1 ? "item" : "items"}
              </span>
            )}
            <Badge status={status} />
            {isOverdue && (
              <span className="inline-flex items-center rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-semibold text-red-700">
                Overdue
              </span>
            )}
          </div>
          <p className="mt-1.5 text-sm text-navy/70">
            {bill.supplier?.name ?? "—"} · billed {fmtCalendarDate(bill.billDate ?? bill.createdAt)}
            {bill.dueDate && ` · due ${fmtCalendarDate(bill.dueDate)}`}
          </p>
        </div>

        {/* Action buttons based on status */}
        <div className="flex flex-wrap items-center gap-2">
          {status === "DRAFT" && !isEditing && (
            <>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Pencil className="h-4 w-4" />}
                onClick={startEditing}
              >
                Edit
              </Button>
              <Button
                size="sm"
                leftIcon={<PackageCheck className="h-4 w-4" />}
                onClick={() => setIsReceiveOpen(true)}
                loading={receiveBill.isPending}
              >
                Mark received
              </Button>
              <Button
                size="sm"
                variant="danger"
                leftIcon={<Ban className="h-4 w-4" />}
                onClick={() => setIsVoidOpen(true)}
              >
                Void
              </Button>
            </>
          )}

          {status === "DRAFT" && isEditing && (
            <>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<X className="h-4 w-4" />}
                onClick={() => setIsEditing(false)}
                disabled={updateBill.isPending}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                leftIcon={<Save className="h-4 w-4" />}
                onClick={() => saving.press()}
                loading={updateBill.isPending || saving.waiting}
              >
                Save changes
              </Button>
            </>
          )}

          {(status === "RECEIVED" || status === "PARTIAL") && (
            <>
              {canReceive && (
                <Button
                  size="sm"
                  leftIcon={<PackageCheck className="h-4 w-4" />}
                  onClick={() => setIsReceiveOpen(true)}
                  loading={receiveBill.isPending}
                >
                  {receiveLabel}
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<RotateCcw className="h-4 w-4" />}
                onClick={() => setIsRevertOpen(true)}
                disabled={revertToDraft.isPending}
              >
                Revert to draft
              </Button>
              <WriteButton
                size="sm"
                leftIcon={<CreditCard className="h-4 w-4" />}
                onClick={() => setIsPaymentOpen(true)}
              >
                Record payment
              </WriteButton>
              <WriteButton
                size="sm"
                variant="danger"
                leftIcon={<Ban className="h-4 w-4" />}
                onClick={() => setIsVoidOpen(true)}
                disabled={voidBill.isPending}
              >
                Void
              </WriteButton>
              <ReadOnlyHint />
            </>
          )}

          {status === "PAID" &&
            (canReceive ? (
              <Button
                size="sm"
                leftIcon={<PackageCheck className="h-4 w-4" />}
                onClick={() => setIsReceiveOpen(true)}
                loading={receiveBill.isPending}
              >
                {receiveLabel}
              </Button>
            ) : (
              <span className="text-sm italic text-navy/70">This bill is fully paid.</span>
            ))}

          {status === "VOID" && (
            <span className="text-sm italic text-navy/70">This bill is void.</span>
          )}
        </div>
      </div>

      {/* Unmapped-items warning: costs only sync for product-linked lines */}
      {status === "DRAFT" &&
        ((bill.items ?? []).length === 0 || (bill.items ?? []).some((i) => !i.productId)) && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <PackageCheck className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              {(bill.items ?? []).length === 0
                ? "This bill has no line items — receiving it will not update any inventory or product costs. "
                : "Some line items are not linked to a product and will not update inventory or costs when received. "}
              Use <span className="font-semibold">Edit</span> to map items to products so average
              costs stay accurate.
            </p>
          </div>
        )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        {/* ── Bill detail (2/3) ── */}
        <div className="space-y-5 lg:col-span-2">
          <Card>
            {duplicate && (
              <div className="mb-4">
                <DuplicateBillBanner
                  duplicate={duplicate}
                  disabled={updateBill.isPending}
                  invoiceNumber={editInvoiceNo}
                  actionLabel="Save anyway"
                  onCreateAnyway={() => (isEditing ? saving.press(true) : handleSaveNumber(true))}
                />
              </div>
            )}
            {/* Supplier info & dates — view or edit mode */}
            {isEditing ? (
              <div className="mb-6 space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-4">
                    <div>
                      <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-navy/70">
                        Supplier
                      </label>
                      <SupplierSelect
                        value={editSupplierId}
                        onChange={setEditSupplierId}
                        suppliers={suppliers}
                        placeholder="Select supplier…"
                        className="h-10"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="bill-edit-supplier-invoice-no"
                        className="mb-1 block text-xs font-semibold uppercase tracking-wider text-navy/70"
                      >
                        Supplier&apos;s invoice no.
                      </label>
                      <input
                        id="bill-edit-supplier-invoice-no"
                        type="text"
                        value={editInvoiceNo}
                        onChange={(e) => {
                          setEditInvoiceNo(e.target.value);
                          setDuplicate(null);
                        }}
                        className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                      />
                      <p className="mt-1 text-xs normal-case text-navy/60">
                        The number printed on their invoice
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-navy/70">
                        Bill date
                      </label>
                      <input
                        type="date"
                        value={editBillDate}
                        onChange={(e) => setEditBillDate(e.target.value)}
                        className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-navy/70">
                        Due date
                      </label>
                      <input
                        type="date"
                        value={editDueDate}
                        onChange={(e) => setEditDueDate(e.target.value)}
                        className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                      />
                    </div>
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-navy/70">
                    Notes
                  </label>
                  <textarea
                    rows={2}
                    value={editNotes}
                    onChange={(e) => setEditNotes(e.target.value)}
                    placeholder="Internal notes…"
                    className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:outline-none focus:ring-2 focus:ring-brand-500"
                  />
                </div>
              </div>
            ) : (
              <div className="mb-6 grid grid-cols-1 gap-6 sm:grid-cols-2">
                <div>
                  <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                    Supplier
                  </p>
                  <p className="text-sm font-semibold text-navy">
                    {bill.supplier?.id ? (
                      <Link
                        href={`/suppliers/${bill.supplier.id}`}
                        className="hover:text-brand-600 hover:underline"
                      >
                        {bill.supplier.name}
                      </Link>
                    ) : (
                      "—"
                    )}
                  </p>
                  {bill.supplier?.contactName && (
                    <p className="text-sm text-navy/70">{bill.supplier.contactName}</p>
                  )}
                  {bill.supplier?.address && (
                    <p className="mt-1 text-xs text-navy/70 whitespace-pre-line">
                      {bill.supplier.address}
                    </p>
                  )}
                  {/* W-2214: the number printed on the supplier's invoice; editable on its own once posted. */}
                  {isEditingNumber ? (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <label htmlFor="bill-number-inline" className="sr-only">
                        Supplier&apos;s invoice no.
                      </label>
                      <input
                        id="bill-number-inline"
                        type="text"
                        value={editInvoiceNo}
                        onChange={(e) => {
                          setEditInvoiceNo(e.target.value);
                          setDuplicate(null);
                        }}
                        className="h-9 w-44 rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                      />
                      <Button
                        size="sm"
                        onClick={() => handleSaveNumber()}
                        loading={updateBill.isPending}
                      >
                        Save
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={updateBill.isPending}
                        onClick={() => {
                          setIsEditingNumber(false);
                          setDuplicate(null);
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <p className="mt-3 text-sm text-navy/70">
                      <span className="font-medium text-navy">Supplier&apos;s invoice no.:</span>{" "}
                      {bill.supplierInvoiceNumber || "—"}
                      {status !== "DRAFT" && status !== "VOID" && (
                        <button
                          type="button"
                          className="ml-2 text-xs font-medium text-brand-600 hover:underline"
                          onClick={() => {
                            setEditInvoiceNo(bill.supplierInvoiceNumber ?? "");
                            setDuplicate(null);
                            setIsEditingNumber(true);
                          }}
                        >
                          Edit
                        </button>
                      )}
                    </p>
                  )}
                </div>
                <div>
                  <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                    Bill Details
                  </p>
                  <p className="text-sm text-navy/70">
                    <span className="font-medium text-navy">Bill #:</span> {bill.billNumber}
                  </p>
                  {bill.purchaseOrder && (
                    <p className="text-sm text-navy/70">
                      <span className="font-medium text-navy">PO #:</span>{" "}
                      {bill.purchaseOrder.poNumber}
                    </p>
                  )}
                  <p className="text-sm text-navy/70">
                    <span className="font-medium text-navy">Bill date:</span>{" "}
                    {fmtCalendarDate(bill.billDate ?? bill.createdAt)}
                  </p>
                  <p
                    className={cn(
                      "text-sm",
                      isOverdue ? "text-red-600 font-semibold" : "text-navy/70",
                    )}
                  >
                    <span className="font-medium text-navy">Due date:</span>{" "}
                    {fmtCalendarDate(bill.dueDate)}
                    {isOverdue && " (Overdue)"}
                  </p>
                </div>
              </div>
            )}

            {/* Line items — view or edit mode */}
            {isEditing ? (
              <div className="border-t border-surface-border pt-4">
                <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Line items
                </p>
                <EditLineItems
                  orderId={bill.purchaseOrder?.id}
                  items={editItems}
                  onChange={setEditItems}
                  supplierName={bill.supplier?.name}
                  costRequired={costRequired}
                  onLookup={saving.onLookup}
                />
                <div className="mt-3 flex justify-end">
                  <span className="text-sm font-bold text-navy">Total: {fmt(editTotal)}</span>
                </div>
              </div>
            ) : (
              <div className="border-t border-surface-border pt-4">
                <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <p className="eyebrow-label">Line items</p>
                  <span className="text-xs text-navy/70">
                    unlinked lines don&apos;t update stock or costs until mapped
                  </span>
                </div>
                <div className="-mx-6 overflow-x-auto">
                  <table className="w-full min-w-[560px] border-t border-surface-border text-sm">
                    <thead className="border-b border-surface-border bg-surface-raised">
                      <tr>
                        <th className="px-6 py-2.5 text-left text-xs font-medium text-navy/70">
                          Bill Line (as scanned)
                        </th>
                        <th className="px-4 py-2.5 text-left text-xs font-medium text-navy/70">
                          Mapped Product
                        </th>
                        <th className="px-4 py-2.5 text-right text-xs font-medium text-navy/70">
                          Qty
                        </th>
                        <th className="px-4 py-2.5 text-right text-xs font-medium text-navy/70">
                          Unit Cost
                        </th>
                        <th className="px-6 py-2.5 text-right text-xs font-medium text-navy/70">
                          Amount
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-surface-border">
                      {billItems.map((item) => {
                        const unlinked = !item.productId;
                        // Undefined unless this line's mapped product is a
                        // splittable generic (has variants, isn't itself one).
                        const variantHint = item.product
                          ? (item.product as NonNullable<VendorBillItem["product"]> &
                              MappedProductVariantHint)
                          : undefined;
                        const showVariantHint =
                          !!variantHint &&
                          !variantHint.parentProductId &&
                          !!variantHint._count?.variants;
                        return (
                          <tr
                            key={item.id}
                            className={cn(
                              unlinked
                                ? "bg-amber-50 shadow-[inset_3px_0_0_theme(colors.amber.400)]"
                                : "hover:bg-surface-raised",
                            )}
                          >
                            <td className="px-6 py-3 text-navy">
                              <span className="inline-flex items-start gap-1.5">
                                {unlinked && (
                                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                                )}
                                <span>{item.description}</span>
                              </span>
                            </td>
                            <td className="px-4 py-3">
                              {item.product ? (
                                <div className="space-y-1">
                                  <span className="inline-flex items-center gap-1.5 text-navy">
                                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />
                                    {item.product.name}
                                  </span>
                                  {showVariantHint && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setVariantSplitProductId(variantHint!.id);
                                        setVariantSplitPool(lineReceivedBaseUnits(bill, item));
                                      }}
                                      title="This generic has variants — optionally split the stock received on this line into them. Never required; unsplit units simply stay on the generic."
                                      className="block rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-200"
                                    >
                                      Generic — split into variants?
                                    </button>
                                  )}
                                </div>
                              ) : (
                                <span className="text-xs font-medium text-amber-700">
                                  Not mapped
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right text-navy/70">
                              {item.qty}
                              {billLineUnit(item).boxed && (
                                <span className="block text-[11px] text-navy/50">
                                  × {billLineUnit(item).factor} pcs
                                </span>
                              )}
                              {item.qtyReceived != null &&
                                Number(item.qtyReceived) < Number(item.qty) && (
                                  <span className="block text-[11px] font-medium text-amber-700">
                                    {Number(item.qtyReceived)} received
                                  </span>
                                )}
                            </td>
                            <td className="px-4 py-3 text-right text-navy/70">
                              <span className="money">{fmt(Number(item.unitCost))}</span>
                              {billLineUnit(item).boxed && (
                                <span className="block text-[11px] text-navy/50">
                                  {billLineUnit(item).stated ? "per lot" : "per case"}
                                </span>
                              )}
                            </td>
                            <td className="px-6 py-3 text-right text-navy">
                              <span className="money">
                                {fmt(Number(item.qty) * Number(item.unitCost))}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {unlinkedCount > 0 && (
                  <p className="mt-3 flex items-start gap-1.5 text-xs text-navy/70">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                    {unlinkedCount} {unlinkedCount === 1 ? "line is" : "lines are"} not mapped to a
                    product. Use <span className="font-semibold text-navy">Edit</span> to map them
                    so average costs stay accurate.
                  </p>
                )}
              </div>
            )}

            {/* Totals */}
            {!isEditing && (
              <div className="mt-4 border-t border-surface-border pt-4">
                <div className="ml-auto w-56 space-y-2 text-sm">
                  <div className="flex justify-between border-t border-surface-border pt-2 text-base font-bold text-navy">
                    <span>Total</span>
                    <span>{fmt(total)}</span>
                  </div>
                  {amountPaid > 0 && (
                    <div className="flex justify-between text-success">
                      <span className="font-medium">Amount paid</span>
                      <span className="font-bold">-{fmt(amountPaid)}</span>
                    </div>
                  )}
                  <div
                    className={cn(
                      "flex justify-between border-t border-surface-border pt-2 text-base font-bold",
                      balance > 0 ? "text-danger" : "text-success",
                    )}
                  >
                    <span>Balance due</span>
                    <span>{fmt(balance)}</span>
                  </div>
                </div>
              </div>
            )}

            {/* Notes */}
            {!isEditing && bill.notes && (
              <div className="mt-4 border-t border-surface-border pt-4">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Notes
                </p>
                <p className="text-sm text-navy/70 whitespace-pre-line">{bill.notes}</p>
              </div>
            )}
          </Card>
        </div>

        {/* ── Sidebar (1/3) ── */}
        <div className="space-y-4">
          {/* Payment history */}
          <Card title="Payment history">
            {payments.length === 0 ? (
              <p className="text-sm text-navy/70">No payments recorded.</p>
            ) : (
              <ul className="-mx-6 -mb-6 divide-y divide-surface-border">
                {payments.map((pmt) => (
                  <li key={pmt.id} className="flex items-start gap-3 px-6 py-4">
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-success-bg">
                      <CheckCircle2 className="h-4 w-4 text-success" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-navy">
                          {fmt(Number(pmt.amount))}
                        </span>
                        <span className="text-xs text-navy/70">{fmtDate(pmt.createdAt)}</span>
                      </div>
                      <p className="mt-0.5 text-xs text-navy/70">
                        {paymentMethodLabel(pmt.method)}
                        {pmt.reference && ` · ${pmt.reference}`}
                      </p>
                      {pmt.notes && <p className="mt-0.5 text-xs text-navy/70">{pmt.notes}</p>}
                      {isMovableBillPayment(pmt) && !isEditing && (
                        <WriteButton
                          variant="link"
                          size="sm"
                          className="mt-1"
                          onClick={() => setMovingPayment(pmt)}
                        >
                          Move to supplier credit
                        </WriteButton>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {(status === "RECEIVED" || status === "PARTIAL") && !isEditing && (
              <div className="mt-4">
                <WriteButton
                  variant="secondary"
                  size="sm"
                  className="w-full"
                  leftIcon={<CreditCard className="h-4 w-4" />}
                  onClick={() => setIsPaymentOpen(true)}
                >
                  Record payment
                </WriteButton>
              </div>
            )}
          </Card>

          {/* Bill summary (KV) */}
          <Card title="Bill">
            <dl className="text-sm">
              <div className="flex justify-between gap-3 border-b border-surface-border py-2">
                <dt className="text-navy/70">Supplier</dt>
                <dd className="text-right font-medium text-navy">{bill.supplier?.name ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-3 border-b border-surface-border py-2">
                <dt className="text-navy/70">Bill date</dt>
                <dd className="text-right font-medium text-navy">
                  {fmtCalendarDate(bill.billDate ?? bill.createdAt)}
                </dd>
              </div>
              <div className="flex justify-between gap-3 border-b border-surface-border py-2">
                <dt className="text-navy/70">Due date</dt>
                <dd
                  className={cn("text-right font-medium", isOverdue ? "text-danger" : "text-navy")}
                >
                  {fmtCalendarDate(bill.dueDate)}
                </dd>
              </div>
              <div className="flex justify-between gap-3 border-b border-surface-border py-2">
                <dt className="text-navy/70">Total</dt>
                <dd className="money text-right font-semibold text-navy">
                  {fmt(isEditing ? editTotal : total)}
                </dd>
              </div>
              {!isEditing && (
                <div className="flex justify-between gap-3 py-2">
                  <dt className="text-navy/70">Balance</dt>
                  <dd
                    className={cn(
                      "money text-right font-semibold",
                      balance > 0 ? "text-danger" : "text-success",
                    )}
                  >
                    {fmt(balance)}
                  </dd>
                </div>
              )}
            </dl>
          </Card>

          {/* W-1504 PR1: this bill's History. A 403 (no FINANCE group) renders nothing. */}
          <AuditHistoryPanel entityType="VendorBill" entityId={bill.id} />
        </div>
      </div>

      {/* Modals */}
      <RecordPaymentModal
        isOpen={isPaymentOpen}
        onClose={() => setIsPaymentOpen(false)}
        onRecord={handleRecordPayment}
        balance={balance}
        isPending={recordPayment.isPending}
        defaultMethod={(prefs?.[PREF.paymentLastMethod] as PaymentFormState["method"]) ?? "ACH"}
      />

      <VoidConfirmModal
        isOpen={isVoidOpen}
        onClose={() => setIsVoidOpen(false)}
        onConfirm={handleVoid}
        billNumber={bill.billNumber}
        isPending={voidBill.isPending}
        received={bill.receivedDate != null && !bill.purchaseOrderId}
      />

      <MovePaymentModal
        payment={movingPayment}
        billStatus={bill.status}
        onClose={() => setMovingPayment(null)}
        onConfirm={handleMovePaymentToCredit}
        isPending={movePaymentToCredit.isPending}
      />

      <RevertToDraftModal
        isOpen={isRevertOpen}
        onClose={() => setIsRevertOpen(false)}
        onConfirm={handleRevertToDraft}
        billNumber={bill.billNumber}
        isPending={revertToDraft.isPending}
      />

      <ReceiveBillModal
        bill={bill}
        isOpen={isReceiveOpen}
        onClose={() => setIsReceiveOpen(false)}
        onConfirm={(items) => {
          setPendingReceiveItems(items);
          handleReceive(false, items);
        }}
        isPending={receiveBill.isPending}
        answerLost={!!receiveBill.error && outcomeUnknown(receiveBill.error)}
      />

      <UnlinkedItemsModal
        payload={unlinkedConfirm}
        onClose={() => setUnlinkedConfirm(null)}
        onConfirm={() => handleReceive(true, pendingReceiveItems)}
        isPending={receiveBill.isPending}
      />

      <PackSizeUnknownModal
        payload={packSizeConfirm}
        onClose={() => setPackSizeConfirm(null)}
        onFixCaseSizes={
          status === "DRAFT"
            ? () => {
                setPackSizeConfirm(null);
                setIsReceiveOpen(false);
                startEditing();
              }
            : null
        }
        onReceiveLoose={() => handleReceive(lastAckUnlinked, pendingReceiveItems, true)}
        isPending={receiveBill.isPending}
      />

      {/* Variant-split modal (PR-D) — same component as the product detail
          page and the Inventory Stock tab row action. Pool = this line's
          received qty (converted to pieces), not the parent's full stock, so
          splitting one bill doesn't offer up stock another line contributed.
          Always skippable — never blocks receiving. */}
      {variantSplitProductId && variantSplitProduct && (
        <VariantSplitModal
          parent={{
            id: variantSplitProduct.id,
            name: variantSplitProduct.name,
            currentStock: Number(variantSplitProduct.currentStock ?? 0),
            averageCost:
              variantSplitProduct.averageCost != null
                ? Number(variantSplitProduct.averageCost)
                : null,
            unitsPerBox: variantSplitProduct.unitsPerBox ?? null,
            costingMethod: variantSplitProduct.costingMethod,
          }}
          pool={variantSplitPool}
          onClose={() => setVariantSplitProductId(null)}
          onSuccess={() => setVariantSplitProductId(null)}
        />
      )}
    </div>
  );
}
