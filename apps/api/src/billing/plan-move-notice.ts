import type { TenantSubscription } from "@prisma/client";
import { fromCents, toCents } from "@routeflow/pricing";
import type { PrismaService } from "../prisma/prisma.service";
import type { PlanChangeCtx } from "./addon-inclusion";
import type { FeeChangeFacts } from "./billing-notification.service";
import { discountsOn } from "./coupon-unbilled";
import { BILLING_EVENTS } from "./plan-catalog.constants";
import { PUSHED_PRICE_META } from "./plan-change-stripe";
import type { PlatformPricingService } from "./platform-pricing.service";
import type { PricePushResult, ProposedOverride } from "./price-override";
import { CHECKOUT_ADDON_EXPAND, stripeAddonItemIds } from "./stripe-addon-items";
import { isLiveStripeSubscriptionStatus, stripeBaseItem } from "./stripe-period";
import type { StripeService } from "./stripe.service";
import { billingIntervalOf } from "./subscribe-cycle-guard";

/** W-3090: what a card pays for the plan: now, and from the next renewal on. null = Stripe could not be read. */
export type PriceStatement = {
  now: number | null;
  due: number | null;
};

type Sub = Pick<
  TenantSubscription,
  "tenantId" | "updatedAt" | "periodStart" | "periodEnd" | "cycle" | "billingInterval"
>;

const isYearly = (sub: Sub) => billingIntervalOf(sub) === "year";

/**
 * The one statement, before and after a save. `kept`: the card's price while nothing waits. Stripe never moves a yearly
 * card on the day of a scheduled move.
 */
async function priceStatement(
  pricing: PlatformPricingService,
  sub: Sub,
  now: number | null,
  kept: number | null,
  proposed?: ProposedOverride,
): Promise<PriceStatement> {
  const move =
    sub.periodEnd && !isYearly(sub)
      ? await pricing.scheduledPrice(sub.tenantId, sub.periodEnd, proposed)
      : null;
  return { now, due: move ? move.monthly : kept };
}

/** Stripe's answer, read BEFORE the price lock (up to 3 s). Throws when it does not come. */
export async function readCard(
  prisma: PrismaService,
  stripe: Pick<StripeService, "retrieveSubscriptionWithDiscounts">,
  tenantId: string,
) {
  const sub = await prisma.tenantSubscription.findUnique({ where: { tenantId } });
  if (!sub?.stripeSubId || sub.externalPayment) return { sub, live: null };
  const options = { expand: CHECKOUT_ADDON_EXPAND, timeoutMs: 3_000 };
  return { sub, live: await stripe.retrieveSubscriptionWithDiscounts(sub.stripeSubId, options) };
}

export type CardPrice = NonNullable<Awaited<ReturnType<typeof priceBefore>>>;

/** Under the price lock, before the save. null = no card is charged. `read` counts only while the row is as it was. */
export async function priceBefore(
  prisma: PrismaService,
  pricing: PlatformPricingService,
  tenantId: string,
  read: Awaited<ReturnType<typeof readCard>> | null,
) {
  const sub = await prisma.tenantSubscription.findUnique({ where: { tenantId } });
  if (!sub?.stripeSubId || sub.externalPayment) return null;
  const same = read?.sub?.stripeSubId === sub.stripeSubId && +read.sub.updatedAt === +sub.updatedAt;
  const live: any = same ? read.live : null;
  if (live && !isLiveStripeSubscriptionStatus(live.status)) return null;

  const addons = await stripeAddonItemIds(prisma, tenantId, live);
  const item = live && stripeBaseItem(live, addons);
  const readable =
    item && !addons.has(item.id) && item.price?.recurring?.interval === billingIntervalOf(sub);
  const cents: number | null = readable ? item.price.unit_amount : null;
  const paid = cents == null ? null : fromCents(cents);
  // up to 48 h before the renewal the waiting move's price is put on the card; it is taken off when the plan stays
  const at = isYearly(sub) ? null : sub.downgradeEffectiveAt;
  const move = at && cents != null ? await pricing.scheduledPrice(tenantId, at) : null;
  const pushed =
    !!move &&
    (cents === toCents(move.monthly) ||
      live.metadata?.[PUSHED_PRICE_META] === `${sub.planKey}:${cents}`);
  const kept = pushed ? (await pricing.resolveTenantPricing(tenantId)).monthly : paid;
  const now = pushed && at! > new Date() ? kept : paid;
  return {
    sub,
    kept,
    charged: !!live,
    coupons: discountsOn(live, sub.periodEnd ?? new Date()),
    before: await priceStatement(pricing, sub, now, kept),
  };
}

/** After the save. `moved`: what Stripe did with a move at once; it finds an ended card too (null = no card is charged). */
export async function priceAfter(
  pricing: PlatformPricingService,
  { sub, before, kept }: CardPrice,
  moved?: PlanChangeCtx,
): Promise<PriceStatement | null> {
  if (!moved) return priceStatement(pricing, sub, before.now, kept);
  if (!moved.pushed && !moved.live) return null;
  const plan = await pricing.resolveTenantPricing(sub.tenantId);
  const price = isYearly(sub) ? plan.annual : plan.monthly;
  return priceStatement(pricing, sub, partMonthOf(moved) ?? before.now, price);
}

