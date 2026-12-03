import { Injectable, Logger } from "@nestjs/common";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { LeaderCron } from "../common/cron-lock";
import { PrismaService } from "../prisma/prisma.service";
import { BillingNotificationService } from "./billing-notification.service";
import { ActiveNoCardFlagService } from "./active-no-card-flag.service";
import {
  PAYMENT_NOTICE_BATCH,
  type PlanCandidate,
  noticeStage,
  planCandidate,
  planNoticeOf,
} from "./payment-due-notice";
import { PaymentDueService } from "./payment-due.service";
import { inPaymentNoticeAudience, paymentNoticesOn } from "./payment-notice-audience";
import { SubscriptionService } from "./subscription.service";

type Counts = Record<string, number>;
export interface PaymentNoticeRun {
  /** Per `<stage>[:reminder]`. */
  sent: Counts;
  /** Tier B while the switch is off: what would have gone out. */
  wouldSend: Counts;
  skipped: number;
  /** An OPEN RouteFlow invoice exists: no card prompt beside it, and no claim (it goes once the invoice clears). */
  held: number;
  failed: number;
  /** PR-N2: a plan-stage candidate whose subscription view could not be read (no email was attempted). */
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
  ) {}

  @LeaderCron("10 * * * *", "billing.paymentDueNotice")
  async run(): Promise<PaymentNoticeRun> {
    return this.prisma.forSystem("billing: payment due notices across businesses", () =>
      this.runAt(new Date()),
    );
  }

  async runAt(now: Date): Promise<PaymentNoticeRun> {
    const switchOn = await paymentNoticesOn(this.prisma);
    // PR-N2: an ACTIVE business with no card can only pay now (so only be told to) behind A1's own switch
    const activeNoCardOn = (await this.activeNoCard.isEnabled().catch(() => false)) === true;
    const run: PaymentNoticeRun = {
      sent: {},
      wouldSend: {},
      skipped: 0,
      held: 0,
      failed: 0,
      unreadable: 0,
    };
    let cursor: string | undefined;
    for (;;) {
      // ACTIVE for the catch-up; TRIAL and READ_ONLY for PR-N2's trial_ended stage only
      const page: PlanCandidate[] = await this.prisma.tenant.findMany({
        where: {
          class: "PRODUCTION",
          status: { in: ["ACTIVE", "TRIAL", "READ_ONLY"] },
          deletedAt: null,
        },
        orderBy: { id: "asc" },
        take: PAYMENT_NOTICE_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, status: true, trialEndsAt: true, readOnlyReason: true },
      });
      for (const t of page) {
        try {
          if (t.status !== "ACTIVE") await this.plan(t, now, switchOn, activeNoCardOn, run);
          else await this.one(t, now, switchOn, activeNoCardOn, run);
        } catch (e) {
          run.failed++;
          this.logger.warn(`payment notice for ${t.id} failed: ${(e as Error).message}`);
        }
      }
      if (page.length < PAYMENT_NOTICE_BATCH) break;
      cursor = page[page.length - 1].id;
    }
    this.logger.log(`payment notices: ${JSON.stringify(run)}`);
    return run;
  }

  private async one(
    t: PlanCandidate,
    now: Date,
    switchOn: boolean,
    activeNoCardOn: boolean,
    run: PaymentNoticeRun,
  ) {
    const tenantId = t.id;
    const facts = await this.paymentDue.noticeFacts(tenantId, now);
    if (!facts) return this.plan(t, now, switchOn, activeNoCardOn, run);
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

  /**
   * AUTOPAY-1 PR-N2: with no catch-up notice, the plan stages from the subscription view's own Pay now verdict. Tier B
   * only (the owner's billing-start marker is the catch-up's audience, never these). Only a candidate is read: a trial
   * past its end, a trial lock, or an ACTIVE business while A1's switch is on, with no live subscription and no
   * bank-transfer flag (one row read). The view (and its Stripe reads) is never asked for anyone else.
   */
  private async plan(
    t: PlanCandidate,
    now: Date,
    switchOn: boolean,
    activeNoCardOn: boolean,
    run: PaymentNoticeRun,
  ) {
    const tenantId = t.id;
    if (!planCandidate(t, now, activeNoCardOn)) return;
    const row = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: { stripeSubId: true, externalPayment: true },
    });
    if (row?.stripeSubId || row?.externalPayment) return;
    let view: Parameters<typeof planNoticeOf>[0];
    try {
      view = await this.subscriptions.getSubscription(tenantId);
    } catch (e) {
      run.unreadable++;
      this.logger.warn(
        `plan notice for ${tenantId}: the view could not be read: ${(e as Error).message}`,
      );
      return;
    }
    const notice = planNoticeOf(view);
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
