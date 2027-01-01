"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { X } from "lucide-react";
import { SupplierSelect } from "@/components/SupplierSelect";
import { useSuppliers } from "@/lib/api/inventory";
import { useDeniedGroupsState } from "@/lib/api/my-permissions";
import { useVendorBills, type VendorBillStatus } from "@/lib/api/vendor-bills";
import { useOptionalAuth } from "@/lib/auth-context";
import { OldDraftsCount } from "../../invoices/old-drafts-line";

// Typed against the shared `VendorBillStatus` (same import the suppliers detail page uses for
// its STATUS_LABELS/STATUS_VARIANTS records), so a status added to the schema-pinned union can
// no longer go missing from this filter unnoticed — which is exactly how `OVERDUE` was absent
// while the table below renders an "Overdue" badge for it.
export const STATUS_OPTIONS: Array<{ value: "" | VendorBillStatus; label: string }> = [
  { value: "", label: "All statuses" },
  { value: "DRAFT", label: "Draft" },
  { value: "RECEIVED", label: "Received" },
  { value: "PARTIAL", label: "Partial" },
  { value: "PAID", label: "Paid" },
  { value: "OVERDUE", label: "Overdue" },
  { value: "VOID", label: "Void" },
];

/** W-2214 B: `?supplier=<id>` shows one supplier's bills. A push, so Back restores the previous filter. */
export function useSupplierFilter() {
  const pathname = usePathname();
  const supplierId = useSearchParams().get("supplier") ?? "";
  const { data } = useSuppliers();
  const options: Array<{ id: string; name: string }> = Array.isArray(data) ? data : [];
  const setSupplier = (id: string, dropSearch = false) => {
    const params = new URLSearchParams(window.location.search);
    params.delete("page");
    if (dropSearch) params.delete("search"); // in the same step, so Back restores both
    if (id) params.set("supplier", id);
    else params.delete("supplier");
    const qs = params.toString();
    if (qs === window.location.search.replace(/^\?/, "")) return;
    // Not router.push: Next drops one still loading when the page clamp replaces the URL, and the old supplier stays.
    // The state is null because Next ignores a pushState that carries its own state.
    window.history.pushState(null, "", qs ? `${pathname}?${qs}` : pathname);
  };
  return { supplierId, setSupplier, options };
}

/** The bills list read, narrowed to the URL's supplier (list and tiles share it). */
export function useSupplierBills(params: Parameters<typeof useVendorBills>[0]) {
  const { supplierId } = useSupplierFilter();
  return useVendorBills({ ...params, supplierId: supplierId || undefined });
}

/**
 * W-3665: every supplier's old drafts, for a person who may see bills. "Show them" clears the supplier too.
 * The row is always there, so the list stays put when the count arrives, and it takes the focus when the button goes.
 */
export function OldBillDraftsLine(props: { dateTo: string; shown: boolean; onShow: () => void }) {
  const { dateTo, shown, onShow } = props;
  const row = React.useRef<HTMLDivElement>(null);
  const role = useOptionalAuth()?.user?.role;
  const { denied, pending } = useDeniedGroupsState();
  const maySee =
    role !== "CUSTOMER" && role !== "DRIVER" && !pending && !denied.includes("FINANCE");
  const enabled = maySee && !!dateTo && !shown;
  const read = useVendorBills({ status: "DRAFT", dateTo, limit: 1 }, { enabled });
  const show = () => {
    row.current?.focus({ preventScroll: true });
    onShow();
  };
  return (
    <div
      ref={row}
      role="group"
      aria-label="Old drafts"
      tabIndex={-1}
      className="!-mb-5 !mt-0 flex min-h-[44px] items-center gap-x-3 md:min-h-7"
    >
      {enabled && <OldDraftsCount read={read} onShow={show} />}
    </div>
  );
}

export function SupplierFilterSelect() {
  const filter = useSupplierFilter();
  return (
    <div className="flex flex-col gap-1 md:w-52">
      <label
        htmlFor="bills-supplier-filter"
        className="text-xs font-medium text-navy/70 md:sr-only"
      >
        Supplier
      </label>
      <SupplierSelect
        id="bills-supplier-filter"
        value={filter.supplierId}
        onChange={filter.setSupplier}
        suppliers={filter.options}
        placeholder="All suppliers"
        hideCreate
        className="h-11 md:h-10"
      />
    </div>
  );
}

/** The removable chip; `fallbackName` is used until the supplier list has loaded. */
export function SupplierFilterChip({ fallbackName }: { fallbackName?: string }) {
  const { supplierId, setSupplier, options } = useSupplierFilter();
  if (!supplierId) return null;
  // A bad id has no name anywhere (list empty, supplier list loaded): say so, not "Supplier: Supplier".
  const name =
    options.find((s) => s.id === supplierId)?.name ??
    fallbackName ??
    (options.length > 0 ? "Unknown supplier" : "…");
  return (
    <div data-supplier-chip className="flex flex-wrap items-center gap-2 text-sm">
      <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-surface-raised py-1 pl-3 pr-1 text-navy">
        <span className="min-w-0 break-words">
          Supplier: <span className="font-medium">{name}</span>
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
  );
}

/** Supplier name on a list row; the row itself is a click target, so the link stops the click. */
export function SupplierNameLink({ supplier }: { supplier?: { id: string; name: string } }) {
  if (!supplier?.id) return <>{supplier?.name ?? "—"}</>;
  return (
    <Link
      href={`/suppliers/${supplier.id}`}
      onClick={(e) => e.stopPropagation()}
      className="hover:text-brand-600 hover:underline"
    >
      {supplier.name}
    </Link>
  );
}
