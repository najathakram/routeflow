import { Injectable, Logger } from "@nestjs/common";
import { TenantStatus } from "@prisma/client";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { LeaderCron } from "../common/cron-lock";
import { OwnerAlertService } from "../email/owner-alert.service";
import { PrismaService } from "../prisma/prisma.service";
import { BillingNotificationService } from "./billing-notification.service";
import { ActiveNoCardFlagService } from "./active-no-card-flag.service";
import {
  PAYMENT_NOTICE_BATCH,
  PLAN_NOTICE_DIGEST_HOUR_UTC,
  type PlanCandidate,
  noticeStage,
  planCandidate,
  planNoticeOf,
  trialEndedClaim,
} from "./payment-due-notice";
import { PaymentDueService } from "./payment-due.service";
import { inPaymentNoticeAudience, paymentNoticesOn } from "./payment-notice-audience";
import { isSelfCancelledTrial, pauseCancelCanApply } from "./self-checkout-eligibility";
import { SubscriptionService } from "./subscription.service";

type Counts = Record<string, number>;
interface PlanRunCtx {
  run: PaymentNoticeRun;
  /** M4: the digest's stages; the ids stay in the per-business log lines. */
  unreadableStages: Counts;
  /** M1: `tenantId|trialEnd` of each self-cancel the rollout pause recorded; null when the read failed. */
  pauseCancelled: Set<string> | null;
}
export interface PaymentNoticeRun {
  /** Per `<stage>[:reminder]`. */
  sent: Counts;
  /** Tier B while the switch is off: what would have gone out. */
  wouldSend: Counts;
  skipped: number;
  /** An OPEN RouteFlow invoice exists: no card prompt beside it, and no claim (it goes once the invoice clears). */
  held: number;
  failed: number;
  /** PR-N2: a candidate whose view could not be read, or an eligible trial with no end date: no claim, no email. */
  unreadable: number;
}

/**
 * AUTOPAY-1 PR-N1: RouteFlow emails a business's admins (never a customer) when its catch-up is due or a card is
 * needed, and once more 72 h before the hold date. Leader-only, hourly at :10. Figures are read at send time.
 */
@Injectable()
export class PaymentDueNoticeCron {
  private readonly logger = new Logger(PaymentDueNoticeCron.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentDue: PaymentDueService,
    private readonly notifications: BillingNotificationService,
    private readonly subscriptions: SubscriptionService,
    private readonly activeNoCard: ActiveNoCardFlagService,
    private readonly ownerAlerts: OwnerAlertService,
  ) {}

  @LeaderCron("10 * * * *", "billing.paymentDueNotice")
  async run(): Promise<PaymentNoticeRun> {
    return this.prisma.forSystem("billing: payment due notices across businesses", () =>
      this.runAt(new Date()),
    );
  }

