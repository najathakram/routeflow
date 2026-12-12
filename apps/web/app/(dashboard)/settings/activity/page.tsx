"use client";

import * as React from "react";
import NextLink from "next/link";
import { ArrowLeft } from "lucide-react";
import {
  API_ERROR_CODES,
  AUDIT_ACTIVITY_DEFAULT_DAYS,
  AUDIT_AREA_VALUES,
  type AuditArea,
} from "@routeflow/types";
import { Button, Card } from "@routeflow/ui/web";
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
  PEOPLE: "People",
  SETTINGS: "Settings",
};

const fieldCls = "h-10 rounded border bg-white px-3 text-sm text-navy";
const dateCls = "h-10 w-40 rounded border bg-white px-3 text-sm text-navy";
// A calendar day in the viewer's own zone, as the instants the API takes.
const dayStart = (d: string) => (d ? new Date(`${d}T00:00:00`).toISOString() : undefined);
const dayEnd = (d: string) => (d ? new Date(`${d}T23:59:59.999`).toISOString() : undefined);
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
    r.data?.code === API_ERROR_CODES.AUDIT_RANGE_TOO_WIDE ? RANGE_TOO_WIDE : undefined,
  );
};

export default function ActivityPage() {
  const { setTitle } = usePageTitle();
  React.useEffect(() => setTitle("Activity", { pageHasH1: true }), [setTitle]);
  const [area, setArea] = React.useState("");
  const [actorId, setActorId] = React.useState("");
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  const users = useAllUsers();
  const filters = {
    area: (area || undefined) as AuditArea | undefined,
    actorId: actorId || undefined,
    from: dayStart(from),
    to: dayEnd(to),
  };
  const problem = rangeProblem(filters.from, filters.to);
  const q = useAuditActivity(filters, !problem);
  if (q.isError && isForbidden(q.error)) return null;

  const entries = q.data?.pages.flatMap((p) => p.entries ?? []) ?? [];
  const refused = problem ?? (q.isError ? refusedRange(q.error) : null);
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
    body = (
      <p className="text-sm text-navy/60">
        {area || actorId || from || to
          ? "No changes match these filters."
          : `No changes in the last ${AUDIT_ACTIVITY_DEFAULT_DAYS} days.`}
      </p>
    );
  } else {
    body = (
      <>
        <ul>
          {entries.map((e) => (
            <HistoryRow key={e.id} entry={e} />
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
      <NextLink
        href="/settings"
        className="inline-flex items-center gap-1.5 text-sm font-medium text-navy/60 hover:text-brand-600"
      >
        <ArrowLeft className="h-4 w-4" /> All settings
      </NextLink>
      <h1 className="text-2xl font-bold text-navy">Activity</h1>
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
