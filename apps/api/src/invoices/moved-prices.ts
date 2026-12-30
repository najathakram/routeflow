import { Logger } from "@nestjs/common"; // discount-source: exempt (compares one line with its own figures; reads no mode)
import {
  computeLineSubtotal,
  heldLevelState,
  recomputeCategoryTax,
  regulatedUnitBasis,
  roundMoney,
} from "@routeflow/pricing";
import type { MovedPrice } from "@routeflow/types";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
import { mayEditPrice } from "../auth/permissions/price-edit-answer";
import { packBaseline } from "../orders/staff-override";
import { loadUnitLadders } from "../orders/unit-line-build";
import { norm } from "../orders/unit-label-norm";
import type { PrismaService } from "../prisma/prisma.service";
import { creditedLineIdsOf } from "./invoice-edit-policy";
import { ladderProduct, loadTierBaseline, unitPrices } from "./invoice-line-override";
import { CUSTOMER_MOVE_ACTION, readMoveMeta } from "./invoice-moved-from";

/** W-3621: a customer move writes its lines' prices down, and the invoice read sends them back beside this customer's own. */
const log = new Logger("moved-prices");
const movedLine = (i: any) => ({
  id: i.id as string,
  orderItemId: (i.orderItemId ?? null) as string | null,
  productId: i.productId,
  unitLabel: i.unitLabel,
  unitsPerBox: i.unitsPerBox,
  unitPrice: Number(i.unitPrice),
  reason: (i.overrideReason ?? null) as string | null,
  priceType: i.priceType,
  originalPrice: i.originalPrice == null ? null : Number(i.originalPrice),
});
type MovedLine = ReturnType<typeof movedLine>;

/** ONE text: an audit row takes 2,000 values at most, and an invoice may have more lines than that. */
export const movedLines = (items: readonly any[]) => JSON.stringify(items.map(movedLine));

const packOf = (l: { unitsPerBox?: unknown }) => Math.max(1, Number(l.unitsPerBox ?? 1));

/** A line as the move wrote it down: by its id, else by an order line that is on one line only, then and now. Null: can't tell. */
function recordOf(move: { meta: any }, items: readonly any[]) {
  const text = move.meta.extra?.lines;
  const rows: MovedLine[] = JSON.parse(text ?? "[]");
  const byId = new Map(rows.map((r) => [r.id, r]));
  return (l: any): MovedLine | null | undefined => {
    const beside = (all: readonly any[]) => all.filter((x) => x.orderItemId === l.orderItemId);
    const alone = () => l.orderItemId && beside(items).length === 1 && beside(rows).length === 1;
    const r = byId.get(l.id) ?? (alone() ? beside(rows)[0] : undefined);
    if (!text || (!r && rows.some((x) => x.productId === l.productId))) return null;
    return r?.productId === l.productId &&
      norm(r.unitLabel ?? "") === norm(l.unitLabel ?? "") &&
      packOf(r) === packOf(l)
      ? r
      : undefined;
  };
}

/** This customer's price of each line, by the functions that judge the save; null: none, or the unit or box size changed. */
async function customerPrices(
  prisma: PrismaService,
  entitlements: Parameters<typeof loadTierBaseline>[2],
  customerId: string,
  lines: readonly any[],
): Promise<Map<string, number | null>> {
  const db = prisma.forTenant();
  const ids = [...new Set(lines.map((l) => l.productId as string))];
  const products = await db.product.findMany({ where: { id: { in: ids } } });
  const ladders = await loadUnitLadders(db, ids);
  const baseline = await loadTierBaseline(prisma, { customerId, items: lines }, entitlements);
  const ctx = { ...baseline, ladders };
  const byId = new Map(products.map((p) => [p.id, p]));
  const priceOf = (l: any): number | null => {
    const product = byId.get(l.productId);
    if (!product || (!l.unitLabel && packOf(l) !== packOf(product))) return null;
    const tier = ctx.tierOf(product.id);
    if (!l.unitLabel)
      return packBaseline(product, tier, ctx.layerOf?.(product, null)).baselinePrice;
    const live = heldLevelState(l, ladderProduct(product), ladders.get(product.id) ?? []);
    return live === "live" ? unitPrices(ctx, product, l.unitLabel, tier).tierPrice : null;
  };
  return new Map(lines.map((l) => [l.id, roundMoney(priceOf(l) ?? 0) || null]));
}

const amountAt = (l: any, unitPrice: number) =>
  computeLineSubtotal({ ...l, qty: Number(l.qty), freeUnits: 0, unitPrice });

