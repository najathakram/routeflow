/**
 * W-1995: the staff order card's per-invoice `dueDate`, `balanceDue` and `isOverdue`, from the server's one rule
 * (`classifyInvoiceBalance` with `overdueCutoff` in the tenant zone, as the invoice detail and list do), so the card
 * reads "Overdue" the same way they do. Kept out of ORDER_INVOICES_SELECT: the buyer read shares it.
 *
 * STAFF ONLY, failing closed (same office roles as order-to-collect.ts): a buyer, customer, driver or buyer
 * pseudo-user gets NO field and NO query. Advisory: a failing read leaves the fields out, it never fails the order read.
 * Cost (staff read only): one indexed read of the order's invoices, plus the tenant zone.
 */
import { Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { overdueCutoff } from "../common/calendar-date";
import { classifyInvoiceBalance } from "../invoices/invoice-balance-classify";
import { seesInvoicesNeedReview as seesOverdue } from "./order-invoices-review";

const logger = new Logger("OrderInvoiceOverdue");

type StampedInvoice = { id: string; dueDate?: unknown; balanceDue?: number; isOverdue?: boolean };

/** `db` is the tenant-scoped client (`prisma.forTenant()`); `zone` resolves the tenant zone (read once, staff only). */
export async function attachOrderInvoiceOverdue(
  db: { invoice: Pick<Prisma.TransactionClient["invoice"], "findMany"> },
  order: { id: string; invoices?: StampedInvoice[] },
  user: Pick<JwtPayload, "role" | "type">,
  zone: () => Promise<string | null>,
  now: Date = new Date(),
): Promise<void> {
  if (!seesOverdue(user) || !order.invoices?.length) return;
  try {
    const rows = await db.invoice.findMany({
      where: { orderId: order.id },
      select: {
        id: true,
        status: true,
        total: true,
        dueDate: true,
        payments: { select: { amount: true, status: true, method: true } },
      },
    });
    const cutoff = overdueCutoff(now, await zone());
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const inv of order.invoices) {
      const r = byId.get(inv.id);
      if (r) Object.assign(inv, { dueDate: r.dueDate, ...classifyInvoiceBalance(r, cutoff) });
    }
  } catch (err) {
    logger.warn(`invoice overdue for order ${order.id} skipped: ${(err as Error)?.message ?? err}`);
  }
}
