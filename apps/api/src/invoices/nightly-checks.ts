/**
 * W-3300: the questions of the nightly check, one business at a time. Each answers record ids, never a name or an amount,
 * and nothing here writes. The finder judges an order against its invoices; the rest ask about totals, pieces, the stock
 * count and the money. The SQL questions are the ones of `DRIFTED_PRODUCTS_SQL` and scripts/data-integrity-report.mjs for
 * one business: nightly-checks.db.spec.ts holds each pair to the same ids.
 */
import { InvoiceStatus, ItemStatus, MovementType, OrderStatus, Prisma } from "@prisma/client";
import { OVERPAID_EPSILON, toPieces, type MismatchCode } from "@routeflow/pricing";
import { isPostDeliveryOrderStatus } from "../common/terminal-order-statuses";
import { REVERSED_SUFFIX } from "../customers/advance-balance-write";
import { SYSTEM_MERGE_REVISION } from "../orders/order-revisions";
import { packIntrosByProduct } from "../products/pack-intro-undo";
import { figuresAddUp } from "../orders/line-stock-proof";
import { needsLivePack, orderStockReference } from "../orders/order-stock";
import type { RfPrismaClient } from "../prisma/prisma.service";
import {
  findAllOutOfStepOrders,
  OUT_OF_STEP_PAGE,
  type OutOfStepOrder,
} from "./out-of-step-finder";

const EPS = 0.0005; // quantities are Decimal(10,3)

type Db = Pick<RfPrismaClient, "order" | "stockMovement" | "product" | "auditLog" | "$queryRaw">;

/** What was drawn from each credit memo or advance: live applications (a draft one has drawn too) and refunds paid out. */
const drawn = (tenantId: string, key: Prisma.Sql) => Prisma.sql`(
  SELECT d.k, SUM(d.amount) AS used FROM (
    SELECT ${key} AS k, amount FROM "InvoicePayment" WHERE "tenantId" = ${tenantId} AND status <> 'VOID'
    UNION ALL
    SELECT ${key} AS k, amount FROM "CustomerRefund" WHERE "tenantId" = ${tenantId} AND status = 'PAID'
  ) d WHERE d.k IS NOT NULL GROUP BY d.k)`;

const SQL_QUESTIONS = {
  STOCK_DRIFT: (t: string) => Prisma.sql`
    SELECT p.id FROM "Product" p LEFT JOIN "StockMovement" m ON m."productId" = p.id
     WHERE p."tenantId" = ${t} GROUP BY p.id HAVING p."currentStock" <> COALESCE(SUM(m.quantity), 0)`,
  PAID_WITH_BALANCE: (t: string) => Prisma.sql`
    SELECT i.id FROM "Invoice" i LEFT JOIN "InvoicePayment" p ON p."invoiceId" = i.id AND p.status = 'PAID'
     WHERE i."tenantId" = ${t} AND i.status = 'PAID'
     GROUP BY i.id HAVING COALESCE(SUM(p.amount), 0) < i.total - 0.01`,
  // paid more than the total is SENT on purpose (statusFromPayments): nothing is owed
  UNPAID_WITH_PAYMENTS: (t: string) => Prisma.sql`
    SELECT i.id FROM "Invoice" i JOIN "InvoicePayment" p ON p."invoiceId" = i.id AND p.status = 'PAID'
     WHERE i."tenantId" = ${t} AND i.status IN ('SENT', 'VIEWED', 'OVERDUE')
     GROUP BY i.id HAVING SUM(p.amount) > 0.01 AND SUM(p.amount) <= i.total + ${OVERPAID_EPSILON}`,
  CREDIT_USE: (t: string) => Prisma.sql`
    SELECT c.id FROM "CreditNote" c LEFT JOIN ${drawn(t, Prisma.sql`"creditNoteId"`)} u ON u.k = c.id
     WHERE c."tenantId" = ${t} AND abs(c."amountUsed" - COALESCE(u.used, 0)) > 0.01`,
  // a reversed advance is emptied without a use: its own mark says so
  ADVANCE_BALANCE: (t: string) => Prisma.sql`
    SELECT a.id FROM "AdvancePayment" a LEFT JOIN ${drawn(t, Prisma.sql`"advancePaymentId"`)} u ON u.k = a.id
     WHERE a."tenantId" = ${t} AND abs(a.balance - (a.amount - COALESCE(u.used, 0))) > 0.01
       AND NOT (a.balance = 0 AND COALESCE(a.reference, '') LIKE ${`%${REVERSED_SUFFIX}`})`,
} as const;

