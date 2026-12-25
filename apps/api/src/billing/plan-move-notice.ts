import type { PrismaService } from "../prisma/prisma.service";
import { fromCents, toCents } from "@routeflow/pricing";
import type { FeeChangeFacts } from "./billing-notification.service";
import { discountsOn } from "./coupon-unbilled";
import { BILLING_EVENTS } from "./plan-catalog.constants";
import { PUSHED_PRICE_META } from "./plan-change-stripe";
import type { PlatformPricingService } from "./platform-pricing.service";
import { stripeAddonItemIds } from "./stripe-addon-items";
import { isLiveStripeSubscriptionStatus, stripeBaseItem } from "./stripe-period";
import type { StripeService } from "./stripe.service";
import { billingIntervalOf } from "./subscribe-cycle-guard";

/**
 * W-3090: a plan change the back office makes tells a card payer its new price, through the one fee-change mail. Read
 * `priceTold` before the save and `planMoveFee` after it, both inside the business's price lock.
 */
interface Deps {
  prisma: PrismaService;
  pricing: PlatformPricingService;
  stripe: Pick<StripeService, "retrieveSubscriptionWithDiscounts">;
}

type Sub = NonNullable<Awaited<ReturnType<PrismaService["tenantSubscription"]["findUnique"]>>>;

interface MovePayload {
  fromPlan?: string | null;
  toPlan?: string | null;
  effectiveAt?: string;
  platformAdmin?: boolean;
  /** The price the business was shown when it scheduled the move itself. */
  monthly?: number | null;
  /** Only on a back office move the card was sent: did it get a part-month difference? */
  partMonth?: boolean;
  source?: string;
  toStatus?: string;
}

export type PriceTold = NonNullable<Awaited<ReturnType<typeof priceTold>>>;

const DAY_MS = 86_400_000;
const amountOf = (yearly: boolean, p: { monthly: number; annual: number }) =>
  yearly ? p.annual : p.monthly;

/** What a business's card pays, and what the business was last told for the coming renewal; null = no card is charged. */
export async function priceTold({ prisma, pricing, stripe }: Deps, tenantId: string) {
  const sub = await prisma.tenantSubscription.findUnique({ where: { tenantId } });
  if (!sub?.stripeSubId || sub.externalPayment) return null;
  // One read, capped at 10 s. Unread, the mail leaves out what only Stripe knows.
  let live: any = null;
  try {
    live = await stripe.retrieveSubscriptionWithDiscounts(sub.stripeSubId);
  } catch {
    // the save goes on, and so does the mail
  }
  if (live && !isLiveStripeSubscriptionStatus(live.status)) return null;

  const yearly = billingIntervalOf(sub) === "year";
  const today = await pricing.resolveTenantPricing(tenantId);
  const listed = amountOf(yearly, today);
  const price =
    live && stripeBaseItem(live, await stripeAddonItemIds(prisma, tenantId, live))?.price;
  const cents: number | null =
    price?.recurring?.interval === (yearly ? "year" : "month") ? price.unit_amount : null;

  // Stripe never moves a yearly card on the day of a scheduled move: it keeps its yearly price
  const movesAt = yearly ? null : sub.downgradeEffectiveAt;
  const move = movesAt && (await pricing.scheduledPrice(tenantId, movesAt));
  // the waiting move's price is put on the card up to 48 h before the renewal
  const pushed =
    !!move &&
    cents != null &&
    (cents === toCents(move.monthly) ||
      live.metadata?.[PUSHED_PRICE_META] === `${sub.planKey}:${cents}`);
  const billed = cents == null ? null : fromCents(cents);
  return {
    sub,
    yearly,
    planKey: today.planKey,
    /** What the card pays when the plan stays: a price pushed for the move is taken off again. */
    kept: pushed ? listed : (billed ?? listed),
    /** What the card pays now; null = Stripe could not be read. */
    paid: pushed && movesAt! > new Date() ? listed : billed,
    coupons: discountsOn(live, sub.periodEnd ?? new Date()),
    ...(await lastTold(prisma, sub, yearly, move)),
  };
}

/**
 * From the record, not from today's figures. `told`: the newest price mail since the coming renewal was first changed, or
 * since the business scheduled the move itself (then its own page and mail said that move's price). `unsent`: the back
 * office moved the plan at once, the card was sent the new price, and no price mail went out since.
 */