  async runAt(now: Date): Promise<PaymentNoticeRun> {
    const switchOn = await paymentNoticesOn(this.prisma);
    // PR-N2: ACTIVE with no card can pay now only behind A1's own switch
    const activeNoCardOn = (await this.activeNoCard.isEnabled().catch(() => false)) === true;
    const run: PaymentNoticeRun = {
      sent: {},
      wouldSend: {},
      skipped: 0,
      held: 0,
      failed: 0,
      unreadable: 0,
    };
    const unreadableStages: Counts = {};
    let cursor: string | undefined;
    for (;;) {
      // the catch-up (N1) is gated on ACTIVE; TRIAL and READ_ONLY only ever reach PR-N2's plan stage
      const page: PlanCandidate[] = await this.prisma.tenant.findMany({
        where: {
          class: "PRODUCTION",
          status: { in: [TenantStatus.ACTIVE, TenantStatus.TRIAL, TenantStatus.READ_ONLY] },
          deletedAt: null,
        },
        orderBy: { id: "asc" },
        take: PAYMENT_NOTICE_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, status: true, trialEndsAt: true, readOnlyReason: true },
      });
      const ctx = { run, unreadableStages, pauseCancelled: await this.pauseCancelled(page) };
      for (const t of page) {
        try {
          if (t.status !== "ACTIVE") await this.plan(t, now, switchOn, activeNoCardOn, ctx);
          else await this.one(t, now, switchOn, activeNoCardOn, ctx);
        } catch (e) {
          run.failed++;
          this.logger.warn(`payment notice for ${t.id} failed: ${(e as Error).message}`);
        }
      }
      if (page.length < PAYMENT_NOTICE_BATCH) break;
      cursor = page[page.length - 1].id;
    }
    this.logger.log(`payment notices: ${JSON.stringify(run)}`);
    // M4: one owner alert a day (the 06 UTC run) with the count and stages; the ids are in the log lines above
    if (now.getUTCHours() === PLAN_NOTICE_DIGEST_HOUR_UTC && run.unreadable > 0)
      await this.ownerAlerts.trialLockUnreadable(run.unreadable, unreadableStages);
    return run;
  }

  /**
   * #4963 M1: one read per page of the rollout pause's self-cancel skip records (`tenantId|trialEnd`), so a trial the
   * business cancelled while the pause held its lock is never emailed (owner: "Don't email them").
   */
  private async pauseCancelled(page: PlanCandidate[]): Promise<Set<string> | null> {
    const ids = page
      .filter((t) => t.trialEndsAt && pauseCancelCanApply(t.status, t.readOnlyReason))
      .map((t) => t.id);
    return this.notifications.pauseSkippedSelfCancels(ids).catch((e: Error) => {
      // fail closed: this page's trials get no trial_ended email this hour (counted failed, retried next hour)
      this.logger.warn(`plan notice: the self-cancel records could not be read: ${e.message}`);
      return null;
    });
  }

  private async one(
    t: PlanCandidate,
    now: Date,
    switchOn: boolean,
    activeNoCardOn: boolean,
    ctx: PlanRunCtx,
  ) {
    const { run } = ctx;
    const tenantId = t.id;
    const facts = await this.paymentDue.noticeFacts(tenantId, now);
    if (!facts) return this.plan(t, now, switchOn, activeNoCardOn, ctx);
    const notice = !facts.claimHeld ? noticeStage(facts, now) : null;
    if (!notice) return;
    const label = `${notice.stage}${notice.reminder ? ":reminder" : ""}`;
    if (!inPaymentNoticeAudience(facts.billingStartOverrideAt, switchOn)) {
      run.wouldSend[label] = (run.wouldSend[label] ?? 0) + 1;
      return;
    }
    // PR-I (SA amend 5): only an OPEN invoice settle would NOT void holds it; the superseded ones are no longer
    // reminded (runRemind yields), so holding on them too would leave the business with neither message.
    const kept = facts.openRfInvoiceCount - facts.supersededOpenCount;
    if (kept > 0) {
      run.held++;
      // R-607 LOW: name the kept invoices (settle won't void them) so a held business is findable in the logs
      const ids = await this.keptOpenIds(tenantId, facts.supersededOpenIds).catch(() => null);
      this.logger.warn(
        `payment notice held for ${tenantId}: ${kept} kept OPEN RouteFlow invoice(s)${ids?.length ? ` (${ids.join(", ")})` : ""}`,
      );
      return;
    }
    const res = await this.notifications.notifyPaymentDue(tenantId, notice, facts);
    if (res.status === "skipped") return void run.skipped++;
    if (res.status !== "sent") return void run.failed++;
    // L-401: the audit row records a delivered email, so it is written only after `sent`.
    await this.prisma.auditLog.create({
      data: {
        tenantId,
        userId: null,
        action: AUDIT_ACTIONS.PAYMENT_NOTICE_SENT,
        entityType: "tenant",
        entityId: tenantId,
        meta: {
          stage: notice.stage,
          reminder: notice.reminder,
          anchorAt: facts.anchorAt.toISOString(),
          amountCents: facts.view.due ? facts.view.amountCents : 0,
          recipients: res.recipients,
        },
      },
    });
    run.sent[label] = (run.sent[label] ?? 0) + 1;
  }

  /** AUTOPAY-1 PR-N2: the plan stages, Tier B only; a non-candidate, a card payer or a bank-transfer row is never read. */
  private async plan(
    t: PlanCandidate,
    now: Date,
    switchOn: boolean,
    activeNoCardOn: boolean,
    { run, unreadableStages, pauseCancelled }: PlanRunCtx,
  ) {
    const tenantId = t.id;
    if (!planCandidate(t, now, activeNoCardOn)) return;
    // M1: a self-cancelled trial gets no trial_ended email: no claim, no read, no audit row
    if (t.status !== "ACTIVE") {
      if (!pauseCancelled) return void run.failed++;
      const pauseSkipped =
        !!t.trialEndsAt && pauseCancelled.has(`${tenantId}|${t.trialEndsAt.toISOString()}`);
      if (isSelfCancelledTrial(t.status, t.readOnlyReason, pauseSkipped)) return;
    }
    const row = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: { stripeSubId: true, externalPayment: true },
    });
    if (row?.stripeSubId || row?.externalPayment) return;
    // M2: a trial whose trial_ended notice already went out is never read again (its claim key is the trial end)
    if (
      t.status !== "ACTIVE" &&
      t.trialEndsAt &&
      (await this.notifications.alreadyClaimed(tenantId, trialEndedClaim(t.trialEndsAt)))
    )
      return;
    const stage = t.status === "ACTIVE" ? "no_card" : "trial_ended";
    const missed = () => {
      run.unreadable++;
      unreadableStages[stage] = (unreadableStages[stage] ?? 0) + 1;
    };
    let view: Parameters<typeof planNoticeOf>[0];
    try {
      view = await this.subscriptions.getSubscription(tenantId);
    } catch (e) {
      missed();
      this.logger.warn(
        `plan notice for ${tenantId}: the view could not be read: ${(e as Error).message}`,
      );
      return;
    }
    const notice = planNoticeOf(view);
    if (notice === "unkeyed") {
      missed();
      this.logger.warn(`plan notice for ${tenantId}: an eligible trial with no end date`);
      return;
    }
    if (!notice) return;
    if (!switchOn)
      return void (run.wouldSend[notice.stage] = (run.wouldSend[notice.stage] ?? 0) + 1);
    const res = await this.notifications.notifyPlanNotice(tenantId, notice);
    if (res.status === "skipped") return void run.skipped++;
    if (res.status !== "sent") return void run.failed++;
    // L-401: the audit row records a delivered email, so it is written only after `sent`.
    await this.prisma.auditLog.create({
      data: {
        tenantId,
        userId: null,
        action: AUDIT_ACTIONS.PAYMENT_NOTICE_SENT,
        entityType: "tenant",
        entityId: tenantId,
        meta: {
          stage: notice.stage,
          reminder: false,
          amountCents: notice.monthlyCents,
          trialEndsAt: notice.trialEndsAt?.toISOString() ?? null,
          recipients: res.recipients,
        },
      },
    });
    run.sent[notice.stage] = (run.sent[notice.stage] ?? 0) + 1;
  }

  /** The tenant's OPEN RouteFlow invoices settle would keep; read only on the rare held path, for the log line. */
  private async keptOpenIds(tenantId: string, superseded: readonly string[]): Promise<string[]> {
    const rows: { id: string }[] = await this.prisma.rfInvoice.findMany({
      where: { tenantId, status: "OPEN" },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    return rows.map((r) => r.id).filter((id) => !superseded.includes(id));
  }
}
