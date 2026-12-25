import type { PrismaService } from "../prisma/prisma.service";
import { toCents } from "@routeflow/pricing";
import type { FeeChangeFacts } from "./billing-notification.service";
import { BILLING_EVENTS } from "./plan-catalog.constants";
import type { PlatformPricingService } from "./platform-pricing.service";
import { billingIntervalOf } from "./subscribe-cycle-guard";

/**
 * W-3090: a plan change the back office makes tells a card payer its new price, through the one fee-change mail. Read
 * `priceTold` before the save and `planMoveFee` after it, both inside the business's price lock.
 */
interface Deps {
  prisma: PrismaService;
  pricing: PlatformPricingService;
}

export type PriceTold = NonNullable<Awaited<ReturnType<typeof priceTold>>>;

/** What a business's card pays today, and what it was last told for the coming renewal; null = no card is charged. */
export async function priceTold({ prisma, pricing }: Deps, tenantId: string) {
  const sub = await prisma.tenantSubscription.findUnique({ where: { tenantId } });
  if (!sub?.stripeSubId || sub.externalPayment) return null;
  // Stripe never moves a yearly card on the day of a scheduled move: it keeps today's plan's yearly price
  const day = billingIntervalOf(sub) === "month" ? sub.periodEnd : null;
  const today = await pricing.resolveTenantPricing(tenantId);
  const move = day && (await pricing.scheduledPrice(tenantId, day));
  const heard = move && (await heardOf(prisma, tenantId, day, move.monthly));
  return { sub, day, today, told: heard ? move : today };
}

/** Was the business mailed the waiting move's price? Not when the back office scheduled it before W-3090, or the mail failed. */
async function heardOf(prisma: PrismaService, tenantId: string, day: Date, price: number) {
  const scheduled = await prisma.billingEvent.findMany({
    where: {
      tenantId,
      type: BILLING_EVENTS.PLAN_DOWNGRADE_SCHEDULED,
      payload: { path: ["effectiveAt"], equals: day.toISOString() },
    },
    orderBy: { createdAt: "asc" },
  });
  if (!scheduled.length) return false;
  // its own move is mailed when it makes it, and every change after that too
  if (scheduled.some((e) => !(e.payload as { platformAdmin?: boolean }).platformAdmin)) return true;
  const mail = await prisma.billingNotificationLog.findFirst({
    where: {
      tenantId,
      milestone: "FEE_CHANGED",
      key: { endsWith: `:${toCents(price)}` },
      sentAt: { gte: scheduled[0].createdAt },
    },
  });
  return mail != null;
}

/** The mail a plan save owes the business, or null. `prorated`: Stripe was sent `create_prorations` in this save. */
export async function planMoveFee(
  { pricing }: Deps,
  tenantId: string,
  { sub, day, today, told }: PriceTold,
  prorated: boolean,
): Promise<FeeChangeFacts | null> {
  const interval = billingIntervalOf(sub) === "year" ? "year" : "month";
  const amount = (p: { monthly: number; annual: number }) =>
    interval === "year" ? p.annual : p.monthly;
  const after = await pricing.resolveTenantPricing(tenantId);
  // its own plan saved again sends the card nothing, whatever that plan's list price is now
  const card = after.planKey === today.planKey ? today : after;
  const due = (day && (await pricing.scheduledPrice(tenantId, day))) || card;
  const startsToday = prorated && amount(card) !== amount(today);
  const oldAmount = amount(startsToday ? today : told);
  const newAmount = amount(due);
  if (oldAmount === newAmount) return null;
  return {
    version: sub.updatedAt,
    oldAmount,
    newAmount,
    interval,
    prorated: startsToday,
    onDay: sub.periodEnd,
  };
}
