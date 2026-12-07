import { ForbiddenException, Injectable } from "@nestjs/common";
import {
  roundMoney,
  STATEMENT_GROUPINGS,
  statementSections,
  type StatementRow,
  type StatementSection,
} from "@routeflow/pricing";
import type { StatementGrouping, StatementOptions } from "@routeflow/types";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  readReceivables,
  type ReceivableRow,
  type ReceivablesScope,
} from "../receivables/receivables-reader";
import type { RawSqlDb } from "../invoices/invoice-balance-sql";
import { resolveStatementWindow } from "./statement-window";

/**
 * W-1475 PR-A (row 09): the customer statement's sections, from the ONE receivables reader and pricing's
 * `statementSections`. Nothing here sums or groups money: the reader owns "what is owed" (today's body, or the end of a
 * past day with `at`), pricing owns the grouping, the section totals and `totalDue`; this file maps rows and picks the
 * body. The window (days to instants, the 400s) is `resolveStatementWindow`; the grouping is the tenant's policy.
 *
 * Open rows only: an `OPEN` statement lists what is owed as of a day; an `ACTIVITY` one lists what is still owed at the
 * period's end, its older invoices in "Open from before". The period's settled invoices and the dated ledger lines
 * (`buildStatementLedger`) need event reads that come with the PDF slice (PR-B).
 */

/** A statement row as the sections carry it: pricing's fields plus what a screen prints. */
export interface StatementViewRow extends StatementRow {
  invoiceNumber: string;
  /** "YYYY-MM-DD", or null for an invoice with no due day. */
  dueDay: string | null;
}

export type StatementViewSection = StatementSection<StatementViewRow>;

export interface StatementView {
  kind: "OPEN" | "ACTIVITY";
  /** OPEN: the day the figures are at. */
  asOf?: string;
  /** ACTIVITY: the period, both days included. */
  from?: string;
  to?: string;
  grouping: StatementGrouping;
  sections: StatementViewSection[];
  totalDue: number;
  overdue: number;
  overpaid: number;
}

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

const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

function viewRow(r: ReceivableRow): StatementViewRow {
  return {
    invoiceId: r.invoiceId,
    invoiceNumber: r.invoiceNumber,
    kind: r.kind,
    issueDay: dayOf(r.issueDate),
    dueDay: r.dueDate ? dayOf(r.dueDate) : null,
    total: roundMoney(r.total),
    paid: roundMoney(r.confirmedPaid),
    balance: roundMoney(r.balance),
    daysPastDue: r.daysPastDue,
  };
}

export async function buildStatementView(
  deps: { db: RawSqlDb; tenantContext: ReceivablesScope["tenantContext"] },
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
  const { rows } = await readReceivables(deps.db, {
    tenantId,
    now,
    zone,
    customerIds: [customerId],
    tenantContext: deps.tenantContext,
    // today's figures never come from the historical body (reader S1): `at` only for a window that ended before now
    ...(win.current ? {} : { at: win.end }),
  });
  const sections = statementSections(rows.map(viewRow), grouping, {
    kind: win.kind,
    ...(win.kind === "ACTIVITY" ? { fromDay: win.from } : {}),
  });
  return {
    kind: win.kind,
    ...(win.kind === "OPEN" ? { asOf: win.asOf } : { from: win.from, to: win.to }),
    grouping,
    sections: sections.sections,
    totalDue: sections.totalDue,
    overdue: sections.overdue,
    overpaid: sections.overpaid,
  };
}

@Injectable()
export class StatementViewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: PolicyService,
  ) {}

  /** The caller has already proved the customer is this tenant's (`getAccountStatement`'s lookup). */
  async forCustomer(customerId: string, opts: StatementOptions): Promise<StatementView> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new ForbiddenException("a statement needs a tenant context");
    return buildStatementView(
      { db: this.prisma, tenantContext: { getOrNull: () => this.prisma.getTenantId() ?? null } },
      {
        tenantId,
        customerId,
        zone: await tenantTimeZone(this.prisma),
        opts,
        grouping: await statementGroupingOf(this.policies, tenantId),
        now: new Date(),
      },
    );
  }

  /** The 400s of an options object (a day after today, an inverted or long period, the other kind's fields), no read. */
  async check(opts: StatementOptions): Promise<void> {
    resolveStatementWindow(await tenantTimeZone(this.prisma), opts, new Date());
  }
}
