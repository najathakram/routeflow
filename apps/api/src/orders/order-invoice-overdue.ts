/**
 * W-1995: the staff order card's per-invoice `dueDate`, `balanceDue` and `isOverdue`, from the server's one rule
 * (`classifyInvoiceBalance` with `overdueCutoff` in the tenant zone, as the invoice detail and list do), so the card
 * reads "Overdue" the same way they do. The figures come from THE receivables reader (`readReceivables`, narrowed to the
 * order's customer): no new invoice read of its own. Kept out of ORDER_INVOICES_SELECT: the buyer read shares it.
 * An invoice the reader does not return (settled, or nothing owed) reads balanceDue 0 and not overdue.
 *
 * STAFF ONLY, failing closed (same office roles as order-to-collect.ts): a buyer, customer, driver or buyer
 * pseudo-user gets NO field and NO query. Advisory: a failing read leaves the fields out, it never fails the order read.
 * Cost (staff read only): one statement over the customer's owing invoices, plus the tenant zone.
 * W-3704: `changedSinceEmailedAt` = when it was emailed, on an invoice changed since (a later payment is no change);
 * read for emailed ones only.
 */
import { Logger } from "@nestjs/common";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { overdueCutoff } from "../common/calendar-date";
import { classifyInvoiceBalance } from "../invoices/invoice-balance-classify";
import type { RawSqlDb } from "../invoices/invoice-balance-sql";
import {
  changedSinceEmailed,
  emailedByInvoice,
  type PrismaLike,
} from "../invoices/invoice-send-state";
import { CONFIRMED_STATUS } from "../invoices/payment-predicates";
import { readReceivables } from "../receivables/receivables-reader";
import { seesInvoicesNeedReview as seesOverdue } from "./order-invoices-review";

const logger = new Logger("OrderInvoiceOverdue");

type StampedInvoice = {
  id: string;
  status?: string;
  dueDate?: unknown;
  balanceDue?: number;
  isOverdue?: boolean;
  emailed?: boolean | null;
  changedSinceEmailedAt?: string;
};

/** `db` is the PrismaService (raw SQL, tenant id); `zone` resolves the tenant zone (read once, staff only). */
export async function attachOrderInvoiceOverdue(
  db: RawSqlDb & PrismaLike,
  order: { id: string; customerId?: string | null; invoices?: StampedInvoice[] },
  user: Pick<JwtPayload, "role" | "type">,
  zone: () => Promise<string | null>,
  now: Date = new Date(),
): Promise<void> {
  if (!seesOverdue(user) || !order.invoices?.length || !order.customerId) return;
  try {
    const tenantId = db.getTenantId();
    if (!tenantId) return;
    const tz = await zone();
    const [{ rows }, emailed] = await Promise.all([
      readReceivables(db, {
        tenantId,
        now,
        zone: tz,
        customerIds: [order.customerId],
        tenantContext: { getOrNull: () => tenantId },
      }),
      emailedByInvoice(
        db,
        tenantId,
        order.invoices.map((i) => i.id),
      ),
    ]);
    const byId = new Map(rows.map((r) => [r.invoiceId, r]));
    const cutoff = overdueCutoff(now, tz);
    for (const inv of order.invoices) {
      const r = byId.get(inv.id);
      inv.emailed = emailed.get(inv.id) ?? null; // W-3600
      Object.assign(
        inv,
        r
          ? {
              dueDate: r.dueDate,
              ...classifyInvoiceBalance(
                {
                  status: r.status,
                  total: r.total,
                  dueDate: r.dueDate,
                  payments: [{ amount: r.confirmedPaid, status: CONFIRMED_STATUS }],
                },
                cutoff,
              ),
            }
          : { balanceDue: 0, isOverdue: false },
      );
    }
    const asked = order.invoices.filter((inv) => inv.emailed && inv.status !== "VOID");
    const ids = asked.map((inv) => inv.id);
    for (const c of await changedSinceEmailed(db, ids)) {
      const inv = asked.find((i) => i.id === c.id);
      if (inv && !(await c.paymentsOnly())) inv.changedSinceEmailedAt = c.emailedAt.toISOString();
    }
  } catch (err) {
    logger.warn(`invoice overdue for order ${order.id} skipped: ${(err as Error)?.message ?? err}`);
  }
}
