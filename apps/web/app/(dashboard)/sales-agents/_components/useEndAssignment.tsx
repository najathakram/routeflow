"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { assignmentEndRefusal, useCloseAssignment } from "@/lib/api/sales-agents";
import { calendarDayInZone } from "@/lib/calendar-date";
import { useTenantTimeZone } from "@/lib/tenant-timezone";

interface EndTarget {
  customerId: string;
  agentName: string;
  /** The assignment the page shows. */
  row: { id: string; effectiveFrom: string };
  /** The question for a row that did not start today. */
  question: string;
}

/** A UTC-midnight stamp names its own day; a saved moment takes the business's day. */
function startedToday(start: string, zone: string | undefined): boolean {
  if (!zone) return false;
  const day = start.endsWith("T00:00:00.000Z")
    ? start.slice(0, 10)
    : calendarDayInZone(zone, new Date(start));
  return day === calendarDayInZone(zone);
}

/** The End question, shared by the agent page and the customer page. */
export function useEndAssignment(doneTitle: string) {
  const zone = useTenantTimeZone();
  const { toast } = useToast();
  const closeAssignment = useCloseAssignment();
  const [asked, setAsked] = React.useState<(EndTarget & { today: boolean }) | null>(null);
  const [counts, setCounts] = React.useState(false);

  // The day is read at the click, so a page left open over midnight asks the plain question.
  const ask = (target: EndTarget) => {
    setCounts(false);
    setAsked({ ...target, today: startedToday(target.row.effectiveFrom, zone) });
  };

  const end = () => {
    if (!asked) return;
    closeAssignment.mutate(
      {
        customerId: asked.customerId,
        assignmentId: asked.row.id,
        // The row's own start: the API reads it as "today never happened".
        ...(asked.today && !counts ? { effectiveTo: asked.row.effectiveFrom } : {}),
      },
      {
        onSuccess: (data) => {
          const n = data.recompute?.invoicesSynced;
          toast({
            title: data.closed === 0 ? "Already ended" : doneTitle,
            description:
              n === undefined ? undefined : `Recomputed ${n} ${n === 1 ? "invoice" : "invoices"}`,
            variant: "success",
          });
        },
        onError: (error) => {
          const refusal = assignmentEndRefusal(error);
          if (refusal) toast({ title: refusal, variant: "error" });
        },
        onSettled: () => setAsked(null),
      },
    );
  };

  const dialog = (
    <ConfirmDialog
      open={!!asked}
      onClose={() => setAsked(null)}
      onConfirm={end}
      title={asked?.today ? `End ${asked.agentName}'s assignment?` : (asked?.question ?? "")}
      description={
        asked?.today
          ? `${asked.agentName} started today. Today's sales go back to who had them before, or to nobody.`
          : ""
      }
      confirmLabel="End assignment"
      loading={closeAssignment.isPending}
    >
      {asked?.today && (
        <label className="flex items-center gap-2 text-sm text-navy">
          <input
            type="checkbox"
            checked={counts}
            onChange={(e) => setCounts(e.target.checked)}
            className="h-4 w-4 rounded border-surface-border text-brand-500 focus:ring-brand-500"
          />
          Count today&apos;s sales for {asked.agentName}
        </label>
      )}
    </ConfirmDialog>
  );

  return { ask, dialog, isPending: closeAssignment.isPending };
}
