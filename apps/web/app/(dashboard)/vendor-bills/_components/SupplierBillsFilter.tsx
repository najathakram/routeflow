"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { X } from "lucide-react";
import { SupplierSelect } from "@/components/SupplierSelect";
import { useSuppliers } from "@/lib/api/inventory";
import { useVendorBills } from "@/lib/api/vendor-bills";

/** W-2214 B: `?supplier=<id>` shows one supplier's bills. A push, so Back restores the previous filter. */
export function useSupplierFilter() {
  const router = useRouter();
  const pathname = usePathname();
  const supplierId = useSearchParams().get("supplier") ?? "";
  const { data } = useSuppliers();
  const options: Array<{ id: string; name: string }> = Array.isArray(data) ? data : [];
  const setSupplier = (id: string) => {
    const params = new URLSearchParams(window.location.search);
    params.delete("page");
    if (id) params.set("supplier", id);
    else params.delete("supplier");
    const qs = params.toString();
    if (qs === window.location.search.replace(/^\?/, "")) return;
    router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  return { supplierId, setSupplier, options };
}

/** The bills list read, narrowed to the URL's supplier (list and tiles share it). */
export function useSupplierBills(params: Parameters<typeof useVendorBills>[0]) {
  const { supplierId } = useSupplierFilter();
  return useVendorBills({ ...params, supplierId: supplierId || undefined });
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
