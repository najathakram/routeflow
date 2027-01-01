"use client";
import type * as React from "react";
import { Fragment } from "react";
import Link from "next/link";
import type { AuditEntityType, AuditHistoryEntry, AuditSnapshot } from "@routeflow/types";
import { AUDIT_HISTORY_SINCE } from "@routeflow/types";
import { Button, Card, badgeStatusLabel } from "@routeflow/ui/web";
import { useAuditHistory } from "@/lib/api/audit";
import { useCostDisplay } from "@/components/cost/CostDisplay";
import type { ApiProduct } from "@/lib/api/products";
import { pieceMoney } from "@/lib/cost-entry";
import { formatDateTime, formatMoney } from "@/lib/format";
import { fmtCalendarDate } from "@/lib/formatting";
import { paymentMethodLabel } from "@/lib/payment-methods";
import { useTierLabels } from "@/lib/api/tier-labels";
import { tierLabel } from "@/lib/tier-label";
import { invoiceMoveHistoryLine } from "@/components/invoices/invoice-move-copy";
import { PAYMENT_VOID_REASON_COPY } from "@routeflow/types/payment-void-reason-copy";
import { PutBackCost } from "./PutBackCost";

/**
 * W-1504 R16 / T37: one record's History (invoice, credit note; more placements in PR-8b). Rows come from
 * `GET /audit/history` newest first and are shown as returned: never re-sorted or filtered here. A row shows its
 * `label`, never the stored `action` code. A 403 (no FINANCE group) renders nothing; the page mounts the panel for
 * staff only.
 */

/** The values a row may show, in this order. Any other snapshot key is never shown. */
const VALUE_FIELDS: { key: string; label: string; money: boolean }[] = [
  { key: "status", label: "Status", money: false },
  { key: "stock", label: "Stock", money: false },
  { key: "total", label: "Total", money: true },
  { key: "balanceDue", label: "Balance due", money: true },
  { key: "amount", label: "Amount", money: true },
  { key: "remaining", label: "Remaining", money: true },
  { key: "amountUsed", label: "Amount used", money: true },
  { key: "billTo", label: "Bill to", money: false },
  { key: "shipTo", label: "Ship to", money: false },
  { key: "agent", label: "Sales agent", money: false },
  { key: "ratePct", label: "Commission rate", money: false },
];

/** The stored void-reason codes, in words; anything else is a reason a person typed. */
const REASON_WORDS: Record<string, string> = {
  STAFF_VOID: "Voided by staff",
  BOUNCED: "Check bounced",
  SALE_VOIDED: "Sale voided",
  SOURCE_BOUNCED: "The check behind this credit bounced",
  SOURCE_VOIDED: "The payment behind this credit was voided",
  MISAPPLIED: PAYMENT_VOID_REASON_COPY.MISAPPLIED.label,
  REPAIR: "Corrected by RouteFlow",
};

const isForbidden = (err: unknown) =>
  (err as { response?: { status?: number } } | null)?.response?.status === 403;

function valueText(v: unknown, key: string, money: boolean): string {
  if (v === undefined || v === null || v === "") return "—";
  if (money && (typeof v === "number" || typeof v === "string")) return formatMoney(v);
  if (key === "ratePct") return `${v}%`;
  return key === "status" ? badgeStatusLabel(String(v)) : String(v);
}

/** W-2963: price lines, standard first. A unit's price is stored under its own words ("Case, tier 2 price"). */
const PRICE_WORDS: Record<string, string> = {
  pricePerUnit: "Standard price",
  priceTier2: "Tier 2 price",
  priceTier3: "Tier 3 price",
  priceTier4: "Tier 4 price",
  priceTier5: "Tier 5 price",
};
const isPriceLine = (action: string) => /^products?\.(price|customer-price)/.test(action);

function priceLines(entry: AuditHistoryEntry): string[] {
  const before: AuditSnapshot = entry.before ?? {};
  const after: AuditSnapshot = entry.after ?? {};
  if (entry.action === "products.prices-changed") {
    return [`${after.products} ${after.products === 1 ? "product" : "products"}`];
  }
  if (entry.action === "product.prices-per-piece") {
    return [`Box size: ${before.packSize} → ${after.packSize}`];
  }
  const change = (label: string, key: string) =>
    `${label}: ${valueText(before[key], key, true)} → ${valueText(after[key], key, true)}`;
  const customerRef = entry.refs.find((r) => r.type === "Customer");
  if (entry.action.startsWith("product.customer-price") || customerRef) {
    const customer = customerRef?.label ?? "One customer";
    const unit = after.unit ? `, ${after.unit}` : "";
    const tier =
      after.customerTier === undefined
        ? []
        : [`Price tier: ${before.customerTier} → ${after.customerTier}`];
    return [`Customer: ${customer}`, ...tier, change(`Customer price${unit}`, "price")];
  }
  const rank = Object.keys(PRICE_WORDS);
  const moved = Object.keys(after)
    .filter((key) => key !== "customerPrices")
    .sort((a, b) => (rank.indexOf(a) + 1 || 99) - (rank.indexOf(b) + 1 || 99) || a.localeCompare(b))
    .map((key) => change(PRICE_WORDS[key] ?? key, key));
  return after.customerPrices ? [...moved, `Customer prices: ${after.customerPrices}`] : moved;
}

