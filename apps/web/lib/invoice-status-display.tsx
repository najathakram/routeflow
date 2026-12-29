import * as React from "react";
import {
  INVOICE_STATUS_BUYER_TONE,
  INVOICE_STATUS_LEGEND,
  INVOICE_STATUS_VALUES,
  invoiceStatusTone,
  invoiceStatusWord,
  invoiceTwoFactView,
  type InvoiceStatus,
  type InvoiceStatusTone,
  type InvoiceTwoFactInput,
} from "@routeflow/types";
import { emailedOf, type InvoiceSendState } from "@routeflow/types/invoice-send-state";
import { Badge, cn, type BadgeStatus, type BadgeVariant } from "@routeflow/ui/web";
import { calendarDateFromIso } from "@/lib/calendar-date";
import { daysPastDue } from "@/lib/days-past-due";
import { calendarDaysUntil } from "@/lib/formatting";

/**
 * W-1470: the ONE web reading of an invoice status. `@routeflow/types` owns the table (tone and words per status); this
 * file turns a tone into a class or a Badge variant and reads the due date. No other web file keys an invoice status to a
 * colour (pinned by `invoice-status-one-rule.static.test.ts`, whose exception list is empty).
 *
 * The staff rule (row 325, BT-5, moved here from the customer badge): "overdue" is the SERVER's one rule (`isOverdue`,
 * the due day ended in the tenant's zone) or a stored OVERDUE. Day counts are whole calendar days against the TENANT's day
 * (`useTenantToday`), never the browser's clock; while the tenant's day is unknown no day count is claimed.
 *
 * Two CUSTOMER views are frozen exceptions (lead ruling 7210882888: a customer sees exactly what master showed them):
 * `customerListStatusView` (the dashboard invoices list) and `customerDetailRibbon` (the invoice detail ribbon). Their
 * words and colours are hard-coded on purpose, not read from the shared table, and the customer list reads the BROWSER's
 * day, as master did (a customer cannot read the tenant zone). Each is pinned to master's own code by an oracle test.
 */

/** Master's tab position per status; a Record, so the compiler asks for a rank when a status is added. */
const INVOICE_STATUS_TAB_RANK: Record<InvoiceStatus, number> = {
  DRAFT: 0,
  SENT: 1,
  VIEWED: 2,
  PARTIAL: 3,
  OVERDUE: 4,
  PAID: 5,
  VOID: 6,
  WRITTEN_OFF: 7,
};

/** The invoice list's status filter tabs, in master's order (Overdue before Paid, unlike the enum). */
export const INVOICE_STATUS_TAB_ORDER: InvoiceStatus[] = [...INVOICE_STATUS_VALUES].sort(
  (a, b) => INVOICE_STATUS_TAB_RANK[a] - INVOICE_STATUS_TAB_RANK[b],
);

/** Tone to a text colour class (list rows, customer page). */
export const INVOICE_STATUS_TEXT_CLASS: Record<InvoiceStatusTone, string> = {
  neutral: "text-navy/50",
  info: "text-brand-600",
  warning: "text-warning",
  danger: "text-danger",
  success: "text-success",
  muted: "text-navy/40",
  stone: "text-stone-500",
};

/** Tone to a pill (background and text) class (finance reports). */
export const INVOICE_STATUS_PILL_CLASS: Record<InvoiceStatusTone, string> = {
  neutral: "bg-gray-100 text-gray-600",
  info: "bg-blue-100 text-blue-700",
  warning: "bg-amber-100 text-amber-700",
  danger: "bg-red-100 text-red-700",
  success: "bg-green-100 text-green-700",
  muted: "bg-gray-100 text-gray-600",
  stone: "bg-stone-100 text-stone-600",
};

/** Tone to a design-system Badge variant. */
export const INVOICE_STATUS_BADGE_VARIANT: Record<InvoiceStatusTone, BadgeVariant> = {
  neutral: "neutral",
  info: "info",
  warning: "warning",
  danger: "danger",
  success: "success",
  muted: "neutral",
  stone: "neutral",
};

/** Tone to a solid ribbon (the invoice detail's corner ribbon, staff). */
export const INVOICE_STATUS_RIBBON_CLASS: Record<InvoiceStatusTone, string> = {
  neutral: "bg-gray-600 text-white",
  info: "bg-blue-600 text-white",
  warning: "bg-amber-700 text-white", // 12 px white text: amber-700 is 5.02:1 (amber-600 was 3.19:1, under AA)
  danger: "bg-red-600 text-white",
  success: "bg-green-700 text-white", // green-700 5.02:1 (green-600 was 3.30:1)
  muted: "bg-gray-500 text-white",
  stone: "bg-stone-500 text-white",
};