export type NightlyCode =
  | MismatchCode
  | "TOTALS_DIFF"
  | "TAX_DIFF"
  | "PIECES_OUT"
  | "PIECES_OVER"
  | "LINE_STOCK"
  | keyof typeof SQL_QUESTIONS;
/** `order` is there when the finder named it: its status and its invoices' statuses, for the mail. */
export type NightlyFinding = { code: NightlyCode; id: string; order?: OutOfStepOrder };

const orderInclude = (tenantId: string) =>
  ({
    lineItems: { include: { product: { select: { unitsPerBox: true } } } },
    invoices: {
      where: { tenantId, status: { not: InvoiceStatus.VOID } },
      include: { items: true },
    },
    deliveryMutations: { take: 1, select: { id: true } },
    revisions: { where: { source: SYSTEM_MERGE_REVISION }, take: 1, select: { id: true } },
  }) satisfies Prisma.OrderInclude;
type OrderRow = Prisma.OrderGetPayload<{ include: ReturnType<typeof orderInclude> }>;

/**
 * Every live line is billed in full by the order's own invoices, and their totals don't add up to the order's. A typed
 * line (a delivery fee, the returned-check fee) stays on the invoice alone, so it is left out. The amounts are compared
 * before sales tax: an edit of the draft after delivery taxes each line, the order keeps its own rate (TAX_DIFF).
 */
function totalsDiffer(o: OrderRow): NightlyCode[] {
  const live = new Map<string, number>();
  for (const l of o.lineItems) if (l.status !== ItemStatus.CANCELLED) live.set(l.id, Number(l.qty));
  if (o.status === OrderStatus.CANCELLED || live.size === 0 || o.invoices.length === 0) return [];
  let [billed, beforeTax, typed] = [0, 0, false];
  for (const inv of o.invoices) {
    billed += Number(inv.total);
    beforeTax += Number(inv.total) - Number(inv.taxAmount);
    for (const it of inv.items) {
      const hand = !it.orderItemId && !it.productId;
      typed ||= hand;
      beforeTax += hand ? -Number(it.subtotal) : Number(it.categoryTaxAmount); // the levy is in the invoice's tax, not the order's
      if (!it.orderItemId) continue;
      const left = live.get(it.orderItemId);
      if (left === undefined) return []; // bills another order's line too, or a broken link (its own code)
      live.set(it.orderItemId, left - Number(it.qty));
    }
  }
  if ([...live.values()].some((left) => Math.abs(left) > EPS)) return [];
  const off = (a: number, b: number) => Math.abs(a - b) > 0.01 * o.invoices.length + EPS;
  if (off(beforeTax, Number(o.total) - Number(o.tax))) return ["TOTALS_DIFF"];
  return !typed && off(billed, Number(o.total)) ? ["TAX_DIFF"] : [];
}

/**
 * The pieces that left stock for the order are not the pieces its lines say, for some product. After a delivery, more out
 * than the lines say is how a short or refused delivery ends: saving the draft lowers the line, and the goods come back
 * through a return, on its own reference. So that is counted (PIECES_OVER); a voided sale's goods have to be back.
 */
function piecesDiffer(o: OrderRow, moved: ReadonlyMap<string, number>): NightlyCode[] {
  if (o.revisions.length > 0) return []; // it took over another order, whose stock rows stay under that order
  const cancelled = o.status === OrderStatus.CANCELLED;
  const off = new Map(moved); // signed as the rows are: out is negative
  // A box line that kept no pack size of its own is sized by today's pack, which may not be the pack it left with. For
  // its product only "nothing left at all" is certain.
  const packUnsure = new Set<string>();
  for (const l of o.lineItems) {
    if (!l.productId || (!cancelled && l.status === ItemStatus.CANCELLED)) continue;
    const delivered = Number(l.deliveredQty);
    const out = cancelled ? delivered : Math.max(Number(l.qty), delivered);
    const pieces = toPieces(l, out, l.product?.unitsPerBox);
    off.set(l.productId, (off.get(l.productId) ?? 0) + pieces);
    if (out > 0 && needsLivePack(l) && Number(l.product?.unitsPerBox) > 1)
      packUnsure.add(l.productId);
  }
  for (const l of o.lineItems) if (l.compositionMode && l.productId) off.delete(l.productId);
  const visited =
    !cancelled && (isPostDeliveryOrderStatus(o.status) || o.deliveryMutations.length > 0);
  const codes = [...off]
    .filter(([id, d]) => Math.abs(d) > EPS && !(packUnsure.has(id) && (moved.get(id) ?? 0) < 0))
    .map(([, d]) => (d < 0 && visited ? "PIECES_OVER" : "PIECES_OUT"));
  return [...new Set(codes)];
}

