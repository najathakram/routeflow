"use client";

import * as React from "react";
import Link from "next/link";
import { Plus, Eye, Pencil, Send, PackageCheck, ChevronDown, ChevronUp } from "lucide-react";
import {
  Badge,
  Button,
  buttonVariants,
  cn,
  EmptyState,
  Skeleton,
  useToast,
} from "@routeflow/ui/web";
import { poDisplayTotal } from "@routeflow/pricing";
import { Cost, CostEye } from "@/components/cost/CostDisplay";
import { HiddenCost } from "@/components/HiddenCost";
import { ColumnPicker } from "@/components/list-kit/ColumnPicker";
import type { ListKitColumn } from "@/components/list-kit/useListKit";
import { useBusinessColumns } from "@/lib/hooks/useBusinessColumns";
import {
  costHidden,
  PO_SEND_WORDS,
  PURCHASE_ORDER_STATUS_VALUES,
  poSendTo,
  type PurchaseOrderStatus,
} from "@routeflow/types";
import { formatMoney } from "@/lib/format";
import { fmtCalendarDate } from "@/lib/formatting";
import { usePurchaseOrders, usePurchaseOrder, useClosePurchaseOrder } from "@/lib/api/inventory";
import type { POStatus, PurchaseOrder, Supplier } from "./purchase-orders-shared";
import { CreatePOModal } from "./PurchaseOrdersCreateModal";
import { PurchaseOrdersEditModal } from "./PurchaseOrdersEditModal";
import { isEditable } from "./purchase-orders-edit";
import { poActions } from "../../purchase-orders/[id]/po-detail-logic";
import { PurchaseOrderReadOnlyLines } from "./PurchaseOrderReadOnlyLines";
import { SendPurchaseOrderDialog, type SendablePurchaseOrder } from "./SendPurchaseOrderDialog";

export function poStatusBadge(status: POStatus) {
  const map: Record<
    PurchaseOrderStatus,
    { variant: "neutral" | "info" | "warning" | "success"; label: string }
  > = {
    DRAFT: { variant: "neutral", label: "Draft" },
    SENT: { variant: "info", label: "Sent" },
    PARTIAL: { variant: "warning", label: "Partial" },
    RECEIVED: { variant: "success", label: "Received" },
    CLOSED: { variant: "neutral", label: "Closed" },
    CANCELLED: { variant: "neutral", label: "Cancelled" },
  };
  const cfg = map[status] ?? { variant: "neutral", label: status };
  return <Badge variant={cfg.variant} label={cfg.label} />;
}

// W-3913: what a business may hide on this list, in the table's order.
const PO_COLUMNS: readonly ListKitColumn[] = [
  { id: "number", label: "PO #", hideable: false },
  { id: "supplier", label: "Supplier", hideable: true },
  { id: "status", label: "Status", hideable: false },
  { id: "items", label: "Items", hideable: true },
  { id: "total", label: "Total", hideable: true },
  { id: "expectedDate", label: "Expected Date", hideable: true },
];

// ─── PO Detail Row ────────────────────────────────────────────────────────────

function PODetailRow({
  poId,
  products,
  span,
}: {
  poId: string;
  span: number;
  /** Same catalog list threaded through from the page. */
  products: {
    id: string;
    name?: string;
    unitsPerBox?: number | null;
    currentStock?: number | string | null;
  }[];
}) {
  const { data: po, isLoading } = usePurchaseOrder(poId);
  const closePO = useClosePurchaseOrder();
  const { toast } = useToast();
  const catalogById = React.useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  if (isLoading) {
    return (
      <tr>
        <td colSpan={span} className="px-6 py-4 text-center text-xs text-navy/70">
          Loading details…
        </td>
      </tr>
    );
  }

  if (!po) return null;

  return (
    <tr>
      <td colSpan={span} className="px-6 py-4 bg-surface-raised/40">
        <div className="space-y-3">
          <PurchaseOrderReadOnlyLines
            items={po.items ?? []}
            catalogById={catalogById}
            status={po.status}
            costHidden={costHidden(po)}
          />

          {/* Notes */}
          {po.notes && (
            <p className="text-xs text-navy/70">
              <span className="font-medium">Notes:</span> {po.notes}
            </p>
          )}

          {/* Actions */}
          <div className="flex gap-2">
            {po.status === "DRAFT" && !costHidden(po) && (
              <SendPOButton po={po as PurchaseOrder} labelled />
            )}
            {poActions(po.status).receive && (
              <Link
                href={`/purchase-orders/${po.id}/receive`}
                className={cn(buttonVariants({ size: "sm", variant: "secondary" }), "min-h-[44px]")}
              >
                <PackageCheck className="h-3 w-3 mr-1" /> Receive
              </Link>
            )}
            {(po.status === "SENT" || po.status === "PARTIAL" || po.status === "RECEIVED") && (
              <Button
                size="sm"
                variant="secondary"
                loading={closePO.isPending}
                onClick={() =>
                  closePO.mutate(po.id, {
                    onSuccess: () => toast({ title: "PO closed.", variant: "success" }),
                    onError: () => toast({ title: "Failed to close PO.", variant: "error" }),
                  })
                }
              >
                Close
              </Button>
            )}
          </div>
        </div>
      </td>
    </tr>
  );
}

