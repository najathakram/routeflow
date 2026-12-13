import { InvoiceStatus } from "@prisma/client";
import { sumConfirmed } from "@routeflow/pricing";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";

/**
 * Test-only (SA-1551 R2): the rows `receivablesSql` would return for Prisma-shaped invoice fixtures, so a unit spec that
 * mocks `prisma.$queryRaw` drives the REAL `readReceivables` mapper and summary. Same filter as the SQL: an open status or
 * a DRAFT, and `total - Σ CONFIRMED payments > 0.005`; the order status is joined for a DRAFT only. The DB specs prove
 * the SQL itself (`receivables/*.db.spec.ts`).
 */
export interface ReceivableFixture {
  /** Defaults to `inv-<index>`. */
  id?: string;
  invoiceNumber?: string;
  customerId?: string;
  /** Defaults to SENT: a fixture an old open-status `findMany` mock returned was an open invoice. */
  status?: string;
  total: number | string | { toString(): string };
  payments?: ReadonlyArray<{ amount: unknown; status?: string | null }> | null;
  dueDate?: Date | null;
  issueDate?: Date;
  sentAt?: Date | null;
  depositPercent?: number | string | null;
  depositDueDate?: Date | null;
  expectedPaymentMethod?: string | null;
  /** The linked order's id; defaults to a placeholder when an order status is given, else none. */
  orderId?: string | null;
  /** The linked order's status (only a DRAFT reads it). */
  orderStatus?: string | null;
  order?: { status: string } | null;
}

/** The reader's own status set: every owed status plus DRAFT (receivables-reader.ts READ_STATUSES). */
const READ = new Set<string>([...OPEN_INVOICE_STATUSES, InvoiceStatus.DRAFT]);

export function receivablesRawRows(fixtures: readonly ReceivableFixture[]) {
  return fixtures
    .map((f, i) => ({ ...f, id: f.id ?? `inv-${i}`, status: f.status ?? "SENT" }))
    .filter((inv) => READ.has(inv.status))
    .map((inv) => {
      const paid = sumConfirmed(inv.payments as any); // CONFIRMED (PAID) rows only, like confirmedPaidSql
      return { inv, paid };
    })
    .filter(({ inv, paid }) => Number(String(inv.total)) - paid > 0.005)
    .map(({ inv, paid }) => ({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber ?? inv.id.toUpperCase(),
      customerId: inv.customerId ?? "c1",
      status: inv.status,
      orderStatus: inv.status === "DRAFT" ? (inv.orderStatus ?? inv.order?.status ?? null) : null,
      orderId: inv.orderId ?? (inv.orderStatus || inv.order ? `order-${inv.id}` : null),
      total: String(inv.total),
      confirmedPaid: String(paid),
      dueDate: inv.dueDate ?? null,
      // no issue date: issued now (an old `findMany` mock returned it for every period window)
      issueDate: inv.issueDate ?? new Date(),
      sentAt: inv.sentAt ?? null,
      depositPercent: inv.depositPercent == null ? null : String(inv.depositPercent),
      depositDueDate: inv.depositDueDate ?? null,
      expectedPaymentMethod: inv.expectedPaymentMethod ?? null,
    }));
}

/**
 * A `$queryRaw` implementation for a mocked Prisma: the receivables statement (it selects `"orderStatus"`) gets the
 * fixtures' rows; any other raw read (the overdue count, the tenant zone) gets `other`.
 */
export function receivablesQueryRaw(
  invoices: readonly ReceivableFixture[],
  other: unknown = [{ count: 0 }],
) {
  return async (query: unknown) => {
    const q = query as { sql?: string; strings?: readonly string[] } | null;
    const text = q?.sql ?? q?.strings?.join("?") ?? "";
    return text.includes(`AS "orderStatus"`) ? receivablesRawRows(invoices) : other;
  };
}

/** True for the receivables reader's one statement (it is the only raw read that selects `"orderStatus"`). */
export function isReceivablesStatement(query: unknown): boolean {
  const q = query as { sql?: string; strings?: readonly string[] } | null;
  return (q?.sql ?? q?.strings?.join("?") ?? "").includes(`AS "orderStatus"`);
}

/**
 * For a spec that seeds `prisma.invoice.findMany` with invoice fixtures (`mockResolvedValue`): the reader's statement
 * answers from that same seed. It reads the mock's persistent implementation, so no `findMany` call is recorded and
 * no `...Once` value is consumed. Any other raw read gets `other(query)`.
 */
export function receivablesFromFindMany(
  prisma: { invoice: { findMany: jest.Mock } },
  other: (query: unknown) => unknown = () => [{ count: 0 }],
) {
  return async (query: unknown) => {
    if (!isReceivablesStatement(query)) return other(query);
    const impl = prisma.invoice.findMany.getMockImplementation();
    const invoices = ((impl ? await impl({}) : []) ?? []) as ReceivableFixture[];
    return receivablesRawRows(invoices);
  };
}

/**
 * The customer-name read the bookkeeping readers make beside the reader (`customer.findMany` by id): answered from the
 * `customer` objects on the same seeded invoice fixtures. A test that seeds `customer.findMany` itself overrides it.
 */
export function customersFromFindMany(prisma: { invoice: { findMany: jest.Mock } }) {
  return async (args?: { where?: { id?: { in?: readonly string[] } } }) => {
    const impl = prisma.invoice.findMany.getMockImplementation();
    const invoices = ((impl ? await impl({}) : []) ?? []) as Array<{
      customer?: { id: string; businessName: string } | null;
    }>;
    const wanted = args?.where?.id?.in;
    const byId = new Map<string, { id: string; businessName: string }>();
    for (const inv of invoices)
      if (inv.customer && (!wanted || wanted.includes(inv.customer.id)))
        byId.set(inv.customer.id, { id: inv.customer.id, businessName: inv.customer.businessName });
    return [...byId.values()];
  };
}
