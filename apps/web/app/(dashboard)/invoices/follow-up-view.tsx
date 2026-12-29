"use client";

import * as React from "react";
import Link from "next/link";
import { Button, Skeleton, cn, useToast } from "@routeflow/ui/web";
import { useInvoices, useSendInvoiceReminder, type Invoice } from "@/lib/api/invoices";
import { CustomerRecordPaymentModal } from "@/components/CustomerRecordPaymentModal";
import { WriteButton } from "@/lib/read-only-gate";
import { useUrlFilters } from "@/lib/hooks/useUrlFilters";
import { useAuth } from "@/lib/auth-context";
import { useFollowUpWorklist, useFreshLastContact } from "@/lib/api/follow-up";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import type { FollowUpRow } from "@routeflow/types/api/follow-up";
import {
  CONTACT_NOT_RECORDED,
  isOwnEmailToday,
  lastContactAgo,
  recentContactLine,
} from "@/lib/recent-contact";
import { useRecentContactCtx } from "@/lib/recent-contact";
import { invoiceStatusView, INVOICE_STATUS_TEXT_CLASS } from "@/lib/invoice-status-display";
import { useTenantToday } from "@/lib/tenant-timezone";
import { FollowUpHistory } from "./follow-up-history";
import { FollowUpAnswer } from "./follow-up-answer";
import { FollowUpLogContact } from "./follow-up-log-contact";
import { FollowUpPromise, PromiseLine } from "./follow-up-promise";
import { BringBackButton, CheckedLine, LaterLine, type OpenSheet } from "./follow-up-later";
import { DisputeLine, FollowUpDispute } from "./follow-up-dispute";
import { CollectorFilter, CollectorPicker } from "./follow-up-collector";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { DUE_SOON_DAYS } from "@/lib/customer-invoice-history";

/**
 * P-30 / SA-1264 PR-1: the "Follow up" view on the Invoices list. Three lenses over the list API (Due soon, Overdue,
 * To collect), oldest due first; a daily batch sent as `limit`; the owed amount is the server's `balanceDue` (the
 * confirmed balance) with `pendingAmount` beside it, never subtracted and never re-derived here; Record payment takes
 * ONE customer's invoices only (the server checks the same).
 */
export const FOLLOW_UP_BATCH_KEY = "rf.followUp.batch";
export const FOLLOW_UP_BATCHES = [5, 10, 20, 50] as const;
const DEFAULT_BATCH = 10;
const SHOW_ALL_LIMIT = 1000; // the list API's MAX_LIST_LIMIT
const WORKLIST_PAGE = 50; // the worklist's longest page (MAX_FOLLOW_UP_PAGE)

/** One table row, whichever source it came from. */
interface Row {
  id: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  dueDate: string | undefined;
  balanceDue: number;
  pendingAmount: number;
  promise: FollowUpRow["promise"];
  dispute: FollowUpRow["dispute"];
  snooze: FollowUpRow["snooze"];
  backToday: boolean;
  lastReview: FollowUpRow["lastReview"];
  collectorUserId: string | null;
  lastContact: FollowUpRow["lastContact"];
  overdue: { label: string; className: string } | null;
}

const LENSES = [
  { key: "due-soon", label: "Due soon", params: { dueWithinDays: DUE_SOON_DAYS } },
  { key: "overdue", label: "Overdue", params: { isOverdue: true } },
  { key: "to-collect", label: "To collect", params: { toCollect: true } },
  { key: "promised", label: "Promised", params: {} },
  { key: "later", label: "Later", params: {} },
  { key: "disputed", label: "Disputed", params: {} },
] as const;
type LensKey = (typeof LENSES)[number]["key"];

/** The kept batch for this user on this device; anything outside 5/10/20/50 reads as the default. */
function readBatch(userId: string): number {
  const kept = Number(localStorage.getItem(`${FOLLOW_UP_BATCH_KEY}.${userId}`));
  return (FOLLOW_UP_BATCHES as readonly number[]).includes(kept) ? kept : DEFAULT_BATCH;
}

