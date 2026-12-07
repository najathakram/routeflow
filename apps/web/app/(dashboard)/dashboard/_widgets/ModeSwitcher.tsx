import * as React from "react";
import { Briefcase, Truck, type LucideIcon } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import type { DashboardWidgetCtx } from "./ctx";

// ─── Mode switcher (dual-role users) ──────────────────────────────────────────

export type ViewMode = "operator" | "driver";

export const MODE_STORAGE_KEY = "rf-dashboard-view-mode";

export function ModeSwitcher({
  mode,
  onChange,
}: {
  mode: ViewMode;
  onChange: (m: ViewMode) => void;
}) {
  const segments: { key: ViewMode; label: string; icon: LucideIcon }[] = [
    { key: "operator", label: "Operator", icon: Briefcase },
    { key: "driver", label: "Driver", icon: Truck },
  ];
  return (
    <div
      role="tablist"
      aria-label="Switch view mode"
      className="inline-flex items-center rounded-full border border-surface-border bg-white p-0.5"
    >
      {segments.map((s) => {
        const Icon = s.icon;
        const active = mode === s.key;
        return (
          <button
            key={s.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(s.key)}
            className={cn(
              "flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
              active ? "bg-navy text-white" : "text-navy/70 hover:text-navy",
            )}
          >
            <Icon className="h-3.5 w-3.5" />
            <span>{s.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function ModeSwitcherSlot({ ctx }: { ctx: DashboardWidgetCtx }) {
  return (
    <div className="-mb-3 flex justify-end">
      <ModeSwitcher mode={ctx.viewMode} onChange={ctx.onViewModeChange} />
    </div>
  );
}
