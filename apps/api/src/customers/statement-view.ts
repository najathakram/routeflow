import { BadRequestException, ForbiddenException, Injectable } from "@nestjs/common";
import {
  roundMoney,
  STATEMENT_GROUPINGS,
  statementSections,
  type StatementRow,
  type StatementSection,
} from "@routeflow/pricing";
import type { StatementGrouping, StatementOptions } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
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
import { resolveStatementWindow } from "./statement-window";

/**
 * W-1475 PR-A (row 09): the customer statement's sections, from the ONE receivables reader and pricing's
 * `statementSections`. Nothing here sums or groups money: the reader owns "what is owed" (today's body, or the end of a
 * past day with `at`), pricing owns the grouping, the section totals and `totalDue`; this file maps rows and picks the
 * body. The window (days to instants, the 400s) is `resolveStatementWindow`; the grouping is the tenant's policy.
 *
 * Only the `OPEN` statement is built: what is owed as of a day, open rows only (so no Paid section appears and
 * `overpaid` is 0 by construction). The `ACTIVITY` period (settled invoices, dated ledger via `buildStatementLedger`)
 * is refused with a coded 400 until PR-A2.
 */

/** A statement row as the sections carry it: pricing's fields plus what a screen prints. */
export interface StatementViewRow extends StatementRow {
  invoiceNumber: string;
  /** "YYYY-MM-DD", or null for an invoice with no due day. */
  dueDay: string | null;
}

export type StatementViewSection = StatementSection<StatementViewRow>;

export interface StatementView {
  kind: "OPEN";
  /** The day the figures are at. */
  asOf: string;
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

function refuseNotAvailable(message: string): never {
  throw new BadRequestException({ code: API_ERROR_CODES.STATEMENT_OPTION_NOT_AVAILABLE, message });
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
  // PR-A2 builds the period statement (its settled invoices and ledger); until then it is refused, never half built.
  if (win.kind === "ACTIVITY") refuseNotAvailable("An activity statement is not available yet.");
  const { rows } = await readReceivables(deps.db, {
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
      { db: this.prisma, tenantContext: { getOrNull: () => this.prisma.getTenantId() ?? null } },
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

  /**
   * W-1475 PR-B: the PDF and the email print the OPEN statement (its day and its grouped sections). Any option that is
   * not rendered yet (ACTIVITY, a period `from`/`to`) stays a coded 400, so a request never gets a silent default.
   */
  refuseUntilRendered(opts: StatementOptions): void {
    if (opts.kind === "ACTIVITY" || opts.from !== undefined || opts.to !== undefined)
      refuseNotAvailable("This statement option is not available on this download yet.");
  }
}