function ReminderButton({
  invoice,
  customerId,
  lastContact = null,
}: {
  invoice: { id: string; invoiceNumber: string };
  customerId: string;
  lastContact?: FollowUpRow["lastContact"];
}) {
  const { toast } = useToast();
  const send = useSendInvoiceReminder();
  const [confirming, setConfirming] = React.useState(false);
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const sendRef = React.useRef<HTMLButtonElement>(null);
  const returnFocus = React.useRef(false);
  const ctx = useRecentContactCtx();
  const readFresh = useFreshLastContact();
  const checking = React.useRef(false);
  const [reading, setReading] = React.useState(false);
  const [warning, setWarning] = React.useState<string | null>(null);
  // W-1493: your own email today is information, so the reminder goes at once (no extra tap).
  const warningFor = (last: FollowUpRow["lastContact"]) =>
    isOwnEmailToday(last, { ...ctx, invoiceId: invoice.id }) ? null : recentContactLine(last, ctx);
  // W-1493 PR-4: judge from a read made now, not the list as loaded (up to 30 s old); a failed read falls back to the list.
  const check = async () => {
    if (checking.current) return;
    checking.current = true;
    setReading(true);
    try {
      const last = await readFresh(customerId).catch(() => lastContact);
      const w = warningFor(last);
      if (w) {
        setWarning(w);
        setConfirming(true);
      } else go();
    } finally {
      checking.current = false;
      setReading(false);
    }
  };
  // Focus follows the choice: Cancel when the warning opens, the Send reminder button when it closes by Cancel.
  React.useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (returnFocus.current) {
      returnFocus.current = false;
      sendRef.current?.focus();
    }
  }, [confirming]);
  const cancel = () => {
    returnFocus.current = true;
    setConfirming(false);
  };
  const go = () => {
    setConfirming(false);
    send.mutate(
      { id: invoice.id },
      {
        onSuccess: (res) =>
          toast({
            title: "Reminder sent.",
            ...(res?.contactLogFailed ? { description: CONTACT_NOT_RECORDED } : {}),
            variant: "success",
          }),
      },
    );
  };
  if (confirming && warning)
    return (
      <span
        className="inline-flex flex-wrap items-center justify-end gap-2"
        onKeyDown={(e) => e.key === "Escape" && cancel()}
      >
        <span role="alert" className="w-full text-xs text-navy/70">
          {warning}
        </span>
        <Button
          variant="secondary"
          size="sm"
          aria-label={`Contact anyway for ${invoice.invoiceNumber}`}
          onClick={go}
        >
          Contact anyway
        </Button>
        <Button
          ref={cancelRef}
          variant="ghost"
          size="sm"
          aria-label={`Cancel reminder for ${invoice.invoiceNumber}`}
          onClick={cancel}
        >
          Cancel
        </Button>
      </span>
    );
  return (
    <Button
      ref={sendRef}
      variant="secondary"
      size="sm"
      loading={reading}
      disabled={send.isPending}
      aria-label={`Send reminder for ${invoice.invoiceNumber}`}
      onClick={() => void check()}
    >
      Send reminder
    </Button>
  );
}

const LogContact = ({ row }: { row: Row }) => (
  <FollowUpLogContact
    invoiceId={row.id}
    invoiceNumber={row.invoiceNumber}
    customerId={row.customerId}
    lastContact={row.lastContact}
  />
);

