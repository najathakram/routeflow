import type { Prisma } from "@prisma/client";
import { GENERIC_PIECE, roundMoney } from "@routeflow/pricing";
import { ORDER_HAS_NO_LIVE_DELIVERED_LINE } from "../orders/delivered-line-lock";
import { BUYER_EDIT_CLOSED_STATUSES } from "../orders/edit-window";
import { FAMILY_PRICE_COLUMNS, PRICE_SELECT } from "./family-price";
import { priceDiff } from "./price-audit";

/**
 * W-3422: a first box size of `to`. `seen` = the person said the prices they saw are for one piece: every price that is
 * set becomes the box's, into the caller's `data`. Never refuses: where that would bill somebody wrong the prices stay.
 * Says what holds now. Runs under the row lock `applyPackIntroduction` took.
 */
export async function priceAtFirstSize(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; productId: string; to: number; seen?: object; familyOn: boolean },
  data: Record<string, unknown>,
): Promise<string> {
  const { tenantId, productId, to, seen } = input;
  const select = { ...PRICE_SELECT, unit: true, category: true };
  const now = await tx.product.findUniqueOrThrow({ where: { id: productId }, select });
  const list = Number(now.pricePerUnit);
  if (!seen)
    return list > 0 && (!now.unit || GENERIC_PIECE.test(now.unit.trim()))
      ? `$${list.toFixed(2)} is now the price of a box of ${to}.`
      : "";
  if (priceDiff(seen, now)) return "The price stays: it was changed in the meantime.";

  const ownUnit = { productId, OR: [{ unitLabel: null }, { unitLabel: now.unit }] };
  const standing = await tx.orderTemplate.findFirst({
    where: { tenantId, isActive: true, items: { some: ownUnit } },
  });
  if (standing)
    return `The price stays: the standing order "${standing.name}" would bill each piece as a box.`;

  // The customer's own edit prices the line anew from the product, and a line without a size counts pieces.
  const noSize = { productId, unitsPerBox: null, status: { not: "CANCELLED" as const } };
  const open = await tx.order.findFirst({
    where: {
      tenantId,
      status: { notIn: [...BUYER_EDIT_CLOSED_STATUSES, "CANCELLED"] },
      AND: [ORDER_HAS_NO_LIVE_DELIVERED_LINE, { lineItems: { some: noSize } }],
    },
  });
  if (open)
    return `The price stays: the customer can still change order ${open.orderNumber}, which has no box size.`;

  const either = [{ productId }, { familyProductId: productId }];
  const shared = { tenantId, product: { familyPriceOverride: false }, OR: either };
  if (input.familyOn && (await tx.recipe.count({ where: shared })))
    return "The price stays: a set and its family share it.";

  const set = FAMILY_PRICE_COLUMNS.filter((c) => Number(now[c]) > 0);
  const boxed = set.map((c) => roundMoney(Number(now[c]) * to));
  if (Math.max(...boxed) >= 1e8) return "The price stays: a box would cost too much to store.";
  set.forEach((c, i) => (data[c] = boxed[i]));

  const mine = { tenantId, productId };
  const own = await tx.customerUnitPrice.groupBy({ by: ["customerId"], where: mine });
  const scopes = [
    { scope: "ALL" as const },
    { scope: "CATEGORY" as const, category: now.category },
    { products: { some: { productId } } },
  ];
  const fixed = await tx.promotion.findFirst({
    where: { tenantId, type: "FIXED", isActive: true, endsAt: { gte: new Date() }, OR: scopes },
  });
  const check = own.length
    ? ` Customers with a price of their own: ${own.length}. Check them.`
    : "";
  const off = fixed ? ` The discount "${fixed.name}" now comes off a box.` : "";
  return `A box of ${to} now costs $${roundMoney(list * to).toFixed(2)}.${check}${off}`;
}
