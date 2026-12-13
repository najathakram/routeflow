import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import type { PrismaService } from "../prisma/prisma.service";
import { restrictionChannelForPrincipal } from "../selling-restrictions/selling-restrictions.core";
import type { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { saleFulfilmentKind } from "../selling-restrictions/sale-fulfilment";
import type { StaffWriteDecision } from "../selling-restrictions/restriction-warning";
import * as rGate from "./order-restriction-gate";
import { channelsToJudge, resolveLineAuthors } from "./line-author-channel";
import { EDIT_REVISIONS } from "./ship-state-markers";

/** The order fields the judgement reads (a superset of what `resolveLineAuthors` and `saleFulfilmentKind` need). */
export interface SaleJudgedOrder {
  id: string;
  customerId: string;
  source?: string | null;
  sourceRecorded?: boolean | null;
  createdAt?: Date | string | null;
  counterSale: boolean | null | undefined; // L8: which state judges (store vs customer)
  fulfillPath: string | null | undefined;
}

/** Everything `judgeOrderSale` reads about one order, loaded by `loadOrdersForSaleJudgement`. */
export interface LoadedOrderForSale {
  order: SaleJudgedOrder;
  items: any[]; // WHOLE_LINE_SELECT + trackedCategoryId + authorChannel, CANCELLED lines excluded
  catByProduct: Map<string, string | null>;
  revisions: Array<{ revisionNumber: number | null; editedByRole: any; snapshot: any }>;
}

/**
 * The read half: three queries for ALL the orders (items, their products' categories, edit revisions), whatever the
 * count. SA ruling (#3418): each line's explicit author marker; never its createdAt. Row 510: the stamp columns.
 */
export async function loadOrdersForSaleJudgement(
  prisma: Pick<PrismaService, "forTenant">,
  orders: SaleJudgedOrder[],
): Promise<Map<string, LoadedOrderForSale>> {
  const ids = orders.map((o) => o.id);
  const db = prisma.forTenant();
  const items: any[] = await db.orderItem.findMany({
    where: { orderId: { in: ids }, status: { not: "CANCELLED" } },
    select: {
      ...rGate.WHOLE_LINE_SELECT,
      orderId: true,
      trackedCategoryId: true,
      authorChannel: true,
    },
  });
  const pids = [...new Set(items.map((li) => li.productId).filter(Boolean) as string[])];
  const products = pids.length
    ? await db.product.findMany({
        where: { id: { in: pids } },
        select: { id: true, trackedCategoryId: true },
      })
    : [];
  const catByProduct = new Map(products.map((p) => [p.id, p.trackedCategoryId]));
  const revisions: any[] =
    (await db.orderRevision.findMany({
      where: { orderId: { in: ids }, ...EDIT_REVISIONS.where },
      orderBy: EDIT_REVISIONS.orderBy,
      select: { orderId: true, revisionNumber: true, editedByRole: true, snapshot: true },
    })) ?? [];
  // One order: every row is its own (spares the grouping key); several: group by orderId.
  const own = <T extends { orderId?: string }>(rows: T[], id: string) =>
    ids.length === 1 ? rows : rows.filter((r) => r.orderId === id);
  return new Map(
    orders.map((order) => [
      order.id,
      {
        order,
        items: own(items, order.id),
        catByProduct,
        revisions: own(revisions, order.id),
      },
    ]),
  );
}

/** What the judgement saw, for `assertJudgementHolds` (promotion re-reads both inside its transaction). */
export interface SaleJudgement {
  productIds: ReadonlySet<string>;
  revision: number;
  /** Row 510: the STAFF-channel lines' warning / override decision. */
  decision?: StaffWriteDecision;
}

/**
 * The license guard plus the selling-restrictions choke point for one loaded order. PROMOTION (the only mode so
 * far): each LISTED line is judged at the STRICTER of the promoter's channel and its author's channel, one choke-point
 * call per distinct channel; the STAFF group goes through the warning protocol (`rGate.whole`: the promoter, the
 * acknowledgement, every line held for coverage, keyed `l:<lineId>`); the BUYER_PORTAL group keeps its hard 409.
 */
export async function judgeOrderSale(
  deps: {
    authGuard: Pick<AuthorizationGuardService, "assertAuthorizedOrThrow">;
    restrictions: Pick<SellingRestrictionsService, "assertLinesSellable">;
    tenantId: string;
  },
  loaded: LoadedOrderForSale,
  mode: "PROMOTION",
  promoter: { user: JwtPayload; ack?: rGate.Ack },
): Promise<SaleJudgement> {
  void mode;
  const { authGuard, restrictions, tenantId } = deps;
  const { order, items, catByProduct, revisions } = loaded;
  const { user } = promoter;
  const pids = items.map((li) => li.productId).filter(Boolean) as string[];
  await authGuard.assertAuthorizedOrThrow({
    customerId: order.customerId,
    lines: items.map((li) => ({
      trackedCategoryId:
        li.trackedCategoryId ?? (li.productId ? (catByProduct.get(li.productId) ?? null) : null),
    })),
    orderId: order.id,
  });
  const authors = resolveLineAuthors(order, revisions, items);
  const channel = restrictionChannelForPrincipal(user); // judged at ENTRY time, like the license guard
  const groups = channelsToJudge([...new Set(pids)], authors, channel);
  const idsOn = (c: string) => groups.find((g) => g.channel === c)?.productIds ?? [];
  const lines = (ids: string[]) => ids.map((productId) => ({ productId }));
  const base = {
    tenantId,
    customerId: order.customerId,
    fulfilmentKind: saleFulfilmentKind(order),
  };
  // BUYER_PORTAL first: the always-applying side refuses before the optional one.
  if (idsOn("BUYER_PORTAL").length)
    await restrictions.assertLinesSellable({
      ...base,
      lines: lines(idsOn("BUYER_PORTAL")),
      channel: "BUYER_PORTAL",
    });
  let decision: StaffWriteDecision | undefined;
  if (idsOn("STAFF").length) {
    const staffIds = new Set(idsOn("STAFF"));
    const whole = rGate.whole({ tenant: tenantId, order, user, lines: items, dto: promoter.ack });
    decision = await restrictions.assertLinesSellable({
      ...whole,
      lines: whole.lines.filter((l) => staffIds.has(l.productId)),
      channel: "STAFF",
    });
  }
  return {
    productIds: new Set(pids),
    revision: Math.max(0, ...revisions.map((r) => r.revisionNumber ?? 0)),
    decision,
  };
}