/** The plan's price Stripe was sent a part-month amount for (not only an add-on's), if it was. */
export const partMonthOf = ({ proration, priceCents }: PlanChangeCtx) =>
  proration === "create_prorations" && priceCents != null ? fromCents(priceCents) : undefined;

/** The Pricing card's save: the statement before and after it, from the push. null = the card was not sent the price. */
export async function priceSave(
  pricing: PlatformPricingService,
  sub: Sub & { downgradeEffectiveAt: Date | null },
  { synced, oldAmount: was, newAmount: is, proration }: PricePushResult,
  proposed: ProposedOverride,
) {
  if (!synced || was == null || is == null) return null;
  const before = await priceStatement(pricing, sub, was, was);
  // between the renewal and the nightly job this month was paid at the waiting move's price
  if (sub.downgradeEffectiveAt && sub.downgradeEffectiveAt <= new Date()) before.now = before.due;
  const partMonth = proration === "create_prorations" && was !== is ? is : undefined;
  const after = await priceStatement(pricing, sub, partMonth ?? before.now, is, proposed);
  // the card no longer shows what this month was paid at, or the coming price is another one: kept on the record
  const changed = before.now !== is || before.due !== after.due;
  return { before, after, partMonth, changed };
}

interface Payload {
  fromPlan?: string | null;
  toPlan?: string | null;
  platformAdmin?: boolean;
  scheduled?: boolean;
  source?: string;
  toStatus?: string;
  /** Its own scheduled move: the price it was shown. */
  monthly?: number | null;
  /** A back office save: the statement before it (null = no card). Missing on rows older than W-3090. */
  before?: PriceStatement | null;
  /** The price Stripe prorated to in that save. */
  partMonth?: number;
}

/**
 * The price mail the record still owes once a save is written; null = none, "failed" = one is owed and its figure could
 * not be read. The business was last told by a price mail or by its own move; the back office saves since then each carry
 * the statement before them, so the oldest one holds what was true when it was told nothing.
 */
export async function owedPriceMail(
  prisma: PrismaService,
  sub: Sub,
  after: PriceStatement,
  card: { charged: boolean; coupons?: number },
): Promise<FeeChangeFacts | "failed" | null> {
  const { tenantId } = sub;
  const { PLAN_DOWNGRADE_SCHEDULED, PLAN_CHANGED, PRICE_CHANGED, SUBSCRIPTION_RESUMED } =
    BILLING_EVENTS;
  const rows = await prisma.billingEvent.findMany({
    where: {
      tenantId,
      type: { in: [PLAN_DOWNGRADE_SCHEDULED, PLAN_CHANGED, PRICE_CHANGED, SUBSCRIPTION_RESUMED] },
    },
    orderBy: { createdAt: "desc" },
  });
  const events = rows.map((e) => ({ ...e, p: e.payload as Payload }));
  const inPeriod = (at: Date) => at >= (sub.periodStart ?? new Date(0));

  const own = events.find(
    ({ type, p }) =>
      !p.platformAdmin &&
      (type === PLAN_CHANGED
        ? !!p.toPlan && !p.scheduled
        : type === PLAN_DOWNGRADE_SCHEDULED || (!p.source && !p.toStatus)),
  );
  const mail = await prisma.billingNotificationLog.findFirst({
    where: {
      tenantId,
      milestone: "FEE_CHANGED",
      ...(own ? { sentAt: { gt: own.createdAt } } : {}),
    },
    orderBy: { sentAt: "desc" },
  });
  const toldAt = mail?.sentAt ?? own?.createdAt;
  const saves = events.filter(
    ({ type, p, createdAt }) =>
      p.platformAdmin &&
      type !== SUBSCRIPTION_RESUMED &&
      (!toldAt || createdAt > toldAt) &&
      (p.before === undefined
        ? !!p.fromPlan && p.fromPlan !== p.toPlan && inPeriod(createdAt)
        : p.before),
  );
  const first = saves.at(-1);

  // null = no price was named, or the row is older than W-3090 and does not say which
  let told: number | null = null;
  if (mail) {
    const cents = mail.key.split("|")[2];
    told = cents ? fromCents(Number(cents)) : null;
  } else if (own?.type === PLAN_DOWNGRADE_SCHEDULED && !isYearly(sub)) told = own.p.monthly ?? null;
  const saidAt = told == null ? first?.createdAt : toldAt;
  const due = told ?? (first ? (first.p.before?.due ?? null) : after.due);

  const recent = saves.filter((e) => inPeriod(e.createdAt));
  const partMonth = recent.find((e) => e.p.partMonth != null)?.p.partMonth;
  // a price saved for the next cycle is on the card at once: this period was paid at the price before its first save,
  // and when that one could not read it, today's price is left out
  const paid = recent.filter((e) => e.p.before).at(-1)?.p.before;
  const now = partMonth ?? (paid ? paid.now : after.now);
  // unknown, or the day it was told for has come and the card pays something else
  const whole = due == null ? !!first : !!saidAt && !inPeriod(saidAt) && now != null && now !== due;
  if (after.due == null) return first ? "failed" : null;
  if (partMonth == null && !whole && (due == null || due === after.due)) return null;
  return {
    version: first?.createdAt ?? sub.updatedAt,
    now: partMonth != null || whole ? now : null,
    due: after.due,
    interval: isYearly(sub) ? "year" : "month",
    partMonth: partMonth != null,
    onDay: sub.periodEnd,
    ...card,
  };
}