/** An emailed invoice and a recorded payment read as plain facts, not as a before and after. */
function factLines(entry: AuditHistoryEntry): string[] | null {
  const after = entry.after ?? {};
  if (entry.action === "invoice.emailed") return after.sentTo ? [`Sent to ${after.sentTo}`] : [];
  if (!/^payment\.recorded/.test(entry.action)) return null;
  const reference = after.checkNumber ?? after.reference;
  return [
    `Amount: ${valueText(after.amount, "amount", true)}`,
    ...(after.method ? [`Method: ${paymentMethodLabel(String(after.method))}`] : []),
    ...(reference
      ? [`${after.method === "CHECK" ? "Check number" : "Reference"}: ${reference}`]
      : []),
    // an unconfirmed payment must not read as money received
    ...(after.status && after.status !== "PAID"
      ? [`Status: ${badgeStatusLabel(String(after.status))}`]
      : []),
  ];
}

/** W-3148: an older-shaped revision row shows only the dates it moved. */
function dateLines({ before, after }: AuditHistoryEntry): string[] {
  const days = [
    ["Invoice date", "issueDate"],
    ["Due date", "dueDate"],
  ];
  return days
    .filter(([, key]) => after && key in after)
    .map(([label, key]) => {
      const [was, is] = [before, after].map((v) => fmtCalendarDate(v?.[key] as string | null));
      return `${label}: ${was} → ${is}`;
    });
}

/** W-3628: a posted supplier bill's edited fields, in words. */
const BILL_DETAILS: Record<string, string> = {
  supplierInvoiceNumber: "Supplier's invoice no.",
  termsLabel: "Terms",
  dueDate: "Due date",
  notes: "Note",
};

function billDetailLines({ before, after }: AuditHistoryEntry): string[] {
  const text = (key: string, v: unknown) =>
    !v ? "empty" : key === "dueDate" ? fmtCalendarDate(String(v)) : String(v);
  return Object.keys(BILL_DETAILS)
    .filter((key) => after && key in after)
    .map(
      (key) =>
        `${BILL_DETAILS[key]} changed from ${text(key, before?.[key])} to ${text(key, after?.[key])}`,
    );
}

/** W-3629: a supplier payment that was corrected (what changed) or removed (what it was), and the bills that owe again. */
function paymentLines(
  { action, before, after, refs }: AuditHistoryEntry,
  hideMoney: boolean,
): string[] {
  const text = (key: string, v: unknown) =>
    !v
      ? "empty"
      : key === "amount"
        ? formatMoney(v as number)
        : key === "method"
          ? paymentMethodLabel(String(v))
          : key === "paidAt"
            ? fmtCalendarDate(String(v))
            : String(v);
  const changed = action === "supplier-bill.payment-edited" ? (after ?? {}) : null;
  return (
    Object.entries({
      amount: "Amount",
      method: "Method",
      paidAt: "Payment date",
      reference: "Reference",
      notes: "Note",
    })
      .filter(([key]) => !(hideMoney && key === "amount"))
      .flatMap(([key, label]) => {
        if (changed)
          return key in changed
            ? `${label} changed from ${text(key, before?.[key])} to ${text(key, changed[key])}`
            : [];
        return before?.[key] ? `${label}: ${text(key, before[key])}` : [];
      })
      // the first ref is the bill itself
      .concat(
        refs
          .slice(1)
          .filter((r) => r.type === "VendorBill")
          .map((r) => `Bill ${r.label} owes again`),
      )
  );
}

