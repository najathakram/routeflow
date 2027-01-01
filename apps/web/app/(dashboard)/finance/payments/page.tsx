"use client";

import React from "react";
import { roundMoney } from "@routeflow/pricing";
import { useRouter } from "next/navigation";
import { Paperclip, ArrowUp, ArrowDown, ChevronRight } from "lucide-react";
import { CustomerSearchPicker } from "../../orders/_components/CustomerSearchPicker";
import { OrdersMoreMenu } from "../../orders/_components/OrdersMoreMenu";
import { useDebounce } from "@/lib/hooks/useDebounce";
import { RecordCard, RecordCardList } from "@/components/RecordCard";
import { MovedToCredit } from "@/components/MovedToCredit";
import { FiltersDisclosure, activeFilterCount } from "@/components/FiltersDisclosure";
import { ColumnPicker } from "@/components/list-kit/ColumnPicker";
import type { ListKitColumn } from "@/components/list-kit/useListKit";
import { useBusinessColumns } from "@/lib/hooks/useBusinessColumns";
import { usePageTitle } from "@/lib/page-title-context";
import { useUrlSearch } from "@/lib/hooks/useUrlSearch";
import { useUrlPage, useResetPageOnChange, useClampPage } from "@/lib/hooks/useUrlPage";
import {
  useInvoicePayments,
  useVoidPayment,
  useExportPayments,
  useRecordPaymentStandalone,
  useUploadPaymentImage,
  type PaymentListParams,
  type StandalonePaymentDto,
} from "@/lib/api/invoices";
import { allocationsOfPlan } from "@/lib/api/payment-preview";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import {
  PaymentPlanSection,
  handlePlanSaveError,
  planBlocked,
  shownPlan,
  usePaymentPlanForm,
} from "@/components/PaymentPlanSection";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { useAuth } from "@/lib/auth-context";
import { useDuplicatePaymentWarning } from "@/lib/duplicate-payment-ref";
import { dayClosedCopy } from "@/lib/day-closed-copy";
import { withWriteOffGrowConfirm, writtenOffLockedCopy } from "@/lib/written-off-locked";
import { useCustomers } from "@/lib/api/customers";
import { useToast, EmptyState, Button, Badge, Select, Modal, cn } from "@routeflow/ui/web";
import Link from "next/link";
import { fmt } from "@/lib/formatting";
import { tenantTodayIso, useResyncOnZone, useTenantTimeZone } from "@/lib/tenant-timezone";
import { useIsoDate } from "@/lib/day-label";
import {
  SELECTABLE_PAYMENT_METHODS,
  ALL_PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS as METHOD_LABELS,
  PAYMENT_METHOD_COLORS as METHOD_COLORS,
  BANK_DATE_LABEL,
  type PaymentCheckFields,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";
import { PaymentMethodPicker, checkFieldsOf } from "@/components/PaymentMethodPicker";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";
import {
  PAYMENT_PHOTO_LATER_COPY,
  finishFoundPayment,
  forgetPaymentProof,
  paymentKeyScope,
  rememberPaymentProof,
  usePaymentSubmitKey,
} from "@/lib/payment-submit-key";
import { usePaymentStatusCheck } from "@/lib/use-payment-status-check";
import { PaymentStatusCheck } from "@/components/PaymentStatusCheck";
import { staffMay, type PaymentStatus } from "@routeflow/types";
import { PAYMENT_STATUS_COPY } from "@routeflow/types/payment-submit-key";

// ─── Constants ─────────────────────────────────────────────────────────────────

const fieldCls =
  "w-full rounded-lg border border-surface-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500";

// W-3913: what a business may hide on this list, in the table's order. The phone cards follow the same choice.
const PAYMENT_COLUMNS: readonly ListKitColumn[] = [
  { id: "paidAt", label: "Date", hideable: true },
  { id: "settledAt", label: "Bank date", hideable: true },
  { id: "paymentNumber", label: "Payment #", hideable: false },
  { id: "invoices", label: "Invoice(s)", hideable: true },
  { id: "customer", label: "Customer", hideable: true },
  { id: "method", label: "Method", hideable: true },
  { id: "reference", label: "Reference", hideable: true },
  { id: "status", label: "Status", hideable: false },
  { id: "amount", label: "Amount", hideable: true },
];
// The columns whose header sorts; their ids are the API's sort names.
const SORTS = ["paidAt", "settledAt", "paymentNumber", "method", "amount"];

const BANK_DATE_HELP =
  "When the funds actually landed in your account — e.g. a post-dated check's clearing date. Leave blank if unknown.";

// A payment can land on the open statuses (isOpenInvoiceStatus). Filtered CLIENT-side: ListInvoicesDto
// validates `status` as a single enum value, so a comma-list 400s server-side (mirrors mobile payments/record).

// ─── Sort helper ───────────────────────────────────────────────────────────────

function SortIcon({ col, sortBy, sortDir }: { col: string; sortBy: string; sortDir: string }) {
  if (sortBy !== col) return <span className="ml-1 text-navy/30">⇅</span>;
  return <span className="ml-1">{sortDir === "asc" ? "↑" : "↓"}</span>;
}

// ─── Record Payment Modal ──────────────────────────────────────────────────────

/** What a row prints: a receipt's whole total when it settled several invoices, else the payment's own amount. */
const shownPayment = (p: {
  amount: number;
  status?: string;
  receiptGroup?: { total: number } | null;
}) => ({ amount: p.receiptGroup ? p.receiptGroup.total : p.amount, status: p.status });

/** A labelled amount input (the two money fields of the Record payment form). */
function MoneyField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div>
      <label className="mb-1.5 block text-sm font-medium text-navy">{label}</label>
      <input
        type="number"
        step="0.01"
        min="0"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="0.00"
        className={fieldCls}
      />
    </div>
  );
}

