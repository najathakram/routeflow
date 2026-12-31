"use client";

import * as React from "react";
import Link from "next/link";
import { MovementsExportButton } from "./_components/MovementsExportButton";
import { noteNamesCost } from "./note-names-cost";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Badge, Button, ScrollShadow, cn, badgeStatusLabel } from "@routeflow/ui/web";
import {
  ADJUSTMENT_REASON_LABELS,
  type AdjustmentReason,
  type MovementType,
} from "@routeflow/types";
import { usePageTitle } from "@/lib/page-title-context";
import { costHidden } from "@routeflow/types";
import { Cost, CostEye } from "@/components/cost/CostDisplay";
import { HiddenCost } from "@/components/HiddenCost";
import { useStockMovements } from "@/lib/api/inventory";
import { useProducts } from "@/lib/api/products";
import { isFamilyProduct } from "@/lib/product-search-groups";
import { displayProductName } from "@/lib/product-display";
import { useUrlPage, useClampPage } from "@/lib/hooks/useUrlPage";
import { fmtMovementDate } from "@/lib/formatting";
import { formatMoney } from "@/lib/format";

/** W-785: order flows write a system marker in a movement's notes ("CREATE", "EDIT"…); show words, keep free text as is. */
const MOVEMENT_NOTE_LABELS: Record<string, string> = {
  CREATE: "Order placed",
  EDIT: "Order edited",
  CANCEL: "Order cancelled",
  UNCANCEL: "Order reopened",
  DELETE: "Order deleted",
  PROMOTE: "Draft placed",
  DEMOTE: "Returned to draft",
  RETURN_CANCELLED: "Return cancelled",
};
const movementNoteLabel = (notes: string | null | undefined) =>
  notes ? (MOVEMENT_NOTE_LABELS[notes] ?? notes) : "—";

/** Why stock was adjusted, in the Adjust window's words, with the note: "Damaged: wet". */
const movementReason = (m: { reason?: string | null; reasonNote?: string | null }) =>
  [
    m.reason &&
      (ADJUSTMENT_REASON_LABELS[m.reason as AdjustmentReason] ?? badgeStatusLabel(m.reason)),
    m.reasonNote,
  ]
    .filter(Boolean)
    .join(": ") || "—";

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Every `MovementType` has a label and a variant, so a new server value is a compile error here (SA-1049 R6).
const MOVEMENT_TYPE_LABELS: Record<MovementType, string> = {
  PURCHASE: "Purchase",
  SALE: "Sale",
  ADJUSTMENT: "Adjustment",
  RETURN: "Return",
  WRITE_OFF: "Write-off",
  COST_BASIS: "Cost update",
  LANDED_COST: "Purchase charge",
};

const MOVEMENT_TYPE_VARIANTS: Record<MovementType, "success" | "danger" | "neutral" | "warning"> = {
  PURCHASE: "success",
  SALE: "danger",
  ADJUSTMENT: "neutral",
  RETURN: "warning",
  WRITE_OFF: "neutral",
  COST_BASIS: "neutral",
  LANDED_COST: "neutral",
};

const FILTER_TYPE_OPTIONS = Object.entries(MOVEMENT_TYPE_LABELS);

/** Reference prefixes that group a batch of movements written by one operation. */
const REFERENCE_PREFIX_LABELS: Record<string, string> = {
  "STOCK_COUNT-": "Stock count",
  "VARIANT_ASSIGN-": "Variant assignment",
};

