import { Injectable, Logger } from "@nestjs/common";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { LeaderCron } from "../common/cron-lock";
import { PrismaService } from "../prisma/prisma.service";
import { BillingNotificationService } from "./billing-notification.service";
import { PAYMENT_NOTICE_BATCH, noticeStage } from "./payment-due-notice";
import { PaymentDueService } from "./payment-due.service";
import { inPaymentNoticeAudience, paymentNoticesOn } from "./payment-notice-audience";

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
  ) {}

  @LeaderCron("10 * * * *", "billing.paymentDueNotice")
  async run(): Promise<PaymentNoticeRun> {
    return this.prisma.forSystem("billing: payment due notices across businesses", () =>
      this.runAt(new Date()),
    );
  }

  async runAt(now: Date): Promise<PaymentNoticeRun> {
    const switchOn = await paymentNoticesOn(this.prisma);
    const run: PaymentNoticeRun = { sent: {}, wouldSend: {}, skipped: 0, held: 0, failed: 0 };
    let cursor: string | undefined;
    for (;;) {
      const page: { id: string }[] = await this.prisma.tenant.findMany({
        where: { class: "PRODUCTION", status: "ACTIVE", deletedAt: null },
        orderBy: { id: "asc" },
        take: PAYMENT_NOTICE_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true },
      });
      for (const t of page) {
        try {
          await this.one(t.id, now, switchOn, run);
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

  private async one(tenantId: string, now: Date, switchOn: boolean, run: PaymentNoticeRun) {
    const facts = await this.paymentDue.noticeFacts(tenantId, now);
    const notice = facts && !facts.claimHeld ? noticeStage(facts, now) : null;
    if (!facts || !notice) return;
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
