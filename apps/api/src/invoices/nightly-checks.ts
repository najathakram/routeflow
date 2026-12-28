/**
 * W-3300: the questions of the nightly check, one business at a time. Each answers record ids, never a name or an amount,
 * and nothing here writes. The finder judges an order against its invoices; the rest ask about totals, pieces and the stock
 * count. STOCK_DRIFT is `DRIFTED_PRODUCTS_SQL` for one business: nightly-checks.db.spec.ts holds the two to the same ids.
 */
import { InvoiceStatus, ItemStatus, MovementType, OrderStatus, Prisma } from "@prisma/client";
import { toPieces, type MismatchCode } from "@routeflow/pricing";
import { SYSTEM_MERGE_REVISION } from "../orders/order-revisions";
import { needsLivePack, orderStockReference } from "../orders/order-stock";
import type { RfPrismaClient } from "../prisma/prisma.service";
import { isNsfLine } from "./nsf-line";
import {
  findAllOutOfStepOrders,
  OUT_OF_STEP_PAGE,
  type OutOfStepOrder,
} from "./out-of-step-finder";

const EPS = 0.0005; // quantities are Decimal(10,3)

type Db = Pick<RfPrismaClient, "order" | "stockMovement" | "$queryRaw">;

/** The stock count is not the sum of its movements. */
const stockDrift = (tenantId: string) => Prisma.sql`
  SELECT p.id FROM "Product" p LEFT JOIN "StockMovement" m ON m."productId" = p.id
   WHERE p."tenantId" = ${tenantId} GROUP BY p.id HAVING p."currentStock" <> COALESCE(SUM(m.quantity), 0)`;

export type NightlyCode = MismatchCode | "TOTALS_DIFF" | "PIECES_OUT" | "STOCK_DRIFT";
/** `order` is there when the finder named it: its status and its invoices' statuses, for the mail. */
export type NightlyFinding = { code: NightlyCode; id: string; order?: OutOfStepOrder };

const orderInclude = (tenantId: string) =>
  ({
    lineItems: { include: { product: { select: { unitsPerBox: true } } } },
    invoices: {
      where: { tenantId, status: { not: InvoiceStatus.VOID } },
      include: { items: true },
    },
    revisions: { where: { source: SYSTEM_MERGE_REVISION }, take: 1, select: { id: true } },
  }) satisfies Prisma.OrderInclude;
type OrderRow = Prisma.OrderGetPayload<{ include: ReturnType<typeof orderInclude> }>;

/** Every live line is billed in full by the order's own invoices, and their totals don't add up to the order's. */
function totalsDiffer(o: OrderRow): boolean {
  const live = new Map<string, number>();
  for (const l of o.lineItems) if (l.status !== ItemStatus.CANCELLED) live.set(l.id, Number(l.qty));
  if (o.status === OrderStatus.CANCELLED || live.size === 0 || o.invoices.length === 0)
    return false;
  let billed = 0;
  for (const inv of o.invoices) {
    billed += Number(inv.total);
    for (const it of inv.items) {
      if (isNsfLine(it)) billed -= Number(it.subtotal); // the returned-check fee is not the order's
      if (!it.orderItemId) continue;
      const left = live.get(it.orderItemId);
      if (left === undefined) return false; // bills another order's line too, or a broken link (its own code)
      live.set(it.orderItemId, left - Number(it.qty));
    }
  }
  if ([...live.values()].some((left) => Math.abs(left) > EPS)) return false;
  return Math.abs(billed - Number(o.total)) > 0.01 * o.invoices.length + EPS;
}

/** The pieces that left stock for the order are not the pieces its lines say, for some product. */
function piecesDiffer(o: OrderRow, moved: ReadonlyMap<string, number>): boolean {
  if (o.revisions.length > 0) return false; // it took over another order, whose stock rows stay under that order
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
  return [...off].some(
    ([id, d]) => Math.abs(d) > EPS && !(packUnsure.has(id) && (moved.get(id) ?? 0) < 0),
  );
}

/** TOTALS_DIFF and PIECES_OUT, a page of orders at a time; each page reads its own stock rows by business and reference. */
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
    for (const o of page) {
      if (totalsDiffer(o)) found.push({ code: "TOTALS_DIFF", id: o.id });
      if (piecesDiffer(o, moved.get(orderStockReference(o.id)) ?? new Map()))
        found.push({ code: "PIECES_OUT", id: o.id });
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
    async () => {
      const rows = await db.$queryRaw<Array<{ id: string }>>(stockDrift(tenantId));
      return rows.map(({ id }) => ({ code: "STOCK_DRIFT", id }));
    },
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
