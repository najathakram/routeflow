"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import {
  COST_START_VALUES,
  useCostDisplaySetting,
  useSetCostDisplay,
  type CostStart,
} from "@/lib/api/cost-display-setting";
import { SettingsCardLoadState } from "./SettingsCardLoadState";

/** Settings -> Costing (W-3689): do pages open with costs hidden or shown. An admin edits, anyone else reads. */
export const COST_DISPLAY_COPY = {
  title: "Costs on screen",
  help: "How pages with costs, margins and profit open. Press the eye on a page to switch until you leave it.",
  notChosen:
    "Nothing chosen yet: New sale, invoice edit and orders open with costs hidden, the other pages with costs shown.",
  readOnly: "Only a business admin can change this setting.",
  loadFailed: "Couldn't load the costs on screen setting.",
  saveFailed: "Couldn't save the costs on screen setting",
} as const;

const LABELS: Record<CostStart, string> = {
  hidden: "Costs start hidden",
  shown: "Costs start shown",
};
const SAVED: Record<CostStart, string> = {
  hidden: "Costs now start hidden.",
  shown: "Costs now start shown.",
};

export function CostDisplayCard({ canEdit }: { canEdit: boolean }) {
  const { toast } = useToast();
  const { value: current, isLoading, isError, refetch } = useCostDisplaySetting();
  const save = useSetCostDisplay();

  function choose(next: CostStart) {
    if (!canEdit || next === current) return;
    save.mutate(next, {
      onSuccess: () => toast({ variant: "success", title: SAVED[next] }),
      onError: (err) =>
        ownedErrorToast(toast, err, () => ({
          variant: "error",
          title: COST_DISPLAY_COPY.saveFailed,
        })),
    });
  }

  return (
    <SettingsCardLoadState
      title={COST_DISPLAY_COPY.title}
      query={{ isLoading, isError, refetch }}
      ready={current !== null}
      failedText={COST_DISPLAY_COPY.loadFailed}
    >
      <fieldset className="space-y-2" disabled={!canEdit || save.isPending}>
        <legend className="sr-only">{COST_DISPLAY_COPY.title}</legend>
        <p className="text-xs text-navy/70">{COST_DISPLAY_COPY.help}</p>
        <div className="flex flex-wrap gap-x-6">
          {COST_START_VALUES.map((value) => (
            <label
              key={value}
              className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm text-navy"
            >
              <input
                type="radio"
                name="cost-display"
                value={value}
                checked={current === value}
                onChange={() => choose(value)}
              />
              <span>{LABELS[value]}</span>
            </label>
          ))}
        </div>
        {current === "standard" && (
          <p className="text-xs text-navy/70">{COST_DISPLAY_COPY.notChosen}</p>
        )}
        {!canEdit && <p className="text-xs text-navy/70">{COST_DISPLAY_COPY.readOnly}</p>}
      </fieldset>
    </SettingsCardLoadState>
  );
}