/** Tone to a ring colour (a tile that carries a status tone). */
export const INVOICE_STATUS_RING_CLASS: Record<InvoiceStatusTone, string> = {
  neutral: "ring-navy/20",
  info: "ring-brand-600/20",
  warning: "ring-warning/20",
  danger: "ring-danger/20",
  success: "ring-success/20",
  muted: "ring-navy/10",
  stone: "ring-stone-500/20",
};

/** The server's two figures for `invoiceTwoFactView`; undefined when the read lacks either (keeps the stored word). */
export function invoiceTwoFactInput(
  inv: {
    total?: number | string | null;
    balanceDue?: number | string | null;
    isOverdue?: boolean | null;
    dueDate?: string | null;
    /** W-3600: the list, order and report reads say `emailed`; the detail read says it through `sendState`. */
    emailed?: boolean | null;
    sendState?: InvoiceSendState | null;
  },
  tenantDay?: string | null,
): Omit<InvoiceTwoFactInput, "status"> | undefined {
  if (inv.total == null || inv.balanceDue == null || inv.isOverdue == null) return undefined;
  return {
    total: inv.total,
    balanceDue: inv.balanceDue,
    isOverdue: inv.isOverdue,
    dueDate: inv.dueDate,
    tenantDay,
    emailed: inv.emailed ?? emailedOf(inv.sendState),
  };
}

/**
 * The invoice status Badge (detail header, payment detail, the order's invoice card). Staff read the shared tone and the
 * shared staff word; a customer keeps master's `<Badge status>` (STATUS_MAP), per ruling 7210882888.
 * W-1470 PR-3: given the server's facts (`twoFact`, staff only), the badge says both: "Sent · Overdue by 2 days".
 */
export function InvoiceStatusBadge({
  status,
  staff,
  twoFact,
}: {
  status: string;
  staff: boolean;
  twoFact?: Omit<InvoiceTwoFactInput, "status">;
}) {
  if (!staff) {
    return (
      <Badge
        data-testid="invoice-status-badge"
        data-invoice-status={status}
        status={status as BadgeStatus}
      />
    );
  }
  const view = twoFact ? invoiceTwoFactView({ ...twoFact, status }) : null;
  const tone = view?.tone ?? invoiceStatusTone(status);
  return (
    <Badge
      data-testid="invoice-status-badge"
      data-invoice-status={status}
      data-tone={tone}
      aria-label={view?.ariaLabel}
      variant={INVOICE_STATUS_BADGE_VARIANT[tone]}
      label={view?.label ?? invoiceStatusWord(status, null)}
    />
  );
}

/**
 * The CUSTOMER's invoice detail ribbon: master's map from `invoices/[id]/page.tsx`, moved here verbatim and frozen
 * (ruling 7210882888). No ribbon for a draft or a status master did not know.
 */
export function customerDetailRibbon(status: string): { className: string; label: string } | null {
  // Record<InvoiceStatus, …> so a new status fails type-check here (no-hand-typed-enum-mirrors); null = no ribbon.
  const masterRibbon: Record<InvoiceStatus, { bg: string; text: string; label: string } | null> = {
    DRAFT: null,
    SENT: { bg: "bg-teal-500", text: "text-white", label: "Sent" },
    VIEWED: { bg: "bg-purple-500", text: "text-white", label: "Viewed" },
    PARTIAL: { bg: "bg-yellow-500", text: "text-white", label: "Partial" },
    PAID: { bg: "bg-green-500", text: "text-white", label: "Paid" },
    VOID: { bg: "bg-red-500", text: "text-white", label: "Void" },
    OVERDUE: { bg: "bg-red-500", text: "text-white", label: "Overdue" },
    WRITTEN_OFF: { bg: "bg-stone-500", text: "text-white", label: "Written off" },
  };
  const r = (
    masterRibbon as Record<string, { bg: string; text: string; label: string } | null | undefined>
  )[status];
  return r ? { className: `${r.bg} ${r.text}`, label: r.label } : null;
}

/** The staff ribbon: the shared (or W-1470 PR-3 two-fact) state word and tone. No ribbon for a draft. */
export function staffDetailRibbon(
  status: string,
  twoFact?: Omit<InvoiceTwoFactInput, "status">,
): {
  className: string;
  label: string;
  tone: InvoiceStatusTone;
  /** W-1470 PR2: the time fact as a word, so a red ribbon never says "late" by colour alone. */
  timeLabel: string | null;
  ariaLabel: string;
} | null {
  if (status === "DRAFT") return null;
  const view = twoFact ? invoiceTwoFactView({ ...twoFact, status }) : null;
  const tone = view?.tone ?? invoiceStatusTone(status);
  const label = view?.stateLabel ?? invoiceStatusWord(status, null);
  const late = view?.time?.kind === "overdue";
  return {
    className: INVOICE_STATUS_RIBBON_CLASS[tone],
    label,
    tone,
    timeLabel: late ? "Overdue" : null,
    ariaLabel: view?.ariaLabel ?? label,
  };
}