function valueLines(entry: AuditHistoryEntry, hideMoney = false): string[] {
  const facts = factLines(entry);
  if (facts) return facts;
  // before the legacy check: the price table's rows are older-shaped rows with added values
  if (isPriceLine(entry.action)) return priceLines(entry);
  if (entry.action === "invoice.revised") return dateLines(entry);
  if (entry.action === "supplier-bill.details-edited") return billDetailLines(entry);
  if (/^supplier-bill\.payment-(edited|removed)$/.test(entry.action))
    return paymentLines(entry, hideMoney);
  if (entry.legacy) return [];
  const before: AuditSnapshot = entry.before ?? {};
  const after: AuditSnapshot = entry.after ?? {};
  // W-3037: an agent line names whom it is about; the names are stored on its refs.
  const about = /^sales-agent\./.test(entry.action)
    ? entry.refs.map((r) => `${r.type === "Customer" ? "Customer" : "Agent"}: ${r.label ?? "—"}`)
    : [];
  const text = (v: unknown, f: (typeof VALUE_FIELDS)[number]) =>
    // W-3600: SENT is the stored word for issued; only the email's own line (factLines) says "Sent"
    /^invoice\./.test(entry.action) && v === "SENT" ? "Issued" : valueText(v, f.key, f.money);
  return about.concat(
    VALUE_FIELDS.filter((f) => !(hideMoney && f.money) && (f.key in before || f.key in after)).map(
      (f) => `${f.label}: ${text(before[f.key], f)} → ${text(after[f.key], f)}`,
    ),
  );
}

/** W-3030. Its own component, so only a tier line reads the business's tier names. */
function TierChangeLines({ entry, own }: { entry: AuditHistoryEntry; own?: boolean }) {
  const { data: labels } = useTierLabels();
  const tier = (side: AuditSnapshot | null) => tierLabel(labels, side?.pricingTier as number);
  const customer = entry.refs.find((r) => r.type === "Customer")?.label ?? "One customer";
  return (
    <>
      {!own && <p className="text-xs text-navy/70">{`Customer: ${customer}`}</p>}
      <p className="text-xs text-navy/70">
        {`Price tier: ${tier(entry.before)} → ${tier(entry.after)}`}
      </p>
    </>
  );
}

type CostProduct = Pick<ApiProduct, "id" | "name" | "kind" | "costingMethod">;

/**
 * W-3902: the old and the new cost, while the page's eye shows costs; "per piece" only where the API says they are.
 * `product` (its own page) offers the API's put-back figure, but only where Set cost writes the same cost the line is
 * about: the standard cost on STANDARD, else the average.
 */
function CostChange({ entry, product }: { entry: AuditHistoryEntry; product?: CostProduct }) {
  const { shown } = useCostDisplay();
  const key = ["averageCost", "standardCost"].find((k) => k in (entry.after ?? {}));
  if (!shown || !key) return null;
  const was = entry.before?.[key];
  const now = entry.after?.[key];
  const back = entry.cost?.putBack;
  const unit = entry.cost?.perPiece ? " per piece" : "";
  const writes = product?.costingMethod === "STANDARD" ? "standardCost" : "averageCost";
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="money text-xs text-navy/70">
        {`Cost: ${was == null ? "none" : pieceMoney(Number(was))} → ${now == null ? "none" : `${pieceMoney(Number(now))}${unit}`}`}
      </p>
      {product?.costingMethod && product.kind !== "FAMILY" && key === writes && back != null && (
        <PutBackCost productId={product.id} name={product.name} lineId={entry.id} cost={back} />
      )}
    </div>
  );
}

/** W-3020: each kind of subject in words, and the page it opens (none: plain text). */
const SUBJECT_KINDS: Record<string, { label: string; path?: string }> = {
  Invoice: { label: "Invoice", path: "/invoices" },
  CreditNote: { label: "Credit memo", path: "/credit-notes" },
  Customer: { label: "Customer", path: "/customers" },
  Product: { label: "Product", path: "/products" },
  VendorBill: { label: "Supplier bill", path: "/vendor-bills" },
  Supplier: { label: "Supplier", path: "/suppliers" },
  User: { label: "Staff" },
};

