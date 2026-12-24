import { Injectable, Logger } from "@nestjs/common";
import { CronExpression } from "@nestjs/schedule";
import { LeaderCron } from "../common/cron-lock";
import { PrismaService } from "../prisma/prisma.service";
import { BillingNotificationService } from "./billing-notification.service";
import { dunningZone } from "./dunning-zone";
import { SubscriptionBillingExtras } from "./subscription-billing-extras";
import { isFirstCharge } from "./trial-first-charge";

const DAY_MS = 86_400_000;

/**
 * W-2917 P3: tells a business's admins when a card added today is charged: at once, then 7 days and 1 day before. The
 * hourly pass is the backstop for a mail that could not go out; every mail is claimed once (`sendIfClaimed`).
 */
@Injectable()
export class FirstChargeNoticeService {
  private readonly logger = new Logger(FirstChargeNoticeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: BillingNotificationService,
    private readonly extras: SubscriptionBillingExtras,
  ) {}

  @LeaderCron(CronExpression.EVERY_HOUR, "billing.firstChargeNotice")
  async sweep(): Promise<void> {
    return this.prisma.forSystem("billing: first charge notices across businesses", async () => {
      const rows = await this.prisma.tenantSubscription.findMany({
        where: { stripeSubId: { not: null }, nextChargeAt: { gt: new Date() } },
        select: { tenantId: true },
      });
      for (const { tenantId } of rows) await this.notify(tenantId);
    });
  }

  /** The one mail that is due for this business now, if any. Never throws: the next pass tries again. */
  async notify(tenantId: string): Promise<void> {
    try {
      const now = Date.now();
      const sub = await this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        include: { tenant: { select: { status: true, deletedAt: true, trialEndsAt: true } } },
      });
      const chargeAt = sub?.nextChargeAt;
      if (!sub?.stripeSubId || !chargeAt || chargeAt.getTime() <= now || sub.cancelAtPeriodEnd)
        return;
      // TRIAL = a bank debit still clearing; paused = Stripe voids the charge. Read-only or suspended is still charged.
      if (sub.tenant.status === "TRIAL" || sub.tenant.deletedAt || sub.pausedAt) return;
      const saved = await this.prisma.billingNotificationLog.findUnique({
        where: {
          tenantId_milestone_key: {
            tenantId,
            milestone: "CARD_CHARGE_SAVED",
            key: sub.stripeSubId,
          },
        },
        select: { sentAt: true },
      });
      const daysLeft = (from: number) => (chargeAt.getTime() - from) / DAY_MS;
      const left = daysLeft(now);
      const stage = !saved
        ? "SAVED"
        : left <= 1
          ? "1D"
          : // a card added with fewer than 7 days left was told the date days ago: only the last mail follows
            left > 6 && left <= 7 && daysLeft(saved.sentAt.getTime()) > 7
            ? "7D"
            : null;
      if (!stage) return;
      this.extras.forgetNextCharge(tenantId);
      const { nextCharge, paymentMethodSummary } = await this.extras.read(tenantId, sub);
      if (!nextCharge) return; // no amount to name yet: the next pass reads Stripe again
      const zone = await dunningZone(this.prisma, tenantId);
      await this.notifications.notifyFirstCharge(tenantId, zone, {
        stage,
        stripeSubId: sub.stripeSubId,
        chargeAt,
        amount: nextCharge.amount,
        last4: paymentMethodSummary?.last4 ?? null,
        first: isFirstCharge(chargeAt, sub.tenant.trialEndsAt, zone),
        status: sub.tenant.status,
      });
    } catch (e) {
      this.logger.error(`first charge notice failed for ${tenantId}`, e as Error);
    }
  }
}