/**
 * W-1470 PR2: what the invoice detail's "What next" banner and red Due Date read. With the server's two facts the
 * view decides (a Sent invoice past due is overdue; a stored OVERDUE the server no longer calls overdue reads Sent);
 * a read without them keeps the stored word. `state` is a status key, "OVERDUE" whenever the invoice is late.
 */
export function invoiceDetailFacts(
  status: string,
  twoFact?: Omit<InvoiceTwoFactInput, "status">,
): { state: string; late: boolean; lateBy: string; partial: boolean } {
  const view = twoFact ? invoiceTwoFactView({ ...twoFact, status }) : null;
  const late = view ? view.time?.kind === "overdue" : status === "OVERDUE";
  const n = view?.time?.kind === "overdue" ? view.time.days : null;
  return {
    state: late ? "OVERDUE" : (view?.state ?? status),
    late,
    lateBy: n ? ` by ${days(n)}` : "",
    partial: (view?.state ?? status) === "PARTIAL", // a late Partial keeps its part-payment words
  };
}

/** The buyer portal's Badge variant per status, from the shared buyer tone table (B1122, unchanged by W-1470). */
export function invoiceStatusBuyerVariant(status: InvoiceStatus): BadgeVariant {
  const tone = (INVOICE_STATUS_BUYER_TONE as Record<string, InvoiceStatusTone | undefined>)[status];
  return tone ? INVOICE_STATUS_BADGE_VARIANT[tone] : "neutral";
}

export interface InvoiceStatusView {
  label: string;
  tone: InvoiceStatusTone;
}

export interface InvoiceStatusContext {
  /** The server's overdue flag (`Invoice.isOverdue`). */
  isOverdue?: boolean;
  /** The tenant's day, YYYY-MM-DD (`useTenantToday`); undefined while the zone loads. */
  tenantDay?: string;
  /** W-3600: an email of it went out, so the word is "Sent", not "Issued". */
  emailed?: boolean | null;
}

const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

/** Statuses whose word never carries a due count (settled, voided, written off or not yet sent). */
const NO_DUE_WORDING: Record<InvoiceStatus, boolean> = {
  DRAFT: true,
  SENT: false,
  VIEWED: false,
  PARTIAL: false,
  PAID: true,
  OVERDUE: false,
  VOID: true,
  WRITTEN_OFF: true,
};

/** The word and the tone a staff screen shows for an invoice. */
export function invoiceStatusView(
  status: string,
  dueDate?: string | null,
  ctx: InvoiceStatusContext = {},
): InvoiceStatusView {
  const plain: InvoiceStatusView = {
    label: invoiceStatusWord(status, ctx.emailed),
    tone: invoiceStatusTone(status),
  };
  if ((NO_DUE_WORDING as Record<string, boolean | undefined>)[status]) return plain;

  const { tenantDay } = ctx;
  const due = calendarDateFromIso(dueDate);
  if (!due) return plain;

  const hasDay = !!tenantDay && /^\d{4}-\d{2}-\d{2}$/.test(tenantDay);
  const late = hasDay ? daysPastDue(tenantDay, dueDate) : 0;
  const daysUntil = hasDay
    ? Math.round(
        (Date.parse(`${due}T00:00:00Z`) - Date.parse(`${tenantDay}T00:00:00Z`)) / 86_400_000,
      )
    : null;

  if (status === "OVERDUE" || ctx.isOverdue === true) {
    const count = late > 0 ? ` by ${days(late)}` : "";
    return {
      label: status === "PARTIAL" ? `Partial · Overdue${count}` : `Overdue${count}`,
      tone: "danger",
    };
  }
  if (daysUntil === 0) {
    return { label: status === "PARTIAL" ? "Partial · Due today" : "Due today", tone: "warning" };
  }
  if (status === "PARTIAL" && daysUntil != null && daysUntil > 0) {
    return { label: `Partial · Due in ${days(daysUntil)}`, tone: "warning" };
  }
  return plain;
}

/**
 * A staff status as coloured text (the invoices list, the customer page). W-1470 PR-3: when the row carries the
 * server's two figures (`total`, `balanceDue`, `isOverdue`) it reads `invoiceTwoFactView`; a read without them keeps
 * the stored-status view (SA-1554 rule 1).
 */