function referenceLabel(reference: string) {
  const match = Object.entries(REFERENCE_PREFIX_LABELS).find(([prefix]) =>
    reference.startsWith(prefix),
  );
  return match ? match[1] : "Reference";
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function MovementsPage() {
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    setTitle("Stock Movements");
  }, [setTitle]);

  const router = useRouter();
  const searchParams = useSearchParams();
  const initialProduct = searchParams.get("product") ?? "";
  // Stock-count history links here with `?reference=STOCK_COUNT-<sessionId>`, and
  // the variant-split modal with `?reference=VARIANT_ASSIGN-<uuid>`.
  const referenceFilter = searchParams.get("reference") ?? "";

  const [filters, setFilters] = React.useState({
    productId: initialProduct,
    type: "",
    from: "",
    to: "",
  });
  const [page, setPage] = useUrlPage();

  const { data: productsData } = useProducts();
  // B1216: a family heading holds no stock; the one a link came with stays, so the filter shows what it filters
  const products = (productsData?.data ?? []).filter(
    (p: any) => !isFamilyProduct(p) || p.id === initialProduct,
  );

  const { data, isLoading } = useStockMovements({
    productId: filters.productId || undefined,
    type: filters.type || undefined,
    from: filters.from || undefined,
    to: filters.to || undefined,
    reference: referenceFilter || undefined,
    page,
    limit: 50,
  });

  const movements = data?.data ?? [];
  const meta = data?.meta;
  useClampPage(setPage, page, meta?.totalPages);

  const handleFilterChange = (key: string, value: string) => {
    setFilters((f) => ({ ...f, [key]: value }));
    setPage(1);
  };

  return (
    <div className="space-y-5 p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-2xl font-bold text-navy">Stock Movements</h2>
        <div className="flex flex-wrap items-center gap-3">
          <CostEye />
          <MovementsExportButton
            total={meta?.total ?? movements.length}
            loading={isLoading}
            filters={{ ...filters, reference: referenceFilter }}
          />
          {meta ? (
            <p className="text-sm text-navy/70">
              {meta.total} record{meta.total !== 1 ? "s" : ""}
            </p>
          ) : null}
        </div>
      </div>

      {referenceFilter && (
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-brand-200 bg-brand-50 px-3 py-1 text-xs font-medium text-brand-700">
            {referenceLabel(referenceFilter)}: {referenceFilter}
          </span>
          <Button size="sm" variant="secondary" onClick={() => router.push("/inventory/movements")}>
            Clear
          </Button>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap gap-3">
        <select
          value={filters.productId}
          onChange={(e) => handleFilterChange("productId", e.target.value)}
          className="rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
        >
          <option value="">All products</option>
          {products.map((p: any) => (
            <option key={p.id} value={p.id}>
              {displayProductName(p)}
            </option>
          ))}
        </select>

        <select
          value={filters.type}
          onChange={(e) => handleFilterChange("type", e.target.value)}
          className="rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
        >
          <option value="">All types</option>
          {FILTER_TYPE_OPTIONS.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-2">
          <input
            type="date"
            value={filters.from}
            onChange={(e) => handleFilterChange("from", e.target.value)}
            className="w-36 rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <span className="text-sm text-navy/70">to</span>
          <input
            type="date"
            value={filters.to}
            onChange={(e) => handleFilterChange("to", e.target.value)}
            className="w-36 rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>

        {(filters.productId || filters.type || filters.from || filters.to) && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setFilters({ productId: "", type: "", from: "", to: "" });
              setPage(1);
            }}
          >
            Clear
          </Button>
        )}
      </div>

      {/* Table */}
      {isLoading ? (
        <div className="p-8 text-center text-navy/70">Loading…</div>
      ) : (
        <ScrollShadow
          className="rounded-xl border border-surface-border"
          scrollerClassName="rounded-[15px]"
          scrollLabel="Stock movements"
        >
          <table className="w-full text-sm">
            <thead className="border-b border-surface-border bg-surface-raised text-xs text-navy/70">
              <tr>
                {[
                  "Date",
                  "Product",
                  "Type",
                  "Quantity",
                  "Stock after",
                  "Unit Cost",
                  "Supplier",
                  "Reference",
                  "Reason",
                  "Notes",
                  "By",
                ].map((h) => (
                  <th key={h} className="px-4 py-3 text-left font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {movements.map((m: any) => {
                const qty = Number(m.quantity);
                const isNegative = qty < 0;
                return (
                  <tr key={m.id} className="transition-colors hover:bg-surface-raised/50">
                    <td className="px-4 py-3 text-navy/70 whitespace-nowrap">
                      {/* B562: the movement's accounting date (a backdated receipt shows its own date). */}
                      {fmtMovementDate(m.effectiveAt ?? m.createdAt)}
                    </td>
                    <td className="px-4 py-3">
                      {m.product?.id ? (
                        <Link
                          href={`/products/${m.product.id}`}
                          className="font-medium text-navy hover:text-brand-500 hover:underline"
                        >
                          {displayProductName(m.product)}
                        </Link>
                      ) : (
                        <p className="font-medium text-navy">
                          {m.product ? displayProductName(m.product) : "—"}
                        </p>
                      )}
                      {m.product?.sku && (
                        <p className="font-mono text-xs text-navy/70">{m.product.sku}</p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <Badge
                        variant={MOVEMENT_TYPE_VARIANTS[m.type as MovementType] ?? "neutral"}
                        label={
                          MOVEMENT_TYPE_LABELS[m.type as MovementType] ?? badgeStatusLabel(m.type)
                        }
                      />
                    </td>
                    <td
                      className={cn(
                        "px-4 py-3 font-mono font-medium",
                        qty === 0 ? "text-navy/70" : isNegative ? "text-danger" : "text-success",
                      )}
                    >
                      {qty === 0 ? (
                        "—"
                      ) : (
                        <>
                          {isNegative ? "" : "+"}
                          {qty.toFixed(3)} {m.product?.unit}
                        </>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-navy/70">
                      {m.stockAfter == null ? "—" : Number(m.stockAfter)}
                    </td>
                    <td className="px-4 py-3 text-navy/70">
                      {m.unitCost != null ? (
                        <Cost>{`$${Number(m.unitCost).toFixed(4)}`}</Cost>
                      ) : costHidden(data) ? (
                        <HiddenCost />
                      ) : m.type === "LANDED_COST" && m.costValue != null ? (
                        <Cost>
                          {formatMoney(Math.abs(Number(m.costValue)))}
                          <span className="block text-xs text-navy/70">
                            {Number(m.costValue) < 0
                              ? "taken off stock value"
                              : "added to stock value"}
                          </span>
                        </Cost>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-4 py-3 text-navy/70">
                      {m.supplier?.id ? (
                        <Link
                          href={`/suppliers/${m.supplier.id}`}
                          className="hover:text-brand-500 hover:underline"
                        >
                          {m.supplier.name}
                        </Link>
                      ) : (
                        (m.supplier?.name ?? "—")
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-navy/70">{m.reference ?? "—"}</td>
                    <td className="px-4 py-3 text-navy/70">{movementReason(m)}</td>
                    <td className="px-4 py-3 text-navy/70">
                      {noteNamesCost(m.type, m.notes) ? (
                        <Cost>{movementNoteLabel(m.notes)}</Cost>
                      ) : (
                        movementNoteLabel(m.notes)
                      )}
                    </td>
                    <td className="px-4 py-3 text-navy/70">{m.performedBy?.username ?? "—"}</td>
                  </tr>
                );
              })}
              {movements.length === 0 && (
                <tr>
                  <td colSpan={11} className="px-4 py-10 text-center text-navy/70">
                    No movements found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </ScrollShadow>
      )}

      {/* Pagination */}
      {meta && meta.totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-navy/70">
            Page {meta.page} of {meta.totalPages}
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setPage((p) => Math.min(meta.totalPages, p + 1))}
              disabled={page >= meta.totalPages}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
