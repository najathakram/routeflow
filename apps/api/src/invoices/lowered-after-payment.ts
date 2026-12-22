import { roundMoney } from "@routeflow/pricing";
import type { LoweredAfterPayment } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { calendarDayBounds } from "../common/calendar-date";
import { FALLBACK_ZONE, tenantTimeZone } from "../common/tenant-time-zone";

const sum = (values: unknown[]) => roundMoney(values.reduce<number>((s, v) => s + Number(v), 0));

/**
 * W-2590 (decision 2026-12-22 ruling 10): invoices whose total went down today after money had come in, read from the
 * `invoice.revised` rows. Per invoice: the total before the first paid row against the total after the last, so lowered
 * then raised back is nothing. A row without the figures is left out. Read only, one business day.
 */
export async function readLoweredAfterPayment(
  prisma: any,
  now = new Date(),
): Promise<LoweredAfterPayment> {
  const db = prisma.forTenant();
  const { start, end } = calendarDayBounds((await tenantTimeZone(prisma)) ?? FALLBACK_ZONE, now);
  const today = (action: string) =>
    db.auditLog.findMany({
      where: { action, createdAt: { gte: start, lt: end } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { entityId: true, userId: true, impersonatedBy: true, meta: true },
    });

  const byInvoice = new Map<string, any[]>();
  for (const r of await today(AUDIT_ACTIONS.INVOICE_REVISED)) {
    const { totalBefore, totalAfter, before } = r.meta ?? {};
    if (![totalBefore, totalAfter, before?.paid].every(Number.isFinite)) continue;
    const rows = byInvoice.get(r.entityId);
    if (rows) rows.push(r);
    else if (before.paid > 0) byInvoice.set(r.entityId, [r]);
  }
  const lowered = [...byInvoice]
    .map(([invoiceId, rows]) => {
      const totalBefore = roundMoney(rows[0].meta.totalBefore);
      const totalAfter = roundMoney(rows[rows.length - 1].meta.totalAfter);
      const cuts = rows.filter((r) => r.meta.totalAfter < r.meta.totalBefore);
      return { invoiceId, totalBefore, totalAfter, lowered: sum([totalBefore, -totalAfter]), cuts };
    })
    .filter((i) => i.lowered > 0);
  if (!lowered.length) return { count: 0, total: 0, invoices: [] };

  const ids = lowered.map((i) => i.invoiceId);
  // The credit a cut made names its payment, invoice and order (excess-to-credit.ts).
  const credits: Array<{ advanceId: string; invoiceId: string }> = (
    await today("customer-credit.created")
  ).flatMap((r: any) => {
    const refs: Array<{ type: string; id: string }> = r.meta?.refs ?? [];
    const invoiceId = refs.find((x) => x.type === "Invoice" && ids.includes(x.id))?.id;
    // An overpayment names payments and invoices too; only a cut also names the order.
    const fromCut = invoiceId && refs.some((x) => x.type === "Order");
    return fromCut ? [{ advanceId: r.entityId, invoiceId }] : [];
  });
  const [invoices, users, refunds] = await Promise.all([
    db.invoice.findMany({ where: { id: { in: ids } }, select: { id: true, invoiceNumber: true } }),
    db.user.findMany({
      where: { id: { in: lowered.flatMap((i) => i.cuts.map((r) => r.userId)).filter(Boolean) } },
      select: { id: true, username: true },
    }),
    db.customerRefund.findMany({
      where: { advancePaymentId: { in: credits.map((c) => c.advanceId) }, status: "PAID" },
      select: { advancePaymentId: true, amount: true },
    }),
  ]);
  const number = new Map<string, string>(invoices.map((i: any) => [i.id, i.invoiceNumber]));
  const name = new Map<string, string>(users.map((u: any) => [u.id, u.username]));

  const rows = lowered
    .filter((i) => number.has(i.invoiceId))
    .map(({ cuts, ...i }) => {
      const mine = credits.filter((c) => c.invoiceId === i.invoiceId).map((c) => c.advanceId);
      return {
        ...i,
        invoiceNumber: number.get(i.invoiceId)!,
        paidBack: sum(
          refunds.filter((r: any) => mine.includes(r.advancePaymentId)).map((r: any) => r.amount),
        ),
        by: [
          ...new Set(
            cuts.map((r) =>
              r.impersonatedBy ? "RouteFlow support" : (name.get(r.userId) ?? "Unknown user"),
            ),
          ),
        ],
      };
    });
  return { count: rows.length, total: sum(rows.map((r) => r.lowered)), invoices: rows };
}
