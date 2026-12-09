"use client";

import * as React from "react";
import { Button, Skeleton } from "@routeflow/ui/web";
import { DASHBOARD_WIDGETS, TileAccessFailed, type PermsState } from "../registry";
import { EditSheet } from "./EditSheet";

const DESCRIPTION: Record<string, string> = {
  "stat-cards": "Today's revenue, active orders and the other key figures",
  pipeline: "Orders by status, from new to delivered",
  "ar-aging": "What customers owe, by how late it is",
  "overdue-invoices": "Unpaid invoices past their due date",
  "urgent-orders": "Orders that are due soon or late",
  "route-runs": "Route runs scheduled today",
  "driver-status": "Who is driving, and who is free",
  "low-stock": "Products running low",
  "recent-orders": "The latest orders",
};

/** Lists only what this person may see now and has not put on the dashboard. The sheet stays open for more. */
export function AddWidgetSheet({
  open,
  onClose,
  candidates,
  permsState,
  onAdd,
}: {
  open: boolean;
  onClose: () => void;
  candidates: string[];
  permsState: PermsState;
  onAdd: (id: string) => void;
}) {
  const [added, setAdded] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!added) return;
    const t = setTimeout(() => setAdded(null), 1500);
    return () => clearTimeout(t);
  }, [added]);
  return (
    <EditSheet open={open} onClose={onClose} title="Add widgets" side="right">
      {permsState === "loading" ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : permsState === "failed" ? (
        <TileAccessFailed what="the list of widgets" />
      ) : candidates.length === 0 ? (
        <p className="text-sm text-navy/70">Everything you can add is already on your dashboard.</p>
      ) : (
        <ul className="divide-y divide-surface-border">
          {candidates.map((id) => {
            const title = DASHBOARD_WIDGETS.find((w) => w.id === id)?.title ?? id;
            return (
              <li key={id} className="flex items-center justify-between gap-3 py-3">
                <div>
                  <p className="text-sm font-medium text-navy">{title}</p>
                  <p className="text-xs text-navy/60">{DESCRIPTION[id]}</p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={`Add ${title}`}
                  onClick={() => {
                    onAdd(id);
                    setAdded(id);
                  }}
                >
                  {added === id ? "Added" : "Add"}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </EditSheet>
  );
}
