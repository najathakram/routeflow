import { ForbiddenException, Injectable } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import {
  roundMoney,
  STATEMENT_GROUPINGS,
  statementSections,
  type StatementLedger,
  type StatementRow,
  type StatementSection,
} from "@routeflow/pricing";
import type { StatementGrouping, StatementOptions } from "@routeflow/types";
import { calendarDateFromIso } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  readReceivables,
  type ReceivableRow,
  type ReceivablesScope,
} from "../receivables/receivables-reader";
import type { RawSqlDb } from "../invoices/invoice-balance-sql";
import { nextDay, resolveStatementWindow } from "./statement-window";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { RECEIVABLE_DRAFT_WHERE } from "./open-balance-basis";
import { buildStatementLedger } from "./statement-ledger";
import {
  activityEvents,
  type ActivityEvent,
  type ActivityInvoiceInput,
} from "./statement-activity";

/**
 * W-1475 PR-A (row 09): the customer statement's sections, from the ONE receivables reader and pricing's
 * `statementSections`. Nothing here sums or groups money: the reader owns "what is owed" (today's body, or the end of a
 * past day with `at`), pricing owns the grouping, the section totals and `totalDue`; this file maps rows and picks the
 * body. The window (days to instants, the 400s) is `resolveStatementWindow`; the grouping is the tenant's policy.
 *
 * `OPEN`: what is owed as of a day, open rows only (so no Paid section appears and `overpaid` is 0 by construction).
 * `ACTIVITY` (W-1989, PR-A2): a period. The closing balance and every open row are the reader's at the period's end;
 * the invoices issued in the period that are settled by then join as the Paid section; the dated ledger is
 * `activityEvents` through `buildStatementLedger`, which refuses (a coded 500) unless opening + lines = closing to the
 * cent. Nothing is written.
 */

/** A statement row as the sections carry it: pricing's fields plus what a screen prints. */
export interface StatementViewRow extends StatementRow {
  invoiceNumber: string;
  /** "YYYY-MM-DD", or null for an invoice with no due day. */
  dueDay: string | null;
}

export type StatementViewSection = StatementSection<StatementViewRow>;

export interface StatementOpenView {
  kind: "OPEN";
  /** The day the figures are at. */
  asOf: string;
  grouping: StatementGrouping;
  sections: StatementViewSection[];
  totalDue: number;
  overdue: number;
  overpaid: number;
}

export type ActivityLedger = StatementLedger<ActivityEvent>;

export interface StatementActivityView {
  kind: "ACTIVITY";
  /** The period's first and last day (inclusive), on the tenant's calendar. */
  from: string;
  to: string;
  grouping: StatementGrouping;
  sections: StatementViewSection[];
  totalDue: number;
  overdue: number;
  overpaid: number;
  ledger: ActivityLedger;
}

export type StatementView = StatementOpenView | StatementActivityView;

/** The tenant's grouping: the policy value when it is one of the offered groupings, else today's `status`. */
export async function statementGroupingOf(
  policies: Pick<PolicyService, "resolve">,
  tenantId: string,
): Promise<StatementGrouping> {
  const raw: unknown = await policies.resolve(tenantId, "invoicing.statementGrouping");
  return (STATEMENT_GROUPINGS as readonly unknown[]).includes(raw)
    ? (raw as StatementGrouping)
    : "status";
}

function viewRow(r: ReceivableRow): StatementViewRow {
  return {
    invoiceId: r.invoiceId,
    invoiceNumber: r.invoiceNumber,
    kind: r.kind,
    issueDay: calendarDateFromIso(r.issueDate),
    dueDay: r.dueDate ? calendarDateFromIso(r.dueDate) : null,
    total: roundMoney(r.total),
    paid: roundMoney(r.confirmedPaid),
    balance: roundMoney(r.balance),
    daysPastDue: r.daysPastDue,
  };
}

/** The customer's basis invoices issued on or before `toDay`, with their payments (one read; the ACTIVITY ledger's source). */
export type ActivityInvoiceSource = (
  customerId: string,
  toDay: string,
) => Promise<ActivityInvoiceInput[]>;