function RecordPaymentModal({ onClose }: { onClose: () => void }) {
  const { toast } = useToast();
  const router = useRouter();
  const { user } = useAuth();
  const record = useRecordPaymentStandalone();
  const [customerId, setCustomerId] = React.useState("");
  // SA-824: the holder scope is the writer + target (`standalone:<customerId>`), shared with
  // CustomerRecordPaymentModal, resolved when the customer is chosen: no key exists before that. One key per
  // open, kept across a Cancel -> reopen while the outcome is unknown.
  const keyScope = customerId ? paymentKeyScope.standalone(customerId) : null;
  const paymentKey = usePaymentSubmitKey(true, keyScope);
  const uploadPaymentImage = useUploadPaymentImage({ localErrorToast: true });
  // SA-824: an unknown outcome offers "Check payment status"; found closes like a 2xx, and attaches the
  // selected proof photo to the found payment (the same upload the 2xx path runs).
  const statusCheck = usePaymentStatusCheck(paymentKey, async (payment) => {
    let photoError: unknown;
    // No scope (no customer chosen) means no key and no remembered proof: skip the lookup.
    const photo = keyScope
      ? await finishFoundPayment<File>(keyScope, payment, (paymentId, f) =>
          uploadPaymentImage.mutateAsync({ paymentId, file: f }).catch((err) => {
            photoError = err;
            throw err;
          }),
        )
      : "none";
    toast(
      photo === "later"
        ? { title: PAYMENT_PHOTO_LATER_COPY, variant: "info" }
        : { title: PAYMENT_STATUS_COPY.recorded, variant: "success" },
    );
    if (photo === "failed") {
      toast({
        title: "Payment saved, image upload failed",
        description: `${genericToastCopy(photoError)} You can attach it later from the payment detail page.`,
        variant: "error",
      });
    }
    onClose();
  });
  // W-2084: the house search picker (as Create order), not a 200-row select. Payments keep `useCustomers`: an inactive
  // customer still pays and holds credit.
  const [customerSearch, setCustomerSearch] = React.useState("");
  const [customerListOpen, setCustomerListOpen] = React.useState(true);
  const [pickedName, setPickedName] = React.useState("");
  const debouncedCustomerSearch = useDebounce(customerSearch.trim(), 300);
  const customersRead = useCustomers(
    { search: debouncedCustomerSearch || undefined, limit: 20 },
    { enabled: !!debouncedCustomerSearch },
  );
  const customerInputRef = React.useRef<HTMLInputElement>(null);
  const [showMore, setShowMore] = React.useState(false);
  // An attempt for this customer is unknown or in flight: never re-scope it to another customer.
  const customerLocked = paymentKey.hasUnknown();
  const [totalAmount, setTotalAmount] = React.useState("");
  const [bankCharges, setBankCharges] = React.useState("");
  const zone = useTenantTimeZone(); // SA-943: the business's today, not the UTC day
  const [paidAt, setPaidAt] = React.useState(() => tenantTodayIso(zone));
  useResyncOnZone(zone, tenantTodayIso, paidAt, setPaidAt);
  const [settledAt, setSettledAt] = React.useState("");
  const [method, setMethod] = React.useState<SelectablePaymentMethod>("CASH");
  const [check, setCheck] = React.useState<PaymentCheckFields>({});
  const [reference, setReference] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  // W-1503 A5c: the invoice table is the server's plan, as on the customer form (A5). Typed amounts are pins; the
  // screen never orders, fills or clamps invoices itself (REG-B838 / REG-B1002: the planner refuses what is over).
  const deniedGroups = useDeniedGroups();
  const mayHand = staffMay(user?.role, "SPLIT_PAYMENT_BY_HAND", deniedGroups);
  const form = usePaymentPlanForm({ customerId, totalAmount, mayHand });
  const { total, excess } = form;
  const blocked = planBlocked(form) || statusCheck.unknown;

  const customers: Array<{ id: string; businessName: string; contactName?: string | null }> =
    customersRead.data?.data ?? [];
  const customersAnswered =
    debouncedCustomerSearch.length > 0 &&
    customersRead.data !== undefined &&
    !customersRead.isFetching;
  const pickCustomer = (c: { id: string; businessName: string }) => {
    if (paymentKey.hasUnknown()) return; // SA-824: never re-scope an unknown attempt
    setCustomerId(c.id);
    setPickedName(c.businessName);
    setCustomerListOpen(false);
    form.setPins({}); // amounts set for one customer's invoices never carry to another's
  };
  const changeCustomer = () => {
    if (paymentKey.hasUnknown()) return;
    duplicate.drop(); // W-2937: the form keeps the amount and reference, so the old customer's message goes
    setCustomerId("");
    setPickedName("");
    setCustomerSearch("");
    setCustomerListOpen(true);
    form.setPins({});
  };

  const duplicate = useDuplicatePaymentWarning(customerId); // W-2937
  const handleSave = async (status: "DRAFT" | "PAID", recordAnyway = false) => {
    if (paymentKey.hasUnknown()) return; // SA-824: the status check comes before any new attempt
    if (!customerId || !keyScope) {
      toast({ title: "Select a customer", variant: "error" });
      return;
    }
    if (!total || total <= 0) {
      toast({ title: "Enter a valid amount", variant: "error" });
      return;
    }
    // The save sends the current answer itself (ready: nothing newer is loading), never a plan from an earlier render.
    const shown = shownPlan(form);
    if (blocked || !shown) return;
    duplicate.drop(); // W-2937: a new save takes the old message away
    // X1: bind TMethod to web's enterable subset at the use site — `method`
    // is now typed `SelectablePaymentMethod` above, so this compiles without
    // the `as any` the loosened (generic, `TMethod = string`) shared DTO used
    // to force here.
    const dto: StandalonePaymentDto<SelectablePaymentMethod> = {
      customerId,
      totalAmount: roundMoney(total),
      method,
      paidAt,
      settledAt: settledAt || undefined,
      bankCharges: bankCharges ? parseFloat(bankCharges) : undefined,
      ...checkFieldsOf(check),
      reference: method === "CHECK" ? undefined : reference || undefined,
      notes: notes || undefined,
      status,
      ...(recordAnyway ? { recordAnyway: true } : {}),
      allocations: allocationsOfPlan(shown),
    };
    rememberPaymentProof(keyScope, file); // so a status check that finds the payment can attach it
    try {
      const res = await record.mutateAsync({ ...dto, submitKey: paymentKey });
      forgetPaymentProof(keyScope);
      // Best-effort: the payment already succeeded — an image-upload failure
      // must never look like the payment itself failed. The server anchors the
      // image on the group id, so uploading against the first allocation row
      // makes it visible from every row in the group.
      const createdPaymentId = res.payments[0]?.id;
      toast({
        title: `Payment ${status === "DRAFT" ? "saved as draft" : "recorded"}`,
        variant: "success",
        // M1-03: "what did it pay for?" is one click: the receipt of the payment just written.
        ...(createdPaymentId
          ? {
              duration: 8000,
              action: {
                label: "View receipt",
                onClick: () => router.push(`/finance/payments/${createdPaymentId}`),
              },
            }
          : {}),
      });
      if (file && createdPaymentId) {
        try {
          await uploadPaymentImage.mutateAsync({ paymentId: createdPaymentId, file });
        } catch (err) {
          toast({
            title: "Payment saved, image upload failed",
            description: `${genericToastCopy(err)} You can attach it later from the payment detail page.`,
            variant: "error",
          });
        }
      }
      onClose();
    } catch (err: unknown) {
      // M1-09: balances or open invoices moved since the preview; a hand split refused (W-1503 A3).
      if (handlePlanSaveError(form, err, toast)) return;
      // Row 498: a duplicate reference names the existing payment; staff may "Record anyway".
      if (duplicate.warn(err, user?.role, () => void handleSave(status, true))) return;
      toast({
        title: "Failed to record payment",
        description: genericToastCopy(err),
        variant: "error",
      });
    }
  };

  return (
    // W-2088: the shared Radix dialog (role=dialog, focus trap, Escape, header X), not a hand-rolled overlay.
    <Modal
      open
      onClose={onClose}
      title="Record payment"
      className="max-w-2xl"
      // A stray click (the backdrop, the "Record anyway" toast) never discards a half-filled payment.
      onInteractOutside={(e) => e.preventDefault()}
      // Open at the top on the customer field: focus without scrolling, so the body never starts scrolled.
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        customerInputRef.current?.focus({ preventScroll: true });
      }}
      onEscapeKeyDown={(e) => {
        // Escape with the customer list OPEN closes just the list (typed text kept), as in Create order (K3).
        if (
          customerListOpen &&
          !customerId &&
          customerSearch &&
          (customers.length > 0 || customersAnswered)
        ) {
          e.preventDefault();
          setCustomerListOpen(false);
        }
      }}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="secondary"
            onClick={() => handleSave("DRAFT")}
            // B1385: a draft cannot carry a leftover (it would become spendable credit); save as paid, or allocate it all
            disabled={record.isPending || blocked || excess > 0.001}
            title={excess > 0.001 ? "Allocate the full amount to save as a draft" : undefined}
          >
            Save as draft
          </Button>
          <Button
            onClick={() => handleSave("PAID")}
            disabled={record.isPending || blocked}
            loading={record.isPending}
          >
            {record.isPending ? "Saving…" : "Save as paid"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label
              htmlFor="payment-customer-search"
              className="mb-1.5 block text-sm font-medium text-navy"
            >
              Customer *
            </label>
            {customerId ? (
              <div className="flex min-h-[44px] items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-raised px-3 py-2 text-sm text-navy">
                <span className="min-w-0 truncate font-medium">{pickedName}</span>
                <button
                  type="button"
                  onClick={changeCustomer}
                  disabled={customerLocked}
                  className="min-h-[44px] shrink-0 px-2 text-xs font-medium text-brand-600 hover:underline disabled:opacity-50"
                >
                  Change customer
                </button>
              </div>
            ) : (
              <CustomerSearchPicker
                inputRef={customerInputRef}
                value={customerSearch}
                onValueChange={setCustomerSearch}
                results={customers}
                searched={customersAnswered}
                listOpen={customerListOpen}
                onListOpenChange={setCustomerListOpen}
                onPick={pickCustomer}
              />
            )}
            {customerLocked && (
              <p className="mt-1 text-xs text-navy/70">{PAYMENT_STATUS_COPY.customerLocked}</p>
            )}
          </div>
          <MoneyField label="Amount received *" value={totalAmount} onChange={setTotalAmount} />
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy">Payment date *</label>
            <input
              type="date"
              value={paidAt}
              onChange={(e) => setPaidAt(e.target.value)}
              className={fieldCls}
            />
          </div>
          <PaymentMethodPicker
            method={method}
            onMethodChange={setMethod}
            check={check}
            onCheckChange={setCheck}
            applyDefault
            customerId={customerId}
            settled={!!reference || record.isPending}
          />
        </div>

        {/* W-2084: the optional fields. A later optional field is one more cell in this grid. */}
        <div>
          <button
            type="button"
            aria-expanded={showMore}
            aria-controls="payment-more-details"
            onClick={() => setShowMore((v) => !v)}
            className="flex min-h-[44px] items-center gap-1 text-sm font-medium text-brand-600 hover:underline"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn("h-4 w-4 transition-transform", showMore && "rotate-90")}
            />
            More details
          </button>
        </div>
        <div
          id="payment-more-details"
          hidden={!showMore}
          className="grid grid-cols-1 gap-4 sm:grid-cols-2"
        >
          <MoneyField label="Bank charges" value={bankCharges} onChange={setBankCharges} />
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy/60">
              {BANK_DATE_LABEL}
            </label>
            <input
              type="date"
              value={settledAt}
              onChange={(e) => setSettledAt(e.target.value)}
              className={fieldCls}
            />
            <p className="mt-1 text-xs text-navy/50">{BANK_DATE_HELP}</p>
          </div>
          {method !== "CHECK" && (
            <div>
              <label className="mb-1.5 block text-sm font-medium text-navy">Reference #</label>
              <input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="Transaction ID…"
                className={fieldCls}
              />
            </div>
          )}
          <div className="sm:col-span-2">
            <label className="mb-1.5 block text-sm font-medium text-navy">Notes (internal)</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              className={`${fieldCls} resize-none`}
              placeholder="Internal notes…"
            />
          </div>
          <div className="sm:col-span-2">
            <label className="mb-1.5 block text-sm font-medium text-navy">
              Attach image (optional)
            </label>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
            {file ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-raised px-3 py-2 text-sm text-navy">
                <span className="flex min-w-0 items-center gap-1.5">
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-navy/70" />
                  <span className="truncate">{file.name}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setFile(null)}
                  className="shrink-0 text-navy/50 transition-colors hover:text-danger"
                  title="Remove attachment"
                >
                  ×
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-surface-border bg-white px-3 py-2 text-sm text-navy/70 transition-colors hover:bg-surface-raised"
              >
                <Paperclip className="h-3.5 w-3.5" />
                Attach receipt / check photo
              </button>
            )}
          </div>
        </div>

        {/* Invoice allocation: the server's plan (W-1503 A5c) */}
        {customerId && <PaymentPlanSection form={form} />}
        <PaymentStatusCheck status={statusCheck} />
      </div>
    </Modal>
  );
}