/** W-3345: the lines' own pieces don't add up to the stock rows as they stand; `figuresAddUp` then counts both in today's pieces. */
function lineStockDiffers(
  lines: OrderRow["lineItems"],
  moved: ReadonlyMap<string, number>,
): boolean {
  const off = new Map<string, number>();
  for (const l of lines)
    if (l.productId) off.set(l.productId, (off.get(l.productId) ?? 0) + Number(l.outPieces ?? 0));
  return [...off].some(([id, n]) => Math.abs(n + (moved.get(id) ?? 0)) > EPS);
}

/** The totals and the pieces, a page of orders at a time; each page reads its own stock rows by business and reference. */
async function askOrders(db: Db, tenantId: string): Promise<NightlyFinding[]> {
  const found: NightlyFinding[] = [];
  for (let after = ""; ;) {
    const page = await db.order.findMany({
      where: { tenantId, status: { not: OrderStatus.DRAFT }, id: { gt: after } },
      orderBy: { id: "asc" },
      take: OUT_OF_STEP_PAGE,
      include: orderInclude(tenantId),
    });
    if (page.length === 0) return found;
    const rows = await db.stockMovement.groupBy({
      by: ["reference", "productId"],
      where: {
        tenantId,
        type: MovementType.SALE,
        reference: { in: page.map((o) => orderStockReference(o.id)) },
      },
      _sum: { quantity: true },
    });
    const moved = new Map<string | null, Map<string, number>>();
    for (const r of rows) {
      const byProduct = moved.get(r.reference) ?? new Map<string, number>();
      moved.set(r.reference, byProduct.set(r.productId, Number(r._sum.quantity)));
    }
    const sold = page.flatMap((o) =>
      o.lineItems.flatMap((l) => (l.outPieces != null && l.productId) || []),
    );
    const answers = await packIntrosByProduct(db, sold);
    const boxed = (id: string | null) =>
      (answers.get(id ?? "") ?? []).some((a) => a.reading === "box");
    for (const o of page) {
      const reference = orderStockReference(o.id);
      const rowsOf = moved.get(reference) ?? new Map<string, number>();
      const codes = [...totalsDiffer(o), ...piecesDiffer(o, rowsOf)];
      // Left out: a recipe's own goods, and an order that took over another one. Part of its lines' stock rows stand under
      // the other order's number, that order is deleted, and nothing keeps the number, so nobody can add them up.
      const recipes = new Set(o.lineItems.flatMap((l) => (l.compositionMode ? l.productId : [])));
      const lines =
        o.revisions.length > 0 ? [] : o.lineItems.filter((l) => !recipes.has(l.productId));
      // One fault, one alarm: PIECES_OUT already names the order, and the lines are asked again once that is cured.
      const known = codes.includes("PIECES_OUT") ? [] : lines.filter((l) => l.outPieces != null);
      // After a "Boxes" answer the two can agree as stored and still be the old singles on a line that isn't converted.
      if (
        known.some((l) => boxed(l.productId)) ||
        (known.length > 0 && lineStockDiffers(lines, rowsOf))
      )
        if (!(await figuresAddUp(db, reference, lines))) codes.push("LINE_STOCK");
      found.push(...codes.map((code) => ({ code, id: o.id })));
    }
    after = page[page.length - 1].id;
  }
}

/** All findings of one business. A save between two reads looks like a fault, so only what is found twice counts. */
export async function nightlyFindings(db: Db, tenantId: string): Promise<NightlyFinding[]> {
  const questions: Array<() => Promise<NightlyFinding[]>> = [
    async () =>
      (await findAllOutOfStepOrders(db, tenantId, { onlyHigh: false })).flatMap((order) =>
        order.reasons.map((code) => ({ code, id: order.orderId, order })),
      ),
    () => askOrders(db, tenantId),
    ...Object.entries(SQL_QUESTIONS).map(([code, sql]) => async () => {
      const rows = await db.$queryRaw<Array<{ id: string }>>(sql(tenantId));
      return rows.map(({ id }) => ({ code: code as NightlyCode, id }));
    }),
  ];
  const out: NightlyFinding[] = [];
  for (const ask of questions) {
    const first = await ask();
    if (first.length === 0) continue;
    const again = new Set((await ask()).map((f) => `${f.code}|${f.id}`));
    out.push(...first.filter((f) => again.has(`${f.code}|${f.id}`)));
  }
  return out;
}
