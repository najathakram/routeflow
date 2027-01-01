"use client";

import { orderLineName } from "@/lib/product-display";
import * as React from "react";
import { useRouter } from "next/navigation";
import {
  Plus,
  Eye,
  Loader2,
  FileText,
  Trash2,
  RotateCcw,
  DollarSign,
  Calendar,
} from "lucide-react";
import { PageHeader, Button, cn, Modal, useToast, EmptyState, Badge } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import { useAuth } from "@/lib/auth-context";
import { seesStaffControls } from "@/lib/default-unit-line";
import { useUrlSearch } from "@/lib/hooks/useUrlSearch";
import { useUrlPage, useClampPage } from "@/lib/hooks/useUrlPage";
import {
  useReturns,
  useCreateReturn,
  type Return,
  type ReturnStatus,
  type ReturnReason,
  type CreateReturnLineItemDto,
} from "@/lib/api/returns";
import { useCustomers } from "@/lib/api/customers";
import { useOrders, type Order } from "@/lib/api/orders";
import {
  lineCountFields,
  lineCountProblem,
  orderedItemQtyText,
  type ReturnLineSnapshot,
} from "@/lib/return-line-qty";
import { createReturnErrorText } from "@/lib/return-error-text";
import { ReturnLineCountCell } from "./_components/ReturnLineCountCell";
import { INLINE_HOLD_REASONS } from "@routeflow/types";
import { REASON_LABELS } from "@/lib/return-labels";
import { useHasAddon } from "@/lib/api/tobacco";
import { ORDERS_INLINE_RETURNS_ADDON } from "@/lib/api/addons";
import { ColumnPicker } from "@/components/list-kit/ColumnPicker";
import type { ListKitColumn } from "@/components/list-kit/useListKit";
import { useBusinessColumns } from "@/lib/hooks/useBusinessColumns";
import { FindSaleByNumber } from "./_components/FindSaleByNumber";
import { RecordInlineReturnDialog } from "./_components/RecordInlineReturnDialog";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmtDate(d: string) {
  return new Date(d).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

// W-3913: what a business may hide on this list, in the table's order.
const RETURN_COLUMNS: readonly ListKitColumn[] = [
  { id: "number", label: "Return #", hideable: false },
  { id: "customer", label: "Customer", hideable: true },
  { id: "order", label: "Order", hideable: true },
  { id: "reason", label: "Reason", hideable: true },
  { id: "date", label: "Date", hideable: true },
  { id: "items", label: "Items", hideable: true },
  { id: "value", label: "Value", hideable: true },
  { id: "status", label: "Status", hideable: false },
];

// ─── Filter options ───────────────────────────────────────────────────────────

const STATUS_OPTIONS = [
  { value: "", label: "All Statuses" },
  { value: "PENDING", label: "Pending" },
  { value: "APPROVED", label: "Approved" },
  { value: "IN_TRANSIT", label: "In Transit" },
  { value: "RECEIVED", label: "Received" },
  { value: "REFUNDED", label: "Refunded" },
  { value: "REJECTED", label: "Rejected" },
  { value: "CANCELLED", label: "Cancelled" },
];

const REASON_OPTIONS = [
  { value: "", label: "All Reasons" },
  { value: "DAMAGED", label: "Damaged" },
  { value: "WRONG_ITEM", label: "Wrong Item" },
  { value: "EXCESS_ORDER", label: "Excess / Overdelivery" },
  { value: "CUSTOMER_REFUSED", label: "Customer Refused" },
  { value: "QUALITY_ISSUE", label: "Quality Issue" },
];

// ─── Create Return Modal ──────────────────────────────────────────────────────

interface ReturnItemRow {
  /** The order line: the row key (two lines of one product are two rows), and what B9c names on the wire. */
  lineId: string;
  productId: string;
  productName: string;
  /** The order line as it was sold (its own snapshot): what the count cell counts in. */
  line: ReturnLineSnapshot;
  /** SA-1042 B9a, A-8: what the line ordered, by what the line knows ("400 pcs (2 Cases)", "10 Cases", "10"). */
  lineText: string;
  /** What the person typed, in the line's own unit: Cases/boxes and pcs, or one qty on a legacy line. */
  boxes: string;
  pieces: string;
  qty: string;
  notes: string;
}

function CreateReturnModal({
  isOpen,
  onClose,
  onFoundSale,
}: {
  isOpen: boolean;
  onClose: () => void;
  /** a sale found by its number, when the inline return flow can take it (the page opens it) */
  onFoundSale?: (order: Order) => void;
}) {
  const { toast } = useToast();
  const createReturn = useCreateReturn(isOpen);

  const [customerId, setCustomerId] = React.useState("");
  const [customerSearch, setCustomerSearch] = React.useState("");
  const [orderId, setOrderId] = React.useState("");
  const [reason, setReason] = React.useState<ReturnReason | "">("");
  const [notes, setNotes] = React.useState("");
  const [returnItems, setReturnItems] = React.useState<ReturnItemRow[]>([]);
  const [errors, setErrors] = React.useState<Record<string, string>>({});

  const { data: customersData } = useCustomers(
    customerSearch ? { search: customerSearch } : { search: "" },
  );
  const listedCustomers: Array<{ id: string; businessName: string }> =
    (customersData as any)?.data ?? customersData ?? [];
  // B1264: a sale found by number may belong to the walk-in, which the customer list never offers
  const [foundOrder, setFoundOrder] = React.useState<Order | null>(null);
  const pendingOrderId = React.useRef("");
  const [foundNotice, setFoundNotice] = React.useState("");
  const customers =
    foundOrder?.customer && !listedCustomers.some((c) => c.id === foundOrder.customerId)
      ? [
          ...listedCustomers,
          { id: foundOrder.customerId, businessName: foundOrder.customer.businessName },
        ]
      : listedCustomers;

  const { data: ordersData, isLoading: deliveredLoading } = useOrders(
    customerId ? { customerId, status: "DELIVERED" } : undefined,
  );
  // SA-1101 §2.5: staff record a return on a REFUSED order too (how the refused goods go back to stock).
  const { data: refusedData, isLoading: refusedLoading } = useOrders(
    customerId ? { customerId, status: "REFUSED" } : undefined,
  );
  const ordersLoading = deliveredLoading || refusedLoading;
  const listedOrders: Order[] = [
    ...((ordersData as any)?.data ?? []),
    ...((refusedData as any)?.data ?? []),
  ];
  const orders =
    foundOrder &&
    foundOrder.customerId === customerId &&
    !listedOrders.some((o) => o.id === foundOrder.id)
      ? [...listedOrders, foundOrder]
      : listedOrders;

  React.useEffect(() => {
    if (isOpen) {
      setCustomerId("");
      setCustomerSearch("");
      setOrderId("");
      setReason("");
      setNotes("");
      setReturnItems([]);
      setErrors({});
      setFoundOrder(null);
      pendingOrderId.current = "";
      setFoundNotice("");
    }
  }, [isOpen]);

  React.useEffect(() => {
    setOrderId(pendingOrderId.current);
    pendingOrderId.current = "";
    setReturnItems([]);
  }, [customerId]);

  const found = React.useCallback(
    (order: Order) => {
      if (onFoundSale) {
        onFoundSale(order);
        return;
      }
      // no inline return flow: fill the customer + order of this form, but only a DELIVERED or REFUSED sale (the form's own rule)
      if (order.status !== "DELIVERED" && order.status !== "REFUSED") {
        setFoundNotice(`This sale can't be returned yet (status ${order.status}).`);
        return;
      }
      setFoundNotice("");
      setFoundOrder(order);
      if (order.customerId === customerId) {
        // same customer: the customer effect will not re-run, so set the order directly and leave nothing pending
        pendingOrderId.current = "";
      } else {
        pendingOrderId.current = order.id;
        setCustomerId(order.customerId);
      }
      setOrderId(order.id);
    },
    [onFoundSale, customerId],
  );

  React.useEffect(() => {
    if (!orderId) {
      setReturnItems([]);
      return;
    }
    const order = orders.find((o) => o.id === orderId);
    if (!order) return;
    setReturnItems(
      order.lineItems
        // Unlisted (ad-hoc) lines have no productId and can't be returned.
        .filter((item): item is typeof item & { productId: string } => !!item.productId)
        .map((item) => ({
          lineId: item.id,
          productId: item.productId,
          productName: orderLineName(item) ?? item.productId,
          line: item,
          lineText: orderedItemQtyText(item),
          boxes: "",
          pieces: "",
          qty: "",
          notes: "",
        })),
    );
  }, [orderId]);

  function updateReturnItem(i: number, field: "qty" | "boxes" | "pieces" | "notes", value: string) {
    setReturnItems((prev) =>
      prev.map((row, idx) => (idx === i ? { ...row, [field]: value } : row)),
    );
  }

  // A row is returned when it has a count in its line's own unit (Cases/boxes and pcs, or qty on a legacy line).
  const selectedReturnItems = returnItems.filter((r) => lineCountFields(r.line, r) !== null);

  function validate() {
    const errs: Record<string, string> = {};
    if (!customerId) errs.customerId = "Select a customer.";
    if (!orderId) errs.orderId = "Select an order.";
    if (!reason) errs.reason = "Select a return reason.";
    if (selectedReturnItems.length === 0) errs.items = "Enter a quantity for at least one item.";
    // The message only saves a trip: the server caps each line (and nets earlier returns) and prices it.
    for (const row of returnItems) {
      const problem = lineCountProblem(row.line, row);
      if (problem) errs[`qty_${row.lineId}`] = problem;
    }
    return errs;
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const errs = validate();
    if (Object.keys(errs).length > 0) {
      setErrors(errs);
      return;
    }
    setErrors({});

    // SA-1042 B9c: line items only: the line and the count in its own unit. No figure is read back; the server re-prices.
    const items = selectedReturnItems.map(
      (row) =>
        ({
          productId: row.productId,
          orderItemId: row.lineId,
          ...lineCountFields(row.line, row), // non-null: the row was selected because it has a count
          notes: row.notes.trim() || undefined,
        }) as CreateReturnLineItemDto,
    );

    createReturn.mutate(
      {
        customerId,
        orderId,
        reason: reason as ReturnReason,
        notes: notes.trim() || undefined,
        items,
      },
      {
        onSuccess: () => {
          toast({ title: "Return request created", variant: "success" });
          onClose();
        },
        onError: (err) => {
          toast({
            title: "Failed to create return",
            description: createReturnErrorText(err),
            variant: "error",
          });
        },
      },
    );
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      className="sm:max-w-2xl"
      title="Create Return"
      description="Create a return request for a delivered order."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={createReturn.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="create-return-form" loading={createReturn.isPending}>
            Create Return
          </Button>
        </>
      }
    >
      <form id="create-return-form" onSubmit={handleSubmit} noValidate className="space-y-4">
        <FindSaleByNumber onFound={found} />
        {foundNotice ? (
          <p className="-mt-2 text-xs text-danger" role="status">
            {foundNotice}
          </p>
        ) : null}

        {/* Customer */}
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy">
            Customer<span className="text-danger ml-0.5">*</span>
          </label>
          <input
            type="search"
            placeholder="Search customers…"
            value={customerSearch}
            onChange={(e) => setCustomerSearch(e.target.value)}
            className="mb-1.5 h-9 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <select
            value={customerId}
            onChange={(e) => setCustomerId(e.target.value)}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              errors.customerId ? "border-danger" : "border-surface-border",
            )}
          >
            <option value="">Select customer…</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.businessName}
              </option>
            ))}
          </select>
          {errors.customerId && <p className="mt-1 text-xs text-danger">{errors.customerId}</p>}
        </div>

        {/* Order */}
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy">
            Order<span className="text-danger ml-0.5">*</span>
          </label>
          <select
            value={orderId}
            onChange={(e) => setOrderId(e.target.value)}
            disabled={!customerId || ordersLoading}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-50",
              errors.orderId ? "border-danger" : "border-surface-border",
            )}
          >
            <option value="">
              {customerId && ordersLoading ? "Loading orders…" : "Select delivered order…"}
            </option>
            {orders.map((o) => (
              <option key={o.id} value={o.id}>
                {o.orderNumber}
              </option>
            ))}
          </select>
          {errors.orderId && <p className="mt-1 text-xs text-danger">{errors.orderId}</p>}
        </div>

        {/* Return Reason */}
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy">
            Return Reason<span className="text-danger ml-0.5">*</span>
          </label>
          <select
            value={reason}
            onChange={(e) => setReason(e.target.value as ReturnReason | "")}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              errors.reason ? "border-danger" : "border-surface-border",
            )}
          >
            <option value="">Select reason…</option>
            {Object.entries(REASON_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {errors.reason && <p className="mt-1 text-xs text-danger">{errors.reason}</p>}
        </div>

        {/* Items to return */}
        {returnItems.length > 0 && (
          <div>
            <label className="mb-2 block text-sm font-medium text-navy">Items to Return</label>
            {errors.items && <p className="mb-2 text-xs text-danger">{errors.items}</p>}
            <div
              className="overflow-x-auto rounded-lg border border-surface-border"
              data-testid="return-lines-table"
            >
              {/* Below sm a row stacks, so the count and its unit words are on screen without a swipe. */}
              <table className="block w-full text-sm sm:table">
                <thead className="hidden border-b border-surface-border bg-surface-raised sm:table-header-group">
                  <tr>
                    <th className="px-3 py-2.5 text-left text-xs font-medium text-navy/70">
                      Product
                    </th>
                    <th className="px-3 py-2.5 text-center text-xs font-medium text-navy/70">
                      Ordered
                    </th>
                    <th className="px-3 py-2.5 text-center text-xs font-medium text-navy/70">
                      Return
                    </th>
                    <th className="px-3 py-2.5 text-left text-xs font-medium text-navy/70">
                      Notes
                    </th>
                  </tr>
                </thead>
                <tbody className="block divide-y divide-surface-border sm:table-row-group">
                  {returnItems.map((row, i) => (
                    <tr
                      key={row.lineId}
                      className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 px-3 py-3 sm:table-row sm:p-0"
                    >
                      <td className="col-start-1 row-start-1 text-navy font-medium sm:px-3 sm:py-2">
                        {row.productName}
                      </td>
                      <td className="col-start-1 row-start-2 whitespace-nowrap text-navy/70 sm:px-3 sm:py-2 sm:text-center">
                        <span className="block text-xs sm:hidden">Ordered</span>
                        {row.lineText}
                      </td>
                      <td className="col-start-2 row-span-2 row-start-1 sm:px-3 sm:py-2">
                        <ReturnLineCountCell
                          line={row.line}
                          productName={row.productName}
                          value={row}
                          invalid={!!errors[`qty_${row.lineId}`]}
                          onChange={(field, next) => updateReturnItem(i, field, next)}
                        />
                        {errors[`qty_${row.lineId}`] && (
                          <p className="mt-1 w-0 min-w-full text-xs text-danger">
                            {errors[`qty_${row.lineId}`]}
                          </p>
                        )}
                      </td>
                      <td className="col-span-2 sm:px-3 sm:py-2">
                        <input
                          type="text"
                          placeholder="Condition / notes…"
                          value={row.notes}
                          onChange={(e) => updateReturnItem(i, "notes", e.target.value)}
                          className="h-11 w-full min-w-[9rem] rounded border border-surface-border bg-white px-2 text-sm sm:h-8 text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* General notes */}
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy">
            Notes <span className="text-navy/70 font-normal">(optional)</span>
          </label>
          <textarea
            rows={3}
            placeholder="Additional notes about this return…"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
      </form>
    </Modal>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function ReturnsPage() {
  const router = useRouter();
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    setTitle("Returns");
  }, [setTitle]);

  const [statusFilter, setStatusFilter] = React.useState("");
  const [reasonFilter, setReasonFilter] = React.useState("");
  // SA-1060 PR-1: the INLINE returns held for staff (DRIVER_CAP / ALREADY_RETURNED) that nobody has approved or rejected yet
  const [waitingApproval, setWaitingApproval] = React.useState(false);
  const [search, setSearch, debouncedSearch] = useUrlSearch();
  const [page, setPage] = useUrlPage("page", debouncedSearch);
  const [isCreateOpen, setIsCreateOpen] = React.useState(false);
  // B1264: a sale found by its number opens the same inline return flow the receipt and the order page use
  const { user } = useAuth(); // REG-B1: the inline capture/refund flow is staff-only in the API
  const hasInlineReturns = useHasAddon(ORDERS_INLINE_RETURNS_ADDON);
  const [inlineOrder, setInlineOrder] = React.useState<Order | null>(null);
  const LIMIT = 20;

  const { data, isLoading, isError, refetch } = useReturns({
    status: waitingApproval ? "RECEIVED" : statusFilter || undefined,
    kind: waitingApproval ? "INLINE" : undefined,
    holdReason: waitingApproval ? INLINE_HOLD_REASONS.join(",") : undefined,
    reason: reasonFilter || undefined,
    search: debouncedSearch || undefined,
    page,
    limit: LIMIT,
  });

  // Unfiltered summary query for KPI cards
  const { data: summaryData } = useReturns({ limit: 500 });
  const allReturns: Return[] = Array.isArray(summaryData)
    ? (summaryData as Return[])
    : (summaryData?.data ?? []);
  const pendingCount = allReturns.filter((r) => r.status === "PENDING").length;
  const now = new Date();
  const thisMonthCount = allReturns.filter((r) => {
    const d = new Date(r.createdAt);
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  }).length;
  // A rejected or cancelled return settles nothing with the customer, so its billed
  // basis is not return value — counting it would double-count a mistaken return that
  // was cancelled and refiled correctly.
  const NON_VALUE_STATUSES: ReturnStatus[] = ["REJECTED", "CANCELLED"];
  const totalReturnValue = allReturns
    .filter((r) => !NON_VALUE_STATUSES.includes(r.status))
    .reduce((sum, r) => sum + (r.refundEstimate ?? 0), 0);

  // Handle both paginated { data: [], meta: {} } and plain array responses
  const returns: Return[] = Array.isArray(data) ? (data as Return[]) : (data?.data ?? []);
  const meta = Array.isArray(data) ? undefined : data?.meta;
  const totalPages = meta?.totalPages ?? 1;
  useClampPage(setPage, page, meta?.totalPages);

  const columns = useBusinessColumns("returns", RETURN_COLUMNS);
  const show = columns.show;
  const shown = RETURN_COLUMNS.filter((c) => !c.hideable || show(c.id));
  const span = shown.length + 1; // and the button

  const hasActiveFilters = !!(statusFilter || reasonFilter || search || waitingApproval);

  function clearFilters() {
    setStatusFilter("");
    setReasonFilter("");
    setWaitingApproval(false);
    setSearch("");
    setPage(1);
  }

  return (
    <div className="space-y-5 p-6">
      <PageHeader
        title="Returns"
        subtitle="Return requests against delivered orders, approve, restock, and credit."
        action={
          <Button leftIcon={<Plus className="h-4 w-4" />} onClick={() => setIsCreateOpen(true)}>
            New Return
          </Button>
        }
      />

      {/* KPI summary */}
      <div className="grid grid-cols-3 gap-4">
        <div
          className={cn(
            "rounded-lg border border-surface-border bg-white p-4 shadow-card",
            pendingCount > 0 && "border-warning/40 ring-2 ring-warning/10",
          )}
        >
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70">
              Awaiting Review
            </p>
            <RotateCcw className="h-4 w-4 text-warning" />
          </div>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-navy">{pendingCount}</p>
          <p className="text-xs text-navy/70">awaiting approval</p>
        </div>
        <div className="rounded-lg border border-surface-border bg-white p-4 shadow-card">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70">
              Total Return Value
            </p>
            <DollarSign className="h-4 w-4 text-brand-500" />
          </div>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-navy">
            ${totalReturnValue.toFixed(2)}
          </p>
          <p className="text-xs text-navy/70">excludes rejected and cancelled</p>
        </div>
        <div className="rounded-lg border border-surface-border bg-white p-4 shadow-card">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70">
              This Month
            </p>
            <Calendar className="h-4 w-4 text-brand-500" />
          </div>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-navy">{thisMonthCount}</p>
          <p className="text-xs text-navy/70">returns created</p>
        </div>
      </div>

      {/* Filter + table card */}
      <div className="rounded-lg border border-surface-border bg-white shadow-card">
        {/* Filter bar */}
        <div className="flex flex-wrap items-center gap-2.5 border-b border-surface-border px-4 py-3">
          {STATUS_OPTIONS.map((o) => (
            <button
              key={o.value || "all"}
              onClick={() => {
                setStatusFilter(o.value);
                setWaitingApproval(false);
                setPage(1);
              }}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors",
                statusFilter === o.value && !waitingApproval
                  ? "border-navy bg-navy text-white"
                  : "border-surface-border bg-white text-navy hover:bg-surface-raised",
              )}
            >
              {o.label}
              {o.value === "PENDING" && pendingCount > 0 && (
                <span
                  className={cn(
                    "font-mono text-[11px]",
                    statusFilter === o.value ? "text-white/60" : "text-navy/40",
                  )}
                >
                  {pendingCount}
                </span>
              )}
            </button>
          ))}

          {hasInlineReturns && seesStaffControls(user?.role) && (
            <button
              type="button"
              aria-pressed={waitingApproval}
              onClick={() => {
                setWaitingApproval((on) => !on);
                setStatusFilter("");
                setPage(1);
              }}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors",
                waitingApproval
                  ? "border-navy bg-navy text-white"
                  : "border-surface-border bg-white text-navy hover:bg-surface-raised",
              )}
            >
              Waiting for approval
            </button>
          )}

          <select
            value={reasonFilter}
            onChange={(e) => {
              setReasonFilter(e.target.value);
              setPage(1);
            }}
            className="h-8 rounded-lg border border-surface-border bg-white px-2.5 text-xs text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          >
            {REASON_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>

          <input
            type="search"
            placeholder="Return #, order # or customer…"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            className="ml-auto h-8 w-64 rounded-lg border border-surface-border bg-white px-3 text-xs text-navy placeholder:text-navy/40 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />

          {hasActiveFilters && (
            <button
              onClick={clearFilters}
              className="text-xs text-navy/70 hover:text-danger transition-colors"
            >
              Clear filters
            </button>
          )}
          {columns.picker && (
            <div className="max-md:ml-auto">
              <ColumnPicker {...columns.picker} onPhone business />
            </div>
          )}
        </div>

        {/* Table */}
        <div className="overflow-x-auto">
          <table className="min-w-[880px] w-full text-sm">
            <thead className="border-b border-surface-border bg-surface-raised">
              <tr>
                {shown.map((c) => (
                  <th
                    key={c.id}
                    className={cn(
                      "px-4 py-3 text-xs font-medium text-navy/70",
                      c.id === "items" || c.id === "value" ? "text-right" : "text-left",
                    )}
                  >
                    {c.label}
                  </th>
                ))}
                <th className="w-10 px-3 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border bg-white">
              {isLoading || columns.loading ? (
                <tr>
                  <td colSpan={span} className="px-4 py-12 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-navy/70" />
                  </td>
                </tr>
              ) : isError ? (
                <tr>
                  <td colSpan={span} className="px-4 py-12 text-center">
                    <p className="text-sm text-danger">Failed to load returns.</p>
                    <button
                      onClick={() => refetch()}
                      className="mt-2 text-sm text-brand-500 hover:underline"
                    >
                      Try again
                    </button>
                  </td>
                </tr>
              ) : returns.length === 0 ? (
                <tr>
                  <td colSpan={span} className="px-4 py-12 text-center">
                    <div className="flex flex-col items-center gap-2">
                      <FileText className="h-8 w-8 text-navy/20" />
                      {hasActiveFilters ? (
                        <>
                          <p className="text-sm text-navy/70">No returns match your filters.</p>
                          <button
                            className="text-sm text-brand-500 hover:underline"
                            onClick={clearFilters}
                          >
                            Clear filters
                          </button>
                        </>
                      ) : (
                        <>
                          <EmptyState
                            variant="returns"
                            title="No returns yet"
                            description="Returns will appear here when customers report damaged, wrong, or excess items."
                            action={
                              <button
                                className="text-sm text-brand-600 hover:underline"
                                onClick={() => setIsCreateOpen(true)}
                              >
                                Create a return
                              </button>
                            }
                          />
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                returns.map((ret: Return) => {
                  const returnValue = ret.refundEstimate ?? 0;
                  return (
                    <tr
                      key={ret.id}
                      onClick={() => router.push(`/returns/${ret.id}`)}
                      className="cursor-pointer transition-colors hover:bg-surface-raised"
                    >
                      <td className="px-4 py-3 font-mono text-xs font-semibold text-navy">
                        {ret.returnNumber}
                      </td>
                      {show("customer") && (
                        <td className="px-4 py-3 font-medium text-navy">
                          {ret.customer?.businessName ?? "—"}
                        </td>
                      )}
                      {show("order") && (
                        <td className="px-4 py-3 font-mono text-xs text-navy/70">
                          {ret.order?.orderNumber ?? "—"}
                        </td>
                      )}
                      {show("reason") && (
                        <td className="px-4 py-3 text-navy/70">{REASON_LABELS[ret.reason]}</td>
                      )}
                      {show("date") && (
                        <td className="px-4 py-3 text-navy/70">{fmtDate(ret.createdAt)}</td>
                      )}
                      {show("items") && (
                        <td className="px-4 py-3 text-right font-mono text-navy/70">
                          {ret.items.length}
                        </td>
                      )}
                      {show("value") && (
                        <td className="px-4 py-3 text-right font-mono tabular-nums text-navy">
                          ${returnValue.toFixed(2)}
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <Badge status={ret.status} />
                      </td>
                      <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                        <Button
                          variant={ret.status === "PENDING" ? "primary" : "ghost"}
                          size="sm"
                          leftIcon={
                            ret.status !== "PENDING" ? <Eye className="h-3.5 w-3.5" /> : undefined
                          }
                          onClick={() => router.push(`/returns/${ret.id}`)}
                        >
                          {ret.status === "PENDING" ? "Review" : "View"}
                        </Button>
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
            returns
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

      <CreateReturnModal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        onFoundSale={
          hasInlineReturns && seesStaffControls(user?.role)
            ? (order) => {
                setIsCreateOpen(false);
                setInlineOrder(order);
              }
            : undefined
        }
      />
      {inlineOrder ? (
        <RecordInlineReturnDialog
          open
          onClose={() => setInlineOrder(null)}
          customerId={inlineOrder.customerId}
          customerName={inlineOrder.customer?.businessName}
          orderId={inlineOrder.id}
          sourceOrderId={inlineOrder.id}
          allowRefund
        />
      ) : null}
    </div>
  );
}