/** W-3020: what an Activity line is about, without the customer the row already names. */
function Subjects({ entry }: { entry: AuditHistoryEntry }) {
  const namesCustomer =
    !!entry.customerMove ||
    entry.action === "customer.price-tier-changed" ||
    entry.action.startsWith("sales-agent.") ||
    isPriceLine(entry.action);
  const printed = namesCustomer
    ? entry.refs.filter((r) => r.type === "Customer").map((r) => r.id)
    : [];
  const groups = new Map<string, NonNullable<AuditHistoryEntry["subjects"]>>();
  for (const s of entry.subjects ?? []) {
    if (s.type === "Customer" && printed.includes(s.id)) continue;
    groups.set(s.type, [...(groups.get(s.type) ?? []), s]);
  }
  const types = [...groups.keys()];
  if (!types.length) return null;
  return (
    <p className="flex flex-wrap gap-x-3 text-xs text-navy/80">
      {types.map((type) => (
        <span key={type} className="min-w-0 [overflow-wrap:anywhere]">
          {SUBJECT_KINDS[type] && `${SUBJECT_KINDS[type].label}: `}
          {groups.get(type)!.map((s, i) => (
            <Fragment key={s.id || s.name}>
              {i > 0 && ", "}
              {s.id && SUBJECT_KINDS[type]?.path ? (
                <Link
                  href={`${SUBJECT_KINDS[type].path}/${s.id}`}
                  className="inline-flex min-h-6 max-w-full items-center rounded text-brand-600 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                >
                  {s.name}
                </Link>
              ) : (
                <span className="inline-flex min-h-6 max-w-full items-center">{s.name}</span>
              )}
            </Fragment>
          ))}
          {!!entry.moreSubjects?.[type] && ` and ${entry.moreSubjects[type]} more`}
        </span>
      ))}
    </p>
  );
}

/**
 * `own`: shown on the record's own page, which already names the customer. `hideMoney` (W-3689): leave the amounts out.
 */
export function HistoryRow({
  entry,
  own,
  hideMoney,
  product,
}: {
  entry: AuditHistoryEntry;
  own?: boolean;
  hideMoney?: boolean;
  product?: CostProduct;
}) {
  return (
    <li className="space-y-0.5 border-b border-navy/10 py-2 text-sm [overflow-wrap:anywhere] last:border-b-0">
      <p className="font-medium text-navy" data-testid="audit-history-label">
        {entry.label}
      </p>
      <p className="text-xs text-navy/60">
        {entry.actor?.name ?? "Not recorded"} · {formatDateTime(entry.at)}
      </p>
      {!own && <Subjects entry={entry} />}
      {entry.customerMove ? (
        <p className="break-words text-xs text-navy/80" data-testid="audit-history-move">
          {invoiceMoveHistoryLine({
            move: entry.customerMove,
            actorName: entry.actor?.name ?? null,
            reason: entry.reason,
          })}
        </p>
      ) : (
        entry.reason != null && (
          <p className="text-xs text-navy/80">{REASON_WORDS[entry.reason] ?? entry.reason}</p>
        )
      )}
      {entry.action === "customer.price-tier-changed" && (
        <TierChangeLines entry={entry} own={own} />
      )}
      {entry.action === "product.cost-changed" && <CostChange entry={entry} product={product} />}
      {valueLines(entry, hideMoney).map((line) => (
        <p key={line} className="money text-xs text-navy/70">
          {line}
        </p>
      ))}
    </li>
  );
}

export function AuditHistoryPanel(props: {
  entityType: AuditEntityType;
  entityId: string;
  /** A short first page for a crowded screen; "Show more" still pages by the same size. */
  pageSize?: number;
  /** The product's own page: an old cost can be put back. */
  product?: CostProduct;
}) {
  const q = useAuditHistory(props.entityType, props.entityId, props.pageSize);
  // A supplier bill's amounts are what the business paid: they follow the page's eye
  const hideMoney = !useCostDisplay().shown && props.entityType === "VendorBill";
  if (q.isError && isForbidden(q.error)) return null;

  let body: React.ReactNode;
  if (q.isPending) {
    body = (
      <div aria-busy="true" className="h-10 animate-pulse rounded bg-surface-raised">
        <span className="sr-only">Loading history</span>
      </div>
    );
  } else if (q.isError) {
    body = (
      <div className="flex items-center justify-between gap-3 text-sm text-navy/70">
        <p>Couldn&apos;t load history.</p>
        <Button size="sm" variant="secondary" onClick={() => q.refetch()}>
          Retry
        </Button>
      </div>
    );
  } else {
    const entries = q.data?.pages.flatMap((p) => p.entries ?? []) ?? [];
    body =
      entries.length === 0 ? (
        <p className="text-sm text-navy/60">
          {/* a customer's History holds tier changes only (W-3030) */}
          No {props.entityType === "Customer" && "price tier "}changes recorded since{" "}
          {fmtCalendarDate(AUDIT_HISTORY_SINCE)}
        </p>
      ) : (
        <>
          <ul>
            {entries.map((e) => (
              <HistoryRow key={e.id} entry={e} own hideMoney={hideMoney} product={props.product} />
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
    <Card title="History" data-testid="audit-history">
      {body}
    </Card>
  );
}