// ─── Main Page ─────────────────────────────────────────────────────────────────

export default function FinancePaymentsPage() {
  useTenantTimeZone(); // W-3064: rows are dated on the business's day, as the filter is
  const payDate = useIsoDate();
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    setTitle("Payments received");
  }, [setTitle]);
  const router = useRouter();
  const { toast } = useToast();

  // Filters + sort state
  const [search, setSearch, debouncedSearch] = useUrlSearch();
  const [method, setMethod] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [dateFrom, setDateFrom] = React.useState("");
  const [dateTo, setDateTo] = React.useState("");
  const [customerId, setCustomerId] = React.useState("");
  const [sortBy, setSortBy] = React.useState("paidAt");
  const [sortDir, setSortDir] = React.useState("desc");
  const [page, setPage] = useUrlPage("page", debouncedSearch);
  const [showModal, setShowModal] = React.useState(false);
  const [voidConfirm, setVoidConfirm] = React.useState<{
    invoiceId: string;
    paymentId: string;
  } | null>(null);

  const params: PaymentListParams = {
    page,
    limit: 25,
    search: debouncedSearch || undefined,
    method: method || undefined,
    status: status || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    customerId: customerId || undefined,
    sortBy,
    sortDir,
  };

  const columns = useBusinessColumns("payments", PAYMENT_COLUMNS);
  const show = columns.show;
  const list = useInvoicePayments(params);
  const { data, isError, isFetching, error, refetch } = list;
  const isLoading = list.isLoading || columns.loading;
  const { data: customersData } = useCustomers({ limit: 200 });
  const voidPayment = useVoidPayment();
  const exportPayments = useExportPayments();

  const payments = data?.data ?? [];
  // M1-03: one row per check. The server tags every confirmed row of an office check with that check's total and invoices,
  // so the first row stands for it and the screen never adds rows up.
  const seenChecks = new Set<string>();
  const rows = payments.filter((p) => {
    if (!p.receiptGroup) return true;
    const k = `${p.receiptGroup.key}:${p.invoice.customerId}`;
    if (seenChecks.has(k)) return false;
    seenChecks.add(k);
    return true;
  });
  const meta = data?.meta;
  useClampPage(setPage, page, meta?.totalPages);
  const summary = data?.summary;
  const customers = customersData?.data ?? [];

  const toggleSort = (col: string) => {
    if (sortBy === col) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortBy(col);
      setSortDir("desc");
    }
    setPage(1);
  };

  const handleVoid = async () => {
    if (!voidConfirm) return;
    try {
      // W-1797: a written-off invoice answers with the amount: ask the confirm line, re-send once with the acknowledgement.
      const result = await withWriteOffGrowConfirm(
        (ack) =>
          voidPayment.mutateAsync(ack ? { ...voidConfirm, ackWriteOffGrow: true } : voidConfirm),
        confirm,
      );
      setVoidConfirm(null);
      if (result === undefined) return;
      toast({ title: "Payment voided", variant: "success" });
    } catch (err: unknown) {
      // The global toast is quiet for a closed-day refusal (the hook's meta): this one says why, once.
      toast({
        title: "Failed to void payment",
        description: dayClosedCopy(err) ?? writtenOffLockedCopy(err) ?? undefined,
        variant: "error",
      });
    }
  };

  const handleExport = async () => {
    try {
      await exportPayments.mutateAsync(params);
    } catch (err) {
      ownedErrorToast(toast, err, () => ({
        title: "Export failed",
        description: genericToastCopy(err),
        variant: "error",
      }));
    }
  };

  // Reset page when filters change — but not on mount: page now lives in the
  // URL (useUrlPage), so a mount-time reset would clobber the ?page= just
  // restored when the operator presses Back from a payment.
  // `search` is deliberately NOT in this list: it is the raw per-keystroke value
  // here (this page never destructures useUrlSearch's debounced third element),
  // and useUrlSearch's own write already drops the page param — including it
  // would fire a history write on every keystroke to no effect.
  useResetPageOnChange(setPage, [method, status, dateFrom, dateTo, customerId]);

  // Keyboard shortcut: / to focus search
  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (
        e.key === "/" &&
        !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
      ) {
        e.preventDefault();
        document.getElementById("payments-search")?.focus();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const clearFilters = () => {
    setSearch("");
    setMethod("");
    setStatus("");
    setDateFrom("");
    setDateTo("");
    setCustomerId("");
  };
  // `debouncedSearch` too: the query still carries the old text for 300 ms after the box is cleared.
  const filtered = Boolean(
    search || debouncedSearch || method || status || dateFrom || dateTo || customerId,
  );
  // No payments at all (not "no results for this filter"): one message and one action, nothing to filter.
  // Only a loaded answer of "zero in total" counts: a failed load, a page past the end and a filter are not empty.
  const trulyEmpty = !isLoading && !isError && meta?.total === 0 && !filtered;

  const emptyState = filtered ? (
    <EmptyState
      variant="invoices"
      title="No matching payments"
      description="No payments match your current search and filters."
      action={
        <Button variant="secondary" size="sm" onClick={clearFilters}>
          Clear filters
        </Button>
      }
    />
  ) : (
    <EmptyState
      variant="invoices"
      title="No payments yet"
      description="Record a payment to mark invoices as paid."
      action={
        <div className="flex flex-col items-center">
          <WriteButton size="sm" onClick={() => setShowModal(true)}>
            Record payment
          </WriteButton>
          <ReadOnlyHint />
        </div>
      }
    />
  );

  return (
    <div className="space-y-6 p-6">
      {showModal && <RecordPaymentModal onClose={() => setShowModal(false)} />}

      {/* Void confirm */}
      {voidConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-modal space-y-4">
            <h3 className="text-lg font-semibold text-navy">Void payment?</h3>
            <p className="text-sm text-navy/70">
              This will mark the payment as void and reverse its effect on the invoice. This cannot
              be undone.
            </p>
            <div className="flex gap-3 justify-end">
              <button
                onClick={() => setVoidConfirm(null)}
                className="rounded-lg border border-surface-border px-4 py-2 text-sm text-navy/70 hover:bg-surface-raised"
              >
                Cancel
              </button>
              <button
                onClick={handleVoid}
                disabled={voidPayment.isPending}
                className="rounded-lg bg-danger px-4 py-2 text-sm font-medium text-white hover:bg-danger/90 disabled:opacity-50"
              >
                {voidPayment.isPending ? "Voiding…" : "Void payment"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold text-navy">Payments received</h2>
          <p className="hidden text-sm text-navy/70 md:block">
            All payments recorded against invoices
          </p>
          <Link
            href="/finance/payments/review"
            className="inline-flex min-h-[44px] items-center text-sm text-brand-600 underline md:min-h-0"
          >
            Review and clean up
          </Link>
        </div>
        {!trulyEmpty && (
          <div className="flex flex-col items-end">
            <WriteButton className="min-h-[44px] md:min-h-0" onClick={() => setShowModal(true)}>
              Record payment
            </WriteButton>
            <ReadOnlyHint />
          </div>
        )}
      </div>

      {/* Summary cards */}
      {summary && !(trulyEmpty && summary.advanceBalance <= 0) && (
        <div
          data-kpi-row
          className={cn(
            "flex snap-x gap-3 overflow-x-auto py-1 scrollbar-hide md:grid md:gap-4 md:overflow-visible md:py-0",
            trulyEmpty ? "md:max-w-xs md:grid-cols-1" : "md:grid-cols-3",
          )}
        >
          {!trulyEmpty && (
            <div
              data-kpi-cell
              className="w-[46%] shrink-0 snap-start rounded-xl border border-surface-border bg-white p-3 md:w-auto md:shrink md:p-4"
            >
              <p className="text-xs font-medium uppercase tracking-wide text-navy/70">
                Total received
              </p>
              <p className="mt-1 text-2xl font-bold text-success">{fmt(summary.totalReceived)}</p>
              <p className="text-xs text-navy/70 mt-0.5">
                {summary.count} {summary.count === 1 ? "payment" : "payments"}
              </p>
            </div>
          )}
          {!trulyEmpty && (
            <div
              data-kpi-cell
              className="w-[46%] shrink-0 snap-start rounded-xl border border-surface-border bg-white p-3 md:w-auto md:shrink md:p-4"
            >
              <p className="text-xs font-medium uppercase tracking-wide text-navy/70">
                Filtered Count
              </p>
              <p className="mt-1 text-2xl font-bold text-navy">{meta?.total ?? 0}</p>
              <p className="text-xs text-navy/70 mt-0.5">matching current filters</p>
            </div>
          )}
          <div
            data-kpi-cell
            className="w-[46%] shrink-0 snap-start rounded-xl border border-surface-border bg-white p-3 md:w-auto md:shrink md:p-4"
          >
            <p className="text-xs font-medium uppercase tracking-wide text-navy/70">
              Advance Balance
            </p>
            <p
              className={`mt-1 text-2xl font-bold ${summary.advanceBalance > 0 ? "text-warning" : "text-navy"}`}
            >
              {fmt(summary.advanceBalance)}
            </p>
            <p className="text-xs text-navy/70 mt-0.5">unallocated advance funds</p>
          </div>
        </div>
      )}

      {!trulyEmpty && (
        <>
          {/* Filter bar: search is always visible. Below md the other filters open from a "Filters (n)"
          button that shares a row with the sort control, one labelled full-width field per row;
          from md up it is the same inline bar (the field groups use md:contents). */}
          <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center md:gap-3 md:rounded-xl md:border md:border-surface-border md:bg-white md:p-4">
            <input
              id="payments-search"
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search payment #, reference, customer... (/)"
              aria-label="Search payments"
              className="h-11 w-full rounded-lg border border-surface-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-auto md:w-64"
            />
            <FiltersDisclosure
              layout="contents"
              count={activeFilterCount({ dateFrom, dateTo, method, status, customerId })}
              toolbar={
                !isLoading && payments.length > 0 ? (
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 md:hidden">
                    <div className="min-w-0 flex-1">
                      <Select
                        aria-label="Sort payments by"
                        options={[
                          { value: "paidAt", label: "Date" },
                          { value: "settledAt", label: "Bank date" },
                          { value: "paymentNumber", label: "Payment #" },
                          { value: "amount", label: "Amount" },
                        ]}
                        value={sortBy}
                        onChange={(e) => {
                          if (e.target.value !== sortBy) toggleSort(e.target.value);
                        }}
                        className="h-11"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => toggleSort(sortBy)}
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
                <div className="flex flex-col gap-2 md:contents">
                  <div className="flex flex-col gap-1 md:contents">
                    <label
                      htmlFor="payments-date-from"
                      className="text-xs font-medium text-navy/70 md:sr-only"
                    >
                      From
                    </label>
                    <input
                      id="payments-date-from"
                      type="date"
                      value={dateFrom}
                      onChange={(e) => setDateFrom(e.target.value)}
                      className="h-11 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-9 md:w-32"
                      title="From date"
                    />
                  </div>
                  <span className="hidden text-sm text-navy/70 md:inline">–</span>
                  <div className="flex flex-col gap-1 md:contents">
                    <label
                      htmlFor="payments-date-to"
                      className="text-xs font-medium text-navy/70 md:sr-only"
                    >
                      To
                    </label>
                    <input
                      id="payments-date-to"
                      type="date"
                      value={dateTo}
                      onChange={(e) => setDateTo(e.target.value)}
                      className="h-11 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-9 md:w-32"
                      title="To date"
                    />
                  </div>
                </div>
                <div className="flex flex-col gap-1 md:contents">
                  <label
                    htmlFor="payments-method"
                    className="text-xs font-medium text-navy/70 md:sr-only"
                  >
                    Method
                  </label>
                  <select
                    id="payments-method"
                    value={method}
                    onChange={(e) => setMethod(e.target.value)}
                    className="min-h-[44px] w-full rounded-lg border border-surface-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 md:min-h-0 md:w-auto"
                  >
                    <option value="">All methods</option>
                    {ALL_PAYMENT_METHODS.map((m) => (
                      <option key={m} value={m}>
                        {METHOD_LABELS[m]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-col gap-1 md:contents">
                  <label
                    htmlFor="payments-status"
                    className="text-xs font-medium text-navy/70 md:sr-only"
                  >
                    Status
                  </label>
                  <select
                    id="payments-status"
                    value={status}
                    onChange={(e) => setStatus(e.target.value)}
                    className="min-h-[44px] w-full rounded-lg border border-surface-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 md:min-h-0 md:w-auto"
                  >
                    <option value="">All statuses</option>
                    <option value="PAID">Paid</option>
                    <option value="DRAFT">Draft</option>
                    <option value="VOID">Void</option>
                  </select>
                </div>
                <div className="flex flex-col gap-1 md:contents">
                  <label
                    htmlFor="payments-customer"
                    className="text-xs font-medium text-navy/70 md:sr-only"
                  >
                    Customer
                  </label>
                  <select
                    id="payments-customer"
                    value={customerId}
                    onChange={(e) => setCustomerId(e.target.value)}
                    className="min-h-[44px] w-full rounded-lg border border-surface-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 md:min-h-0 md:w-auto"
                  >
                    <option value="">All customers</option>
                    {customers.map((c: { id: string; businessName: string }) => (
                      <option key={c.id} value={c.id}>
                        {c.businessName}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  onClick={() => {
                    setSearch("");
                    setMethod("");
                    setStatus("");
                    setDateFrom("");
                    setDateTo("");
                    setCustomerId("");
                  }}
                  className="min-h-[44px] self-start text-sm text-navy/70 underline hover:text-navy md:min-h-0 md:self-auto"
                >
                  Clear
                </button>
                <button
                  onClick={handleExport}
                  disabled={exportPayments.isPending}
                  className="min-h-[44px] rounded-lg border border-surface-border px-3 py-2 text-sm text-navy/70 transition-colors hover:bg-surface-raised disabled:opacity-50 md:ml-auto md:min-h-0"
                >
                  {exportPayments.isPending ? "Exporting…" : "Export CSV"}
                </button>
              </div>
            </FiltersDisclosure>
            {columns.picker && (
              <div>
                <ColumnPicker {...columns.picker} onPhone business />
              </div>
            )}
          </div>
        </>
      )}

      {/* Phone cards below md; the table takes over from md up. Loading and empty keep the table
          wrapper's own states at every width. */}
      {!isLoading && payments.length > 0 && (
        <RecordCardList>
          {rows.map((p) => (
            <RecordCard
              key={p.id}
              href={`/finance/payments/${p.id}`}
              title={
                p.receiptGroup?.number ??
                p.paymentNumber ??
                (show("reference") ? p.reference : null) ??
                "—"
              }
              dimmed={p.status === "VOID"}
              amount={show("amount") ? fmt(shownPayment(p).amount) : null}
              subtitle={show("customer") ? (p.invoice.customer?.businessName ?? "—") : null}
              badges={
                <>
                  {show("method") && (
                    <span
                      className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${METHOD_COLORS[p.method] ?? "bg-surface-raised text-navy/70"}`}
                    >
                      {METHOD_LABELS[p.method] ?? p.method}
                    </span>
                  )}
                  <Badge status={(p.status ?? "PAID") as PaymentStatus} />
                  {show("amount") && <MovedToCredit payment={shownPayment(p)} />}
                </>
              }
              meta={
                <span className="flex flex-wrap gap-x-2 gap-y-0.5">
                  {show("paidAt") && <span>{payDate(p.paidAt ?? p.createdAt)}</span>}
                  {show("reference") && ((p.reference && p.paymentNumber) || p.imageKey) && (
                    <span className="inline-flex items-center gap-1">
                      {p.imageKey && (
                        <span title="Has receipt image" className="inline-flex shrink-0">
                          <Paperclip className="h-3 w-3 text-navy/50" />
                        </span>
                      )}
                      {p.paymentNumber && p.reference}
                    </span>
                  )}
                </span>
              }
              actions={
                <>
                  {/* Numbers hidden: one View invoice stays, like in the table's row menu. */}
                  {(show("invoices") && p.receiptGroup ? p.receiptGroup.invoices : [p.invoice]).map(
                    (inv) => (
                      <Link
                        key={inv.id}
                        href={`/invoices/${inv.id}`}
                        aria-label={
                          show("invoices") ? `View invoice ${inv.invoiceNumber}` : undefined
                        }
                        className="grid min-h-[44px] min-w-[44px] place-items-center rounded px-1 text-sm font-medium text-brand-600 hover:underline"
                      >
                        {show("invoices") ? inv.invoiceNumber : "View invoice"}
                      </Link>
                    ),
                  )}
                  {p.status !== "VOID" && !p.receiptGroup && (
                    <button
                      type="button"
                      aria-label={`Void payment ${p.paymentNumber ?? p.id}`}
                      onClick={() => setVoidConfirm({ invoiceId: p.invoice.id, paymentId: p.id })}
                      className="ml-2 grid min-h-[44px] min-w-[44px] place-items-center rounded px-1 text-sm font-medium text-danger hover:bg-danger-bg"
                    >
                      Void
                    </button>
                  )}
                </>
              }
            />
          ))}
        </RecordCardList>
      )}

      {/* Table */}
      <div
        className={cn(
          "overflow-hidden rounded-xl border border-surface-border bg-white",
          !isLoading && payments.length > 0 && "hidden md:block",
        )}
      >
        {isLoading || (payments.length === 0 && !isError && !trulyEmpty && !filtered) ? (
          // Loading, or a page past the end for a moment before the page number is clamped.
          <div className="flex h-64 items-center justify-center">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-500 border-t-transparent" />
          </div>
        ) : payments.length === 0 && isError ? (
          <div role="alert" className="flex flex-col items-center gap-3 px-4 py-12 text-center">
            <p className="text-sm text-danger">Couldn&apos;t load payments.</p>
            {/* A 403 is a decision, not a hiccup (the app's retry treats it as final): no Try again. */}
            {(error as { response?: { status?: number } } | null)?.response?.status !== 403 && (
              <Button variant="secondary" size="sm" disabled={isFetching} onClick={() => refetch()}>
                {isFetching ? "Trying again…" : "Try again"}
              </Button>
            )}
          </div>
        ) : payments.length === 0 ? (
          emptyState
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-surface-border bg-surface-raised">
                  {PAYMENT_COLUMNS.filter((c) => show(c.id)).map(({ id, label }) => {
                    const sorts = SORTS.includes(id);
                    return (
                      <th
                        key={id}
                        onClick={sorts ? () => toggleSort(id) : undefined}
                        title={id === "settledAt" ? BANK_DATE_HELP : undefined}
                        className={cn(
                          "px-4 py-3 text-xs font-medium text-navy/70",
                          id === "amount" ? "text-right" : "text-left",
                          (id === "settledAt" || id === "reference") && "hidden lg:table-cell",
                          sorts && "cursor-pointer select-none hover:text-navy",
                        )}
                      >
                        {sorts ? (
                          <>
                            {label} <SortIcon col={id} sortBy={sortBy} sortDir={sortDir} />
                          </>
                        ) : (
                          label
                        )}
                      </th>
                    );
                  })}
                  <th className="px-4 py-3 text-right text-xs font-medium text-navy/70">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-border">
                {rows.map((p) => (
                  <tr
                    key={p.id}
                    onClick={() => router.push(`/finance/payments/${p.id}`)}
                    className={`cursor-pointer hover:bg-surface-raised/50 transition-colors ${p.status === "VOID" ? "opacity-50" : ""}`}
                  >
                    {show("paidAt") && (
                      <td className="px-4 py-3 text-navy">{payDate(p.paidAt ?? p.createdAt)}</td>
                    )}
                    {show("settledAt") && (
                      <td className="hidden px-4 py-3 text-navy/70 lg:table-cell">
                        {p.settledAt ? payDate(p.settledAt) : "—"}
                      </td>
                    )}
                    <td className="px-4 py-3 font-mono text-xs text-navy">
                      {p.receiptGroup?.number ?? p.paymentNumber ?? "—"}
                    </td>
                    {show("invoices") && (
                      <td className="px-4 py-3">
                        <div className="flex flex-col">
                          {(p.receiptGroup?.invoices ?? [p.invoice]).map((inv) => (
                            <Link
                              key={inv.id}
                              href={`/invoices/${inv.id}`}
                              onClick={(e) => e.stopPropagation()}
                              className="font-medium text-brand-600 hover:underline"
                            >
                              {inv.invoiceNumber}
                            </Link>
                          ))}
                        </div>
                      </td>
                    )}
                    {show("customer") && (
                      <td className="px-4 py-3 text-navy">
                        {p.invoice.customer?.businessName ?? "—"}
                      </td>
                    )}
                    {show("method") && (
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${METHOD_COLORS[p.method] ?? "bg-surface-raised text-navy/70"}`}
                        >
                          {METHOD_LABELS[p.method] ?? p.method}
                        </span>
                      </td>
                    )}
                    {show("reference") && (
                      <td className="hidden px-4 py-3 text-navy/70 lg:table-cell">
                        <div className="flex items-center gap-1.5">
                          {p.imageKey && (
                            <span title="Has receipt image" className="inline-flex shrink-0">
                              <Paperclip className="h-3.5 w-3.5 text-navy/50" />
                            </span>
                          )}
                          <span>{p.reference ?? "—"}</span>
                        </div>
                      </td>
                    )}
                    <td className="px-4 py-3">
                      <Badge status={(p.status ?? "PAID") as PaymentStatus} />
                    </td>
                    {show("amount") && (
                      <td className="px-4 py-3 text-right font-semibold text-success">
                        {fmt(shownPayment(p).amount)}
                        <span className="block">
                          <MovedToCredit payment={shownPayment(p)} />
                        </span>
                      </td>
                    )}
                    <td className="px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                      <OrdersMoreMenu
                        trigger={
                          <button
                            type="button"
                            aria-label={`More actions for ${p.receiptGroup?.number ?? p.paymentNumber ?? "payment"}`}
                            className="rounded-lg border border-surface-border px-2 py-1 text-xs text-navy/70 hover:bg-surface-raised"
                          >
                            ⋮
                          </button>
                        }
                        items={[
                          {
                            label: "View receipt",
                            onSelect: () => router.push(`/finance/payments/${p.id}`),
                          },
                          { label: "View invoice", href: `/invoices/${p.invoice.id}` },
                          ...(p.status !== "VOID" && !p.receiptGroup
                            ? [
                                {
                                  label: "Void",
                                  danger: true,
                                  onSelect: () =>
                                    setVoidConfirm({ invoiceId: p.invoice.id, paymentId: p.id }),
                                },
                              ]
                            : []),
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Pagination */}
      {meta && meta.totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-navy/70">
            Page {meta.page} of {meta.totalPages} · {meta.total}{" "}
            {meta.total === 1 ? "payment" : "payments"}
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
    </div>
  );
}