/** An issued invoice can't go to 0.00 either, by any of the lower prices together: those are only named. */
function aboveZero(inv: any, rows: MovedPrice[]): MovedPrice[] {
  const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
  const now =
    sum(inv.items.map((l: any) => Number(l.subtotal))) +
    Number(inv.shippingFee ?? 0) -
    Number(inv.discount ?? 0);
  const losses = rows.map((m) => {
    if (m.price === undefined || m.left) return 0;
    const l = inv.items.find((i: any) => i.id === m.id);
    return Math.min(0, amountAt(l, m.price) - Number(l.discount ?? 0) - Number(l.subtotal));
  });
  if (roundMoney(now + sum(losses)) > 0) return rows;
  return rows.map((m, i) => (losses[i] < 0 ? { ...m, left: true } : m));
}

/** Can a new price on this line be put back to exactly the amount it has now? */
function putsBack(l: any, orderId: string | null, price: number): boolean {
  const figures = { ...l, qty: Number(l.qty), freeUnits: 0 };
  const discount = Number(l.discount ?? 0);
  const at = (unitPrice: number) => amountAt(l, unitPrice);
  const subtotal = Number(l.subtotal);
  const tax = recomputeCategoryTax({
    trackedCategoryId: l.trackedCategoryId,
    categoryTaxType: l.categoryTaxType,
    categoryTaxRate: l.categoryTaxRate,
    categoryPriceIncludesTax: l.categoryPriceIncludesTax,
    storedAmount: l.categoryTaxAmount,
    unitBasisQty: regulatedUnitBasis(figures, l.unitsPerBox).unitBasisQty,
    lineSubtotal: subtotal,
  });
  return (
    !l.promoFreeUnits &&
    l.priceType !== "PROMO" &&
    Number(l.unitPrice) > 0 &&
    !(discount && orderId) &&
    at(price) >= discount &&
    roundMoney(at(Number(l.unitPrice)) - discount) === subtotal &&
    (tax.reason === "snapshot" || tax.reason === "none") &&
    tax.amount === Number(l.categoryTaxAmount ?? 0)
  );
}

/** Staff only. Undefined on an invoice that never moved, on a VOID one, and when its moves can't be read: it still opens. */
export const movedPricesOf = (...args: Parameters<typeof readMovedPrices>) =>
  readMovedPrices(...args).catch((e) => {
    log.warn(`invoice ${args[2].id}: moved prices not read: ${(e as Error)?.message}`);
    return undefined;
  });

async function readMovedPrices(
  prisma: PrismaService,
  entitlements: Parameters<typeof loadTierBaseline>[2],
  inv: any,
  user: PermissionPrincipal,
): Promise<MovedPrice[] | undefined> {
  if (inv.status === "VOID") return undefined;
  const db = prisma.forTenant();
  const moves = await db.auditLog.findMany({
    where: {
      tenantId: inv.tenantId,
      entityType: "invoice",
      entityId: inv.id,
      action: CUSTOMER_MOVE_ACTION,
    },
    orderBy: { createdAt: "desc" },
    select: { meta: true },
  });
  if (!moves.length) return undefined;
  const lines = inv.items.filter((l: any) => l.productId);
  const records = moves.map((m) => recordOf(m, inv.items));
  // a price that left this customer as it came was somebody else's
  const theirs = (l: any) =>
    moves
      .map((m, i) => {
        const [record, came] = [records[i](l), records[i + 1]?.(l)];
        const changed = came !== null && came?.unitPrice !== record?.unitPrice;
        return changed && readMoveMeta(m.meta)?.fromId === inv.customerId ? record : null;
      })
      .find(Boolean);
  const credited = new Set(await creditedLineIdsOf(db, inv));
  const prices = await customerPrices(prisma, entitlements, inv.customerId, lines).catch((e) => {
    log.warn(`invoice ${inv.id}: customer prices not read: ${(e as Error)?.message}`);
    return null; // Undo needs only what the move wrote down
  });
  const typesPrices = await operatorDeniedGroups(prisma, user, "EDIT_LINE_PRICE").then(
    (denied) => mayEditPrice(user.role, denied),
    () => false,
  );
  const zero = inv.status !== "DRAFT" && !Number(inv.total); // an issued invoice can't go back to 0.00
  const rows = lines.map((l: any): MovedPrice => {
    const now = Number(l.unitPrice);
    const was = records[0](l);
    const then = theirs(l);
    const own = prices?.get(l.id);
    const back = !!then && then.unitPrice !== now;
    const price = then ? (back ? then.unitPrice : undefined) : (own ?? undefined);
    // without the price right the save takes this customer's own price and refuses any other
    const refused = !typesPrices && (price !== own || now === (own ?? now));
    const left =
      own === null ||
      zero ||
      refused ||
      credited.has(l.id) ||
      !putsBack(l, inv.orderId, price ?? now);
    return {
      id: l.id,
      ...(was && { was: was.unitPrice, reason: was.reason }),
      ...(price !== undefined ? { price } : left && then && { price: now }),
      ...(back && { back }),
      ...(!prices && !then && { unread: true as const }),
      ...(left && { left }),
    };
  });
  return inv.status === "DRAFT" ? rows : aboveZero(inv, rows);
}
