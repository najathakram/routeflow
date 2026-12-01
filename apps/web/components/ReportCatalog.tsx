"use client";

import React from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";
import { cn } from "@routeflow/ui/web";

export interface ReportCatalogGroup {
  id: string;
  label: string;
  icon: LucideIcon;
  color: string;
  reports: readonly { id: string; label: string }[];
}

/**
 * The finance reports "All reports" catalog. From md up it is a fixed left column; below md
 * (B476) it collapses behind a button naming the active report, so the viewer keeps the width.
 * Picking a report closes it again.
 */
export function ReportCatalog({
  groups,
  activeReport,
  activeLabel,
  onSelect,
}: {
  groups: readonly ReportCatalogGroup[];
  activeReport: string;
  activeLabel: string;
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = React.useState(false);

  return (
    <div className="w-full shrink-0 border-b border-surface-border bg-white md:w-72 md:overflow-y-auto md:border-b-0 md:border-r">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="reports-catalog"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left md:hidden"
      >
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-navy">All reports</span>
          <span className="block truncate text-xs text-navy/70">{activeLabel}</span>
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-navy/70", open && "rotate-180")} />
      </button>
      <div
        id="reports-catalog"
        className={cn(
          open ? "block" : "hidden",
          "max-h-[60vh] overflow-y-auto md:block md:max-h-none md:overflow-visible",
        )}
      >
        <div className="hidden border-b border-surface-border px-4 py-4 md:block">
          <h2 className="text-sm font-semibold text-navy">All reports</h2>
        </div>
        <div className="py-2">
          {groups.map((group) => {
            const Icon = group.icon;
            return (
              <div key={group.id} className="mb-1">
                <div className="flex items-center gap-2 px-4 py-2">
                  <span
                    className={cn("flex h-6 w-6 items-center justify-center rounded", group.color)}
                  >
                    <Icon className="h-3.5 w-3.5" />
                  </span>
                  <span className="text-xs font-semibold uppercase tracking-wide text-navy/70">
                    {group.label}
                  </span>
                </div>
                {group.reports.map((report) => (
                  <button
                    key={report.id}
                    onClick={() => {
                      onSelect(report.id);
                      setOpen(false);
                    }}
                    className={cn(
                      "w-full px-4 py-2 pl-12 text-left text-sm transition-colors hover:bg-surface-raised",
                      activeReport === report.id
                        ? "bg-brand-50 text-brand-600 font-medium"
                        : "text-navy/70",
                    )}
                  >
                    {report.label}
                  </button>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