async function lastTold(
  prisma: PrismaService,
  sub: Sub,
  yearly: boolean,
  move: { planKey: string; monthly: number } | null,
) {
  const { tenantId } = sub;
  const rows = await prisma.billingEvent.findMany({
    where: {
      tenantId,
      type: {
        in: [
          BILLING_EVENTS.PLAN_DOWNGRADE_SCHEDULED,
          BILLING_EVENTS.PLAN_CHANGED,
          BILLING_EVENTS.SUBSCRIPTION_RESUMED,
        ],
      },
    },
    orderBy: { createdAt: "desc" },
  });
  const events = rows.map((e) => ({ ...e, p: e.payload as MovePayload }));
  // the business moved or kept its plan itself, or the nightly job moved it: what was said before that is over
  const over = events.findIndex(({ type, p }) =>
    type === BILLING_EVENTS.PLAN_CHANGED
      ? !p.platformAdmin && !!p.toPlan && p.fromPlan !== p.toPlan
      : type === BILLING_EVENTS.SUBSCRIPTION_RESUMED && !p.source && !p.toStatus,
  );
  // from this period on: between the renewal and the nightly job the move of that day still waits
  const since = (sub.periodStart?.getTime() ?? 0) - DAY_MS;
  const moves = events
    .slice(0, over < 0 ? undefined : over)
    .filter(({ type, p, createdAt }) =>
      type === BILLING_EVENTS.PLAN_DOWNGRADE_SCHEDULED
        ? !yearly && Date.parse(p.effectiveAt ?? "") >= since
        : p.partMonth != null && createdAt.getTime() >= since,
    );
  const ownAt = moves.findIndex(({ p }) => !p.platformAdmin);
  const own = ownAt < 0 ? undefined : moves[ownAt];
  const start = own ?? moves.at(-1);
  if (!start) return { told: null, unsent: null };
  const mail = await prisma.billingNotificationLog.findFirst({
    where: { tenantId, milestone: "FEE_CHANGED", sentAt: { gte: start.createdAt } },
    orderBy: { sentAt: "desc" },
  });
  const atOnce = moves
    .slice(0, own && ownAt)
    .find(({ type }) => type === BILLING_EVENTS.PLAN_CHANGED);
  const unsent = atOnce && !(mail && mail.sentAt >= atOnce.createdAt) ? atOnce.p : null;
  if (mail) return { told: fromCents(Number(mail.key.split(":").at(-1))), unsent };
  // a move it scheduled before its price was kept on the event: that plan's price, if that plan still waits
  const waits = own && own.p.toPlan === move?.planKey ? move?.monthly : null;
  return { told: own?.p.monthly ?? waits ?? null, unsent };
}

/** The mail a plan save owes the business, or null. `prorated`: Stripe was sent `create_prorations` in this save. */
export async function planMoveFee(
  { pricing }: Pick<Deps, "pricing">,
  tenantId: string,
  { sub, yearly, planKey, kept, paid, coupons, told, unsent }: PriceTold,
  prorated: boolean,
): Promise<FeeChangeFacts | null> {
  const facts = (oldAmount: number | null, newAmount: number, today: boolean): FeeChangeFacts => ({
    version: sub.updatedAt,
    oldAmount: oldAmount === newAmount ? null : oldAmount,
    newAmount,
    interval: yearly ? "year" : "month",
    prorated: today,
    onDay: sub.periodEnd,
    coupons,
  });
  const after = await pricing.resolveTenantPricing(tenantId);
  const same = after.planKey === planKey;
  // its own plan saved again sends the card nothing, whatever that plan's list price is now
  const card = same ? kept : amountOf(yearly, after);
  if (!same && prorated && card !== (paid ?? kept)) return facts(paid, card, true);
  const move = !yearly && sub.periodEnd && (await pricing.scheduledPrice(tenantId, sub.periodEnd));
  if (unsent && same && !move) return facts(null, card, unsent.partMonth === true);
  const due = move ? move.monthly : card;
  const from = told ?? paid;
  return !unsent && (from ?? kept) === due ? null : facts(from, due, false);
}
