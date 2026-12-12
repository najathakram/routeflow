"use client";

import * as React from "react";
import NextLink from "next/link";
import { ArrowLeft } from "lucide-react";
import { AUDIT_AREA_VALUES, AUDIT_HISTORY_SINCE, type AuditArea } from "@routeflow/types";
import { Button, Card } from "@routeflow/ui/web";
import { HistoryRow } from "@/components/audit/AuditHistoryPanel";
import { useAuditActivity } from "@/lib/api/audit";
import { useUsers } from "@/lib/api/users";
import { fmtCalendarDate } from "@/lib/formatting";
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

export default function ActivityPage() {
  const { setTitle } = usePageTitle();
  React.useEffect(() => setTitle("Activity"), [setTitle]);
  const [area, setArea] = React.useState("");
  const [actorId, setActorId] = React.useState("");
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  const users = useUsers();
  const q = useAuditActivity({
    area: (area || undefined) as AuditArea | undefined,
    actorId: actorId || undefined,
    from: dayStart(from),
    to: dayEnd(to),
  });
  if (q.isError && isForbidden(q.error)) return null;

  const entries = q.data?.pages.flatMap((p) => p.entries ?? []) ?? [];
  let body: React.ReactNode;
  if (q.isPending) {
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
        No changes recorded since {fmtCalendarDate(AUDIT_HISTORY_SINCE)}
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
      <h2 className="text-2xl font-bold text-navy">Activity</h2>
      <div className="flex flex-wrap gap-3">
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
          {(users.data?.data ?? []).map((u) => (
            <option key={u.id} value={u.id}>
              {u.username}
            </option>
          ))}
        </select>
        <input
          aria-label="From"
          type="date"
          className={dateCls}
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
        <input
          aria-label="To"
          type="date"
          className={dateCls}
          value={to}
          onChange={(e) => setTo(e.target.value)}
        />
      </div>
      <Card title="Activity" data-testid="audit-activity">
        {body}
      </Card>
    </div>
  );
}
