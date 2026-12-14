import type { PrismaService } from "../../../prisma/prisma.service";
import {
  creditNotesInWindowWhere,
  handOverCandidatesWhere,
  liveCounterSalesWhere,
  paidOnDaysSalesWhere,
  salePaymentsWhere,
  windowReturnsWhere,
  type DayWindow,
} from "../counter-sale-today";
import { paidPayoutsInWindow, tillCashPayoutTotal } from "../../../refunds/refund-reader";
import { isCounterTenderGroup } from "../counter-tender-row";
import type { WindowFacts, WindowPayment } from "./day-close-fold";
import { registerOrderWhere } from "./day-close-register";

type Db = ReturnType<PrismaService["forTenant"]>;

/**
 * The window `[start, end)`'s queries, for one (tenant, register). They are the Today's-sales where-builders (ONE definition of
 * "a live counter sale", "money that came in", "a return counted in the window": L-167) with the register filter AND-ed on the
 * order. `db` is the tenant-scoped client or the close transaction's tenant-wrapped client; every where also names `tenantId`.
 * Run in order, never in parallel: the close runs them inside its transaction on one connection.
 */
export async function readWindowFacts(
  db: Db,
  tenantId: string,
  registerKey: string,
  w: DayWindow,
): Promise<WindowFacts> {
  const reg = registerOrderWhere(registerKey);
  const sales = await db.order.aggregate({
    where: { AND: [liveCounterSalesWhere(tenantId, w), reg] },
    _count: { _all: true },
    _sum: { total: true },
  });
  // Today's sales' own definition of money in, unchanged: only a VOID invoice drops its payments, so cash taken stays in the
  // drawer when the office later writes the rest off (row 374: Today's reads this same where).
  const taken = salePaymentsWhere(tenantId, w);
  const paymentSelect = {
    amount: true,
    method: true,
    status: true,
    paymentGroupId: true,
    checkStatus: true,
    invoice: { select: { orderId: true, order: { select: { counterSale: true } } } },
  } as const;
  const counterPayments = await db.invoicePayment.findMany({
    where: { AND: [taken, { invoice: { order: reg } }] },
    select: paymentSelect,
  });
  // SA-750r3 r-note (Train 4): a POS-mode pickup hand-over's tender is till cash of the register its order is stamped on. The
  // candidates are the Today's-sales hand-over query (PAID, dated in the window, non-counter PICKUP orders, group id set) with
  // the close's own rules on top (only a VOID invoice drops its payments; the register filter on the order); the v5 group id
  // cannot be computed in SQL, so the rows are matched here. Counter sales are not read twice: `counterSale: false` is disjoint.
  // handOverCandidatesWhere already carries the day close's own rules (only a VOID invoice drops its payments, a CANCELLED
  // order's money is not the day's): one definition, with the register filter AND-ed on the order.
  const handOverRows = await db.invoicePayment.findMany({
    where: { AND: [handOverCandidatesWhere(tenantId, w), { invoice: { order: reg } }] },
    select: paymentSelect,
  });
  // SELECTION is by the order's own pickup group id only (the group clause of the one predicate, `isCounterTenderGroup`, told
  // the order is a POS pickup). The FOLD then decides the bucket with the full predicate: a hand-over row that is no longer
  // till money (a check the bank has taken, a method the till does not take) is read here so it folds to `notAtTill`, and
  // never drops out of the Z report. Filtering by the full predicate here would lose that row from every bucket.
  const handOvers: WindowPayment[] = handOverRows.filter(
    (r) =>
      r.invoice?.orderId != null &&
      isCounterTenderGroup(r.invoice.orderId, r.paymentGroupId, { counterSale: false }),
  );
  const payments: WindowPayment[] = [...counterPayments, ...handOvers];
  const paidOnSales = await db.invoicePayment.aggregate({
    where: { AND: [paidOnDaysSalesWhere(tenantId, w), { invoice: { order: reg } }] },
    _sum: { amount: true },
  });
  const creditNotes = await db.creditNote.findMany({
    where: creditNotesInWindowWhere(tenantId, w),
    select: { id: true },
  });
  const returns = await db.return.findMany({
    where: {
      AND: [
        windowReturnsWhere(
          tenantId,
          w,
          creditNotes.map((c) => c.id),
        ),
        { order: reg },
      ],
    },
    select: {
      refundMethod: true,
      refundTender: true,
      refundAmount: true,
      creditSubtotal: true,
      creditTax: true,
      creditCategoryTax: true,
    },
  });
  // SA-1552 R1: CASH credit payouts stamped with this register left its drawer in the window
  const cashPayouts = tillCashPayoutTotal(
    await paidPayoutsInWindow(db, tenantId, { from: w.start, to: w.end, registerKey }),
  );
  return { sales, payments, paidOnSales, returns, cashPayouts };
}

/** Counter sales rung at or after `from` on this register (the sheet's "N sales since"), live ones only. */
export async function countSalesSince(
  db: Db,
  tenantId: string,
  registerKey: string,
  from: Date,
  until: Date,
): Promise<number> {
  return db.order.count({
    where: {
      AND: [
        liveCounterSalesWhere(tenantId, { start: from, end: until }),
        registerOrderWhere(registerKey),
      ],
    },
  });
}
