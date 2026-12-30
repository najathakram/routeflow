"use client";

import * as React from "react";
import {
  API_ERROR_CODES,
  AUDIT_ACTIVITY_DEFAULT_DAYS,
  AUDIT_AREA_VALUES,
  type AuditArea,
} from "@routeflow/types";
import { Button, Card } from "@routeflow/ui/web";
import { CostEye, useCostDisplay } from "@/components/cost/CostDisplay";
import { HistoryRow } from "@/components/audit/AuditHistoryPanel";
import { useAuditActivity } from "@/lib/api/audit";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { useAllUsers } from "@/lib/api/users";
import { usePageTitle } from "@/lib/page-title-context";

/** W-1504 R16 / T38: Settings > Activity. Area, person and dates go to the server; rows are shown as returned. */
const AREA_LABELS: Record<AuditArea, string> = {
  PAYMENTS: "Payments",
  INVOICES: "Invoices",
  CREDIT: "Credit",
  REFUNDS: "Refunds",
  SUPPLIER_BILLS: "Supplier bills",
  COST: "Cost",
  STOCK: "Stock",
  PRICES: "Prices",
  PEOPLE: "People",
  SETTINGS: "Settings",
};

/** Amounts in these areas are what the business paid, or may be (no area named): they follow the page's eye (W-3689). */
const COST_AREAS: ReadonlySet<AuditArea | null> = new Set(["SUPPLIER_BILLS", "COST", null]);

const fieldCls = "h-10 rounded border bg-white px-3 text-sm text-navy";
const dateCls = "h-10 w-40 rounded border bg-white px-3 text-sm text-navy";
// A calendar day in the viewer's own zone, as the instants the API takes.
// An unusable date (a 5-digit year) gives undefined here and a range problem below; it never throws.
const instant = (d: string, time: string) => {
  const t = d ? new Date(`${d}T${time}`) : null;
  return t && !Number.isNaN(t.getTime()) ? t.toISOString() : undefined;
};
const dayStart = (d: string) => instant(d, "00:00:00");
const dayEnd = (d: string) => instant(d, "23:59:59.999");
const isForbidden = (err: unknown) =>
  (err as { response?: { status?: number } } | null)?.response?.status === 403;

/** The API's window rules (`feedWindow`), checked here so a request that cannot succeed is never sent. */
const RANGE_TOO_WIDE = `Pick a range of ${AUDIT_ACTIVITY_DEFAULT_DAYS} days or less.`;
function rangeProblem(from?: string, to?: string): string | null {
  if (!from) return null;
  const start = new Date(from).getTime();
  const end = to ? new Date(to).getTime() : Date.now();
  if (start > end) return "The start date is after the end date.";
  if (end - start > AUDIT_ACTIVITY_DEFAULT_DAYS * 86_400_000) return RANGE_TOO_WIDE;
  return null;
}
/** A 400 is the API refusing the range: fixed words by code (never the server text), and no Retry. */
const refusedRange = (err: unknown) => {
  const r = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response;
  if (r?.status !== 400) return null;
  return genericToastCopy(
    err,
    r.data?.code === API_ERROR_CODES.AUDIT_RANGE_TOO_WIDE
      ? RANGE_TOO_WIDE
      : "Check the From and To dates.",
  );
};

export default function ActivityPage() {
  const { setTitle } = usePageTitle();
  React.useEffect(() => setTitle("Activity", { pageHasH1: true }), [setTitle]);
  const [area, setArea] = React.useState("");
  const [actorId, setActorId] = React.useState("");
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  const { shown: costShown } = useCostDisplay();
  const users = useAllUsers();
  const filters = {
    area: (area || undefined) as AuditArea | undefined,
    actorId: actorId || undefined,
    from: dayStart(from),
    to: dayEnd(to),
  };
  const badDate = (from && !filters.from) || (to && !filters.to);
  const problem = badDate ? "Enter a valid date." : rangeProblem(filters.from, filters.to);
  const q = useAuditActivity(filters, !problem);
  if (q.isError && isForbidden(q.error)) return null;

  const entries = q.data?.pages.flatMap((p) => p.entries ?? []) ?? [];
  const refused = problem ?? (q.isError ? refusedRange(q.error) : null);
  // With no From the API reads only the window before To (or now), so the line must say so.
  const older = "To see older changes, pick an earlier To date.";
  const filtered = !!(area || actorId || from || to);
  const emptyLine = from
    ? "No changes match these filters."
    : to
      ? `No matching changes in the ${AUDIT_ACTIVITY_DEFAULT_DAYS} days up to your To date. ${older}`
      : `${filtered ? "No matching changes" : "No changes"} in the last ${AUDIT_ACTIVITY_DEFAULT_DAYS} days. ${older}`;
  let body: React.ReactNode;
  if (refused) {
    body = (
      <p role="alert" className="text-sm text-danger">
        {refused}
      </p>
    );
  } else if (q.isPending) {
    body = (
      <div aria-busy="true" className="h-10 animate-pulse rounded bg-surface-raised">
        <span className="sr-only">Loading activity</span>
      </div>
    );
  } else if (q.isError) {
    body = (
      <div className="flex items-center justify-between gap-3 text-sm text-navy/70">
        <p>Couldn&apos;t load activity.</p>
        <Button size="sm" variant="secondary" onClick={() => q.refetch()}>
          Retry
        </Button>
      </div>
    );
  } else if (entries.length === 0) {
    body = <p className="text-sm text-navy/60">{emptyLine}</p>;
  } else {
    body = (
      <>
        <ul>
          {entries.map((e) => (
            <HistoryRow key={e.id} entry={e} hideMoney={!costShown && COST_AREAS.has(e.area)} />
          ))}
        </ul>
        {q.hasNextPage && (
          <Button
            size="sm"
            variant="secondary"
            className="mt-3"
            disabled={q.isFetchingNextPage}
            onClick={() => q.fetchNextPage()}
          >
            Show more
          </Button>
        )}
      </>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-6">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-navy">Activity</h1>
        <CostEye />
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <select
          aria-label="Area"
          className={fieldCls}
          value={area}
          onChange={(e) => setArea(e.target.value)}
        >
          <option value="">All areas</option>
          {AUDIT_AREA_VALUES.map((a) => (
            <option key={a} value={a}>
              {AREA_LABELS[a]}
            </option>
          ))}
        </select>
        <select
          aria-label="Person"
          className={fieldCls}
          value={actorId}
          onChange={(e) => setActorId(e.target.value)}
        >
          <option value="">Everyone</option>
          {(users.data ?? []).map((u) => (
            <option key={u.id} value={u.id}>
              {u.username}
            </option>
          ))}
        </select>
        <label className="flex flex-col gap-1 text-xs font-medium text-navy/70">
          From
          <input
            type="date"
            className={dateCls}
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-navy/70">
          To
          <input
            type="date"
            className={dateCls}
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </label>
      </div>
      <Card data-testid="audit-activity">{body}</Card>
    </div>
  );
}