const PAGE_SIZE = 20;

export function PurchaseOrdersTab({
  suppliers,
  products,
  headerExtra,
  highlightId,
}: {
  suppliers: Supplier[];
  products: {
    id: string;
    name: string;
    sku?: string;
    unitsPerBox?: number | null;
    currentStock?: number | string | null;
  }[];
  /** Extra header action(s), rendered before "New purchase order". */
  headerExtra?: React.ReactNode;
  /** A PO to mark as just drafted: filters clear and the list returns to page 1 so it is on screen. */
  highlightId?: string | null;
}) {
  const [statusFilter, setStatusFilter] = React.useState("");
  const [supplierFilter, setSupplierFilter] = React.useState("");
  const [dateFrom, setDateFrom] = React.useState("");
  const [dateTo, setDateTo] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [showCreateModal, setShowCreateModal] = React.useState(false);
  const [expandedId, setExpandedId] = React.useState<string | null>(null);
  const [editPO, setEditPO] = React.useState<PurchaseOrder | null>(null);

  const {
    data: poData,
    isLoading,
    isError,
    isFetching,
    isPlaceholderData,
    refetch,
  } = usePurchaseOrders(
    {
      status: statusFilter || undefined,
      supplierId: supplierFilter || undefined,
      from: dateFrom || undefined,
      to: dateTo || undefined,
      page,
      limit: PAGE_SIZE,
    },
    { keepPrevious: true },
  );

  // A new filter starts from page 1 in the same event, so no fetch runs on a stale page.
  const onFilter = (set: (v: string) => void, value: string) => {
    set(value);
    setPage(1);
  };

  React.useEffect(() => {
    if (!highlightId) return;
    setStatusFilter("");
    setSupplierFilter("");
    setDateFrom("");
    setDateTo("");
    setPage(1);
  }, [highlightId]);

  const columns = useBusinessColumns("purchaseOrders", PO_COLUMNS);
  const show = columns.show;
  const headers = [...PO_COLUMNS.filter((c) => show(c.id)).map((c) => c.label), "Actions", ""];

  const orders: PurchaseOrder[] = poData?.data ?? poData ?? [];
  const total: number = poData?.meta?.total ?? orders.length;
  const totalPages: number = poData?.meta?.totalPages ?? 1;
  // Rows can disappear under us (a PO removed elsewhere): never stay stranded past the last page.
  React.useEffect(() => {
    // only trust a settled response: a failed or in-flight page-2 fetch must not be 'fixed' away
    if (poData?.meta && !isFetching && totalPages > 0 && page > totalPages) setPage(totalPages);
  }, [page, totalPages, poData, isFetching]);

  const toggleExpand = (id: string) => setExpandedId((prev) => (prev === id ? null : id));

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-base font-semibold text-navy">All purchase orders</h3>
        <div className="flex flex-wrap items-center gap-2">
          {/* No figure sent, no eye that does nothing */}
          {orders.some((po) => !costHidden(po)) && <CostEye />}
          {headerExtra}
          <Button
            size="sm"
            leftIcon={<Plus className="h-4 w-4" />}
            onClick={() => setShowCreateModal(true)}
          >
            New purchase order
          </Button>
        </div>
      </div>

      {/* Filters */}
      <div className="mb-4 flex flex-wrap gap-3">
        <select
          aria-label="Status"
          value={statusFilter}
          onChange={(e) => onFilter(setStatusFilter, e.target.value)}
          className="rounded border border-surface-border px-3 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
        >
          <option value="">All statuses</option>
          {PURCHASE_ORDER_STATUS_VALUES.map((s) => (
            <option key={s} value={s}>
              {s.charAt(0) + s.slice(1).toLowerCase()}
            </option>
          ))}
        </select>

        <select
          aria-label="Supplier"
          value={supplierFilter}
          onChange={(e) => onFilter(setSupplierFilter, e.target.value)}
          className="rounded border border-surface-border px-3 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
        >
          <option value="">All suppliers</option>
          {suppliers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>

        <label className="flex items-center gap-2 text-sm text-navy/70">
          From
          <input
            type="date"
            aria-label="From date"
            value={dateFrom}
            onChange={(e) => onFilter(setDateFrom, e.target.value)}
            className="w-36 rounded border border-surface-border px-3 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </label>
        <label className="flex items-center gap-2 text-sm text-navy/70">
          To
          <input
            type="date"
            aria-label="To date"
            value={dateTo}
            onChange={(e) => onFilter(setDateTo, e.target.value)}
            className="w-36 rounded border border-surface-border px-3 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </label>
        {(statusFilter || supplierFilter || dateFrom || dateTo) && (
          <button
            onClick={() => {
              setStatusFilter("");
              setSupplierFilter("");
              setDateFrom("");
              setDateTo("");
              setPage(1);
            }}
            className="rounded px-2 py-1.5 text-xs text-navy/70 hover:text-navy hover:bg-surface-raised"
          >
            Clear filters
          </button>
        )}
        {columns.picker && <ColumnPicker {...columns.picker} onPhone business />}
      </div>

      {/* Announced whenever stale rows are on screen, whether or not there is a pager. */}
      <p role="status" className={isPlaceholderData ? "mb-2 text-sm text-navy/70" : "sr-only"}>
        {isPlaceholderData ? "Updating…" : ""}
      </p>

      {isLoading || columns.loading ? (
        <div className="space-y-2" aria-busy="true">
          {[...Array(5)].map((_, i) => (
            <Skeleton key={i} shape="block" height={48} />
          ))}
        </div>
      ) : isError ? (
        <EmptyState
          title="Couldn't load purchase orders."
          description="Check your connection and try again."
          action={
            <Button size="sm" variant="secondary" onClick={() => refetch()}>
              Retry
            </Button>
          }
        />
      ) : orders.length === 0 && !(statusFilter || supplierFilter || dateFrom || dateTo) ? (
        <EmptyState
          title="No purchase orders yet"
          description="Create one when you place an order with a supplier."
          action={
            <Button
              size="sm"
              leftIcon={<Plus className="h-4 w-4" />}
              onClick={() => setShowCreateModal(true)}
            >
              New purchase order
            </Button>
          }
        />
      ) : (
        <div
          aria-busy={isPlaceholderData || undefined}
          className={`overflow-x-auto rounded-xl border border-surface-border transition-opacity ${
            isPlaceholderData ? "opacity-50" : ""
          }`}
        >
          <table className="w-full text-sm">
            <thead className="border-b border-surface-border bg-surface-raised text-xs text-navy/70">
              <tr>
                {headers.map((h) => (
                  <th key={h} className="px-4 py-3 text-left font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {orders.map((po) => (
                <React.Fragment key={po.id}>
                  <tr
                    data-highlighted={po.id === highlightId ? "true" : undefined}
                    className={`transition-colors hover:bg-surface-raised/40 ${
                      po.id === highlightId ? "bg-brand-50" : ""
                    }`}
                  >
                    <td className="px-4 py-3 font-mono text-xs font-medium text-navy">
                      <Link
                        href={`/purchase-orders/${po.id}`}
                        className="text-brand-500 hover:underline"
                      >
                        {po.poNumber}
                      </Link>
                    </td>
                    {show("supplier") && (
                      <td className="px-4 py-3 text-navy/70">{po.supplier?.name ?? "—"}</td>
                    )}
                    <td className="px-4 py-3">{poStatusBadge(po.status)}</td>
                    {show("items") && (
                      <td className="px-4 py-3 text-navy/70">{po.items?.length ?? 0}</td>
                    )}
                    {show("total") && (
                      <td className="px-4 py-3 font-medium text-navy">
                        {costHidden(po) ? (
                          <HiddenCost />
                        ) : (
                          <Cost>{formatMoney(poDisplayTotal(po))}</Cost>
                        )}
                      </td>
                    )}
                    {show("expectedDate") && (
                      <td className="px-4 py-3 text-navy/70">
                        {po.expectedDate ? fmtCalendarDate(po.expectedDate) : "—"}
                      </td>
                    )}
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => toggleExpand(po.id)}
                          title="View details"
                          aria-label={`View details for ${po.poNumber}`}
                          className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy"
                        >
                          <Eye className="h-4 w-4" />
                        </button>
                        {isEditable(po) && (
                          <button
                            onClick={() => setEditPO(po)}
                            title="Edit"
                            aria-label={`Edit ${po.poNumber}`}
                            className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy"
                          >
                            <Pencil className="h-4 w-4" />
                          </button>
                        )}
                        {po.status === "DRAFT" && !costHidden(po) && <SendPOButton po={po} />}
                        {poActions(po.status).receive && (
                          <Link
                            href={`/purchase-orders/${po.id}/receive`}
                            title="Receive"
                            aria-label={`Receive ${po.poNumber}`}
                            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy"
                          >
                            <PackageCheck className="h-4 w-4" />
                          </Link>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-3">
                      <button
                        onClick={() => toggleExpand(po.id)}
                        className="rounded p-1 text-navy/30 hover:text-navy"
                      >
                        {expandedId === po.id ? (
                          <ChevronUp className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </button>
                    </td>
                  </tr>
                  {expandedId === po.id && (
                    <PODetailRow poId={po.id} products={products} span={headers.length} />
                  )}
                </React.Fragment>
              ))}
              {orders.length === 0 && (
                <tr>
                  <td colSpan={headers.length} className="px-4 py-10 text-center text-navy/70">
                    No purchase orders found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {(totalPages > 1 || page > 1) && (
        <div className="mt-3 flex items-center justify-between text-sm text-navy/70">
          <span>
            {total > 0
              ? `Showing ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, total)} of ${total}`
              : ""}
          </span>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={page <= 1 || isPlaceholderData}
              onClick={() => setPage((p) => p - 1)}
              aria-label="Previous page"
            >
              Previous
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={page >= totalPages || isPlaceholderData}
              onClick={() => setPage((p) => p + 1)}
              aria-label="Next page"
            >
              Next
            </Button>
          </div>
        </div>
      )}

      {showCreateModal && (
        <CreatePOModal
          suppliers={suppliers}
          products={products}
          onClose={() => setShowCreateModal(false)}
        />
      )}
      {editPO && (
        <PurchaseOrdersEditModal
          po={editPO}
          suppliers={suppliers}
          products={products}
          onClose={() => setEditPO(null)}
        />
      )}
    </>
  );
}

/**
 * W-1477 S3b: Send to supplier opens the send dialog (the address can be changed for this one send). With no supplier
 * email it is disabled and says why. `labelled` is the expanded row's text button; otherwise the row's icon button.
 */
function SendPOButton({ po, labelled = false }: { po: SendablePurchaseOrder; labelled?: boolean }) {
  const [open, setOpen] = React.useState(false);
  const to = poSendTo(po);
  const whyId = `po-send-why-${po.id}`;
  const why = to ? null : (
    <span id={whyId} className="sr-only">
      {PO_SEND_WORDS.noEmail}
    </span>
  );
  const dialog = open ? (
    <SendPurchaseOrderDialog po={po} open={open} onClose={() => setOpen(false)} />
  ) : null;
  if (labelled)
    return (
      <>
        <Button
          size="sm"
          variant="secondary"
          disabled={!to}
          aria-describedby={to ? undefined : whyId}
          onClick={() => setOpen(true)}
        >
          <Send className="h-3 w-3 mr-1" /> {PO_SEND_WORDS.send}
        </Button>
        {why}
        {dialog}
      </>
    );
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        title={PO_SEND_WORDS.send}
        disabled={!to}
        aria-describedby={to ? undefined : whyId}
        className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy disabled:opacity-50"
      >
        <Send className="h-4 w-4" />
      </button>
      {why}
      {dialog}
    </>
  );
}
