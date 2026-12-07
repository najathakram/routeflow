"use client";

import * as React from "react";
import { Loader2 } from "lucide-react";
import { Button, Card, useToast } from "@routeflow/ui/web";
import {
  PACKING_SLIP_POLICY_KEY,
  usePackingSlipMode,
  useSetPackingSlipMode,
  type PackingSlipMode,
} from "@/lib/api/packing-slip-setting";

/**
 * Settings -> Packing slips. Which orders get a packing slip: every order (the default) or carrier
 * orders only. One choice over the tenant policy `orders.packingSlipAllPaths`; a TENANT_ADMIN
 * edits, anyone else reads. The help text is the registry's own description. Toasts are fixed
 * copy, never the server's text.
 */
export const PACKING_SLIP_COPY = {
  title: "Packing slips",
  every: "Packing slips: Every order (route, pickup and carrier)",
  carrierOnly: "Packing slips: Carrier orders only",
  fallbackHelp:
    "Which orders get a packing slip. A slip never changes the order, stock or any payment.",
  readOnly: "Only a business admin can change this setting.",
  loadFailed: "Couldn't load the packing slip setting.",
  saveFailed: "Couldn't save the packing slip setting",
  savedEvery: "Packing slips now print for every order",
  savedCarrierOnly: "Packing slips now print for carrier orders only",
} as const;

export function PackingSlipCard({ canEdit }: { canEdit: boolean }) {
  const { toast } = useToast();
  const { data, mode, isLoading, isError, refetch } = usePackingSlipMode();
  const save = useSetPackingSlipMode();
  const help =
    data?.policies?.find((p) => p.key === PACKING_SLIP_POLICY_KEY)?.description ??
    PACKING_SLIP_COPY.fallbackHelp;

  function choose(next: PackingSlipMode) {
    if (!canEdit || next === mode) return;
    save.mutate(next, {
      onSuccess: () =>
        toast({
          variant: "success",
          title:
            next === "all_paths"
              ? PACKING_SLIP_COPY.savedEvery
              : PACKING_SLIP_COPY.savedCarrierOnly,
        }),
      onError: () => toast({ variant: "error", title: PACKING_SLIP_COPY.saveFailed }),
    });
  }

  return (
    <Card title={PACKING_SLIP_COPY.title}>
      {isLoading ? (
        <div className="flex items-center gap-2 text-sm text-navy/60">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : isError || !mode ? (
        <div className="flex items-center justify-between gap-3 text-sm text-navy/70">
          <span>{PACKING_SLIP_COPY.loadFailed}</span>
          <Button variant="secondary" size="sm" onClick={() => refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <fieldset className="space-y-2" disabled={!canEdit || save.isPending}>
          <legend className="sr-only">{PACKING_SLIP_COPY.title}</legend>
          <p className="text-xs text-navy/55">{help}</p>
          {(
            [
              ["all_paths", PACKING_SLIP_COPY.every],
              ["ship_only", PACKING_SLIP_COPY.carrierOnly],
            ] as const
          ).map(([value, label]) => (
            <label
              key={value}
              className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm text-navy"
            >
              <input
                type="radio"
                name="packing-slip-mode"
                value={value}
                checked={mode === value}
                onChange={() => choose(value)}
              />
              <span>{label}</span>
            </label>
          ))}
          {!canEdit && <p className="text-xs text-navy/55">{PACKING_SLIP_COPY.readOnly}</p>}
        </fieldset>
      )}
    </Card>
  );
}