export function InvoiceStatusText({
  status,
  dueDate,
  isOverdue,
  tenantDay,
  total,
  balanceDue,
  emailed,
}: {
  status: string;
  dueDate?: string | null;
  total?: number | string | null;
  balanceDue?: number | string | null;
} & InvoiceStatusContext) {
  const twoFact = invoiceTwoFactInput(
    { total, balanceDue, isOverdue, dueDate, emailed },
    tenantDay,
  );
  const view = twoFact ? invoiceTwoFactView({ ...twoFact, status }) : null;
  const { label, tone } =
    view ?? invoiceStatusView(status, dueDate, { isOverdue, tenantDay, emailed });
  return (
    <span
      data-invoice-status={status}
      data-tone={tone}
      aria-label={view?.ariaLabel}
      className={cn("text-xs font-semibold", INVOICE_STATUS_TEXT_CLASS[tone])}
    >
      {label}
    </span>
  );
}

/**
 * R-356 F1 (lead ruling 7210882888, AC9): a CUSTOMER signed in to the dashboard list sees exactly what master showed
 * them: the browser's day (they cannot read the tenant zone), no server overdue flag on Sent or Viewed, and master's
 * colours (Viewed brand-700, Written off navy/50). Staff screens use `invoiceStatusView`; this one is frozen until
 * the owner rules on a change for customers.
 */
export function customerListStatusView(
  status: string,
  dueDate?: string | null,
): { label: string; className: string } {
  const plural = (n: number) => `${n} day${n !== 1 ? "s" : ""}`;
  if (status === "PAID") return { label: "Paid", className: "text-success" };
  if (status === "VOID") return { label: "Void", className: "text-navy/40" };
  if (status === "WRITTEN_OFF") return { label: "Written off", className: "text-navy/50" };
  if (status === "DRAFT") return { label: "Draft", className: "text-navy/50" };
  if (status === "SENT") return { label: "Sent", className: "text-brand-600" };
  if (status === "VIEWED") return { label: "Viewed", className: "text-brand-700" };
  const partial = status === "PARTIAL";
  const diff = calendarDaysUntil(dueDate);
  if (diff === null) {
    if (partial) return { label: "Partial", className: "text-warning" };
    if (status === "OVERDUE") return { label: "Overdue", className: "text-danger" };
    return { label: status, className: "text-navy/50" };
  }
  if (status === "OVERDUE" || diff < 0) {
    const late = Math.abs(diff);
    const by = late > 0 ? ` by ${plural(late)}` : "";
    return { label: `${partial ? "Partial · Overdue" : "Overdue"}${by}`, className: "text-danger" };
  }
  if (diff === 0) {
    return { label: partial ? "Partial · Due today" : "Due today", className: "text-warning" };
  }
  return partial
    ? { label: `Partial · Due in ${plural(diff)}`, className: "text-warning" }
    : { label: `Due in ${plural(diff)}`, className: "text-brand-600" };
}

/** The customer list cell: master's words and colours (see `customerListStatusView`). */
export function CustomerInvoiceStatusText({
  status,
  dueDate,
}: {
  status: string;
  dueDate?: string | null;
}) {
  const { label, className } = customerListStatusView(status, dueDate);
  return (
    <span data-invoice-status={status} className={cn("text-xs font-semibold", className)}>
      {label}
    </span>
  );
}

/** A stored status as a pill (the finance reports): the stored word and tone, no due-date reading. */
export function InvoiceStatusPill({
  status,
  emailed,
}: {
  status: string;
  emailed?: boolean | null;
}) {
  const { label, tone } = invoiceStatusView(status, null, { emailed });
  return (
    <span
      data-invoice-status={status}
      data-tone={tone}
      className={cn(
        "rounded-full px-2 py-0.5 text-xs font-medium",
        INVOICE_STATUS_PILL_CLASS[tone],
      )}
    >
      {label}
    </span>
  );
}

/** The status key: each status once, in enum order, in the same tone. */
export function InvoiceStatusLegend({ className }: { className?: string }) {
  return (
    <ul
      aria-label="Invoice status key"
      className={cn("flex flex-wrap items-center gap-x-4 gap-y-1", className)}
    >
      {INVOICE_STATUS_LEGEND.map((row) => (
        <li
          key={row.status}
          data-legend-status={row.status}
          data-tone={row.tone}
          className={cn("text-xs font-semibold", INVOICE_STATUS_TEXT_CLASS[row.tone])}
        >
          {row.status === "SENT" ? "Issued (Sent once emailed)" : row.label}
        </li>
      ))}
    </ul>
  );
}