export async function buildStatementView(
  deps: {
    db: RawSqlDb;
    tenantContext: ReceivablesScope["tenantContext"];
    activityInvoices?: ActivityInvoiceSource;
  },
  input: {
    tenantId: string;
    customerId: string;
    zone: string | null;
    opts: StatementOptions;
    grouping: StatementGrouping;
    now: Date;
  },
): Promise<StatementView> {
  const { tenantId, customerId, zone, grouping, now } = input;
  const win = resolveStatementWindow(zone, input.opts, now);
  const { rows, summary } = await readReceivables(deps.db, {
    tenantId,
    now,
    zone,
    customerIds: [customerId],
    tenantContext: deps.tenantContext,
    // today's figures never come from the historical body (reader S1): `at` only for a window that ended before now
    ...(win.current ? {} : { at: win.end }),
  });
  // The reader also returns undelivered drafts (OTHER_DRAFT); a statement never lists them (statementSections throws on one).
  const listed = rows.filter((r) => r.kind === "OWED" || r.kind === "DELIVERED_NOT_INVOICED");
  if (win.kind === "ACTIVITY") {
    if (!deps.activityInvoices) throw new Error("an activity statement needs its invoice source");
    const invoices = await deps.activityInvoices(customerId, win.to);
    const { events, ends } = activityEvents(invoices, {
      zone,
      toDay: win.to,
      current: win.current,
    });
    // closing = the reader's figure for the period's end; the ledger throws unless the events foot to it
    const ledger = buildStatementLedger({
      fromDay: win.from,
      toDay: win.to,
      closing: summary.openBalance,
      events,
    });
    // every open row (older ones too) plus the invoices issued in the period that are settled by its end
    const open = new Set(listed.map((r) => r.invoiceId));
    const byId = new Map(invoices.map((i) => [i.id, i] as const));
    const settledRows: StatementViewRow[] = [];
    for (const e of ends) {
      const inv = byId.get(e.invoiceId)!;
      const issueDay = calendarDateFromIso(inv.issueDate);
      if (e.out || e.balance > 0 || open.has(e.invoiceId)) continue;
      if (issueDay < win.from) continue;
      settledRows.push({
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        kind: inv.status === "DRAFT" ? "DELIVERED_NOT_INVOICED" : "OWED",
        issueDay,
        dueDay: inv.dueDate ? calendarDateFromIso(inv.dueDate) : null,
        total: roundMoney(inv.total),
        paid: roundMoney(e.paid),
        balance: 0,
        daysPastDue: 0,
      });
    }
    const grouped = statementSections([...listed.map(viewRow), ...settledRows], grouping, {
      kind: "ACTIVITY",
      fromDay: win.from,
    });
    return {
      kind: "ACTIVITY",
      from: win.from,
      to: win.to,
      grouping,
      sections: grouped.sections,
      totalDue: grouped.totalDue,
      overdue: grouped.overdue,
      overpaid: grouped.overpaid,
      ledger,
    };
  }
  const sections = statementSections(listed.map(viewRow), grouping, { kind: "OPEN" });
  return {
    kind: win.kind,
    asOf: win.asOf,
    grouping,
    sections: sections.sections,
    totalDue: sections.totalDue,
    overdue: sections.overdue,
    overpaid: sections.overpaid,
  };
}

/** The ACTIVITY ledger's source: the receivable basis (the reader's), issued on or before `toDay`, tenant-scoped. */
export async function loadActivityInvoices(
  prisma: Pick<PrismaService, "forTenant">,
  customerId: string,
  toDay: string,
): Promise<ActivityInvoiceInput[]> {
  const rows = await prisma.forTenant().invoice.findMany({
    where: {
      customerId,
      issueDate: { lt: new Date(`${nextDay(toDay)}T00:00:00.000Z`) },
      OR: [
        {
          status: {
            in: [...OPEN_INVOICE_STATUSES, InvoiceStatus.PAID, InvoiceStatus.WRITTEN_OFF],
          },
        },
        RECEIVABLE_DRAFT_WHERE,
      ],
    },
    orderBy: [{ issueDate: "asc" }, { invoiceNumber: "asc" }, { id: "asc" }],
    select: {
      id: true,
      invoiceNumber: true,
      status: true,
      total: true,
      issueDate: true,
      dueDate: true,
      writtenOffAt: true,
      payments: {
        select: {
          amount: true,
          status: true,
          method: true,
          reference: true,
          paidAt: true,
          settledAt: true,
          voidedAt: true,
          bouncedAt: true,
        },
      },
    },
  });
  return rows.map((r) => ({
    ...r,
    total: Number(r.total),
    payments: r.payments.map((p) => ({ ...p, amount: Number(p.amount) })),
  }));
}

@Injectable()
export class StatementViewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: PolicyService,
  ) {}

  /** The caller has already proved the customer is this tenant's (`getAccountStatement`'s lookup). */
  async forCustomer(
    customerId: string,
    opts: StatementOptions,
    now: Date = new Date(),
  ): Promise<StatementView> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new ForbiddenException("a statement needs a tenant context");
    return buildStatementView(
      {
        db: this.prisma,
        tenantContext: { getOrNull: () => this.prisma.getTenantId() ?? null },
        activityInvoices: (id, toDay) => loadActivityInvoices(this.prisma, id, toDay),
      },
      {
        tenantId,
        customerId,
        zone: await tenantTimeZone(this.prisma),
        opts,
        grouping: await statementGroupingOf(this.policies, tenantId),
        now,
      },
    );
  }
}
