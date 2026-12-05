import { Injectable, Logger } from "@nestjs/common";
import { LeaderCron } from "../common/cron-lock";
import { EmailService } from "../email/email.service";
import { routeflowNotice } from "../email/routeflow-mail";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RECORD_KEEPING_EXCLUDED_STATUSES } from "../tenant/tenant-automation";
import { findAllOutOfStepOrders, type OutOfStepOrder } from "./out-of-step-finder";

/** At most this many orders are listed in the mail; the counts always cover all of them. */
const MAIL_LIST_CAP = 200;

/**
 * `email` sends the digest to PLATFORM_ALERT_EMAILS; `log` only logs. Unset = `email` when recipients are configured
 * (SA amendment item 4: a digest that is off by default sends nothing).
 */
export function outOfStepReportMode(): "email" | "log" {
  const set = process.env.OUT_OF_STEP_REPORT_EMAIL?.trim();
  if (set === "email" || set === "log") return set;
  return (process.env.PLATFORM_ALERT_EMAILS ?? "").trim() ? "email" : "log";
}

/**
 * B1659 PR-D: the daily out-of-step report. REPORT ONLY: it reads every record-keeping tenant through the finder (one
 * tenant failing never stops the others), logs one summary line on every run, and mails one digest to the platform
 * alert list when anything is found. It writes no business row and no audit row, and it gates nothing.
 * The digest carries counts by invoice status, tenant ids, order ids and invoice ids: no names, no amounts.
 */
@Injectable()
export class OutOfStepReportJob {
  private readonly logger = new Logger(OutOfStepReportJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantCtx: TenantContextService,
    private readonly email: EmailService,
  ) {}

  /** Daily, one replica. The lock wrapper drops return values, so the report body is its own method. */
  @LeaderCron("15 6 * * *", "invoices.reportOutOfStep")
  async runScheduled(): Promise<void> {
    await this.reportOutOfStep();
  }

  async reportOutOfStep(): Promise<{ orders: number; tenants: number; failed: number }> {
    const tenants = await this.prisma.tenant.findMany({
      where: { deletedAt: null, status: { notIn: [...RECORD_KEEPING_EXCLUDED_STATUSES] } },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    const found: Array<{ tenantId: string; order: OutOfStepOrder }> = [];
    let failed = 0;
    for (const tenant of tenants) {
      await this.tenantCtx.run(tenant.id, async () => {
        try {
          const orders = await findAllOutOfStepOrders(this.prisma.forTenant(), tenant.id);
          for (const order of orders) found.push({ tenantId: tenant.id, order });
        } catch (err) {
          failed++;
          this.logger.error(
            `reportOutOfStep failed for tenant ${tenant.id}: ${(err as Error)?.message}`,
          );
        }
      });
    }

    const byStatus = new Map<string, number>();
    for (const f of found)
      for (const inv of f.order.invoices)
        byStatus.set(inv.status, (byStatus.get(inv.status) ?? 0) + 1);
    const statusText = [...byStatus].map(([s, c]) => `${s}=${c}`).join(", ") || "none";
    const withFindings = new Set(found.map((f) => f.tenantId)).size;
    this.logger.warn(
      `reportOutOfStep: ${found.length} order(s) out of step in ${withFindings} of ${tenants.length} tenant(s), ${failed} failed; invoices by status ${statusText}`,
    );
    if (found.length > 0 || failed > 0) await this.sendDigest(found, statusText, failed);
    return { orders: found.length, tenants: tenants.length, failed };
  }

  /** One message per recipient for the run; never throws. */
  private async sendDigest(
    found: ReadonlyArray<{ tenantId: string; order: OutOfStepOrder }>,
    statusText: string,
    failed: number,
  ): Promise<void> {
    if (outOfStepReportMode() !== "email") return;
    const recipients = (process.env.PLATFORM_ALERT_EMAILS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (recipients.length === 0) {
      this.logger.error("reportOutOfStep: no alert recipients configured (PLATFORM_ALERT_EMAILS)");
      return;
    }
    const lines = [
      `Invoices by status: ${statusText}.`,
      ...(failed > 0 ? [`${failed} business(es) could not be read; see the log.`] : []),
      ...found
        .slice(0, MAIL_LIST_CAP)
        .map(
          (f) =>
            `Tenant ${f.tenantId}, order ${f.order.orderId} (${f.order.orderStatus}): ${f.order.reasons.join(", ")}; invoices ${f.order.invoices.map((i) => `${i.id} ${i.status}`).join(", ")}`,
        ),
      ...(found.length > MAIL_LIST_CAP ? [`And ${found.length - MAIL_LIST_CAP} more.`] : []),
    ];
    const subject = `RouteFlow alert: ${found.length} order(s) out of step with their invoices`;
    const mail = routeflowNotice({
      subject,
      heading: subject,
      lines,
      why: "You are getting this because this address is on the list for RouteFlow platform alerts.",
    });
    try {
      for (const to of recipients)
        await this.email.sendPlatform({
          tenantId: null,
          to,
          subject,
          html: mail.html,
          text: lines.join("\n"),
        });
    } catch (e) {
      this.logger.error("reportOutOfStep: the digest email threw", e as Error);
    }
  }
}