export function FollowUpView({ onExit }: { onExit: () => void }) {
  const { toast } = useToast();
  const [filters, setFilter] = useUrlFilters({ lens: "", collector: "" });
  const lens = LENSES.find((l) => l.key === filters.lens) ?? LENSES[1];
  // The Overdue, Promised and Disputed lenses all read the worklist (Promised / Disputed = the invoices held off Overdue).
  const isPromisedLens = lens.key === "promised";
  const isDisputedLens = lens.key === "disputed";
  const isLaterLens = lens.key === "later";
  const isOverdueLens = lens.key === "overdue" || isPromisedLens || isDisputedLens || isLaterLens;
  // Answer, Promise and Dispute chase an invoice; a disputed one is not chased (no reminders) until it is resolved.
  const canChase = isOverdueLens && !isDisputedLens && !isLaterLens;
  const { user } = useAuth();
  // W-1351: Send reminder and Log contact are FINANCE calls; without FINANCE they are not offered (never a 403).
  const financeOk = !useDeniedGroups().includes("FINANCE");
  const userId = user?.id ?? "anon";
  const contactCtx = useRecentContactCtx();
  // W-1493 PR-5: the Last contact line (History opens from it) only on a row with a contact, and only with FINANCE (the read).
  const history = (row: Row) =>
    financeOk && row.lastContact ? (
      <FollowUpHistory
        customerId={row.customerId}
        label={lastContactAgo(row.lastContact, contactCtx)}
      />
    ) : null;
  const tenantDay = useTenantToday();
  const [batch, setBatch] = React.useState(DEFAULT_BATCH);
  const [showAll, setShowAll] = React.useState(false);
  const [offset, setOffset] = React.useState(0);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [paying, setPaying] = React.useState(false);
  // The one open Review later / Not received sheet (the table and the phone list share it).
  const openSheet = React.useRef<OpenSheet | null>(null);

  React.useEffect(() => setBatch(readBatch(userId)), [userId]);

  // The batch is today's per-device chooser (the tenant setting waits on an owner decision).
  const worklist = useFollowUpWorklist(
    {
      ...(showAll ? { limit: WORKLIST_PAGE, offset } : { limit: batch }),
      ...(isPromisedLens ? { promised: true } : {}),
      ...(isDisputedLens ? { disputed: true } : {}),
      ...(isLaterLens ? { snoozed: true } : {}),
      ...(filters.collector ? { collector: filters.collector } : {}),
    },
    isOverdueLens,
  );
  const listed = useInvoices(
    {
      ...lens.params,
      ...(filters.collector ? { collector: filters.collector } : {}),
      sortBy: "dueDate",
      sortOrder: "asc",
      page: 1,
      limit: showAll ? SHOW_ALL_LIMIT : batch,
    },
    { enabled: !isOverdueLens },
  );

  const rows: Row[] = isOverdueLens
    ? (worklist.data?.rows ?? []).map((r) => {
        // The one overdue label (invoiceStatusView) from the server's whole days, not a count made here.
        const due = new Date(`${r.dueDate}T00:00:00Z`).getTime() + r.daysOverdue * 86_400_000;
        const view = invoiceStatusView("OVERDUE", r.dueDate, {
          tenantDay: new Date(due).toISOString().slice(0, 10),
        });
        return {
          id: r.invoiceId,
          invoiceNumber: r.invoiceNumber ?? "",
          customerId: r.customerId,
          customerName: r.customerName,
          dueDate: r.dueDate,
          balanceDue: r.balanceDue,
          pendingAmount: r.pendingAmount,
          promise: r.promise ?? null,
          dispute: r.dispute ?? null,
          snooze: r.snooze ?? null,
          backToday: r.backToday ?? false,
          lastReview: r.lastReview ?? null,
          collectorUserId: r.collectorUserId ?? null,
          lastContact: r.lastContact ?? null,
          overdue: { label: view.label, className: INVOICE_STATUS_TEXT_CLASS[view.tone] },
        };
      })
    : (listed.data?.data ?? []).map((inv: Invoice) => {
        const view = invoiceStatusView(inv.status, inv.dueDate, {
          isOverdue: (inv as { isOverdue?: boolean }).isOverdue,
          tenantDay,
          emailed: inv.emailed,
        });
        return {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          customerId: inv.customer?.id ?? "",
          customerName: inv.customer?.businessName ?? "",
          dueDate: inv.dueDate,
          balanceDue: Number(inv.balanceDue ?? 0),
          pendingAmount: Number(inv.pendingAmount ?? 0),
          promise: null,
          dispute: (inv as { dispute?: FollowUpRow["dispute"] }).dispute ?? null,
          snooze: null,
          backToday: false,
          lastReview: null,
          collectorUserId:
            (inv.customer as { collectionState?: { collectorUserId: string | null } } | undefined)
              ?.collectionState?.collectorUserId ?? null,
          lastContact: null,
          overdue:
            view.tone === "danger"
              ? { label: view.label, className: INVOICE_STATUS_TEXT_CLASS.danger }
              : null,
        };
      });
  const isLoading = isOverdueLens ? worklist.isLoading : listed.isLoading;
  const loadFailed = isOverdueLens ? worklist.isError : listed.isError;
  const refetching = isOverdueLens ? worklist.isFetching : listed.isFetching;
  const reload = () => void (isOverdueLens ? worklist.refetch() : listed.refetch());
  // The list API knows its total; the worklist pages by "has more" only (its count is not read).
  const total = isOverdueLens || !listed.data ? null : (listed.data.meta?.total ?? rows.length);
  const count = total === null ? "" : ` ${total}`;
  const hasMore = isOverdueLens
    ? (worklist.data?.hasMore ?? false)
    : (listed.data?.meta?.total ?? rows.length) > rows.length;
  const picked = selected.filter((id) => rows.some((r) => r.id === id));
  const pickedCustomer = rows.find((r) => r.id === picked[0])?.customerId;

  function chooseBatch(n: number) {
    setBatch(n);
    localStorage.setItem(`${FOLLOW_UP_BATCH_KEY}.${userId}`, String(n));
  }

  function toggle(row: Row) {
    if (picked.includes(row.id)) return setSelected(picked.filter((id) => id !== row.id));
    if (pickedCustomer && row.customerId !== pickedCustomer) {
      toast({ title: "Select one customer's invoices.", variant: "error" });
      return;
    }
    setSelected([...picked, row.id]);
  }

  return (
    <div className="space-y-4 p-3 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="follow-up-heading" tabIndex={-1} className="text-2xl font-bold text-navy">
          Follow up
        </h2>
        <Button variant="secondary" size="sm" onClick={onExit}>
          All invoices
        </Button>
      </div>

      <CollectorFilter
        value={filters.collector}
        onChange={(v) => {
          setShowAll(false);
          setOffset(0);
          setFilter("collector", v);
        }}
      />

      <div className="flex flex-wrap items-center gap-2">
        {LENSES.map((l) => (
          <button
            key={l.key}
            type="button"
            aria-pressed={lens.key === l.key}
            onClick={() => {
              setShowAll(false);
              setOffset(0);
              setFilter("lens", l.key satisfies LensKey);
            }}
            className={cn(
              "min-h-[44px] whitespace-nowrap rounded-full border px-3 py-1.5 text-sm font-medium transition-colors",
              lens.key === l.key
                ? "border-brand-500 bg-brand-500 text-white"
                : "border-surface-border bg-white text-navy hover:bg-surface-raised",
            )}
          >
            {l.label}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-navy">
        <div className="flex flex-wrap items-center gap-3">
          {!(rows.length === 0 && loadFailed) && (
            <span className="font-semibold">
              {isLaterLens ? "Show" : showAll ? `All${count}` : `Today's ${batch}`}
            </span>
          )}
          {hasMore && !showAll && (
            <button type="button" className="underline" onClick={() => setShowAll(true)}>
              {`Show all${total === null ? "" : ` (${total})`}`}
            </button>
          )}
          {showAll && isOverdueLens && offset > 0 && (
            <button
              type="button"
              className="underline"
              onClick={() => setOffset(Math.max(0, offset - WORKLIST_PAGE))}
            >
              Previous {WORKLIST_PAGE}
            </button>
          )}
          {showAll && isOverdueLens && hasMore && (
            <button
              type="button"
              className="underline"
              onClick={() => setOffset(offset + WORKLIST_PAGE)}
            >
              Next {WORKLIST_PAGE}
            </button>
          )}
          {showAll && (
            <button
              type="button"
              className="underline"
              onClick={() => {
                setShowAll(false);
                setOffset(0);
              }}
            >
              {isLaterLens ? "Show fewer" : "Back to today's batch"}
            </button>
          )}
          <select
            aria-label="Daily batch"
            value={batch}
            onChange={(e) => chooseBatch(Number(e.target.value))}
            className="h-9 rounded border border-surface-border bg-white px-2 text-sm"
          >
            {FOLLOW_UP_BATCHES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </div>
        <WriteButton size="sm" disabled={picked.length === 0} onClick={() => setPaying(true)}>
          Record payment
        </WriteButton>
      </div>

      {isLoading ? (
        <ul
          aria-label="Loading follow up"
          className="divide-y divide-surface-border rounded border border-surface-border"
        >
          {Array.from({ length: 5 }, (_, i) => (
            <li
              key={i}
              data-testid="follow-up-skeleton-row"
              className="flex items-center justify-between gap-3 px-4 py-4"
            >
              <div className="space-y-2">
                <Skeleton width={140} height={14} />
                <Skeleton width={90} height={12} />
              </div>
              <Skeleton width={70} height={14} />
            </li>
          ))}
        </ul>
      ) : rows.length === 0 && loadFailed ? (
        <div className="rounded-xl border border-danger/30 bg-danger/5 px-4 py-6 text-center text-sm text-danger">
          <p>Couldn&apos;t load the follow up list.</p>
          <Button variant="secondary" className="mt-3" loading={refetching} onClick={reload}>
            Retry
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <p className="rounded border border-surface-border p-6 text-sm text-navy/70">
          {isDisputedLens
            ? "No open disputes."
            : isLaterLens
              ? "Nothing is on hold."
              : "Nothing to follow up here."}
          {isLaterLens && (
            <span className="mt-1 block">
              To hold an invoice, choose Answer, then Review later.
            </span>
          )}
        </p>
      ) : (
        <>
          <table className="hidden w-full text-sm sm:table">
            <thead>
              <tr className="border-b border-surface-border text-left text-navy/70">
                <th className="w-10 py-2" />
                <th>Customer</th>
                <th>Invoice</th>
                <th>Due</th>
                <th>Overdue</th>
                <th className="text-right">Owed</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b border-surface-border">
                  <td className="py-2">
                    <input
                      type="checkbox"
                      aria-label={`Select ${row.invoiceNumber}`}
                      checked={picked.includes(row.id)}
                      onChange={() => toggle(row)}
                      className="h-5 w-5"
                    />
                  </td>
                  <td>
                    <div>{row.customerName}</div>
                    <LaterLine snooze={row.snooze} />
                    <CheckedLine lastReview={row.lastReview} backToday={row.backToday} />
                    <CollectorPicker
                      customerId={row.customerId}
                      customerName={row.customerName}
                      collectorUserId={row.collectorUserId}
                    />
                  </td>
                  <td>
                    <Link href={`/invoices/${row.id}`} className="text-brand-600 underline">
                      {row.invoiceNumber}
                    </Link>
                  </td>
                  <td>{fmtCalendarDate(row.dueDate)}</td>
                  <td className={row.overdue?.className}>{row.overdue?.label ?? ""}</td>
                  <td className="text-right">
                    <div className="font-semibold">{fmt(row.balanceDue)}</div>
                    {row.pendingAmount > 0 && (
                      <div className="text-xs text-navy/70">{`${fmt(row.pendingAmount)} pending`}</div>
                    )}
                    <PromiseLine promise={row.promise} />
                    <DisputeLine dispute={row.dispute} />
                    {history(row)}
                  </td>
                  <td className="space-x-2 text-right">
                    {financeOk && !isDisputedLens && !row.dispute && (
                      <ReminderButton
                        invoice={row}
                        customerId={row.customerId}
                        lastContact={row.lastContact}
                      />
                    )}
                    {financeOk && <LogContact row={row} />}
                    {canChase && (
                      <FollowUpAnswer
                        openSheet={openSheet}
                        target={{
                          invoiceId: row.id,
                          invoiceNumber: row.invoiceNumber,
                          customerId: row.customerId,
                          customerName: row.customerName,
                        }}
                      />
                    )}
                    {canChase && (
                      <FollowUpPromise
                        tenantDay={tenantDay}
                        invoiceId={row.id}
                        invoiceNumber={row.invoiceNumber}
                        promise={row.promise}
                        balanceDue={row.balanceDue}
                      />
                    )}
                    {canChase && (
                      <FollowUpDispute
                        mode="open"
                        invoiceId={row.id}
                        invoiceNumber={row.invoiceNumber}
                      />
                    )}
                    {financeOk && isLaterLens && (
                      <BringBackButton invoiceId={row.id} invoiceNumber={row.invoiceNumber} />
                    )}
                    {isDisputedLens && (
                      <FollowUpDispute
                        mode="resolve"
                        invoiceId={row.id}
                        invoiceNumber={row.invoiceNumber}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="space-y-3 sm:hidden" aria-label="Follow up cards">
            {rows.map((row) => (
              <li
                key={row.id}
                className="rounded border border-surface-border p-3 text-sm text-navy"
              >
                <div className="flex items-start justify-between gap-2">
                  <input
                    type="checkbox"
                    aria-label={`Pick ${row.invoiceNumber}`}
                    checked={picked.includes(row.id)}
                    onChange={() => toggle(row)}
                    className="mt-1 h-5 w-5"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold">{row.customerName}</div>
                    <Link href={`/invoices/${row.id}`} className="text-brand-600 underline">
                      {row.invoiceNumber}
                    </Link>
                  </div>
                  <div className="text-right">
                    <div className="font-semibold">{fmt(row.balanceDue)}</div>
                    {row.pendingAmount > 0 && (
                      <div className="text-xs text-navy/70">{`${fmt(row.pendingAmount)} pending`}</div>
                    )}
                    <PromiseLine promise={row.promise} />
                  </div>
                </div>
                <DisputeLine dispute={row.dispute} />
                <LaterLine snooze={row.snooze} />
                <CheckedLine lastReview={row.lastReview} backToday={row.backToday} />
                {history(row)}
                <div className="mt-1">
                  <CollectorPicker
                    customerId={row.customerId}
                    customerName={row.customerName}
                    collectorUserId={row.collectorUserId}
                  />
                </div>
                <div className={cn("mt-1", row.overdue?.className)}>
                  {row.overdue?.label ?? fmtCalendarDate(row.dueDate)}
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {financeOk && !isDisputedLens && !row.dispute && (
                    <ReminderButton
                      invoice={row}
                      customerId={row.customerId}
                      lastContact={row.lastContact}
                    />
                  )}
                  {financeOk && <LogContact row={row} />}
                  {canChase && (
                    <FollowUpAnswer
                      openSheet={openSheet}
                      target={{
                        invoiceId: row.id,
                        invoiceNumber: row.invoiceNumber,
                        customerId: row.customerId,
                        customerName: row.customerName,
                      }}
                    />
                  )}
                  {canChase && (
                    <FollowUpPromise
                      tenantDay={tenantDay}
                      invoiceId={row.id}
                      invoiceNumber={row.invoiceNumber}
                      promise={row.promise}
                      balanceDue={row.balanceDue}
                    />
                  )}
                  {canChase && (
                    <FollowUpDispute
                      mode="open"
                      invoiceId={row.id}
                      invoiceNumber={row.invoiceNumber}
                    />
                  )}
                  {financeOk && isLaterLens && (
                    <BringBackButton invoiceId={row.id} invoiceNumber={row.invoiceNumber} />
                  )}
                  {isDisputedLens && (
                    <FollowUpDispute
                      mode="resolve"
                      invoiceId={row.id}
                      invoiceNumber={row.invoiceNumber}
                    />
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      {paying && pickedCustomer && (
        <CustomerRecordPaymentModal
          customerId={pickedCustomer}
          customerName={rows.find((r) => r.id === picked[0])?.customerName}
          invoiceIds={picked}
          onClose={() => setPaying(false)}
          onSuccess={() => setSelected([])}
        />
      )}
    </div>
  );
}
