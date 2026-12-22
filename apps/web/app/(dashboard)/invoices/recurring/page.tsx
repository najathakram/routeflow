"use client";

import * as React from "react";
import Link from "next/link";
import { Plus, Loader2, Play, Pause, Zap, Pencil } from "lucide-react";
import { Button, Card, cn, useToast } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import {
  useRecurringInvoices,
  useDeactivateRecurringInvoice,
  useActivateRecurringInvoice,
  useRunRecurringInvoice,
  type RecurringInvoice,
} from "@/lib/api/invoices";
import { useRouter } from "next/navigation";
import { fmtCalendarDate, fmtDate } from "@/lib/formatting";
import { describeRunFailure } from "@/lib/reason-copy";
import { LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { API_ERROR_CODES, isAlreadyBilledRunError } from "@routeflow/types";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function freqLabel(freq: string, dayOfWeek?: number | null, dayOfMonth?: number | null) {
  if (freq === "WEEKLY") {
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    return `Weekly — ${dayOfWeek != null ? days[dayOfWeek] : ""}`;
  }
  if (freq === "BIWEEKLY") {
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    return `Every 2 weeks — ${dayOfWeek != null ? days[dayOfWeek] : ""}`;
  }
  if (freq === "MONTHLY") {
    return `Monthly — day ${dayOfMonth ?? "?"}`;
  }
  return freq;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function RecurringInvoicesPage() {
  const { setTitle } = usePageTitle();
  const { toast } = useToast();
  const router = useRouter();

  React.useEffect(() => {
    setTitle("Recurring invoices");
  }, [setTitle]);

  const { data: recurringList, isLoading } = useRecurringInvoices();
  const deactivate = useDeactivateRecurringInvoice();
  const activate = useActivateRecurringInvoice();
  const runNow = useRunRecurringInvoice();
  const rw = useRestrictionWarningRetry(); // row 510 Q2: a manual run is judged for the clicker

  const items: RecurringInvoice[] = recurringList ?? [];

  const handleToggleActive = (ri: RecurringInvoice) => {
    if (ri.isActive) {
      deactivate.mutate(ri.id, {
        onSuccess: () => toast({ title: "Template deactivated", variant: "info" }),
        onError: () => toast({ title: "Failed to deactivate template", variant: "error" }),
      });
    } else {
      activate.mutate(ri.id, {
        onSuccess: () => toast({ title: "Template activated", variant: "success" }),
        onError: () => toast({ title: "Failed to activate template", variant: "error" }),
      });
    }
  };

  const handleRunNow = (ri: RecurringInvoice) => {
    // W-2594: name the period this row shows, so a second press can't bill the one after it
    runNow.mutate(rw.attach({ id: ri.id, nextRunAt: ri.nextRunAt }), {
      onSuccess: (inv) => {
        // A named period that is no longer due is a 409 (below), so an empty
        // body means a sale whose order was saved and whose invoice wasn't made.
        if (!(inv as any)?.id) {
          toast({
            title: "The order was saved, but its invoice wasn't made",
            description: "See the note on this template.",
            variant: "warning",
          });
          return;
        }
        toast({
          title: "Invoice generated",
          description: `${(inv as any).invoiceNumber} created.`,
          variant: "success",
        });
        router.push(`/invoices/${(inv as any).id}`);
      },
      onError: (err) => {
        const data = (err as any)?.response?.data;
        if (data?.code === API_ERROR_CODES.RECURRING_PERIOD_CHANGED) {
          toast({
            title: `The schedule changed since you opened this page. The next run is ${fmtCalendarDate(data.nextRunAt)}. Nothing was billed now. Check this customer's invoices before you run it again.`,
            variant: "info",
            duration: LONG_TOAST_MS,
          });
          return;
        }
        if (!rw.handle(err, () => handleRunNow(ri)))
          toast({ title: "Failed to generate invoice", variant: "error" });
      },
    });
  };

  return (
    <div className="space-y-5 p-6">
      {/* Header */}
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-navy">Recurring invoices</h2>
          <p className="mt-1 text-sm text-navy/70">
            Automatically generate invoices on a schedule.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" href="/invoices">
            All invoices
          </Button>
          <Button leftIcon={<Plus className="h-4 w-4" />} href="/invoices/recurring/new">
            New template
          </Button>
        </div>
      </div>

      {/* List */}
      {isLoading ? (
        <div className="flex items-center justify-center p-12">
          <Loader2 className="h-8 w-8 animate-spin text-navy/70" />
        </div>
      ) : items.length === 0 ? (
        <Card>
          <div className="flex flex-col items-center gap-4 py-12 text-center">
            <p className="text-base font-medium text-navy">No recurring invoice templates yet.</p>
            <p className="text-sm text-navy/70">
              Create a template to automatically generate invoices on a schedule.
            </p>
            <Button leftIcon={<Plus className="h-4 w-4" />} href="/invoices/recurring/new">
              Create first template
            </Button>
          </div>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {items.map((ri) => (
            <Card key={ri.id}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-sm font-semibold text-navy">
                      {ri.customer?.businessName ?? ri.customerId}
                    </p>
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-2 py-0.5 text-xs font-medium",
                        ri.isActive
                          ? "bg-success-bg text-success"
                          : "bg-surface-raised text-navy/70",
                      )}
                    >
                      {ri.isActive ? "Active" : "Paused"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-navy/70">
                    {freqLabel(ri.frequency, ri.dayOfWeek, ri.dayOfMonth)}
                  </p>
                  <p className="text-xs text-navy/70">
                    {ri.items.length} item{ri.items.length !== 1 ? "s" : ""}
                    {ri.autoSend ? " · Auto-send" : ""}
                  </p>
                </div>
              </div>

              <div className="mt-3 space-y-1 text-xs text-navy/70">
                {/* nextRunAt is a UTC-midnight calendar date (fmtCalendarDate); lastRunAt is a
                    real timestamp and stays in the viewer's local time (fmtDate). */}
                <div className="flex justify-between">
                  <span>Next run</span>
                  <span className="font-medium text-navy">{fmtCalendarDate(ri.nextRunAt)}</span>
                </div>
                {ri.lastRunAt && (
                  <div className="flex justify-between">
                    <span>Last run</span>
                    <span>
                      {fmtDate(ri.lastRunAt)}
                      {ri.lastRunStatus === "SUCCESS" && (
                        <span className="ml-1.5 shrink-0 rounded-full px-2 py-0.5 text-xs font-medium bg-success-bg text-success">
                          Succeeded
                        </span>
                      )}
                      {ri.lastRunStatus === "FAILED" && (
                        <span className="ml-1.5 shrink-0 rounded-full px-2 py-0.5 text-xs font-medium bg-danger-bg text-danger">
                          Failed
                        </span>
                      )}
                    </span>
                  </div>
                )}
                {/* B351: staff-only, computed at read time (the products archived now), never "what this run billed". */}
                {ri.archivedProducts && ri.archivedProducts.length > 0 && (
                  <p className="text-warning">
                    Archived products on this template:{" "}
                    {ri.archivedProducts.map((p) => p.name).join(", ")}
                  </p>
                )}
              </div>

              {ri.lastRunStatus === "FAILED" && ri.lastError && (
                <p className="mt-1 text-xs text-danger">
                  {/* REG-B106: the retry hint appears ONLY when the cycle produced no
                      invoice. A cycle that billed and then failed to finalize is already
                      invoiced — re-running it would bill the customer twice. The raw
                      lastError is never shown (#1965): describeRunFailure maps it. */}
                  {describeRunFailure(ri.lastError).text}
                </p>
              )}

              <div className="mt-4 flex items-center gap-2">
                {/* B1251: an already-billed last run (invoice exists) must not be re-run: it would bill the cycle twice. */}
                {!isAlreadyBilledRunError(ri.lastError) && (
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<Zap className="h-3.5 w-3.5" />}
                    onClick={() => handleRunNow(ri)}
                    loading={runNow.isPending}
                    className="flex-1"
                  >
                    Run now
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<Pencil className="h-3.5 w-3.5" />}
                  href={`/invoices/recurring/${ri.id}/edit`}
                >
                  Edit
                </Button>
                <button
                  onClick={() => handleToggleActive(ri)}
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-surface-border text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
                  title={ri.isActive ? "Pause" : "Activate"}
                >
                  {ri.isActive ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                </button>
              </div>
            </Card>
          ))}
        </div>
      )}
      {rw.dialog}
    </div>
  );
}
