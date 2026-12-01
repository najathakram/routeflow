import { Injectable, Logger } from "@nestjs/common";
import { LeaderCron } from "../common/cron-lock";
import { resolveZone } from "../common/tenant-time-zone";
import { webBaseUrl } from "../config/web-base-url";
import { EmailService } from "../email/email.service";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { PrismaService } from "../prisma/prisma.service";
import { accountAdminsOf } from "./account-admins";
import { API_BILLING_PORTAL_RETURN_PATH } from "./billing-return-paths";
import { writeAdminNotice } from "./manual-invoice-notice";
import {
  PAYMENT_NOTICE_BATCH,
  type PaymentNoticeStage,
  noticeClaim,
  noticeStage,
  paymentNoticeEmail,
} from "./payment-due-notice";
import { PaymentDueService } from "./payment-due.service";
import { ownerStartedTenants, paymentNoticesOn } from "./payment-notice-audience";

type Counts = Partial<Record<PaymentNoticeStage, number>>;
export interface PaymentNoticeRun {
  sent: Counts;
  /** Tier B while the switch is off: what would have gone out. */
  wouldSend: Counts;
  skipped: number;
  /** An OPEN RouteFlow invoice exists: no card prompt beside it (the lead tells the owner). */
  held: number;
  failed: number;
}

const bump = (c: Counts, s: PaymentNoticeStage) => (c[s] = (c[s] ?? 0) + 1);
const isUnique = (e: unknown) => (e as { code?: string } | null)?.code === "P2002";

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
    private readonly email: EmailService,
  ) {}

  @LeaderCron("10 * * * *", "billing.paymentDueNotice")
  async run(): Promise<PaymentNoticeRun | null> {
    return this.prisma.forSystem("billing: payment due notices across businesses", () =>
      this.runAt(new Date()),
    );
  }

  async runAt(now: Date): Promise<PaymentNoticeRun | null> {
    let billingUrl: string;
    try {
      billingUrl = webBaseUrl() + API_BILLING_PORTAL_RETURN_PATH;
    } catch (e) {
      this.logger.error(`payment notices off this run: ${(e as Error).message}`);
      return null;
    }
    const [switchOn, tierA] = await Promise.all([
      paymentNoticesOn(this.prisma),
      ownerStartedTenants(this.prisma),
    ]);
    const run: PaymentNoticeRun = { sent: {}, wouldSend: {}, skipped: 0, held: 0, failed: 0 };
    let cursor: string | undefined;
    for (;;) {
      const page: { id: string; name: string }[] = await this.prisma.tenant.findMany({
        where: { class: "PRODUCTION", status: "ACTIVE", deletedAt: null },
        orderBy: { id: "asc" },
        take: PAYMENT_NOTICE_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, name: true },
      });
      for (const t of page) {
        try {
          await this.one(t, now, switchOn || tierA.has(t.id), billingUrl, run);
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
    t: { id: string; name: string },
    now: Date,
    live: boolean,
    billingUrl: string,
    run: PaymentNoticeRun,
  ): Promise<void> {
    const facts = await this.paymentDue.noticeFacts(t.id, now);
    const stage = facts && !facts.sessionOpen ? noticeStage(facts, now) : null;
    if (!facts || !stage) return;
    if (!live) return void bump(run.wouldSend, stage);
    if (await this.prisma.rfInvoice.count({ where: { tenantId: t.id, status: "OPEN" } })) {
      run.held++;
      this.logger.warn(`payment notice held for ${t.id}: an OPEN RouteFlow invoice exists`);
      return;
    }
    const claim = { tenantId: t.id, ...noticeClaim(stage, facts) };
    try {
      await this.prisma.billingNotificationLog.create({ data: claim });
    } catch (e) {
      if (!isUnique(e)) throw e;
      run.skipped++;
      return;
    }
    let delivered = 0;
    try {
      const admins = await accountAdminsOf(this.prisma, t.id);
      const { zone } = await resolveZone(this.prisma, { tenantId: t.id });
      const mail = paymentNoticeEmail({
        stage,
        facts,
        businessName: t.name,
        timeZone: zone,
        billingUrl,
      });
      for (const a of admins) {
        if ((await this.email.sendPlatform({ tenantId: t.id, to: a.email, ...mail })).delivered)
          delivered++;
      }
    } finally {
      // L-401: a claim means delivered. Nothing went out: release it so the next run retries.
      if (!delivered) {
        await this.prisma.billingNotificationLog.delete({
          where: { tenantId_milestone_key: claim },
        });
      }
    }
    if (!delivered) return void run.failed++;
    await writeAdminNotice(this.prisma, {
      tenantId: t.id,
      action: AdminAuditAction.PAYMENT_NOTICE_SENT,
      message: `Payment notice (${stage}) emailed to ${delivered} admin(s).`,
      meta: {
        stage,
        ...claim,
        amountCents: facts.amountCents,
        holdUntil: facts.holdUntil.toISOString(),
      },
    });
    bump(run.sent, stage);
  }
}
