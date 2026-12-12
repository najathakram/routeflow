"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import type { SelectableCostingMethod } from "@routeflow/types";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { COSTING_METHOD_OPTIONS } from "@/lib/costing-method-options";
import { useUpdateProduct, type ApiProduct } from "@/lib/api/products";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import {
  COSTING_SWITCH_SENTENCE,
  NEEDS_STANDARD_COST_HINT,
  effectiveCostingMethod,
  hasStandardCost,
} from "./costing-switch-copy";

/**
 * W-1964: the product page's Costing method picker. Sits under Stock & Cost. A switch on a product that holds stock
 * (`hasStock`, said by the server; this file never reads stock) asks first with one sentence per method, then saves
 * only `{ id, costingMethod }`. A product with no stock saves straight away. A stored FIFO/LIFO shows, and compares,
 * as AVCO (it is costed as AVCO); picking AVCO there is no change. Standard needs a standard cost already on the
 * product: this picker never sends one. The server still refuses a retired method (400 COSTING_METHOD_RETIRED).
 */
export function CostingMethodCard({
  product,
  canEdit,
}: {
  product: Pick<ApiProduct, "id" | "costingMethod" | "standardCost" | "hasStock">;
  canEdit: boolean;
}) {
  const { toast } = useToast();
  const updateProduct = useUpdateProduct({ localErrorToast: true });
  const saved = effectiveCostingMethod(product.costingMethod);
  // The choice in flight: held while the confirm dialog is open and while the save runs, cleared on cancel or error.
  const [choice, setChoice] = React.useState<SelectableCostingMethod | null>(null);
  const [asking, setAsking] = React.useState(false);
  const mounted = React.useRef(true);
  React.useEffect(() => () => void (mounted.current = false), []);
  const standardOk = hasStandardCost(product.standardCost);
  const label = COSTING_METHOD_OPTIONS.find((o) => o.value === saved)?.label ?? saved;

  const save = (method: SelectableCostingMethod) => {
    setChoice(method);
    // mutateAsync, not mutate's per-call callbacks: those are skipped once the card is unmounted, and a failure
    // after the staff left the page must still be told. State is touched only while mounted.
    updateProduct.mutateAsync({ id: product.id, costingMethod: method }).then(
      () => mounted.current && setChoice(null),
      (e: unknown) => {
        if (mounted.current) setChoice(null);
        ownedErrorToast(toast, e, () => ({
          title: "Failed to change costing method",
          description: genericToastCopy(e),
          variant: "error",
        }));
      },
    );
  };

  const onPick = (next: SelectableCostingMethod) => {
    if (next === saved) {
      setChoice(null);
      return;
    }
    if (product.hasStock === true) {
      setChoice(next);
      setAsking(true);
      return;
    }
    save(next);
  };

  return (
    <div
      data-testid="costing-method-card"
      className="overflow-hidden rounded-lg border border-surface-border bg-white shadow-card"
    >
      <div className="px-4 py-3">
        {canEdit ? (
          <>
            <label
              htmlFor="costing-method-select"
              className="mb-1 block text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70"
            >
              Costing method
            </label>
            <select
              id="costing-method-select"
              value={choice ?? saved}
              disabled={updateProduct.isPending}
              onChange={(e) => onPick(e.target.value as SelectableCostingMethod)}
              aria-describedby={standardOk ? undefined : "costing-method-hint"}
              className="w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-60"
            >
              {COSTING_METHOD_OPTIONS.map((o) => (
                <option
                  key={o.value}
                  value={o.value}
                  disabled={o.value === "STANDARD" && !standardOk}
                >
                  {o.label}
                </option>
              ))}
            </select>
            {!standardOk && (
              <p id="costing-method-hint" className="mt-1.5 text-xs text-navy/60">
                {NEEDS_STANDARD_COST_HINT}
              </p>
            )}
          </>
        ) : (
          <div className="flex items-center justify-between gap-3 text-sm">
            <span className="text-navy/70">Costing method</span>
            <span className="text-right font-medium text-navy">{label}</span>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={asking && choice != null}
        onClose={() => {
          setAsking(false);
          setChoice(null);
        }}
        onConfirm={() => {
          setAsking(false);
          if (choice) save(choice);
        }}
        title="Change costing method?"
        description={choice ? COSTING_SWITCH_SENTENCE[choice] : undefined}
        confirmLabel="Switch method"
        variant="warning"
      />
    </div>
  );
}
