/**
 * B1659 PR-D: the read-only finder. One tenant's orders that have a live (non-VOID) invoice, paged by id, each read
 * through the shared `orderInvoiceMismatch` predicate. It never writes and never gates anything (Bug R10), and it does
 * NOT need the stop's `line-left-off` audit row (class sweep S-29). Every read carries the explicit tenantId (the order,
 * its invoices, and the invoice lines that bill its lines), so it is safe on the plain client and on `forTenant()`.
 * Output is ids, statuses and reason codes only: no names, no amounts.
 */
import { InvoiceStatus } from "@prisma/client";
import {
  orderInvoiceMismatch,
  type MismatchCode,
  type MismatchInvoice,
  type MismatchOrder,
} from "@routeflow/pricing";

export const OUT_OF_STEP_PAGE = 200;

export interface OutOfStepOrder {
  orderId: string;
  orderStatus: string;
  high: boolean;
  reasons: MismatchCode[];
  invoices: Array<{ id: string; status: string }>;
}

/** The one read the finder needs: `order.findMany` on any Prisma client. */
export interface OutOfStepReader {
  order: { findMany(args: object): Promise<unknown[]> };
}

const NOT_VOID = { status: { not: InvoiceStatus.VOID } }; // the Invoice's status, not a payment's

function stateSelect(tenantId: string) {
  return {
    id: true,
    status: true,
    lineItems: {
      where: { status: { not: "CANCELLED" } },
      orderBy: { id: "asc" },
      select: {
        id: true,
        name: true,
        productId: true,
        qty: true,
        deliveredQty: true,
        invoicedQty: true,
        subtotal: true,
        invoiceItems: {
          where: { invoice: { ...NOT_VOID, tenantId } },
          select: { orderItemId: true, qty: true, subtotal: true },
        },
      },
    },
    invoices: {
      where: { ...NOT_VOID, tenantId },
      orderBy: { id: "asc" },
      select: {
        id: true,
        status: true,
        items: {
          select: {
            id: true,
            orderItemId: true,
            productId: true,
            systemKind: true,
            description: true,
            qty: true,
            subtotal: true,
          },
        },
      },
    },
  } as const;
}

type Row = Omit<MismatchOrder, "lines"> & {
  lineItems: Array<
    MismatchOrder["lines"][number] & {
      invoiceItems: Array<{ orderItemId: string | null; qty: unknown; subtotal: unknown }>;
    }
  >;
  invoices: MismatchInvoice[];
};

const reportOf = (row: Row) =>
  orderInvoiceMismatch(
    { id: row.id, status: row.status, lines: row.lineItems },
    row.invoices,
    row.lineItems.flatMap((l) => l.invoiceItems) as never,
  );

function judge(row: Row): OutOfStepOrder | null {
  const report = reportOf(row);
  if (!report) return null;
  // B1659 P1 (OPEN-3): an order with no live invoice is read only for a stale counter, so only COUNTER_DRIFT can name it.
  if (row.invoices.length === 0) {
    const drift = report.findings.some((f) => f.code === "COUNTER_DRIFT");
    return drift
      ? {
          orderId: row.id,
          orderStatus: row.status,
          high: true,
          reasons: ["COUNTER_DRIFT"],
          invoices: [],
        }
      : null;
  }
  return {
    orderId: row.id,
    orderStatus: row.status,
    high: report.high,
    reasons: [...new Set(report.findings.map((f) => f.code))],
    invoices: row.invoices.map((i) => ({ id: i.id, status: i.status })),
  };
}

/**
 * One page of one tenant's out-of-step orders. `next` is the cursor for the following page (null at the end); a page
 * can hold no findings while `next` is still set. `onlyHigh` (the default) leaves info-only and medium-only orders out.
 */
export async function findOutOfStepOrders(
  db: OutOfStepReader,
  tenantId: string,
  opts: {
    after?: string;
    take?: number;
    orderId?: string;
    onlyHigh?: boolean;
    /** B1659 P1 (OPEN-3): also read orders with NO live invoice but a live line still counted as invoiced. Daily sweep only. */
    orphans?: boolean;
  } = {},
): Promise<{ found: OutOfStepOrder[]; next: string | null }> {
  if (!tenantId) throw new Error("findOutOfStepOrders needs a tenantId");
  const take = opts.take ?? OUT_OF_STEP_PAGE;
  const rows = (await db.order.findMany({
    where: {
      tenantId,
      ...(opts.orderId ? { id: opts.orderId } : opts.after ? { id: { gt: opts.after } } : {}),
      ...(opts.orphans
        ? {
            OR: [
              { invoices: { some: { ...NOT_VOID, tenantId } } },
              {
                invoices: { none: { ...NOT_VOID, tenantId } },
                lineItems: { some: { status: { not: "CANCELLED" }, invoicedQty: { gt: 0 } } },
              },
            ],
          }
        : { invoices: { some: { ...NOT_VOID, tenantId } } }),
    },
    orderBy: { id: "asc" },
    take,
    select: stateSelect(tenantId),
  })) as Row[];
  const onlyHigh = opts.onlyHigh ?? true;
  const found = rows.map(judge).filter((f): f is OutOfStepOrder => !!f && (!onlyHigh || f.high));
  const next = rows.length === take && !opts.orderId ? rows[rows.length - 1].id : null;
  return { found, next };
}

/**
 * B1659 PR-F: the issue gate's read of ONE order through the same predicate: its HIGH reason codes, the invoices those
 * findings name (`atFault`, ids only), and every live invoice. null = in step (a medium or info finding never refuses).
 */
export async function judgeOrderForIssue(
  db: OutOfStepReader,
  tenantId: string,
  orderId: string,
): Promise<{
  reasons: MismatchCode[];
  atFault: string[];
  invoices: Array<{ id: string; status: string }>;
  orderStatus: string;
} | null> {
  if (!tenantId) throw new Error("judgeOrderForIssue needs a tenantId");
  const [row] = (await db.order.findMany({
    where: { tenantId, id: orderId, invoices: { some: { ...NOT_VOID, tenantId } } },
    take: 1,
    select: stateSelect(tenantId),
  })) as Row[];
  const report = row ? reportOf(row) : null;
  if (!row || !report?.high) return null;
  const high = report.findings.filter((f) => f.severity === "high");
  return {
    reasons: [...new Set(high.map((f) => f.code))],
    atFault: [...new Set(high.map((f) => f.invoiceId).filter((i): i is string => !!i))],
    invoices: row.invoices.map((i) => ({ id: i.id, status: i.status })),
    orderStatus: row.status,
  };
}

/** Every page of one tenant, high findings only unless `onlyHigh` is false; also reads the no-live-invoice orders (OPEN-3). */
export async function findAllOutOfStepOrders(
  db: OutOfStepReader,
  tenantId: string,
  opts: { onlyHigh?: boolean } = {},
): Promise<OutOfStepOrder[]> {
  const all: OutOfStepOrder[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await findOutOfStepOrders(db, tenantId, { ...opts, after, orphans: true });
    all.push(...page.found);
    if (!page.next) return all;
    after = page.next;
  }
}
