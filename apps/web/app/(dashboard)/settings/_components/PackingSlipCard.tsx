"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import {
  PACKING_SLIP_NOTES_KEY,
  PACKING_SLIP_POLICY_KEY,
  usePackingSlipMode,
  useSetPackingSlip,
  type PackingSlipMode,
} from "@/lib/api/packing-slip-setting";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { SettingsCardLoadState } from "./SettingsCardLoadState";

/**
 * Settings -> Packing slips. Which orders get a packing slip: every order (the default) or carrier
 * orders only (the tenant policy `orders.packingSlipAllPaths`), and whether it prints the order's notes
 * (W-3737, `orders.packingSlipNotes`). A TENANT_ADMIN edits, anyone else reads. The help text and toasts
 * are fixed copy, never the server's text.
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
  notes: "Print order notes on the packing slip",
  notesHelp:
    "Customers see them. The slip shows the notes typed on the order, above the items. Notes on the customer's page never print.",
  savedNotesOn: "Packing slips now print order notes",
  savedNotesOff: "Packing slips no longer print order notes",
} as const;

export function PackingSlipCard({ canEdit }: { canEdit: boolean }) {
  const { toast } = useToast();
  const { mode, notes, isLoading, isError, refetch } = usePackingSlipMode();
  const save = useSetPackingSlip();

  function put(change: Parameters<typeof save.mutate>[0], saved: string) {
    if (!canEdit) return;
    save.mutate(change, {
      onSuccess: () => toast({ variant: "success", title: saved }),
      onError: (err) =>
        ownedErrorToast(toast, err, () => ({
          variant: "error",
          title: PACKING_SLIP_COPY.saveFailed,
        })),
    });
  }

  function choose(next: PackingSlipMode) {
    if (next === mode) return;
    put(
      { key: PACKING_SLIP_POLICY_KEY, value: next },
      next === "all_paths" ? PACKING_SLIP_COPY.savedEvery : PACKING_SLIP_COPY.savedCarrierOnly,
    );
  }

  return (
    <SettingsCardLoadState
      title={PACKING_SLIP_COPY.title}
      query={{ isLoading, isError, refetch }}
      ready={!!mode}
      failedText={PACKING_SLIP_COPY.loadFailed}
    >
      <fieldset className="space-y-2" disabled={!canEdit || save.isPending}>
        <legend className="sr-only">{PACKING_SLIP_COPY.title}</legend>
        <p className="text-xs text-navy/55">{PACKING_SLIP_COPY.fallbackHelp}</p>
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
        <div className="border-t border-surface-border pt-2">
          <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm text-navy">
            <input
              type="checkbox"
              checked={notes}
              aria-describedby="packing-slip-notes-help"
              onChange={() =>
                put(
                  { key: PACKING_SLIP_NOTES_KEY, value: notes ? "hide" : "show" },
                  notes ? PACKING_SLIP_COPY.savedNotesOff : PACKING_SLIP_COPY.savedNotesOn,
                )
              }
            />
            <span>{PACKING_SLIP_COPY.notes}</span>
          </label>
          <p id="packing-slip-notes-help" className="text-xs text-navy/70">
            {PACKING_SLIP_COPY.notesHelp}
          </p>
        </div>
        {!canEdit && <p className="text-xs text-navy/55">{PACKING_SLIP_COPY.readOnly}</p>}
      </fieldset>
    </SettingsCardLoadState>
  );
}
