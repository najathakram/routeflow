import { ConflictException } from "@nestjs/common";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { assertRevisionCurrent } from "./locked-edit-guards";
import * as rGate from "./order-restriction-gate";
import { latestEditRevisionNumber } from "./order-revisions";
import {
  judgeOrderSale,
  loadOrdersForSaleJudgement,
  type SaleJudgedOrder,
  type SaleJudgement,
} from "./order-sale-judgement";

/**
 * What `OrdersService.changeStatus` judged when it promoted a DRAFT: the product ids the selling-restrictions check
 * saw and the order's latest edit revision at that moment. Both are re-read INSIDE the promotion transaction
 * (`assertJudgementHolds`): a product added, or a line quantity raised (a new revision), after the check was never
 * judged on its author's channel.
 */
export type DraftPromotionJudgement = SaleJudgement;

/**
 * Promoting a DRAFT is when it becomes a real sale, so the license guard and the selling-restrictions choke point run
 * now (drafts are created and edited without them: the "draft escape"). Extracted verbatim from `changeStatus` (size
 * ratchet) and extended (F1 i): each LISTED line is judged at the STRICTER of the promoter's channel and the channel of
 * the line's author (`line-author-channel.ts`), one choke-point call per distinct channel (ONE for a staff-built draft
 * a staff member promotes). Runs before any status write; a refusal throws with nothing written.
 *
 * Row 510: the STAFF group is judged through the warning protocol (`rGate.whole`: the promoter, the acknowledgement,
 * every line of the draft held for coverage, keyed `l:<lineId>`), so a staff member who may override is warned and
 * may sell with a reason; the BUYER_PORTAL group keeps its hard 409.
 */
export async function judgeDraftPromotion(
  deps: {
    prisma: PrismaService;
    authGuard: Pick<AuthorizationGuardService, "assertAuthorizedOrThrow">;
    restrictions: Pick<SellingRestrictionsService, "assertLinesSellable">;
  },
  a: {
    order: SaleJudgedOrder;
    user: JwtPayload;
    tenantId: string;
    /** Row 510: the promoter's acknowledgement of a RESTRICTION_WARNING (the status DTO carries it). */
    ack?: rGate.Ack;
  },
): Promise<DraftPromotionJudgement> {
  const loaded = (await loadOrdersForSaleJudgement(deps.prisma, [a.order])).get(a.order.id)!;
  return judgeOrderSale({ ...deps, tenantId: a.tenantId }, loaded, "PROMOTION", {
    user: a.user,
    ack: a.ack,
  });
}

/** In the promotion transaction: refuses (409, retryable) when the order changed since `judgeDraftPromotion` read it. */
export async function assertJudgementHolds(
  judged: DraftPromotionJudgement | undefined,
  tx: { orderRevision: { aggregate(args: any): Promise<any> } },
  orderId: string,
  activeItems: ReadonlyArray<{ productId: string | null }>,
  expectedRevision?: number, // W-2627: what the Issue page showed
): Promise<void> {
  await assertRevisionCurrent(tx, orderId, expectedRevision);
  if (
    !judged ||
    activeItems.some((li) => li.productId && !judged.productIds.has(li.productId)) ||
    (await latestEditRevisionNumber(tx, orderId)) !== judged.revision
  )
    throw new ConflictException(
      "The order's items changed while it was being promoted — review it and promote again.",
    );
}
