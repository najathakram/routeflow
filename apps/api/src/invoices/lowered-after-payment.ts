import { roundMoney } from "@routeflow/pricing";
import type { LoweredAfterPayment } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import {
  addCalendarDays,
  calendarDateFromIso,
  startOfCalendarDay,
  startOfLocalDay,
  tenantTodayDay,
} from "../common/calendar-date";
import { FALLBACK_ZONE, tenantTimeZone } from "../common/tenant-time-zone";
import { paidRefundsOfAdvances } from "../refunds/refund-reader";
import { LOWERED_CREDIT_REASON } from "./excess-to-credit";
import { editorNamesOf } from "./invoice-revisions";

const sum = (values: unknown[]) => roundMoney(values.reduce<number>((s, v) => s + Number(v), 0));

/** Today and the six days before it, so a Friday evening cut is still there on Monday. */
const DAYS = 7;

/**
 * W-2590 (decision 2026-12-22 ruling 10): invoices lowered after money had come in, over the last 7 days of the
 * business, read from the `invoice.revised` rows. Per invoice: the total it was cut from (a later paid raise counts)
 * against the total after the last row. Listed while it is lower, or while money was paid back on the cut. A row without
 * the figures is left out. Read only.
 */
export async function readLoweredAfterPayment(
  prisma: any,
  now = new Date(),
): Promise<LoweredAfterPayment> {
  const none = { count: 0, total: 0, invoices: [] };
  if (!prisma.getTenantId()) return none;
  const db = prisma.forTenant();
  const zone = (await tenantTimeZone(prisma)) ?? FALLBACK_ZONE;
  const firstDay = addCalendarDays(startOfCalendarDay(now, zone), 1 - DAYS);
  const start = startOfLocalDay(calendarDateFromIso(firstDay), zone);
  const inWindow = (action: string) =>
    db.auditLog.findMany({
      where: { action, createdAt: { gte: start } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { entityId: true, userId: true, impersonatedBy: true, createdAt: true, meta: true },
    });

  const byInvoice = new Map<string, any[]>();
  for (const r of await inWindow(AUDIT_ACTIONS.INVOICE_REVISED)) {
    const { totalBefore, totalAfter, before } = r.meta ?? {};
    if (![totalBefore, totalAfter, before?.paid].every(Number.isFinite)) continue;
    const rows = byInvoice.get(r.entityId);
    if (rows) rows.push(r);
    else if (before.paid > 0) byInvoice.set(r.entityId, [r]);
  }
  const touched = [...byInvoice]
    .map(([invoiceId, rows]) => {
      // A later raise that was then paid for is a new figure to be cut from, up to what had been paid.
      const totalBefore = roundMoney(
        Math.max(
          rows[0].meta.totalBefore,
          ...rows.slice(1).map((r) => Math.min(r.meta.totalBefore, r.meta.before.paid)),
        ),
      );
      const totalAfter = roundMoney(rows[rows.length - 1].meta.totalAfter);
      const cuts = rows.filter((r) => r.meta.totalAfter < r.meta.totalBefore);
      const lowered = Math.max(0, sum([totalBefore, -totalAfter]));
      // The invoice may never have read this: it is then only what had been paid.
      const fromPaid = !rows.some((r) => roundMoney(r.meta.totalBefore) === totalBefore);
      return { invoiceId, totalBefore, totalAfter, lowered, fromPaid, cuts };
    })
    .filter((i) => i.cuts.length);
  if (!touched.length) return none;

  const ids = touched.map((i) => i.invoiceId);
  // The credit a cut made names its payment and invoice, and its order or, with no order, the mark (excess-to-credit.ts).
  const credits: Array<{ advanceId: string; invoiceId: string }> = (
    await inWindow("customer-credit.created")
  ).flatMap((r: any) => {
    const refs: Array<{ type: string; id: string }> = r.meta?.refs ?? [];
    const invoiceId = refs.find((x) => x.type === "Invoice" && ids.includes(x.id))?.id;
    // An overpayment names payments and invoices too; only a cut also names the order or carries the mark.
    const fromCut =
      invoiceId &&
      (refs.some((x) => x.type === "Order") || r.meta.reason === LOWERED_CREDIT_REASON);
    return fromCut ? [{ advanceId: r.entityId, invoiceId }] : [];
  });
  const [invoices, names, refunds] = await Promise.all([
    db.invoice.findMany({
      where: { id: { in: ids } },
      select: { id: true, invoiceNumber: true, customer: { select: { businessName: true } } },
    }),
    editorNamesOf(
      db,
      touched.flatMap((i) => i.cuts),
    ),
    paidRefundsOfAdvances(
      db,
      prisma.getTenantId(),
      credits.map((c) => c.advanceId),
    ),
  ]);
  const invoiceOf = new Map<string, any>(invoices.map((i: any) => [i.id, i]));

  const rows = touched
    .filter((i) => invoiceOf.has(i.invoiceId))
    .map(({ cuts, ...i }) => {
      const mine = credits.filter((c) => c.invoiceId === i.invoiceId).map((c) => c.advanceId);
      const by = cuts.map((r) => ({
        byName: names.get(r.userId) ?? null,
        byUserId: r.userId ?? null,
        bySupport: !!r.impersonatedBy,
      }));
      return {
        ...i,
        invoiceNumber: invoiceOf.get(i.invoiceId).invoiceNumber as string,
        customerName: (invoiceOf.get(i.invoiceId).customer?.businessName ?? null) as string | null,
        day: tenantTodayDay(zone, cuts[cuts.length - 1].createdAt),
        paidBack: sum(
          refunds.filter((r: any) => mine.includes(r.advancePaymentId)).map((r: any) => r.amount),
        ),
        reason: [...new Set(cuts.map((r) => r.meta.reason).filter(Boolean))].join("; ") || null,
        by: [...new Map(by.map((b) => [JSON.stringify(b), b])).values()],
      };
    })
    .filter((i) => i.lowered > 0 || i.paidBack > 0);
  return { count: rows.length, total: sum(rows.map((r) => r.lowered)), invoices: rows };
}
